import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { loadRawRecipeFile, validateRecipeValue } from "../src/engine.ts";
import { composeSpritesheet, encodeGif, encodePng, exportArtifacts } from "../src/export.ts";
import {
  acquireSharedGpuSession,
  disposeSharedGpuSession,
  probeWebGpuCapability,
  renderFramesWithBackend,
} from "../src/gpu/index.ts";
import { getNodeSpec } from "../src/nodes/index.ts";
import type { DecodedAsset, NodeEvalContext, PaletteRgb, StaticParamValue } from "../src/nodes/index.ts";
import { parseRecipe, RECIPE_LIMITS } from "../src/recipe.ts";
import type { Recipe } from "../src/recipe.ts";
import { createRendererWithStats } from "../src/render.ts";
import { renderFramesWithWorkers } from "../src/worker-pool.ts";

interface ScaleCase {
  readonly id: string;
  readonly kind: "light" | "dynamic" | "png" | "palette" | "glow";
  readonly width: number;
  readonly height: number;
  readonly frames: number;
  readonly fps: number;
  readonly testGpu?: boolean;
  readonly testWorkers?: number;
  readonly exploratoryOverBudget?: boolean;
}

const CASES: readonly ScaleCase[] = [
  // 4M pixel budget (4,194,304) — formal recipes
  { id: "light_512x512x16", kind: "light", width: 512, height: 512, frames: 16, fps: 12, testGpu: true },
  { id: "light_1024x1024x4", kind: "light", width: 1024, height: 1024, frames: 4, fps: 12, testGpu: true },
  { id: "light_256x256x64", kind: "light", width: 256, height: 256, frames: 64, fps: 12, testGpu: true },
  { id: "light_128x128x256", kind: "light", width: 128, height: 128, frames: 256, fps: 24, testGpu: true },
  { id: "light_1024x256x16", kind: "light", width: 1024, height: 256, frames: 16, fps: 12 },
  { id: "light_256x1024x16", kind: "light", width: 256, height: 1024, frames: 16, fps: 12 },
  { id: "dyn_512x512x16", kind: "dynamic", width: 512, height: 512, frames: 16, fps: 12 },
  { id: "dyn_1024x1024x4", kind: "dynamic", width: 1024, height: 1024, frames: 4, fps: 12 },
  { id: "png_512x512x16", kind: "png", width: 512, height: 512, frames: 16, fps: 12, testGpu: true },
  { id: "pal_512x512x16", kind: "palette", width: 512, height: 512, frames: 16, fps: 12, testGpu: true },
  { id: "pal_1024x1024x4", kind: "palette", width: 1024, height: 1024, frames: 4, fps: 12, testGpu: true },
  { id: "glow_512x512x16", kind: "glow", width: 512, height: 512, frames: 16, fps: 12 },
  // 8M pixel budget (8,388,608) — formal limit recipes (includes worker_threads benchmarks)
  { id: "light_512x512x32", kind: "light", width: 512, height: 512, frames: 32, fps: 12, testGpu: true, testWorkers: 4 },
  { id: "dyn_512x512x32", kind: "dynamic", width: 512, height: 512, frames: 32, fps: 12, testWorkers: 4 },
  { id: "pal_1024x1024x8", kind: "palette", width: 1024, height: 1024, frames: 8, fps: 12, testGpu: true, testWorkers: 4 },
  // 16M pixel budget (16,777,216) — exploratory over-budget CPU measurements using schema-defaulted params
  { id: "dyn_512x512x64", kind: "dynamic", width: 512, height: 512, frames: 64, fps: 12, exploratoryOverBudget: true },
  { id: "light_1024x1024x16", kind: "light", width: 1024, height: 1024, frames: 16, fps: 12, exploratoryOverBudget: true },
  { id: "pal_1024x1024x16", kind: "palette", width: 1024, height: 1024, frames: 16, fps: 12, exploratoryOverBudget: true },
];

