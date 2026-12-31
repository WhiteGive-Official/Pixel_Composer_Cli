import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { loadRawRecipeFile, runBatchManifestAsync, validateRecipeValue } from "../src/engine.ts";
import { composeSpritesheet, encodeGif, encodePng, exportArtifacts } from "../src/export.ts";
import type { DecodedAsset } from "../src/nodes/index.ts";
import { getRecipeDimensions, parseRecipe } from "../src/recipe.ts";
import type { Recipe } from "../src/recipe.ts";
import { createRendererWithStats } from "../src/render.ts";
import { renderFramesWithWorkers } from "../src/worker-pool.ts";

interface BenchCase {
  readonly id: string;
  readonly label: string;
  readonly recipePath?: string;
  readonly inlineRecipe?: Record<string, unknown>;
}

const CASES: readonly BenchCase[] = [
  { id: "hit_spark", label: "small dynamic sprite", recipePath: "presets/hit_spark.json" },
  { id: "lava_cycle", label: "static upstream + cycle", recipePath: "examples/lava_cycle.json" },
  { id: "sword_glow", label: "PNG input + particles", recipePath: "examples/sword_glow.json" },
  { id: "cloudscape", label: "128x64 full-dynamic", recipePath: "presets/cloudscape.json" },
  { id: "water_ripples", label: "96x96 cellular + ripples", recipePath: "presets/water_ripples.json" },
  { id: "nebula", label: "64x128 cellular + sparkle", recipePath: "presets/nebula.json" },
  {
    id: "heavy_budget",
    label: "256x128x16 heavy procedural",
    inlineRecipe: {
      effect: "graph",
      width: 256,
      height: 128,
      frames: 16,
      fps: 12,
      seed: 530,
      palette: ["#091326", "#163059", "#245C8C", "#3995B8", "#6CE0E6", "#E8FFFF"],
      nodes: [
        {
          id: "cells",
          type: "cellular",
          inputs: {},
          params: { scale: 18, metric: "edge", jitter: 0.85, loop: true, period: 6, invert: true },
        },
        {
          id: "clouds",
          type: "fractalNoise",
          inputs: {},
          params: { scale: 16, octaves: 4, persistence: 0.55, flowX: 1, loop: true, period: 8 },
        },
        {
          id: "mix",
          type: "blend",
          inputs: { base: "clouds", layer: "cells" },
          params: { mode: "screen", opacity: 0.7 },
        },
        {
          id: "col",
          type: "colorize",
          inputs: { image: "mix" },
          params: { mode: "stepped", gamma: 1.0, alphaThreshold: 0 },
        },
      ],
      output: "col",
    },
  },
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function roundMs(ms: number): number {
  return Number(ms.toFixed(2));
}

function roundMb(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function parseArgs(argv: readonly string[]): {
  readonly label: string;
  readonly repeats: number;
  readonly workers: readonly number[];
  readonly outFile?: string;
} {
  let label = "after";
  let repeats = 3;
  let workers: number[] = [1, 2, 4, 8];
  let outFile: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--label" && argv[i + 1]) {
      label = argv[++i]!;
    } else if (a === "--repeats" && argv[i + 1]) {
      repeats = Math.max(1, Number.parseInt(argv[++i]!, 10));
    } else if (a === "--workers" && argv[i + 1]) {
      workers = argv[++i]!
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n >= 1);
    } else if (a === "--out" && argv[i + 1]) {
      outFile = argv[++i]!;
    }
  }
  return {
    label,
    repeats,
    workers: workers.length > 0 ? workers : [1],
    ...(outFile ? { outFile } : {}),
  };
}

