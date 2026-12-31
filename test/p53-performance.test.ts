import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadRawRecipeFile,
  runBatchManifest,
  runBatchManifestAsync,
  validateRecipeValue,
} from "../src/engine.ts";
import { getNodeSpec } from "../src/nodes/index.ts";
import { hashString } from "../src/nodes/types.ts";
import { getCompiledGraph, parseRecipe } from "../src/recipe.ts";
import {
  createRenderer,
  createRendererWithStats,
  getStaticNodeIds,
  renderFrames,
} from "../src/render.ts";
import {
  MAX_WORKERS,
  partitionFrameIndices,
  renderFramesWithWorkers,
  runChunkInWorker,
  validateWorkersOption,
} from "../src/worker-pool.ts";

const CLI_PATH = path.resolve("src/cli.ts");

test("static subgraph cache reuses lava_cycle & PNG static nodes while never caching time-dependent nodes", () => {
  // 1. lava_cycle: lava_field (fractalNoise, flow=0) and lava_color (colorize) MUST be cached (eval 1x for 12 frames)
  const lavaLoaded = loadRawRecipeFile("examples/lava_cycle.json", process.cwd());
  const lavaVal = validateRecipeValue(lavaLoaded.raw, "lava_cycle", lavaLoaded.recipeDir);
  const lavaRes = createRendererWithStats(lavaVal.recipe, lavaVal.assets);
  const lavaCachedFrames: Uint8Array[] = [];
  for (let i = 0; i < lavaVal.recipe.frames; i++) {
    lavaCachedFrames.push(lavaRes.render(i));
  }
  assert.deepEqual(lavaRes.stats.staticNodeIds, ["lava_color", "lava_field"]);
  assert.equal(lavaRes.stats.nodeEvalCounts.lava_field, 1);
  assert.equal(lavaRes.stats.nodeEvalCounts.lava_color, 1);
  assert.equal(lavaRes.stats.nodeEvalCounts.lava_flow, 12);
  assert.equal(lavaRes.stats.cacheHits, 22);
  assert.equal(lavaRes.stats.cacheMisses, 2);

  // Byte-for-byte parity with cache disabled
  const lavaNoCache = createRendererWithStats(lavaVal.recipe, lavaVal.assets, { disableCache: true });
  for (let i = 0; i < lavaVal.recipe.frames; i++) {
    assert.equal(Buffer.from(lavaCachedFrames[i]!).equals(Buffer.from(lavaNoCache.render(i))), true);
  }
  assert.equal(lavaNoCache.stats.nodeEvalCounts.lava_field, 12);

  // 2. sword_glow: PNG node (`sword`) stays static (1x eval), while particles/glow dynamic nodes stay uncached
  const swordLoaded = loadRawRecipeFile("examples/sword_glow.json", process.cwd());
  const swordVal = validateRecipeValue(swordLoaded.raw, "sword_glow", swordLoaded.recipeDir);
  const swordRes = createRendererWithStats(swordVal.recipe, swordVal.assets);
  for (let i = 0; i < swordVal.recipe.frames; i++) {
    swordRes.render(i);
  }
  assert.ok(swordRes.stats.staticNodeIds.includes("sword"));
  assert.equal(swordRes.stats.nodeEvalCounts.sword, 1);

  // 3. Explicit dynamic guard: cellular with loop=true & flow=0, fractalNoise with flow!=0,
  // particles, ripples, sparkle, paletteCycle, and animated keyframes MUST NOT be cached.
  const dynCheck = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 4,
    fps: 12,
    seed: 1,
    palette: ["#000000", "#FFFFFF"],
    nodes: [
      { id: "cell_loop", type: "cellular", inputs: {}, params: { loop: true, flowX: 0, flowY: 0 } },
      { id: "cell_static", type: "cellular", inputs: {}, params: { loop: false, flowX: 0, flowY: 0 } },
      { id: "fn_flow", type: "fractalNoise", inputs: {}, params: { flowX: 1, flowY: 0, loop: true } },
      { id: "fn_static", type: "fractalNoise", inputs: {}, params: { flowX: 0, flowY: 0, loop: true } },
      { id: "parts", type: "particles", inputs: {}, params: { count: 4 } },
      { id: "rip", type: "ripples", inputs: {}, params: { count: 2 } },
      { id: "spk", type: "sparkle", inputs: {}, params: { count: 2 } },
      { id: "cyc", type: "paletteCycle", inputs: { image: "fn_static" }, params: {} },
      {
        id: "anim_circle",
        type: "circle",
        inputs: {},
        params: {
          radius: {
            keyframes: [
              { frame: 0, value: 0.2 },
              { frame: 3, value: 0.4 },
            ],
          },
        },
      },
      { id: "m1", type: "blend", inputs: { base: "cell_loop", layer: "cell_static" }, params: {} },
      { id: "m2", type: "blend", inputs: { base: "m1", layer: "fn_flow" }, params: {} },
      { id: "m3", type: "blend", inputs: { base: "m2", layer: "parts" }, params: {} },
      { id: "m4", type: "blend", inputs: { base: "m3", layer: "rip" }, params: {} },
      { id: "m5", type: "blend", inputs: { base: "m4", layer: "spk" }, params: {} },
      { id: "m6", type: "blend", inputs: { base: "m5", layer: "cyc" }, params: {} },
      { id: "out", type: "blend", inputs: { base: "m6", layer: "anim_circle" }, params: {} },
    ],
    output: "out",
  });
  assert.equal(dynCheck.effect, "graph");
  const staticIds = getStaticNodeIds(getCompiledGraph(dynCheck));
  assert.equal(staticIds.has("cell_static"), true);
  assert.equal(staticIds.has("fn_static"), true);
  for (const dynId of ["cell_loop", "fn_flow", "parts", "rip", "spk", "cyc", "anim_circle", "m1", "out"]) {
    assert.equal(staticIds.has(dynId), false, `${dynId} must NOT be classified as static`);
  }

  // 4. Caller mutating returned buffer does NOT corrupt cache; out-of-order repeated calls stay identical
  const f0 = lavaRes.render(0);
  const f0Copy = new Uint8Array(f0);
  f0.fill(0xaa);
  const f0Again = lavaRes.render(0);
  assert.equal(Buffer.from(f0Again).equals(Buffer.from(f0Copy)), true);

  // 5. Cache size bound: maxCacheBytes=0 skips storing entries without breaking rendering
  const bounded = createRendererWithStats(lavaVal.recipe, lavaVal.assets, { maxCacheBytes: 0 });
  assert.equal(Buffer.from(bounded.render(0)).equals(Buffer.from(f0Copy)), true);
  assert.equal(bounded.stats.cachedEntries, 0);
  assert.equal(bounded.stats.cachedBytes, 0);

  // 6. Renderer cache isolation: different seeds / instances never share cached buffers
  const altRecipe = parseRecipe({ ...lavaLoaded.raw, seed: 999 });
  const altBuf = createRenderer(altRecipe)(0);
  assert.equal(Buffer.from(altBuf).equals(Buffer.from(f0Copy)), false);
});

