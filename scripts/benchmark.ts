import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { loadRawRecipeFile, runBatchManifestAsync, validateRecipeValue } from "../src/engine.ts";
import { composeSpritesheet, encodeGif, encodePng, exportArtifacts } from "../src/export.ts";
import {
  acquireSharedGpuSession,
  createTimingAccumulator,
  disposeSharedGpuSession,
  probeWebGpuCapability,
  renderGraphFramesWithGpuSession,
} from "../src/gpu/index.ts";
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
  readonly includeGpu: boolean;
  readonly gpuOnly: boolean;
  readonly outFile?: string;
} {
  let label = "after";
  let repeats = 3;
  let workers: number[] = [1, 2, 4, 8];
  let includeGpu = false;
  let gpuOnly = false;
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
    } else if (a === "--include-gpu") {
      includeGpu = true;
    } else if (a === "--gpu-only") {
      includeGpu = true;
      gpuOnly = true;
    } else if (a === "--out" && argv[i + 1]) {
      outFile = argv[++i]!;
    }
  }
  return {
    label,
    repeats,
    workers: workers.length > 0 ? workers : [1],
    includeGpu,
    gpuOnly,
    ...(outFile ? { outFile } : {}),
  };
}

function makePaletteHex(count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = Math.floor((i * 255) / Math.max(1, count - 1));
    const g = (i * 53 + 11) & 255;
    const b = (255 - r + (i * 17)) & 255;
    out.push(
      `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase(),
    );
  }
  return out;
}

const GPU_CASES: readonly BenchCase[] = [
  { id: "lava_cycle", label: "64x64x12 paletteCycle", recipePath: "examples/lava_cycle.json" },
  { id: "sword_palette_map", label: "48x48x1 paletteMap", recipePath: "examples/sword_palette_map.json" },
  { id: "comet", label: "64x64x14 outline", recipePath: "examples/comet.json" },
  { id: "orb", label: "64x64x12 outline", recipePath: "examples/orb.json" },
  { id: "fire", label: "64x64x12 outline", recipePath: "presets/fire.json" },
  { id: "explosion", label: "64x64x14 outline", recipePath: "presets/explosion.json" },
  { id: "portal", label: "64x64x12 outline", recipePath: "presets/portal.json" },
  { id: "smoke", label: "64x64x14 outline", recipePath: "presets/smoke.json" },
  {
    id: "gpu_stress_256c",
    label: "256x256x12 256-color redmean+cycle+outline(r=6,8-way)",
    inlineRecipe: {
      effect: "graph",
      width: 256,
      height: 256,
      frames: 12,
      fps: 12,
      seed: 540,
      palette: makePaletteHex(256),
      nodes: [
        {
          id: "noise",
          type: "fractalNoise",
          inputs: {},
          params: { scale: 24, octaves: 3, persistence: 0.5, flowX: 1, loop: true, period: 12 },
        },
        {
          id: "map",
          type: "paletteMap",
          inputs: { image: "noise" },
          params: { metric: "redmean" },
        },
        {
          id: "cycle",
          type: "paletteCycle",
          inputs: { image: "map" },
          params: { direction: "forward", cycles: 1, offset: 0, rangeStart: 0, rangeEnd: -1, exactMatch: false },
        },
        {
          id: "ring",
          type: "ring",
          inputs: {},
          params: { radius: 0.34, width: 0.08, cx: 0.5, cy: 0.5 },
        },
        {
          id: "outline",
          type: "outline",
          inputs: { image: "ring" },
          params: { width: 6, mode: "eight", brightness: 0.25, alpha: 1 },
        },
        {
          id: "mix",
          type: "blend",
          inputs: { base: "cycle", layer: "outline" },
          params: { mode: "normal", opacity: 0.9 },
        },
      ],
      output: "mix",
    },
  },
];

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
  const batchResults: unknown[] = [];

  if (!args.gpuOnly) {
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
  }

  // 5. Optional WebGPU vs CPU benchmark (init, cold compile, warm end-to-end, transfer+readback)
  let gpuSection: unknown = undefined;
  if (args.includeGpu) {
    const cap = await probeWebGpuCapability();
    if (!cap.available) {
      gpuSection = {
        available: false,
        hardwareAccelerated: false,
        adapterKind: cap.adapterKind,
        reason: cap.reason,
        cases: [],
      };
    } else {
      const acquired = await acquireSharedGpuSession();
      const session = acquired.session;
      const gpuCasesOut: unknown[] = [];
      try {
        for (const c of GPU_CASES) {
          let recipe: Recipe;
          let assets: ReadonlyMap<string, DecodedAsset>;
          if (c.recipePath) {
            const loaded = loadRawRecipeFile(c.recipePath, process.cwd());
            const validated = validateRecipeValue(loaded.raw, c.recipePath, loaded.recipeDir);
            recipe = validated.recipe;
            assets = validated.assets;
          } else {
            recipe = parseRecipe(c.inlineRecipe!);
            assets = new Map();
          }
          if (recipe.effect !== "graph") continue;
          const { width, height } = getRecipeDimensions(recipe);

          // CPU warmup + repeats
          runSerial(recipe, assets, false);
          const cpuTimes: number[] = [];
          for (let r = 0; r < args.repeats; r++) {
            const t0 = performance.now();
            runSerial(recipe, assets, false);
            cpuTimes.push(performance.now() - t0);
          }
          const cpuMed = median(cpuTimes);

          // GPU cold run (includes first shader compile for each node type)
          const coldTimer = createTimingAccumulator();
          const tCold = performance.now();
          const coldRes = await renderGraphFramesWithGpuSession(recipe, assets, session, {
            timer: coldTimer,
          });
          const gpuColdMs = performance.now() - tCold;

          // GPU warm repeats (pipelines + buffers reused)
          const warmTimes: number[] = [];
          const warmDispatchTimes: number[] = [];
          let lastTimer = coldTimer;
          for (let r = 0; r < args.repeats; r++) {
            const tAcc = createTimingAccumulator();
            const t0 = performance.now();
            await renderGraphFramesWithGpuSession(recipe, assets, session, { timer: tAcc });
            warmTimes.push(performance.now() - t0);
            warmDispatchTimes.push(tAcc.dispatchAndReadbackMs);
            lastTimer = tAcc;
          }
          const gpuWarmMed = median(warmTimes);
          const gpuTransferMed = median(warmDispatchTimes);

          gpuCasesOut.push({
            id: c.id,
            label: c.label,
            dimensions: `${width}x${height}x${recipe.frames}`,
            gpuNodes: coldRes.gpuNodes,
            cpuNodes: coldRes.cpuNodes,
            dispatchCount: lastTimer.dispatchCount,
            uploadBytes: lastTimer.uploadBytes,
            readbackBytes: lastTimer.readbackBytes,
            cpuWarmMs: roundMs(cpuMed),
            gpuColdMs: roundMs(gpuColdMs),
            gpuColdCompileMs: roundMs(coldTimer.coldCompileMs),
            gpuWarmEndToEndMs: roundMs(gpuWarmMed),
            gpuDispatchAndReadbackMs: roundMs(gpuTransferMed),
            speedup: gpuWarmMed > 0 ? Number((cpuMed / gpuWarmMed).toFixed(2)) : null,
          });
        }
      } finally {
        disposeSharedGpuSession();
      }
      gpuSection = {
        available: true,
        hardwareAccelerated: session.hardwareAccelerated,
        adapterKind: session.adapterKind,
        provider: session.provider,
        adapter: session.adapter,
        deviceInitMs: roundMs(acquired.initMs),
        cases: gpuCasesOut,
      };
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
    ...(gpuSection !== undefined ? { gpu: gpuSection } : {}),
  };

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.outFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
    fs.writeFileSync(path.resolve(args.outFile), json, "utf8");
  }
  process.stdout.write(json);
}

await main();
