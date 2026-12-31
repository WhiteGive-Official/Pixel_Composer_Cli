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

export interface WorkerFrameOutput {
  readonly index: number;
  readonly data: Uint8Array;
}

export type WorkerRenderMessage =
  | { readonly ok: true; readonly frames: readonly WorkerFrameOutput[] }
  | { readonly ok: false; readonly error: string };

if (parentPort) {
  try {
    const input = workerData as WorkerRenderInput;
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
      const copy = new Uint8Array(buf);
      frames.push({ index, data: copy });
      transferList.push(copy.buffer);
    }

    parentPort.postMessage(
      { ok: true, frames } satisfies WorkerRenderMessage,
      transferList,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    parentPort.postMessage({ ok: false, error: message } satisfies WorkerRenderMessage);
  }
}
