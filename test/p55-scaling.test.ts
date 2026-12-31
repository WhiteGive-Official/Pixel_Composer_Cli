import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GifReader } from "omggif";
import { PNG } from "pngjs";
import {
  loadRawRecipeFile,
  runBatchManifestAsync,
  validateRecipeValue,
} from "../src/engine.ts";
import { computeGridAtlasLayout, ENGINE_ATLAS_LIMITS } from "../src/engine-export.ts";
import {
  buildMetadata,
  composeSpritesheet,
  formatFrameFileName,
  MAX_HORIZONTAL_SPRITESHEET_WIDTH,
  resolveSpritesheetLayout,
} from "../src/export.ts";
import { disposeSharedGpuSession, probeWebGpuCapability, renderFramesWithBackend } from "../src/gpu/index.ts";
import { PREVIEW_MAX_PIXELS, PREVIEW_MAX_SIDE, renderPreview } from "../src/inspect.ts";
import { parseRecipe, RECIPE_LIMITS, RecipeValidationError } from "../src/recipe.ts";
import { renderFramesWithWorkers } from "../src/worker-pool.ts";

const CLI_PATH = path.resolve("src/cli.ts");
const PAL4 = ["#111122", "#334466", "#7799CC", "#FFFFFF"];

function assertBytesEqual(actual: Uint8Array, expected: Uint8Array, label: string): void {
  assert.equal(actual.byteLength, expected.byteLength, `${label}: length mismatch`);
  for (let i = 0; i < actual.byteLength; i++) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: first mismatch at byte ${i}: got ${actual[i]}, expected ${expected[i]}`);
    }
  }
}

test("RECIPE_LIMITS expanded to 1024px side, 256 frames, and 8,388,608 joint total pixel budget", () => {
  assert.deepEqual(RECIPE_LIMITS.size, { min: 16, max: 1024 });
  assert.deepEqual(RECIPE_LIMITS.frames, { min: 1, max: 256 });
  assert.equal(RECIPE_LIMITS.maxTotalPixels, 8_388_608);

  const base = {
    effect: "graph",
    fps: 12,
    seed: 1,
    palette: PAL4,
    nodes: [{ id: "c", type: "circle" }],
    output: "c",
  };

  // Exact joint-budget allowed combinations
  const okCombos = [
    { width: 1024, height: 1024, frames: 8 },
    { width: 512, height: 512, frames: 32 },
    { width: 256, height: 256, frames: 128 },
    { width: 128, height: 128, frames: 256 },
    { width: 1024, height: 256, frames: 32 },
    { width: 256, height: 1024, frames: 32 },
    { width: 16, height: 16, frames: 256 },
  ];
  for (const combo of okCombos) {
    const r = parseRecipe({ ...base, ...combo });
    assert.equal(r.effect, "graph");
  }

  // +1 side / +1 frame / +1 total budget / invalid inputs rejected cleanly
  const badCombos: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...base, width: 1025, height: 16, frames: 1 }, /between 16 and 1024/],
    [{ ...base, width: 16, height: 1025, frames: 1 }, /between 16 and 1024/],
    [{ ...base, width: 16, height: 16, frames: 257 }, /between 1 and 256/],
    [{ ...base, width: 1024, height: 1024, frames: 9 }, /exceeds limit 8388608/],
    [{ ...base, width: 512, height: 512, frames: 33 }, /exceeds limit 8388608/],
    [{ ...base, width: 256, height: 256, frames: 129 }, /exceeds limit 8388608/],
    [{ ...base, width: 512.5, height: 512, frames: 2 }, /must be an integer/],
  ];
  for (const [raw, pattern] of badCombos) {
    assert.throws(
      () => parseRecipe(raw),
      (err) => {
        assert.ok(err instanceof RecipeValidationError);
        assert.match(err.message, pattern);
        return true;
      },
    );
  }

  // shockwave also accepts up to 1024 within 8M budget
  assert.doesNotThrow(() =>
    parseRecipe({ effect: "shockwave", size: 512, frames: 16, fps: 12, seed: 1, palette: PAL4 }),
  );
  assert.throws(
    () => parseRecipe({ effect: "shockwave", size: 1024, frames: 9, fps: 12, seed: 1, palette: PAL4 }),
    /exceeds limit 8388608/,
  );
});

test("frame filename padding, legacy horizontal spritesheet preservation, and wide grid auto-wrap", () => {
  // <= 100 frames keeps 2-digit naming
  assert.equal(formatFrameFileName(0, 64), "00.png");
  assert.equal(formatFrameFileName(63, 64), "63.png");
  assert.equal(formatFrameFileName(99, 100), "99.png");

  // > 100 frames switches to 3-digit naming so files sort lexicographically
  const names128 = Array.from({ length: 128 }, (_, i) => formatFrameFileName(i, 128));
  assert.equal(names128[0], "000.png");
  assert.equal(names128[127], "127.png");
  assert.deepEqual([...names128].sort(), names128);

  const names256 = Array.from({ length: 256 }, (_, i) => formatFrameFileName(i, 256));
  assert.equal(names256[0], "000.png");
  assert.equal(names256[255], "255.png");
  assert.deepEqual([...names256].sort(), names256);

  // Legacy layouts stay horizontal; expanded 256x256x64 (4M px) wraps into grid
  assert.equal(resolveSpritesheetLayout(12, 64, 64).layout, "horizontal");
  assert.equal(resolveSpritesheetLayout(16, 256, 256).layout, "horizontal");
  assert.equal(resolveSpritesheetLayout(4, 1024, 1024).layout, "horizontal");
  assert.equal(resolveSpritesheetLayout(64, 256, 256).layout, "grid");

  // Wide new layouts wrap into grid <= 4096px wide
  const g512 = resolveSpritesheetLayout(16, 512, 512);
  assert.equal(g512.layout, "grid");
  assert.ok(g512.width <= MAX_HORIZONTAL_SPRITESHEET_WIDTH);
  assert.equal(g512.columns * g512.rows >= 16, true);

  const g128 = resolveSpritesheetLayout(128, 128, 128);
  assert.equal(g128.layout, "grid");
  assert.ok(g128.width <= MAX_HORIZONTAL_SPRITESHEET_WIDTH);

  // Pixel round-trip check on small-width grid metadata & composeSpritesheet
  const frames: Uint8Array[] = [];
  for (let i = 0; i < 128; i++) {
    const buf = new Uint8Array(128 * 128 * 4);
    buf[0] = i & 255;
    buf[1] = (i * 3) & 255;
    buf[2] = 200;
    buf[3] = 255;
    frames.push(buf);
  }
  const sheet = composeSpritesheet(frames, 128, 128);
  assert.equal(sheet.layout, "grid");
  const meta = buildMetadata(
    parseRecipe({
      effect: "graph",
      width: 128,
      height: 128,
      frames: 128,
      fps: 24,
      seed: 1,
      palette: PAL4,
      nodes: [{ id: "c", type: "circle" }],
      output: "c",
    }),
  );
  assert.equal(meta.spritesheet.layout, "grid");
  assert.equal(meta.spritesheet.columns, sheet.columns);
  assert.equal(meta.spritesheet.rows, sheet.rows);
  for (let i = 0; i < 128; i++) {
    const rect = meta.frames[i]!;
    const o = (rect.y * sheet.width + rect.x) * 4;
    assert.deepEqual(
      [sheet.rgba[o], sheet.rgba[o + 1], sheet.rgba[o + 2], sheet.rgba[o + 3]],
      [i & 255, (i * 3) & 255, 200, 255],
    );
  }
});

test("preview guard rejects excessive scaled outputs while allowing valid 1024px single frame", () => {
  const big = parseRecipe({
    effect: "graph",
    width: 1024,
    height: 1024,
    frames: 2,
    fps: 12,
    seed: 1,
    palette: PAL4,
    nodes: [{ id: "c", type: "circle" }],
    output: "c",
  });
  assert.throws(
    () => renderPreview(big, new Map(), { frames: [0], scale: 8, layout: "single" }),
    new RegExp(`${PREVIEW_MAX_SIDE}|${PREVIEW_MAX_PIXELS}`),
  );
  const single = renderPreview(big, new Map(), { frames: [0], scale: 1, layout: "single" });
  assert.equal(single.width, 1024);
  assert.equal(single.height, 1024);
  assert.ok(single.png.byteLength > 0);
});

test("engine atlas rejects >4M overflow before rendering/writing and exports >99 frames cleanly", () => {
  assert.equal(ENGINE_ATLAS_LIMITS.maxSide, 4096);
  assert.equal(ENGINE_ATLAS_LIMITS.maxPixels, 4_194_304);
  assert.throws(
    () => computeGridAtlasLayout(8, 1024, 1024, { padding: 0 }),
    /exceed limit.*4194304/i,
  );

  // Default auto-layout respects maxColumns (64)
  const tallStrip = computeGridAtlasLayout(256, 16, 512, { padding: 0 });
  assert.ok(tallStrip.columns <= ENGINE_ATLAS_LIMITS.maxColumns, `got columns=${tallStrip.columns}`);
  assert.ok(tallStrip.textureWidth <= 4096 && tallStrip.textureHeight <= 4096);
  assert.ok(tallStrip.textureWidth * tallStrip.textureHeight <= 4_194_304);

  // Fallback search finds fitting layout when preferred square layout overflows due to padding/partial row
  const threeBig = computeGridAtlasLayout(3, 1024, 1024, { padding: 16 });
  assert.ok(threeBig.columns <= ENGINE_ATLAS_LIMITS.maxColumns);
  assert.ok(threeBig.columns * threeBig.rows >= 3);
  assert.ok(threeBig.textureWidth <= 4096 && threeBig.textureHeight <= 4096);
  assert.equal(threeBig.textureWidth * threeBig.textureHeight, 3104 * 1024);

  const thirteenMed = computeGridAtlasLayout(13, 512, 512, { padding: 16 });
  assert.ok(thirteenMed.columns <= ENGINE_ATLAS_LIMITS.maxColumns);
  assert.ok(thirteenMed.columns * thirteenMed.rows >= 13);
  assert.ok(thirteenMed.textureWidth <= 4096 && thirteenMed.textureHeight <= 4096);
  assert.ok(thirteenMed.textureWidth * thirteenMed.textureHeight <= 4_194_304);

  const ok128 = computeGridAtlasLayout(128, 128, 128, { padding: 2 });
  assert.ok(ok128.textureWidth <= 4096 && ok128.textureHeight <= 4096);
  assert.ok(ok128.textureWidth * ok128.textureHeight <= 4_194_304);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p55-eng-"));
  try {
    // Overflow must fail BEFORE creating output directory
    const overPath = path.join(tmpDir, "over1024.json");
    fs.writeFileSync(
      overPath,
      JSON.stringify({
        effect: "graph",
        width: 1024,
        height: 1024,
        frames: 8,
        fps: 12,
        seed: 1,
        palette: PAL4,
        nodes: [{ id: "c", type: "circle" }],
        output: "c",
      }),
    );
    const overOut = path.join(tmpDir, "should_not_exist");
    const badRes = spawnSync(
      process.execPath,
      [CLI_PATH, "render", overPath, "--out", overOut, "--engines", "godot4,unity6"],
      { encoding: "utf8" },
    );
    assert.notEqual(badRes.status, 0);
    assert.equal(badRes.stdout, "");
    assert.match(badRes.stderr, /exceed limit.*4194304/i);
    assert.equal(fs.existsSync(overOut), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("expanded examples run through CLI, worker_threads, WebGPU (when available), batch partial failure, and engine atlas slicing", async () => {
  const auraLoaded = loadRawRecipeFile("examples/large_aura_512.json", process.cwd());
  const auraVal = validateRecipeValue(auraLoaded.raw, "examples/large_aura_512.json", auraLoaded.recipeDir);
  const longLoaded = loadRawRecipeFile("examples/long_cycle_128.json", process.cwd());
  const longVal = validateRecipeValue(longLoaded.raw, "examples/long_cycle_128.json", longLoaded.recipeDir);

  // CPU vs worker_threads parity on 512x512x16
  const auraCpu = await renderFramesWithBackend(auraVal.recipe, auraVal.assets, { backend: "cpu" });
  const auraWorkers = await renderFramesWithWorkers(auraLoaded.raw, auraVal.recipe, auraVal.assets, 2);
  assert.equal(auraWorkers.workersUsed, 2);
  for (let i = 0; i < auraCpu.frames.length; i++) {
    assertBytesEqual(auraWorkers.frames[i]!, auraCpu.frames[i]!, `aura cpu/worker f=${i}`);
  }

  // Real WebGPU parity if available
  const cap = await probeWebGpuCapability();
  try {
    if (cap.available) {
      const auraGpu = await renderFramesWithBackend(auraVal.recipe, auraVal.assets, { backend: "webgpu" });
      assert.equal(auraGpu.backendInfo.actualBackend, "webgpu");
      for (let i = 0; i < auraCpu.frames.length; i++) {
        assertBytesEqual(auraGpu.frames[i]!, auraCpu.frames[i]!, `aura cpu/gpu f=${i}`);
      }

      const longCpu = await renderFramesWithBackend(longVal.recipe, longVal.assets, { backend: "cpu" });
      const longGpu = await renderFramesWithBackend(longVal.recipe, longVal.assets, { backend: "webgpu" });
      assert.equal(longGpu.backendInfo.actualBackend, "webgpu");
      for (let i = 0; i < longCpu.frames.length; i++) {
        assertBytesEqual(longGpu.frames[i]!, longCpu.frames[i]!, `long cpu/gpu f=${i}`);
      }
    }
  } finally {
    disposeSharedGpuSession();
  }

  // Real CLI render + engine export + >99 frame verification on long_cycle_128.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p55-cli-"));
  try {
    const outLong = path.join(tmpDir, "long_out");
    const cRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "render",
        "examples/long_cycle_128.json",
        "--out",
        outLong,
        "--engines",
        "godot4,unity6",
        "--atlas-padding",
        "2",
      ],
      { encoding: "utf8" },
    );
    assert.equal(cRes.status, 0, cRes.stderr);
    const meta = JSON.parse(fs.readFileSync(path.join(outLong, "metadata.json"), "utf8")) as {
      frameCount: number;
      spritesheet: { layout: string; width: number };
      frames: Array<{ file: string; x: number; y: number; width: number; height: number }>;
    };
    assert.equal(meta.frameCount, 128);
    assert.equal(meta.spritesheet.layout, "grid");
    assert.ok(meta.spritesheet.width <= 4096);
    assert.equal(meta.frames[0]!.file, "frames/000.png");
    assert.equal(meta.frames[127]!.file, "frames/127.png");

    // Verify GIF contains all 128 frames
    const gif = new GifReader(fs.readFileSync(path.join(outLong, "preview.gif")));
    assert.equal(gif.numFrames(), 128);

    // Verify atlas slicing round-trip for frame 0, 63, and 127
    const atlasJson = JSON.parse(fs.readFileSync(path.join(outLong, "engine/atlas.json"), "utf8")) as {
      frameCount: number;
      textureWidth: number;
      textureHeight: number;
      fps: number;
      frameDurationMs: number;
      frames: Array<{ index: number; x: number; y: number; width: number; height: number; durationMs: number }>;
    };
    assert.equal(atlasJson.frameCount, 128);
    const atlasPng = PNG.sync.read(fs.readFileSync(path.join(outLong, "engine/atlas.png")));
    for (const fi of [0, 63, 127]) {
      const fr = atlasJson.frames[fi]!;
      const framePng = PNG.sync.read(fs.readFileSync(path.join(outLong, meta.frames[fi]!.file)));
      for (let y = 0; y < fr.height; y++) {
        for (let x = 0; x < fr.width; x++) {
          const ao = ((fr.y + y) * atlasPng.width + (fr.x + x)) * 4;
          const fo = (y * framePng.width + x) * 4;
          assert.equal(atlasPng.data[ao], framePng.data[fo], `atlas mismatch f=${fi} (${x},${y}) r`);
          assert.equal(atlasPng.data[ao + 3], framePng.data[fo + 3], `atlas mismatch f=${fi} (${x},${y}) a`);
        }
      }
    }

    // Verify Godot 4 sprite_frames.json & sprite_frames.tres for >99 frames
    const godotJson = JSON.parse(
      fs.readFileSync(path.join(outLong, "engine/godot4/sprite_frames.json"), "utf8"),
    ) as {
      speed: number;
      frames: Array<{
        index: number;
        region: { x: number; y: number; w: number; h: number };
      }>;
    };
    assert.equal(godotJson.speed, 24);
    assert.equal(godotJson.frames.length, 128);
    for (let i = 0; i < 128; i++) {
      const gf = godotJson.frames[i]!;
      const af = atlasJson.frames[i]!;
      assert.equal(gf.index, i);
      assert.deepEqual(gf.region, { x: af.x, y: af.y, w: af.width, h: af.height });
    }
    const tres = fs.readFileSync(path.join(outLong, "engine/godot4/sprite_frames.tres"), "utf8");
    assert.match(tres, /load_steps=130\b/);
    const subResCount = (tres.match(/^\[sub_resource type="AtlasTexture"/gm) ?? []).length;
    assert.equal(subResCount, 128);
    assert.match(tres, /"speed": 24\b/);
    for (const fi of [0, 99, 100, 127]) {
      const af = atlasJson.frames[fi]!;
      assert.ok(
        tres.includes(`region = Rect2(${af.x}, ${af.y}, ${af.width}, ${af.height})`),
        `missing Rect2 for frame ${fi} in sprite_frames.tres`,
      );
    }

    // Verify Unity 6 unity6_meta.json uses 3-digit lexicographical names & bottom-left Y flip for >99 frames
    const unityMeta = JSON.parse(
      fs.readFileSync(path.join(outLong, "engine/unity6/unity6_meta.json"), "utf8"),
    ) as {
      frameCount: number;
      fps: number;
      frameDurationMs: number;
      frames: Array<{
        index: number;
        name: string;
        rect: { x: number; y: number; width: number; height: number };
        durationMs: number;
      }>;
    };
    assert.equal(unityMeta.frameCount, 128);
    assert.equal(unityMeta.fps, 24);
    assert.equal(unityMeta.frameDurationMs, atlasJson.frameDurationMs);
    assert.equal(unityMeta.frames.length, 128);
    const unityNames = unityMeta.frames.map((f) => f.name);
    assert.equal(unityNames[0], "effect_000");
    assert.equal(unityNames[99], "effect_099");
    assert.equal(unityNames[100], "effect_100");
    assert.equal(unityNames[127], "effect_127");
    assert.deepEqual([...unityNames].sort(), unityNames, "Unity frame names must sort lexicographically");
    for (let i = 0; i < 128; i++) {
      const uf = unityMeta.frames[i]!;
      const af = atlasJson.frames[i]!;
      assert.equal(uf.index, i);
      assert.equal(uf.durationMs, af.durationMs);
      assert.deepEqual(uf.rect, {
        x: af.x,
        y: atlasJson.textureHeight - af.y - af.height,
        width: af.width,
        height: af.height,
      });
    }

    // Mixed batch partial failure with bounded write-and-release keeps manifest order
    const batchRep = await runBatchManifestAsync(
      {
        tasks: [
          { id: "bad", recipe: path.join(tmpDir, "missing.json"), outDir: "bad_out" },
          { id: "aura", recipe: path.resolve("examples/large_aura_512.json"), outDir: "aura_out" },
          { id: "long", recipe: path.resolve("examples/long_cycle_128.json"), outDir: "long_b_out" },
        ],
      },
      tmpDir,
      { outBaseDir: tmpDir, workers: 2 },
    );
    assert.equal(batchRep.ok, false);
    assert.equal(batchRep.succeeded, 2);
    assert.equal(batchRep.failed, 1);
    assert.deepEqual(
      batchRep.results.map((r) => [r.id, r.status]),
      [
        ["bad", "error"],
        ["aura", "ok"],
        ["long", "ok"],
      ],
    );
    assert.equal(fs.existsSync(path.join(tmpDir, "bad_out")), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "aura_out/spritesheet.png")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "long_b_out/frames/127.png")), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
