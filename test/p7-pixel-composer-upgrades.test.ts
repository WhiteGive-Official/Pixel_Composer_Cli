import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import {
  AnimationValidationError,
  applyEasing,
  parseNumberTrack,
  sampleNumberTrack,
} from "../src/animation.ts";
import { composeGridAtlas } from "../src/engine-export.ts";
import {
  analyzeRecipe,
  importPaletteFile,
  loadRawRecipeFile,
  runBatchManifestAsync,
  validateRecipeValue,
} from "../src/engine.ts";
import {
  disposeSharedGpuSession,
  probeWebGpuCapability,
  renderFramesWithBackend,
} from "../src/gpu/index.ts";
import { computeUnionBoundingBox, transformFramesForExport } from "../src/export.ts";
import { getNodeSpec } from "../src/nodes/index.ts";
import type { NodeEvalContext } from "../src/nodes/index.ts";
import { getCompiledGraph, parseRecipe } from "../src/recipe.ts";
import { createRendererWithStats, getStaticNodeIds, renderFrames } from "../src/render.ts";
import { createWorkerPool } from "../src/worker-pool.ts";

const CLI_PATH = path.resolve("src/cli.ts");

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
  });
}

function makeCtx(
  width = 32,
  height = width,
  seed = 77,
  nodeId = "p7",
  frameIndex = 0,
  frameCount = 12,
): NodeEvalContext {
  return {
    size: Math.min(width, height),
    width,
    height,
    seed,
    nodeId,
    palette: [
      [0x10, 0x18, 0x28],
      [0x28, 0x58, 0x88],
      [0x66, 0xc8, 0xe8],
      [0xff, 0xf8, 0xd8],
    ],
    frameIndex,
    frameCount,
  };
}