test("worker_threads parallel rendering matches serial RGBA byte-for-byte across heavy, PNG, and legacy recipes", async () => {
  assert.equal(validateWorkersOption(undefined), 1);
  assert.equal(validateWorkersOption(1), 1);
  assert.equal(validateWorkersOption(MAX_WORKERS), MAX_WORKERS);
  for (const bad of [0, -1, 1.5, Number.NaN, MAX_WORKERS + 1]) {
    assert.throws(() => validateWorkersOption(bad), RangeError);
  }
  assert.deepEqual(partitionFrameIndices(10, 3), [[0, 1, 2, 3], [4, 5, 6], [7, 8, 9]]);

  const recipes = [
    "presets/cloudscape.json",
    "presets/nebula.json",
    "presets/water_ripples.json",
    "examples/sword_glow.json",
    "examples/lava_cycle.json",
    "examples/palette_prism.json",
    "examples/shockwave.json",
  ];

  for (const rel of recipes) {
    const loaded = loadRawRecipeFile(rel, process.cwd());
    const val = validateRecipeValue(loaded.raw, rel, loaded.recipeDir);
    const serial = renderFrames(val.recipe, val.assets);
    const parallel = await renderFramesWithWorkers(loaded.raw, val.recipe, val.assets, 4);
    assert.equal(parallel.frames.length, serial.length, rel);
    for (let i = 0; i < serial.length; i++) {
      assert.equal(
        Buffer.from(parallel.frames[i]!).equals(Buffer.from(serial[i]!)),
        true,
        `${rel} frame ${i} serial vs workers mismatch`,
      );
    }
  }

  // Verify small recipe stays serial (workersUsed === 1)
  const hitLoaded = loadRawRecipeFile("presets/hit_spark.json", process.cwd());
  const hitVal = validateRecipeValue(hitLoaded.raw, "hit_spark", hitLoaded.recipeDir);
  const hitPar = await renderFramesWithWorkers(hitLoaded.raw, hitVal.recipe, hitVal.assets, 4);
  assert.equal(hitPar.workersUsed, 1);

  // Verify invalid recipe inside worker rejects cleanly and terminates worker without hanging
  await assert.rejects(
    () => runChunkInWorker({ effect: "bad" }, new Map(), [0]),
    /Worker render failed/,
  );
});