function makePaletteHex(n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor((i * 255) / Math.max(1, n - 1));
    const g = (i * 53 + 11) & 255;
    const b = (255 - r + i * 17) & 255;
    out.push(
      `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase(),
    );
  }
  return out;
}

function makePaletteRgb(hexList: readonly string[]): PaletteRgb {
  return hexList.map((h) => [
    Number.parseInt(h.slice(1, 3), 16),
    Number.parseInt(h.slice(3, 5), 16),
    Number.parseInt(h.slice(5, 7), 16),
  ] as const);
}

function fillSchemaDefaults(
  nodeType: string,
  overrides: Readonly<Record<string, StaticParamValue>>,
): Record<string, StaticParamValue> {
  const spec = getNodeSpec(nodeType);
  if (!spec) throw new Error(`Unknown node type "${nodeType}"`);
  const out: Record<string, StaticParamValue> = {};
  for (const param of spec.params) {
    out[param.name] = param.default;
  }
  for (const [k, v] of Object.entries(overrides)) {
    out[k] = v;
  }
  return out;
}

function roundMs(ms: number): number {
  return Number(ms.toFixed(2));
}

function roundMb(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function captureMem() {
  const m = process.memoryUsage();
  return {
    rssMb: roundMb(m.rss),
    heapUsedMb: roundMb(m.heapUsed),
    externalMb: roundMb(m.external),
  };
}

function countDiffBytes(a: readonly Uint8Array[], b: readonly Uint8Array[]): number {
  if (a.length !== b.length) return -1;
  let diff = 0;
  for (let f = 0; f < a.length; f++) {
    const fa = a[f]!;
    const fb = b[f]!;
    if (fa.byteLength !== fb.byteLength) return -1;
    for (let i = 0; i < fa.byteLength; i++) {
      if (fa[i] !== fb[i]) diff++;
    }
  }
  return diff;
}

function analyzeNonDegeneration(
  frames: readonly Uint8Array[],
  width: number,
  height: number,
  kind: ScaleCase["kind"],
  id: string,
): {
  readonly distinctColorsFrame0: number;
  readonly changedPixels01: number;
  readonly opaquePixelsFrame0: number;
} {
  const f0 = frames[0]!;
  const colors = new Set<number>();
  let opaque0 = 0;
  const totalPixels = width * height;
  for (let p = 0; p < totalPixels; p++) {
    const o = p * 4;
    const a = f0[o + 3]!;
    if (a > 0) opaque0++;
    if (colors.size < 4096) {
      const packed = ((f0[o]! << 24) | (f0[o + 1]! << 16) | (f0[o + 2]! << 8) | a) >>> 0;
      colors.add(packed);
    }
  }

  let changed01 = 0;
  if (frames.length >= 2) {
    const f1 = frames[1]!;
    for (let p = 0; p < totalPixels; p++) {
      const o = p * 4;
      if (
        f0[o] !== f1[o] ||
        f0[o + 1] !== f1[o + 1] ||
        f0[o + 2] !== f1[o + 2] ||
        f0[o + 3] !== f1[o + 3]
      ) {
        changed01++;
      }
    }
  }

  const minDistinct = kind === "dynamic" || kind === "palette" ? 4 : 2;
  if (opaque0 === 0) {
    throw new Error(`${id}: degenerate empty frame 0 (0 opaque pixels)`);
  }
  if (colors.size < minDistinct) {
    throw new Error(
      `${id}: degenerate frame 0 (${colors.size} distinct RGBA colors < ${minDistinct})`,
    );
  }
  if (frames.length >= 2 && changed01 === 0) {
    throw new Error(`${id}: degenerate static sequence (0 pixels changed between frame 0 and 1)`);
  }

  return {
    distinctColorsFrame0: colors.size,
    changedPixels01: changed01,
    opaquePixelsFrame0: opaque0,
  };
}

function buildFormalRecipe(c: ScaleCase): Record<string, unknown> {
  const { width, height, frames, fps } = c;
  const pal16 = makePaletteHex(16);
  const pal256 = makePaletteHex(256);

  if (c.kind === "light") {
    return {
      effect: "graph",
      width,
      height,
      frames,
      fps,
      seed: 550,
      palette: pal16,
      nodes: [
        {
          id: "circ",
          type: "circle",
          inputs: {},
          params: {
            cx: 0.5,
            cy: 0.5,
            radius: {
              loop: true,
              keyframes: [
                { frame: 0, value: 0.25, easing: "easeInOut" },
                { frame: Math.max(1, Math.floor(frames / 2)), value: 0.35, easing: "easeInOut" },
              ],
            },
            softness: 0.2,
            brightness: 1,
          },
        },
        {
          id: "out",
          type: "outline",
          inputs: { image: "circ" },
          params: { width: 2, brightness: 0.25, alpha: 1, threshold: 0.1, mode: "eight" },
        },
      ],
      output: "out",
    };
  }

  if (c.kind === "dynamic") {
    const period = Math.min(frames, 16);
    return {
      effect: "graph",
      width,
      height,
      frames,
      fps,
      seed: 550,
      palette: pal16,
      nodes: [
        {
          id: "cell",
          type: "cellular",
          inputs: {},
          params: { scale: 28, metric: "edge", jitter: 0.85, loop: true, period, invert: true },
        },
        {
          id: "fn",
          type: "fractalNoise",
          inputs: {},
          params: { scale: 32, octaves: 3, persistence: 0.5, flowX: 1, loop: true, period },
        },
        {
          id: "mix",
          type: "blend",
          inputs: { base: "fn", layer: "cell" },
          params: { mode: "screen", opacity: 0.7 },
        },
        {
          id: "col",
          type: "colorize",
          inputs: { image: "mix" },
          params: { mode: "stepped", gamma: 1, alphaThreshold: 0 },
        },
      ],
      output: "col",
    };
  }

  if (c.kind === "png") {
    return {
      effect: "graph",
      width,
      height,
      frames,
      fps,
      seed: 550,
      palette: pal16,
      nodes: [
        {
          id: "src",
          type: "png",
          inputs: {},
          params: { path: "examples/assets/crystal_sword.png", fit: "contain" },
        },
        {
          id: "out",
          type: "outline",
          inputs: { image: "src" },
          params: {
            width: 2,
            brightness: 0.25,
            alpha: {
              loop: true,
              keyframes: [
                { frame: 0, value: 0.4, easing: "easeInOut" },
                { frame: Math.max(1, Math.floor(frames / 2)), value: 1.0, easing: "easeInOut" },
              ],
            },
            threshold: 0.1,
            mode: "eight",
          },
        },
      ],
      output: "out",
    };
  }

  if (c.kind === "palette") {
    return {
      effect: "graph",
      width,
      height,
      frames,
      fps,
      seed: 550,
      palette: pal256,
      nodes: [
        {
          id: "fn",
          type: "fractalNoise",
          inputs: {},
          params: { scale: 32, octaves: 2, persistence: 0.5, flowX: 0, flowY: 0, loop: false },
        },
        {
          id: "pm",
          type: "paletteMap",
          inputs: { image: "fn" },
          params: { metric: "redmean" },
        },
        {
          id: "pc",
          type: "paletteCycle",
          inputs: { image: "pm" },
          params: { direction: "forward", cycles: 1, offset: 0, rangeStart: 0, rangeEnd: -1, exactMatch: true },
        },
      ],
      output: "pc",
    };
  }

  // glow
  return {
    effect: "graph",
    width,
    height,
    frames,
    fps,
    seed: 550,
    palette: pal16,
    nodes: [
      {
        id: "circ",
        type: "circle",
        inputs: {},
        params: {
          cx: 0.5,
          cy: 0.5,
          radius: {
            loop: true,
            keyframes: [
              { frame: 0, value: 0.25, easing: "easeInOut" },
              { frame: Math.max(1, Math.floor(frames / 2)), value: 0.33, easing: "easeInOut" },
            ],
          },
          softness: 0.2,
          brightness: 1,
        },
      },
      {
        id: "glow",
        type: "glow",
        inputs: { image: "circ" },
        params: { radius: 4, intensity: 1.0 },
      },
    ],
    output: "glow",
  };
}

function renderExploratoryOverBudgetCpu(c: ScaleCase): {
  readonly frames: Uint8Array[];
  readonly cpuRenderMs: number;
} {
  const { width, height, frames } = c;
  const pal16 = makePaletteRgb(makePaletteHex(16));
  const pal256 = makePaletteRgb(makePaletteHex(256));
  const period = Math.min(frames, 16);

  const mkCtx = (nodeId: string, f: number, palette: PaletteRgb): NodeEvalContext => ({
    size: Math.min(width, height),
    width,
    height,
    seed: 550,
    nodeId,
    palette,
    frameIndex: f,
    frameCount: frames,
  });

  const circleSpec = getNodeSpec("circle")!;
  const outlineSpec = getNodeSpec("outline")!;
  const cellSpec = getNodeSpec("cellular")!;
  const fnSpec = getNodeSpec("fractalNoise")!;
  const blendSpec = getNodeSpec("blend")!;
  const colorSpec = getNodeSpec("colorize")!;
  const mapSpec = getNodeSpec("paletteMap")!;
  const cycleSpec = getNodeSpec("paletteCycle")!;

  const t0 = performance.now();
  const out: Uint8Array[] = [];
  let staticField: Uint8Array | null = null;

  for (let f = 0; f < frames; f++) {
    if (c.kind === "light") {
      const r = 0.25 + 0.1 * Math.sin((f / frames) * Math.PI * 2);
      const circ = circleSpec.run({}, fillSchemaDefaults("circle", { radius: r, softness: 0.2, brightness: 1 }), mkCtx("circ", f, pal16));
      out.push(outlineSpec.run({ image: circ }, fillSchemaDefaults("outline", { width: 2, brightness: 0.25, alpha: 1, threshold: 0.1, mode: "eight" }), mkCtx("out", f, pal16)));
    } else if (c.kind === "dynamic") {
      const cell = cellSpec.run({}, fillSchemaDefaults("cellular", { scale: 28, metric: "edge", jitter: 0.85, loop: true, period, invert: true }), mkCtx("cell", f, pal16));
      const fn = fnSpec.run({}, fillSchemaDefaults("fractalNoise", { scale: 32, octaves: 3, persistence: 0.5, flowX: 1, loop: true, period }), mkCtx("fn", f, pal16));
      const mix = blendSpec.run({ base: fn, layer: cell }, fillSchemaDefaults("blend", { mode: "screen", opacity: 0.7 }), mkCtx("mix", f, pal16));
      out.push(colorSpec.run({ image: mix }, fillSchemaDefaults("colorize", { mode: "stepped", gamma: 1, alphaThreshold: 0 }), mkCtx("col", f, pal16)));
    } else if (c.kind === "palette") {
      if (!staticField) {
        const fn = fnSpec.run({}, fillSchemaDefaults("fractalNoise", { scale: 32, octaves: 2, persistence: 0.5, flowX: 0, flowY: 0, loop: false }), mkCtx("fn", 0, pal256));
        staticField = mapSpec.run({ image: fn }, fillSchemaDefaults("paletteMap", { metric: "redmean" }), mkCtx("pm", 0, pal256));
      }
      out.push(cycleSpec.run({ image: staticField }, fillSchemaDefaults("paletteCycle", { direction: "forward", cycles: 1, offset: 0, rangeStart: 0, rangeEnd: -1, exactMatch: true }), mkCtx("pc", f, pal256)));
    }
  }
  return { frames: out, cpuRenderMs: performance.now() - t0 };
}

function renderFormalSerial(recipe: Recipe, assets: ReadonlyMap<string, DecodedAsset>) {
  const { render, stats } = createRendererWithStats(recipe, assets, { disableCache: false });
  const frames: Uint8Array[] = [];
  for (let i = 0; i < recipe.frames; i++) {
    frames.push(render(i));
  }
  return { frames, stats };
}

async function runSingleCase(c: ScaleCase): Promise<Record<string, unknown>> {
  const { width, height, frames } = c;
  const totalPixels = width * height * frames;

  let cpuFrames: Uint8Array[];
  let cpuRenderMs: number;
  let staticNodeIds: readonly string[] = [];
  let gpuResult: Record<string, unknown> | null = null;
  let workerResult: Record<string, unknown> | null = null;
  let recipeForExport: Recipe | null = null;

  if (!c.exploratoryOverBudget) {
    const rawRecipe = buildFormalRecipe(c);
    const validated = validateRecipeValue(rawRecipe, `bench:${c.id}`, process.cwd());
    const recipe = validated.recipe;
    const assets = validated.assets;
    recipeForExport = recipe;

    // 1. CPU warmup + timed full-recipe render
    renderFormalSerial(recipe, assets);
    const tCpu = performance.now();
    const cpuRes = renderFormalSerial(recipe, assets);
    cpuRenderMs = performance.now() - tCpu;
    cpuFrames = cpuRes.frames;
    staticNodeIds = cpuRes.stats.staticNodeIds;

    // 2. Same-recipe apples-to-apples real WebGPU full-recipe comparison
    if (c.testGpu) {
      const cap = await probeWebGpuCapability();
      if (cap.available) {
        const acquired = await acquireSharedGpuSession();
        try {
          // Cold run (includes first shader compile)
          const tCold = performance.now();
          const coldRes = await renderFramesWithBackend(recipe, assets, {
            backend: "webgpu",
            session: acquired.session,
          });
          const gpuColdMs = performance.now() - tCold;

          // Warm run (same session, cached pipelines & pooled buffers)
          const tWarm = performance.now();
          const warmRes = await renderFramesWithBackend(recipe, assets, {
            backend: "webgpu",
            session: acquired.session,
          });
          const gpuWarmMs = performance.now() - tWarm;

          const diffBytes = countDiffBytes(cpuFrames, warmRes.frames);
          if (diffBytes !== 0) {
            throw new Error(
              `${c.id}: CPU vs WebGPU byte mismatch (diffBytes=${diffBytes}) — refusing to report speedup`,
            );
          }

          gpuResult = {
            scope: "full-recipe",
            adapter: warmRes.backendInfo.adapter?.device ?? "unknown",
            adapterKind: warmRes.backendInfo.adapterKind,
            hardwareAccelerated: warmRes.backendInfo.hardwareAccelerated,
            gpuNodes: warmRes.backendInfo.gpuNodes,
            cpuNodes: warmRes.backendInfo.cpuNodes,
            deviceInitMs: roundMs(acquired.initMs),
            coldCompileMs: roundMs(coldRes.backendInfo.timing?.coldCompileMs ?? 0),
            gpuColdMs: roundMs(gpuColdMs),
            gpuWarmMs: roundMs(gpuWarmMs),
            dispatchAndReadbackMs: roundMs(warmRes.backendInfo.timing?.dispatchAndReadbackMs ?? 0),
            dispatchCount: warmRes.backendInfo.timing?.dispatchCount ?? 0,
            diffBytes,
            speedup: gpuWarmMs > 0 ? Number((cpuRenderMs / gpuWarmMs).toFixed(2)) : null,
          };
        } finally {
          disposeSharedGpuSession();
        }
      }
    }

    // 3. Optional real worker_threads benchmark (same recipe)
    if (c.testWorkers && c.testWorkers > 1) {
      await renderFramesWithWorkers(rawRecipe, recipe, assets, c.testWorkers);
      const tW = performance.now();
      const wRes = await renderFramesWithWorkers(rawRecipe, recipe, assets, c.testWorkers);
      const workerWarmMs = performance.now() - tW;
      const wDiff = countDiffBytes(cpuFrames, wRes.frames);
      if (wDiff !== 0) {
        throw new Error(`${c.id}: CPU vs worker_threads byte mismatch (diffBytes=${wDiff})`);
      }
      workerResult = {
        requestedWorkers: c.testWorkers,
        workersUsed: wRes.workersUsed,
        workerWarmMs: roundMs(workerWarmMs),
        diffBytes: wDiff,
        speedup: workerWarmMs > 0 ? Number((cpuRenderMs / workerWarmMs).toFixed(2)) : null,
      };
    }
  } else {
    const exp = renderExploratoryOverBudgetCpu(c);
    cpuFrames = exp.frames;
    cpuRenderMs = exp.cpuRenderMs;
  }

  // Mandatory non-degeneration & motion check
  const contentCheck = analyzeNonDegeneration(cpuFrames, width, height, c.kind, c.id);
  const postRenderMem = captureMem();

  // Formal PNG/spritesheet/GIF encode timing (using official composeSpritesheet!)
  const tPng = performance.now();
  let pngTotalBytes = 0;
  for (const f of cpuFrames) {
    pngTotalBytes += encodePng(f, width, height).byteLength;
  }
  const pngFramesMs = performance.now() - tPng;

  const tSheet = performance.now();
  const sheet = composeSpritesheet(cpuFrames, width, height);
  encodePng(sheet.rgba, sheet.width, sheet.height);
  const sheetMs = performance.now() - tSheet;

  const tGif = performance.now();
  const gifBuf = encodeGif(cpuFrames, width, height, c.fps);
  const gifMs = performance.now() - tGif;

  const encodeOnlyMs = pngFramesMs + sheetMs + gifMs;

  // Actual disk full export timing for formal recipes
  let fullExportMs: number | null = null;
  if (recipeForExport) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p55-exp-"));
    try {
      const tExp = performance.now();
      exportArtifacts(recipeForExport, cpuFrames, tmpDir);
      fullExportMs = performance.now() - tExp;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const postExportMem = captureMem();
  const peakRssMb = roundMb(process.resourceUsage().maxRSS * 1024);

  return {
    id: c.id,
    kind: c.kind,
    width,
    height,
    frames,
    totalPixels,
    rawRgbaMb: roundMb(totalPixels * 4),
    exploratoryOverBudget: Boolean(c.exploratoryOverBudget),
    contentCheck,
    staticNodeIds,
    cpuRenderMs: roundMs(cpuRenderMs),
    gpu: gpuResult,
    workers: workerResult,
    spritesheet: {
      layout: sheet.layout,
      width: sheet.width,
      height: sheet.height,
      columns: sheet.columns,
      rows: sheet.rows,
    },
    pngFramesMs: roundMs(pngFramesMs),
    pngTotalMb: roundMb(pngTotalBytes),
    sheetMs: roundMs(sheetMs),
    gifMs: roundMs(gifMs),
    gifMb: roundMb(gifBuf.byteLength),
    encodeOnlyMs: roundMs(encodeOnlyMs),
    fullExportMs: fullExportMs !== null ? roundMs(fullExportMs) : null,
    cpuPlusEncodeMs: roundMs(cpuRenderMs + encodeOnlyMs),
    postRenderMem,
    postExportMem,
    peakRssMb,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--single" && argv[1]) {
    const c = CASES.find((x) => x.id === argv[1]);
    if (!c) throw new Error(`Unknown case ${argv[1]}`);
    const result = await runSingleCase(c);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const outIdx = argv.indexOf("--out");
  const outFile = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  const results: Array<Record<string, unknown>> = [];
  let failed = 0;

  for (const c of CASES) {
    const res = spawnSync(
      process.execPath,
      [process.argv[1]!, "--single", c.id],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    if (res.status !== 0) {
      failed++;
      const errText = (res.stderr || `exit ${res.status}`).trim();
      results.push({ id: c.id, error: errText });
      process.stderr.write(`FAILED ${c.id}: ${errText}\n`);
    } else {
      const parsed = JSON.parse(res.stdout.trim()) as {
        cpuRenderMs: number;
        gpu: { gpuWarmMs: number; speedup: number | null } | null;
        workers: { workerWarmMs: number; speedup: number | null; workersUsed: number } | null;
        spritesheet: { layout: string; width: number; height: number };
        encodeOnlyMs: number;
        fullExportMs: number | null;
        peakRssMb: number;
        contentCheck: { distinctColorsFrame0: number; changedPixels01: number };
      };
      results.push(parsed as unknown as Record<string, unknown>);
      const gpuStr = parsed.gpu ? `${parsed.gpu.gpuWarmMs}ms (${parsed.gpu.speedup}x)` : "-";
      const wStr = parsed.workers ? `${parsed.workers.workerWarmMs}ms (${parsed.workers.speedup}x,w${parsed.workers.workersUsed})` : "-";
      process.stderr.write(
        `${c.id.padEnd(20)} cpu=${String(parsed.cpuRenderMs).padStart(7)}ms gpu=${gpuStr.padStart(16)} w=${wStr.padStart(20)} sheet=${parsed.spritesheet.layout}:${parsed.spritesheet.width}x${parsed.spritesheet.height} enc=${String(parsed.encodeOnlyMs).padStart(7)}ms exp=${String(parsed.fullExportMs ?? "-").padStart(7)}ms peakRSS=${String(parsed.peakRssMb).padStart(6)}MB cols=${parsed.contentCheck.distinctColorsFrame0} chg01=${parsed.contentCheck.changedPixels01}\n`,
      );
    }
  }

  const report = {
    timestamp: new Date().toISOString(),
    limits: RECIPE_LIMITS,
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      logicalThreads: os.availableParallelism(),
      totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    },
    cases: results,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(path.resolve(outFile), json, "utf8");
  }
  process.stdout.write(json);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

await main();
