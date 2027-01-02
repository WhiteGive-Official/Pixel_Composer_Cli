import { parentPort, workerData } from "node:worker_threads";
import type { DecodedAsset } from "./nodes/index.ts";
import { parseRecipe } from "./recipe.ts";
import { createRenderer } from "./render.ts";

export interface WorkerAssetEntry {
  readonly nodeId: string;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface WorkerRenderInput {
  readonly rawRecipe: Record<string, unknown>;
  readonly assets: readonly WorkerAssetEntry[];
  readonly frameIndices: readonly number[];
}

export interface WorkerPoolTaskMessage extends WorkerRenderInput {
  readonly type: "render";
  readonly id: number;
}

export interface WorkerPoolShutdownMessage {
  readonly type: "shutdown";
}

export type WorkerPoolRequest = WorkerPoolTaskMessage | WorkerPoolShutdownMessage;

export interface WorkerFrameOutput {
  readonly index: number;
  readonly data: Uint8Array;
}

export type WorkerRenderMessage =
  | { readonly ok: true; readonly frames: readonly WorkerFrameOutput[]; readonly id?: number }
  | { readonly ok: false; readonly error: string; readonly id?: number };

function executeRenderTask(input: WorkerRenderInput): {
  readonly frames: WorkerFrameOutput[];
  readonly transferList: ArrayBuffer[];
} {
  const recipe = parseRecipe(input.rawRecipe);
  const assetMap = new Map<string, DecodedAsset>();
  for (const entry of input.assets) {
    assetMap.set(entry.nodeId, {
      width: entry.width,
      height: entry.height,
      data: entry.data,
    });
  }

  const draw = createRenderer(recipe, assetMap);
  const frames: WorkerFrameOutput[] = [];
  const transferList: ArrayBuffer[] = [];

  for (const index of input.frameIndices) {
    const buf = draw(index);
    const owned =
      buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
        ? buf
        : new Uint8Array(buf);
    frames.push({ index, data: owned });
    transferList.push(owned.buffer as ArrayBuffer);
  }

  return { frames, transferList };
}

if (parentPort) {
  const port = parentPort;
  const initData = workerData as { readonly persistent?: boolean } | WorkerRenderInput | null;

  if (initData && typeof initData === "object" && "persistent" in initData && initData.persistent === true) {
    port.on("message", (msg: WorkerPoolRequest) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "shutdown") {
        process.exit(0);
      }
      if (msg.type === "render") {
        try {
          const { frames, transferList } = executeRenderTask(msg);
          port.postMessage(
            { id: msg.id, ok: true, frames } satisfies WorkerRenderMessage,
            transferList,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          port.postMessage({
            id: msg.id,
            ok: false,
            error: message,
          } satisfies WorkerRenderMessage);
        }
      }
    });
  } else {
    try {
      const { frames, transferList } = executeRenderTask(initData as WorkerRenderInput);
      port.postMessage(
        { ok: true, frames } satisfies WorkerRenderMessage,
        transferList,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      port.postMessage({ ok: false, error: message } satisfies WorkerRenderMessage);
    }
  }
}