test("animation loopMode (hold/wrap/loop/pingpong), expanded easings, and procedural drivers work and clamp safely", () => {
  // 1. loopMode: "loop" repeats sub-range [0..4) across 12 frames
  const loopTrack = parseNumberTrack(
    {
      loopMode: "loop",
      keyframes: [
        { frame: 0, value: 0, easing: "linear" },
        { frame: 4, value: 1, easing: "linear" },
      ],
    },
    { frames: 12, min: 0, max: 1, path: "p" },
  );
  assert.equal(sampleNumberTrack(loopTrack, 0), 0);
  assert.equal(sampleNumberTrack(loopTrack, 2), 0.5);
  assert.equal(sampleNumberTrack(loopTrack, 4), 0);
  assert.equal(sampleNumberTrack(loopTrack, 6), 0.5);
  assert.equal(sampleNumberTrack(loopTrack, 10), 0.5);

  // 2. loopMode: "pingpong" hits both endpoints cleanly without duplicate stutter
  const pingTrack = parseNumberTrack(
    {
      loopMode: "pingpong",
      keyframes: [
        { frame: 0, value: 0, easing: "linear" },
        { frame: 4, value: 1, easing: "linear" },
      ],
    },
    { frames: 12, min: 0, max: 1, path: "p" },
  );
  assert.equal(sampleNumberTrack(pingTrack, 0), 0);
  assert.equal(sampleNumberTrack(pingTrack, 2), 0.5);
  assert.equal(sampleNumberTrack(pingTrack, 4), 1);
  assert.equal(sampleNumberTrack(pingTrack, 6), 0.5);
  assert.equal(sampleNumberTrack(pingTrack, 8), 0);

  // 3. Conflicting loop & loopMode rejected cleanly
  assert.throws(
    () =>
      parseNumberTrack(
        {
          loop: true,
          loopMode: "hold",
          keyframes: [{ frame: 0, value: 0.5 }],
        },
        { frames: 8, min: 0, max: 1, path: "p" },
      ),
    AnimationValidationError,
  );

  // 4. Overshoot easings (backOut, elasticOut, bounceOut) hit exact endpoints and clamp to [min, max]
  for (const name of [
    "smoothstep",
    "cubicIn",
    "cubicOut",
    "cubicInOut",
    "backIn",
    "backOut",
    "backInOut",
    "bounceOut",
    "elasticOut",
  ] as const) {
    assert.ok(Math.abs(applyEasing(name, 0)) < 1e-9, `${name}(0)`);
    assert.ok(Math.abs(applyEasing(name, 1) - 1) < 1e-9, `${name}(1)`);
  }
  const overshootTrack = parseNumberTrack(
    {
      keyframes: [
        { frame: 0, value: 0.1, easing: "backOut" },
        { frame: 10, value: 0.98 },
      ],
    },
    { frames: 12, min: 0, max: 1, path: "p" },
  );
  for (let f = 0; f < 12; f++) {
    const v = sampleNumberTrack(overshootTrack, f);
    assert.ok(v >= 0 && v <= 1, `clamped value at frame ${f} was ${v}`);
  }

  // 5. Sine, Wiggle, and Snap drivers animate even 1-keyframe tracks deterministically
  const sineTrack = parseNumberTrack(
    {
      keyframes: [{ frame: 0, value: 0.5 }],
      driver: { kind: "sine", amplitude: 0.2, cycles: 2, phase: 0 },
    },
    { frames: 16, min: 0, max: 1, path: "p" },
  );
  assert.ok(Math.abs(sampleNumberTrack(sineTrack, 0) - 0.5) < 1e-9);
  assert.ok(Math.abs(sampleNumberTrack(sineTrack, 2) - 0.7) < 1e-9);
  assert.ok(Math.abs(sampleNumberTrack(sineTrack, 6) - 0.3) < 1e-9);
  // Seamless across period boundary (frame 16 === frame 0)
  assert.ok(Math.abs(sampleNumberTrack(sineTrack, 16) - sampleNumberTrack(sineTrack, 0)) < 1e-9);

  const wiggleTrack = parseNumberTrack(
    {
      keyframes: [{ frame: 0, value: 0.5 }],
      driver: { kind: "wiggle", amplitude: 0.15, frequency: 4, octaves: 2, seed: 9, loop: true },
    },
    { frames: 16, min: 0, max: 1, path: "p" },
  );
  assert.ok(Math.abs(sampleNumberTrack(wiggleTrack, 16) - sampleNumberTrack(wiggleTrack, 0)) < 1e-9);

  const snapTrack = parseNumberTrack(
    {
      keyframes: [
        { frame: 0, value: 0, easing: "linear" },
        { frame: 10, value: 1, easing: "linear" },
      ],
      driver: { kind: "snap", step: 0.25 },
    },
    { frames: 11, min: 0, max: 1, path: "p" },
  );
  assert.equal(sampleNumberTrack(snapTrack, 2), 0.25);
  assert.equal(sampleNumberTrack(snapTrack, 4), 0.5);
});

test("particles multi-cycle stream prewarm allows life > frameCount without truncation, plus wiggle and sizeCurve", () => {
  const spec = getNodeSpec("particles")!;
  // Frame count is 8, but particle life is 20 -> particles at age 12..19 MUST still exist at frame 0!
  const frames: Uint8Array[] = [];
  for (let f = 0; f < 8; f++) {
    frames.push(
      spec.run(
        {},
        {
          mode: "stream",
          x: 0.5,
          y: 0.85,
          emitRadius: 0.02,
          count: 8,
          direction: -90,
          spread: 0,
          speedMin: 1.5,
          speedMax: 1.5,
          gravity: 0,
          drag: 0,
          lifeMin: 20,
          lifeMax: 20,
          sizeMin: 1.2,
          sizeMax: 1.2,
          sizeCurve: "bell",
          wiggleAmp: 2.5,
          wiggleFreq: 2,
          startFrame: 0,
          spawnWindow: 0,
          brightness: 1,
        },
        makeCtx(48, 48, 123, "p_long", f, 8),
      ),
    );
  }
  // At speed 1.5 px/frame upward from y = 0.85 * 47 ≈ 40, single-cycle truncation (age < 8) could never reach y < 26.
  // With multi-cycle prewarm (age up to 19), particles reach y <= 15 in frame 0!
  let highestReachedY = 48;
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 48; x++) {
      if (frames[0]![(y * 48 + x) * 4 + 3]! > 0 && y < highestReachedY) {
        highestReachedY = y;
      }
    }
  }
  assert.ok(
    highestReachedY <= 18,
    `expected multi-cycle prewarm particles to reach upper canvas (got minY=${highestReachedY})`,
  );
});

