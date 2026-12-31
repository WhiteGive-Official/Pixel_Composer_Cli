import os from "node:os";
import { Worker } from "node:worker_threads";
import type { DecodedAsset } from "./nodes/index.ts";
import { getRecipeDimensions } from "./recipe.ts";
import type { Recipe } from "./recipe.ts";
import { renderFrames } from "./render.ts";
import type {
  WorkerAssetEntry,
  WorkerRenderInput,
  WorkerRenderMessage,
} from "./worker-render.ts";

export const MAX_WORKERS = 32;
export const PARALLEL_PIXEL_THRESHOLD = 131_072;

const WORKER_SCRIPT_URL = new URL("./worker-render.ts", import.meta.url);

export function validateWorkersOption(workers: number | undefined): number {
  if (workers === undefined) return 1;
  if (
    typeof workers !== "number" ||
    !Number.isFinite(workers) ||
    !Number.isInteger(workers) ||
    workers < 1 ||
    workers > MAX_WORKERS
  ) {
    throw new RangeError(
      `workers (${String(workers)}) must be an integer between 1 and ${MAX_WORKERS}`,
    );
  }
  return workers;
}

function serializeAssets(
  assets: ReadonlyMap<string, DecodedAsset>,
): WorkerAssetEntry[] {
  const out: WorkerAssetEntry[] = [];
  for (const [nodeId, asset] of assets.entries()) {
    out.push({
      nodeId,
      width: asset.width,
      height: asset.height,
      data: new Uint8Array(asset.data),
    });
  }
  return out;
}

export function partitionFrameIndices(
  frameCount: number,
  workerCount: number,
): number[][] {
  const count = Math.max(1, Math.min(workerCount, frameCount));
  const chunks: number[][] = [];
  const base = Math.floor(frameCount / count);
  const rem = frameCount % count;
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const size = base + (i < rem ? 1 : 0);
    const slice: number[] = [];
    for (let j = 0; j < size; j++) {
      slice.push(cursor++);
    }
    chunks.push(slice);
  }
  return chunks;
}

export function runChunkInWorker(
  rawRecipe: Record<string, unknown>,
  assets: ReadonlyMap<string, DecodedAsset>,
  frameIndices: readonly number[],
  workerUrl: URL = WORKER_SCRIPT_URL,
): Promise<Array<{ readonly index: number; readonly data: Uint8Array }>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const workerData: WorkerRenderInput = {
      rawRecipe: structuredClone(rawRecipe),
      assets: serializeAssets(assets),
      frameIndices: [...frameIndices],
    };

    const worker = new Worker(workerUrl, { workerData });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      void worker.terminate().finally(fn);
    };

    worker.once("message", (msg: WorkerRenderMessage) => {
      if (msg && msg.ok === true && Array.isArray(msg.frames)) {
        finish(() => resolve([...msg.frames]));
      } else {
        const errText =
          msg && msg.ok === false && typeof msg.error === "string"
            ? msg.error
            : "Worker returned malformed response";
        finish(() => reject(new Error(`Worker render failed: ${errText}`)));
      }
    });

    worker.once("error", (err) => {
      finish(() => reject(err));
    });

    worker.once("exit", (code) => {
      if (!settled) {
        finish(() =>
          reject(
            new Error(
              `Worker exited prematurely with code ${code} before returning frames`,
            ),
          ),
        );
      }
    });
  });
}

export async function renderFramesWithWorkers(
  rawRecipe: Record<string, unknown>,
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset>,
  requestedWorkers: number = 1,
): Promise<{ readonly frames: Uint8Array[]; readonly workersUsed: number }> {
  const workers = validateWorkersOption(requestedWorkers);
  const { width, height } = getRecipeDimensions(recipe);
  const totalPixels = width * height * recipe.frames;

  if (
    workers <= 1 ||
    recipe.frames < 2 ||
    totalPixels < PARALLEL_PIXEL_THRESHOLD
  ) {
    return {
      frames: renderFrames(recipe, assets),
      workersUsed: 1,
    };
  }

  const maxAvail = Math.max(1, os.availableParallelism());
  const effectiveWorkers = Math.min(workers, maxAvail, recipe.frames);
  if (effectiveWorkers <= 1) {
    return {
      frames: renderFrames(recipe, assets),
      workersUsed: 1,
    };
  }

  const chunks = partitionFrameIndices(recipe.frames, effectiveWorkers);
  const chunkResults = await Promise.all(
    chunks.map((indices) => runChunkInWorker(rawRecipe, assets, indices)),
  );

  const ordered = new Array<Uint8Array>(recipe.frames);
  for (const list of chunkResults) {
    for (const item of list) {
      ordered[item.index] = item.data;
    }
  }
  for (let i = 0; i < recipe.frames; i++) {
    if (!ordered[i]) {
      throw new Error(`Worker render missing output frame ${i}`);
    }
  }

  return {
    frames: ordered,
    workersUsed: effectiveWorkers,
  };
}