test("CLI --workers and batch parallel preserve exact pixels, metadata, engine atlas parity, and partial failures", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p53-cli-"));
  try {
    const nebulaPath = path.resolve("presets/nebula.json");
    const out1 = path.join(tmpDir, "neb_w1");
    const out4 = path.join(tmpDir, "neb_w4");

    const r1 = spawnSync(
      process.execPath,
      [CLI_PATH, "render", nebulaPath, "--out", out1, "--workers", "1", "--engines", "godot4,unity6"],
      { encoding: "utf8" },
    );
    assert.equal(r1.status, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout.trim()) as { workersUsed: number };
    assert.equal(j1.workersUsed, 1);

    const r4 = spawnSync(
      process.execPath,
      [CLI_PATH, "render", nebulaPath, "--out", out4, "--workers", "4", "--engines", "godot4,unity6"],
      { encoding: "utf8" },
    );
    assert.equal(r4.status, 0, r4.stderr);
    const j4 = JSON.parse(r4.stdout.trim()) as { workersUsed: number };
    assert.equal(j4.workersUsed, 4);

    assert.equal(
      fs.readFileSync(path.join(out1, "spritesheet.png")).equals(
        fs.readFileSync(path.join(out4, "spritesheet.png")),
      ),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(out1, "engine/atlas.png")).equals(
        fs.readFileSync(path.join(out4, "engine/atlas.png")),
      ),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(out1, "metadata.json"), "utf8"),
      fs.readFileSync(path.join(out4, "metadata.json"), "utf8"),
    );

    // Invalid --workers fails cleanly
    const badW = spawnSync(
      process.execPath,
      [CLI_PATH, "render", nebulaPath, "--out", path.join(tmpDir, "bad"), "--workers", "0"],
      { encoding: "utf8" },
    );
    assert.notEqual(badW.status, 0);
    assert.match(badW.stderr, /between 1 and 32/);

    // Batch parallel preserves partial failure & writes valid task outputs matching serial
    const batchDir = path.join(tmpDir, "batch_par");
    const batchRep = await runBatchManifestAsync(
      {
        tasks: [
          { id: "ok1", recipe: path.resolve("presets/cloudscape.json"), outDir: "cloud" },
          { id: "bad", recipe: path.resolve("presets/does_not_exist.json"), outDir: "bad" },
          { id: "ok2", recipe: path.resolve("presets/water_ripples.json"), outDir: "water" },
        ],
      },
      batchDir,
      { outBaseDir: batchDir, workers: 2 },
    );
    assert.equal(batchRep.ok, false);
    assert.equal(batchRep.succeeded, 2);
    assert.equal(batchRep.failed, 1);
    assert.equal(batchRep.workersUsed, 2);
    assert.deepEqual(
      batchRep.results.map((r) => [r.id, r.status]),
      [["ok1", "ok"], ["bad", "error"], ["ok2", "ok"]],
    );
    assert.equal(fs.existsSync(path.join(batchDir, "cloud/spritesheet.png")), true);
    assert.equal(fs.existsSync(path.join(batchDir, "water/spritesheet.png")), true);
    assert.equal(fs.existsSync(path.join(batchDir, "bad")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cellular non-loop table matches exact division reference at 1-ULP boundary (scale=49)", () => {
  const width = 50;
  const height = 50;
  const scale = 49;
  const jitter = 1;
  const seed = 13;
  const nodeId = "cell_ulp";

  const hash2D = (ix: number, iy: number, s: number): number => {
    let h = s >>> 0;
    h ^= Math.imul(ix | 0, 374_761_393);
    h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
    h ^= Math.imul(iy | 0, 668_265_263);
    h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
    return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
  };

  const actual = getNodeSpec("cellular")!.run(
    {},
    {
      scale,
      metric: "f2",
      jitter,
      offsetX: 0,
      offsetY: 0,
      flowX: 0,
      flowY: 0,
      loop: false,
      period: 6,
      invert: false,
      contrast: 1,
      brightness: 1,
      threshold: 0,
    },
    {
      size: 50,
      width,
      height,
      seed,
      nodeId,
      palette: [[0, 0, 0], [255, 255, 255]],
      frameIndex: 0,
      frameCount: 1,
    },
  );

  const baseSeed = (seed ^ hashString(nodeId)) >>> 0;
  const seedB = (baseSeed ^ 0x9e3779b1) >>> 0;
  for (let y = 0; y < height; y++) {
    const sy = y / scale;
    const iy = Math.floor(sy);
    for (let x = 0; x < width; x++) {
      const sx = x / scale;
      const ix = Math.floor(sx);
      let f1 = Number.POSITIVE_INFINITY;
      let f2 = Number.POSITIVE_INFINITY;
      for (let oy = -1; oy <= 1; oy++) {
        const cy = iy + oy;
        for (let ox = -1; ox <= 1; ox++) {
          const cx = ix + ox;
          const rx = hash2D(cx, cy, baseSeed);
          const ry = hash2D(cx, cy, seedB);
          const px = cx + 0.5 + (rx - 0.5) * jitter;
          const py = cy + 0.5 + (ry - 0.5) * jitter;
          const d = Math.hypot(sx - px, sy - py);
          if (d < f1) {
            f2 = f1;
            f1 = d;
          } else if (d < f2) {
            f2 = d;
          }
        }
      }
      const val = Math.min(1, Math.max(0, f2 / 1.45));
      const expected = Math.round(val * 255);
      const o = (y * width + x) * 4;
      assert.equal(actual[o], expected, `mismatch at (${x}, ${y})`);
      assert.equal(actual[o + 3], 255);
    }
  }
});