function runSerial(
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset>,
  disableCache: boolean,
) {
  const { render, stats } = createRendererWithStats(recipe, assets, { disableCache });
  const frames: Uint8Array[] = [];
  for (let i = 0; i < recipe.frames; i++) {
    frames.push(render(i));
  }
  return { frames, stats };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cpuInfo = os.cpus();
  const casesOut: unknown[] = [];

  for (const c of CASES) {
    let rawRecipe: Record<string, unknown>;
    let recipe: Recipe;
    let assets: ReadonlyMap<string, DecodedAsset>;

    if (c.recipePath) {
      const loaded = loadRawRecipeFile(c.recipePath, process.cwd());
      rawRecipe = loaded.raw;
      const validated = validateRecipeValue(loaded.raw, c.recipePath, loaded.recipeDir);
      recipe = validated.recipe;
      assets = validated.assets;
    } else {
      rawRecipe = c.inlineRecipe!;
      recipe = parseRecipe(rawRecipe);
      assets = new Map();
    }

    const { width, height } = getRecipeDimensions(recipe);

    // 1. Serial cache OFF vs cache ON (and capture eval stats)
    runSerial(recipe, assets, true);
    const noCacheTimes: number[] = [];
    let noCacheEvalCounts: Record<string, number> = {};
    for (let r = 0; r < args.repeats; r++) {
      const t0 = performance.now();
      const res = runSerial(recipe, assets, true);
      noCacheTimes.push(performance.now() - t0);
      noCacheEvalCounts = res.stats.nodeEvalCounts;
    }

    const warmCached = runSerial(recipe, assets, false);
    const cachedTimes: number[] = [];
    let cachedStats = warmCached.stats;
    for (let r = 0; r < args.repeats; r++) {
      const t0 = performance.now();
      const res = runSerial(recipe, assets, false);
      cachedTimes.push(performance.now() - t0);
      cachedStats = res.stats;
    }

    // 2. Encoding & full export (from cached sample frames)
    const sampleFrames = warmCached.frames;
    const pngTimes: number[] = [];
    const gifTimes: number[] = [];
    const exportTimes: number[] = [];
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-bench-"));
    try {
      for (let r = 0; r < args.repeats; r++) {
        let t = performance.now();
        for (const f of sampleFrames) encodePng(f, width, height);
        const sheet = composeSpritesheet(sampleFrames, width, height);
        encodePng(sheet.rgba, sheet.width, sheet.height);
        pngTimes.push(performance.now() - t);

        t = performance.now();
        encodeGif(sampleFrames, width, height, recipe.fps);
        gifTimes.push(performance.now() - t);

        t = performance.now();
        exportArtifacts(recipe, sampleFrames, path.join(tmpRoot, `r${r}`));
        exportTimes.push(performance.now() - t);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 3. Worker sweeps
    const workerRuns: unknown[] = [];
    for (const w of args.workers) {
      if (w === 1) {
        workerRuns.push({
          requestedWorkers: 1,
          actualWorkers: 1,
          renderMs: roundMs(median(cachedTimes)),
        });
        continue;
      }
      await renderFramesWithWorkers(rawRecipe, recipe, assets, w);
      const times: number[] = [];
      let used = 1;
      for (let r = 0; r < args.repeats; r++) {
        const t0 = performance.now();
        const res = await renderFramesWithWorkers(rawRecipe, recipe, assets, w);
        times.push(performance.now() - t0);
        used = res.workersUsed;
      }
      workerRuns.push({
        requestedWorkers: w,
        actualWorkers: used,
        renderMs: roundMs(median(times)),
        runs: times.map(roundMs),
      });
    }

    const mem = process.memoryUsage();
    casesOut.push({
      id: c.id,
      label: c.label,
      dimensions: `${width}x${height}x${recipe.frames}`,
      cacheOffRenderMs: roundMs(median(noCacheTimes)),
      cacheOnRenderMs: roundMs(median(cachedTimes)),
      staticNodeIds: cachedStats.staticNodeIds,
      cacheHits: cachedStats.cacheHits,
      cacheMisses: cachedStats.cacheMisses,
      nodeEvalCountsNoCache: noCacheEvalCounts,
      nodeEvalCountsCached: cachedStats.nodeEvalCounts,
      pngEncodeMs: roundMs(median(pngTimes)),
      gifEncodeMs: roundMs(median(gifTimes)),
      fullExportMs: roundMs(median(exportTimes)),
      workers: workerRuns,
      rssMb: roundMb(mem.rss),
      heapUsedMb: roundMb(mem.heapUsed),
    });
  }

  // 4. Multi-task batch benchmark (serial vs parallel workers)
  const batchResults: unknown[] = [];
  const batchTasks = [
    { id: "cloudscape", recipe: path.resolve("presets/cloudscape.json"), outDir: "cloudscape" },
    { id: "water_ripples", recipe: path.resolve("presets/water_ripples.json"), outDir: "water_ripples" },
    { id: "nebula", recipe: path.resolve("presets/nebula.json"), outDir: "nebula" },
    { id: "aurora", recipe: path.resolve("presets/aurora.json"), outDir: "aurora" },
  ];
  for (const w of args.workers) {
    const tmpBatch = fs.mkdtempSync(path.join(os.tmpdir(), `pixelfx-bb-${w}-`));
    try {
      const t0 = performance.now();
      const rep = await runBatchManifestAsync({ tasks: batchTasks }, tmpBatch, {
        outBaseDir: tmpBatch,
        workers: w,
      });
      batchResults.push({
        requestedWorkers: w,
        actualWorkers: rep.workersUsed,
        totalMs: roundMs(performance.now() - t0),
        ok: rep.ok,
      });
    } finally {
      fs.rmSync(tmpBatch, { recursive: true, force: true });
    }
  }

  const report = {
    label: args.label,
    timestamp: new Date().toISOString(),
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpuInfo[0]?.model ?? "unknown",
      logicalThreads: os.availableParallelism(),
    },
    warmupRuns: 1,
    repeats: args.repeats,
    cases: casesOut,
    batch: batchResults,
  };

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.outFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
    fs.writeFileSync(path.resolve(args.outFile), json, "utf8");
  }
  process.stdout.write(json);
}

await main();