test("transform cleanEdge and scale2x strictly preserve exact source palette colors under arbitrary rotation", () => {
  const w = 24;
  const h = 24;
  const src = new Uint8Array(w * h * 4);
  const cDark = [0x1a, 0x22, 0x38, 255] as const;
  const cBright = [0xf4, 0xc8, 0x42, 255] as const;
  const allowed = new Set(["0,0,0,0", `${cDark.join(",")}`, `${cBright.join(",")}`]);

  // Draw a diagonal 1px sword blade with dark outline
  for (let i = 5; i <= 18; i++) {
    const set = (x: number, y: number, c: readonly [number, number, number, number]) => {
      const o = (y * w + x) * 4;
      src[o] = c[0];
      src[o + 1] = c[1];
      src[o + 2] = c[2];
      src[o + 3] = c[3];
    };
    set(i, i, cBright);
    set(i - 1, i, cDark);
    set(i, i - 1, cDark);
  }

  const tf = getNodeSpec("transform")!;
  for (const algorithm of ["cleanEdge", "scale2x"] as const) {
    for (const angle of [23, 45, 67, -112]) {
      const rotated = tf.run(
        { image: src },
        {
          offsetX: 0.03,
          offsetY: -0.02,
          angle,
          scaleX: 1.25,
          scaleY: 1.25,
          anchorX: 0.5,
          anchorY: 0.5,
          flipX: false,
          flipY: false,
          algorithm,
          similarThreshold: 0.02,
          lineWidth: 1,
          roundPosition: true,
          boundary: "transparent",
        },
        makeCtx(w, h),
      );
      let opaqueCount = 0;
      for (let o = 0; o < rotated.length; o += 4) {
        const key = `${rotated[o]},${rotated[o + 1]},${rotated[o + 2]},${rotated[o + 3]}`;
        assert.ok(allowed.has(key), `${algorithm} @ ${angle}deg introduced out-of-palette color ${key}`);
        if (rotated[o + 3]! > 0) opaqueCount++;
      }
      assert.ok(opaqueCount > 10);
    }
  }
});

test("upgraded outline (inside, selective, compass direction, offset, outlineOnly) matches WebGPU byte-for-byte", async () => {
  const recipe = parseRecipe({
    effect: "graph",
    width: 36,
    height: 28,
    frames: 2,
    fps: 12,
    seed: 91,
    palette: ["#101420", "#38588E", "#68C4E8", "#FFF4C8"],
    nodes: [
      { id: "c1", type: "circle", params: { cx: 0.38, cy: 0.5, radius: 0.24, softness: 0 } },
      { id: "c2", type: "ring", params: { cx: 0.65, cy: 0.5, radius: 0.2, width: 0.1, softness: 0 } },
      { id: "col1", type: "colorize", inputs: { image: "c1" }, palette: ["#224488", "#88EEFF"] },
      { id: "col2", type: "colorize", inputs: { image: "c2" }, palette: ["#882244", "#FFCC44"] },
      { id: "merged", type: "blend", inputs: { base: "col1", layer: "col2" } },
      {
        id: "in_top",
        type: "outline",
        inputs: { image: "merged" },
        params: {
          width: 1,
          side: "inside",
          direction: "topLeft",
          selective: 0.25,
          brightness: 0.95,
          alpha: 0.8,
          mode: "eight",
        },
      },
      {
        id: "out_sel",
        type: "outline",
        inputs: { image: "in_top" },
        params: {
          width: 2,
          offset: 1,
          side: "outside",
          direction: "noBottom",
          selective: 0.6,
          brightness: 0.1,
          alpha: 1,
          mode: "four",
        },
      },
    ],
    output: "out_sel",
  });

  const cpuFrames = renderFrames(recipe);
  assert.equal(cpuFrames.length, 2);

  // Verify noBottom + offset=1 behavior directly on isolated outlineOnly
  const outSpec = getNodeSpec("outline")!;
  const singleDot = new Uint8Array(11 * 11 * 4);
  const center = (5 * 11 + 5) * 4;
  singleDot[center] = 200;
  singleDot[center + 1] = 100;
  singleDot[center + 2] = 50;
  singleDot[center + 3] = 255;

  const ringOut = outSpec.run(
    { image: singleDot },
    {
      width: 1,
      offset: 1,
      side: "outside",
      direction: "noBottom",
      selective: 0.5,
      brightness: 0,
      alpha: 1,
      threshold: 0.1,
      mode: "four",
      outlineOnly: true,
    },
    makeCtx(11, 11),
  );
  // Center (5, 5) must be empty because outlineOnly=true
  assert.equal(ringOut[center + 3], 0);
  // Distance 1 top (5, 4) must be empty because offset=1
  assert.equal(ringOut[(4 * 11 + 5) * 4 + 3], 0);
  // Distance 2 top (5, 3) must be outlined with 50% of (200, 100, 50) = (100, 50, 25)
  const top2 = (3 * 11 + 5) * 4;
  assert.equal(ringOut[top2], 100);
  assert.equal(ringOut[top2 + 1], 50);
  assert.equal(ringOut[top2 + 2], 25);
  assert.equal(ringOut[top2 + 3], 255);
  // Distance 2 bottom (5, 7) must be empty because direction="noBottom"
  assert.equal(ringOut[(7 * 11 + 5) * 4 + 3], 0);

  const cap = await probeWebGpuCapability();
  if (cap.available) {
    try {
      const gpuRes = await renderFramesWithBackend(recipe, undefined, { backend: "webgpu" });
      assert.equal(gpuRes.backendInfo.actualBackend, "webgpu");
      for (let i = 0; i < cpuFrames.length; i++) {
        assert.equal(
          Buffer.from(gpuRes.frames[i]!).equals(Buffer.from(cpuFrames[i]!)),
          true,
          `WebGPU outline frame ${i} must match CPU byte-for-byte`,
        );
      }
    } finally {
      disposeSharedGpuSession();
    }
  }
});