test("runBatchManifestAsync preflights single valid task before workers and leaves zero residual files on atlas overflow or overwrite=false", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p53-preflight-"));
  try {
    const recipePath = path.join(tmpDir, "big.json");
    fs.writeFileSync(
      recipePath,
      JSON.stringify({
        effect: "shockwave",
        size: 256,
        frames: 16,
        fps: 12,
        seed: 7,
        palette: ["#111111", "#FFFFFF"],
      }),
      "utf8",
    );

    // 1. Oversized atlas (256x4336 > 4096) on single-task manifest with workers=2
    const manifestOverflow = {
      tasks: [
        {
          id: "overflow",
          recipe: recipePath,
          outDir: "overflow_out",
          engineExport: { targets: ["godot4"], columns: 1, padding: 16 },
        },
      ],
    };
    const syncOverflow = runBatchManifest(manifestOverflow, tmpDir, { outBaseDir: tmpDir });
    const asyncOverflow = await runBatchManifestAsync(manifestOverflow, tmpDir, {
      outBaseDir: tmpDir,
      workers: 2,
    });
    assert.equal(syncOverflow.ok, false);
    assert.equal(asyncOverflow.ok, false);
    assert.equal(asyncOverflow.workersUsed, 1);
    assert.equal(asyncOverflow.results[0]!.error, syncOverflow.results[0]!.error);
    assert.match(asyncOverflow.results[0]!.error ?? "", /Atlas dimensions.*exceed limit/);
    assert.equal(fs.existsSync(path.join(tmpDir, "overflow_out")), false);

    // 2. Existing artifact with overwrite=false on single valid task (with one bad sibling task)
    const existDir = path.join(tmpDir, "exist_out");
    fs.mkdirSync(existDir, { recursive: true });
    const sentinel = path.join(existDir, "metadata.json");
    fs.writeFileSync(sentinel, '{"keep":true}', "utf8");
    const manifestNoOverwrite = {
      tasks: [
        { id: "bad", recipe: path.join(tmpDir, "missing.json"), outDir: "bad_out" },
        { id: "exist", recipe: recipePath, outDir: "exist_out", overwrite: false },
      ],
    };
    const syncExist = runBatchManifest(manifestNoOverwrite, tmpDir, { outBaseDir: tmpDir });
    const asyncExist = await runBatchManifestAsync(manifestNoOverwrite, tmpDir, {
      outBaseDir: tmpDir,
      workers: 2,
    });
    assert.equal(syncExist.ok, false);
    assert.equal(asyncExist.ok, false);
    assert.equal(asyncExist.workersUsed, 1);
    assert.equal(asyncExist.results[1]!.error, syncExist.results[1]!.error);
    assert.match(asyncExist.results[1]!.error ?? "", /without overwrite=true/);
    assert.equal(fs.readFileSync(sentinel, "utf8"), '{"keep":true}');
    assert.equal(fs.existsSync(path.join(existDir, "spritesheet.png")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