test("new P7 nodes (polar, pixelClean, smear, extrude2d, normalLight, caustics, blobify) and upgrades (atkinson dither, cellular border) work deterministically", () => {
  const ctx = makeCtx(32, 32, 404, "n7", 0, 8);

  // 1. caustics: seamless loop + static cache classification when speed=0 vs speed>0
  const causticsSpec = getNodeSpec("caustics")!;
  for (const style of ["caustics", "flow", "shard"] as const) {
    const f0 = causticsSpec.run(
      {},
      {
        style,
        scale: 16,
        octaves: 2,
        warp: 0.1,
        sharpness: 3,
        speed: 1,
        flowX: 0,
        flowY: 0,
        angle: 15,
        loop: true,
        contrast: 1.2,
        brightness: 1,
        threshold: 0,
      },
      makeCtx(24, 24, 42, `c_${style}`, 0, 8),
    );
    const f4 = causticsSpec.run(
      {},
      {
        style,
        scale: 16,
        octaves: 2,
        warp: 0.1,
        sharpness: 3,
        speed: 1,
        flowX: 0,
        flowY: 0,
        angle: 15,
        loop: true,
        contrast: 1.2,
        brightness: 1,
        threshold: 0,
      },
      makeCtx(24, 24, 42, `c_${style}`, 4, 8),
    );
    assert.equal(Buffer.from(f0).equals(Buffer.from(f4)), false, `${style} should animate over frames`);
  }

  const cacheGraph = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 4,
    fps: 12,
    seed: 5,
    palette: ["#000000", "#FFFFFF"],
    nodes: [
      { id: "c_static", type: "caustics", params: { speed: 0 } },
      { id: "c_anim", type: "caustics", params: { speed: 1 } },
      { id: "out", type: "blend", inputs: { base: "c_static", layer: "c_anim" } },
    ],
    output: "out",
  });
  assert.equal(cacheGraph.effect, "graph");
  const staticSet = getStaticNodeIds(getCompiledGraph(cacheGraph));
  assert.equal(staticSet.has("c_static"), true);
  assert.equal(staticSet.has("c_anim"), false);
  const cachedRenderer = createRendererWithStats(cacheGraph);
  for (let i = 0; i < 4; i++) cachedRenderer.render(i);
  assert.equal(cachedRenderer.stats.nodeEvalCounts.c_static, 1);
  assert.equal(cachedRenderer.stats.nodeEvalCounts.c_anim, 4);

  // 2. polar, smear, extrude2d, normalLight, blobify, pixelClean pipeline
  const circle = getNodeSpec("circle")!.run(
    {},
    { cx: 0.5, cy: 0.45, radius: 0.24, brightness: 0.9, softness: 0 },
    ctx,
  );
  const lit = getNodeSpec("normalLight")!.run(
    { image: circle },
    {
      lightMode: "directional",
      angle: -135,
      elevation: 45,
      lightX: 0.2,
      lightY: 0.2,
      lightZ: 0.4,
      bevelWidth: 5,
      bevelProfile: "circular",
      bumpStrength: 0.5,
      ambient: 0.35,
      diffuse: 0.9,
      specular: 0.35,
      shininess: 16,
      bands: 4,
      outputMode: "lit",
    },
    ctx,
  );
  const normalMap = getNodeSpec("normalLight")!.run(
    { image: circle },
    {
      lightMode: "directional",
      angle: -135,
      elevation: 45,
      lightX: 0.2,
      lightY: 0.2,
      lightZ: 0.4,
      bevelWidth: 5,
      bevelProfile: "circular",
      bumpStrength: 0,
      ambient: 0.35,
      diffuse: 0.9,
      specular: 0,
      shininess: 16,
      bands: 0,
      outputMode: "normalMap",
    },
    ctx,
  );
  assert.ok(normalMap[(14 * 32 + 16) * 4 + 2]! > 128, "normalMap Z channel should face viewer (>128)");

  const extruded = getNodeSpec("extrude2d")!.run(
    { image: lit },
    {
      angle: 90,
      depth: 4,
      colorMode: "clone",
      shadeStart: 0.7,
      shadeEnd: 0.3,
      shadowAlpha: 0.6,
      bevelHighlight: 0.35,
      alphaThreshold: 0.1,
      extrudeOnly: false,
    },
    ctx,
  );
  const smeared = getNodeSpec("smear")!.run(
    { image: extruded },
    {
      angle: 180,
      length: 6,
      spread: 10,
      steps: 8,
      decay: 1,
      decayMode: "alpha",
      brightProportional: false,
      trailOnly: false,
    },
    ctx,
  );
  const polarTwirl = getNodeSpec("polar")!.run(
    { image: smeared },
    {
      mode: "twirl",
      cx: 0.5,
      cy: 0.5,
      radius: 0.45,
      angle: 10,
      twist: 0.5,
      distMode: "linear",
      tileX: 1,
      tileY: 1,
      radialOffset: 0,
      mix: 1,
      boundary: "transparent",
    },
    ctx,
  );
  const cleaned = getNodeSpec("pixelClean")!.run(
    { image: polarTwirl },
    {
      deCorner: "double",
      deStray: "strayOnly",
      fillPinhole: true,
      tolerance: 0.04,
      iterations: 1,
    },
    ctx,
  );
  const blobbed = getNodeSpec("blobify")!.run(
    { image: cleaned },
    { radius: 2, threshold: 0.35, feather: 0 },
    ctx,
  );
  assert.ok(blobbed.some((v, idx) => idx % 4 === 3 && v === 255));

  // 3. Atkinson & Floyd-Steinberg error-diffusion dithering preserve strict palette colors
  const grad = getNodeSpec("gradient")!.run(
    {},
    {
      mode: "linear",
      angle: 45,
      cx: 0.5,
      cy: 0.5,
      radius: 0.5,
      startValue: 0,
      endValue: 1,
      repeat: "clamp",
      alpha: 1,
    },
    ctx,
  );
  const palSet = new Set(ctx.palette.map((c) => `${c[0]},${c[1]},${c[2]}`));
  for (const pat of ["atkinson", "floydSteinberg"] as const) {
    const dithered = getNodeSpec("dither")!.run(
      { image: grad },
      {
        pattern: pat,
        colorMode: "palette",
        contrast: 2,
        steps: 4,
        scale: 1,
        gamma: 1,
        invert: false,
        alphaThreshold: 0,
      },
      ctx,
    );
    for (let o = 0; o < dithered.length; o += 4) {
      assert.ok(palSet.has(`${dithered[o]},${dithered[o + 1]},${dithered[o + 2]}`));
    }
  }

  // 4. cellular metric="border" generates crisp cell borders
  const borderImg = getNodeSpec("cellular")!.run(
    {},
    {
      scale: 12,
      metric: "border",
      jitter: 0.85,
      offsetX: 0,
      offsetY: 0,
      flowX: 0,
      flowY: 0,
      loop: true,
      period: 4,
      invert: true,
      contrast: 1.5,
      brightness: 1,
      threshold: 0.3,
    },
    ctx,
  );
  assert.ok(borderImg.some((v, idx) => idx % 4 === 3 && v === 255));
});

test("JASC-PAL (.pal), LoSpec JSON (.json), and 8-digit .hex palette imports work cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p7-pal-"));
  try {
    const palFile = path.join(tmpDir, "retro.pal");
    fs.writeFileSync(
      palFile,
      "JASC-PAL\r\n0100\r\n4\r\n16 24 40\r\n40 88 136\r\n102 200 232\r\n255 248 216\r\n",
      "utf8",
    );
    const importedPal = importPaletteFile(palFile, tmpDir);
    assert.equal(importedPal.format, "pal");
    assert.deepEqual(importedPal.colors, ["#101828", "#285888", "#66C8E8", "#FFF8D8"]);

    const lospecFile = path.join(tmpDir, "lospec.json");
    fs.writeFileSync(
      lospecFile,
      JSON.stringify({
        name: "Arcane Relic",
        author: "PixelFX",
        colors: ["120826", "#4b228a", "6bf0ff", "#FFFFFF"],
      }),
      "utf8",
    );
    const importedJson = importPaletteFile(lospecFile, tmpDir);
    assert.equal(importedJson.format, "json");
    assert.equal(importedJson.name, "Arcane Relic");
    assert.deepEqual(importedJson.colors, ["#120826", "#4B228A", "#6BF0FF", "#FFFFFF"]);

    const hex8File = path.join(tmpDir, "rgba.hex");
    fs.writeFileSync(hex8File, "; 8-digit hex\n#112233FF\nAABBCC80\n", "utf8");
    const importedHex8 = importPaletteFile(hex8File, tmpDir);
    assert.deepEqual(importedHex8.colors, ["#112233", "#AABBCC"]);

    // CLI palette-import test
    const cliRes = runCli(["palette-import", palFile, "--compact"]);
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliParsed = JSON.parse(cliRes.stdout.trim()) as { ok: boolean; colorCount: number };
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.colorCount, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("export trim, integer scale, atlas extrude, persistent WorkerPool, and CLI --help/--version/--set/--seed work cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p7-cli-"));
  try {
    // 1. CLI --help and --version emit valid JSON with exit 0
    for (const flag of ["--help", "-h", "help", "--version", "-v", "version"]) {
      const res = runCli([flag]);
      assert.equal(res.status, 0, `flag ${flag} failed: ${res.stderr}`);
      const payload = JSON.parse(res.stdout.trim()) as { ok: boolean; name: string; version: string };
      assert.equal(payload.ok, true);
      assert.equal(payload.name, "pixelfx");
      assert.equal(payload.version, "0.2.0");
    }

    // 2. Union BBox trim + integer 2x upscale + inline --seed & repeatable --set on CLI render
    const outTrimScaled = path.join(tmpDir, "trimmed_scaled");
    const renderRes = runCli([
      "render",
      "presets/hit_spark.json",
      "--out",
      outTrimScaled,
      "--trim",
      "--scale",
      "2",
      "--seed",
      "999",
      "--set",
      "impact_ring.softness=0.1",
      "--set",
      "sparks.count=12",
      "--engines",
      "godot4",
      "--atlas-padding",
      "2",
      "--atlas-extrude",
      "--compact",
    ]);
    assert.equal(renderRes.status, 0, renderRes.stderr);
    const renderJson = JSON.parse(renderRes.stdout.trim()) as { ok: boolean; seed: number };
    assert.equal(renderJson.ok, true);
    assert.equal(renderJson.seed, 999);

    const meta = JSON.parse(
      fs.readFileSync(path.join(outTrimScaled, "metadata.json"), "utf8"),
    ) as {
      frameWidth: number;
      frameHeight: number;
      sourceFrameWidth: number;
      sourceFrameHeight: number;
      scale: number;
      trim: { x: number; y: number; width: number; height: number };
    };
    assert.equal(meta.sourceFrameWidth, 64);
    assert.equal(meta.sourceFrameHeight, 64);
    assert.equal(meta.scale, 2);
    assert.ok(meta.trim.width < 64 && meta.trim.height < 64);
    assert.equal(meta.frameWidth, meta.trim.width * 2);
    assert.equal(meta.frameHeight, meta.trim.height * 2);

    const frame0Png = PNG.sync.read(fs.readFileSync(path.join(outTrimScaled, "frames/00.png")));
    assert.equal(frame0Png.width, meta.frameWidth);
    assert.equal(frame0Png.height, meta.frameHeight);

    // 3. Verify 1px edge extrusion in composeGridAtlas
    const solidFrame = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < solidFrame.length; i += 4) {
      solidFrame[i] = 0xaa;
      solidFrame[i + 1] = 0xbb;
      solidFrame[i + 2] = 0xcc;
      solidFrame[i + 3] = 255;
    }
    const atlas = composeGridAtlas([solidFrame, solidFrame], 4, 4, {
      columns: 2,
      padding: 2,
      extrude: true,
    });
    // Frame 0 is at x=0..3, frame 1 is at x=6..9; gutter x=4 must clamp frame 0 right edge, x=5 clamps frame 1 left edge!
    assert.equal(atlas.rgba[(1 * atlas.textureWidth + 4) * 4], 0xaa);
    assert.equal(atlas.rgba[(1 * atlas.textureWidth + 5) * 4], 0xaa);

    // 4. Persistent WorkerPool reuses workers cleanly across multiple sequential/parallel tasks
    const pool = createWorkerPool(2);
    try {
      const shockRaw = loadRawRecipeFile("examples/shockwave.json", process.cwd()).raw;
      const [c1, c2, c3] = await Promise.all([
        pool.renderChunk(shockRaw, new Map(), [0, 1, 2]),
        pool.renderChunk(shockRaw, new Map(), [3, 4, 5]),
        pool.renderChunk(shockRaw, new Map(), [6, 7, 8]),
      ]);
      assert.equal(c1.length + c2.length + c3.length, 9);
    } finally {
      await pool.close();
    }

    // 5. Batch with persistent worker pool produces exact outputs
    const batchRes = await runBatchManifestAsync(
      {
        tasks: [
          { id: "vortex", recipe: path.resolve("presets/arcane_vortex.json"), outDir: "b_vortex" },
          { id: "relic", recipe: path.resolve("presets/rune_relic.json"), outDir: "b_relic" },
        ],
      },
      tmpDir,
      { outBaseDir: tmpDir, workers: 2 },
    );
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.succeeded, 2);

    // 6. Both new presets render deterministically and loop cleanly
    for (const presetPath of ["presets/arcane_vortex.json", "presets/rune_relic.json"]) {
      const loaded = loadRawRecipeFile(presetPath, process.cwd());
      const validated = validateRecipeValue(loaded.raw, presetPath, loaded.recipeDir);
      const report = analyzeRecipe(validated.recipe, validated.assets, "all");
      assert.equal(report.summary.emptyFrames.length, 0, `${presetPath} must have no empty frames`);
      assert.equal(report.summary.edgeTouchingFrames.length, 0, `${presetPath} must not clip canvas borders`);
      assert.equal(
        report.loopSeam.status,
        "ok",
        `${presetPath} loopSeam failed: ${report.loopSeam.warnings.join("; ")}`,
      );
    }

    // Verify computeUnionBoundingBox safety on empty frames
    const empty = new Uint8Array(8 * 8 * 4);
    assert.deepEqual(computeUnionBoundingBox([empty], 8, 8), { x: 0, y: 0, width: 8, height: 8 });
    assert.throws(() => transformFramesForExport([empty], 8, 8, { scale: 9 }), RangeError);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
