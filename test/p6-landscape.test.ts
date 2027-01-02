import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { analyzeFrames } from "../src/inspect.ts";
import { describeNode, getNodeSpec } from "../src/nodes/index.ts";
import type { NodeEvalContext, PaletteRgb } from "../src/nodes/index.ts";
import { getBuiltinPalette, searchBuiltinPalettes } from "../src/palettes.ts";
import { searchPresets } from "../src/presets.ts";
import { getCompiledGraph, hexToRgb, parseRecipe } from "../src/recipe.ts";
import type { GraphRecipe } from "../src/recipe.ts";
import {
  createRendererWithStats,
  getStaticNodeIds,
  renderFrame,
  renderFrames,
} from "../src/render.ts";

const CLI_PATH = path.resolve("src/cli.ts");

const LANDSCAPE_PALETTE: PaletteRgb = [
  hexToRgb("#041D22"),
  hexToRgb("#0B3D42"),
  hexToRgb("#16615B"),
  hexToRgb("#86744A"),
  hexToRgb("#FCE08A"),
  hexToRgb("#FFF9DC"),
];

const LANDSCAPE_PRESETS = [
  "sunbreak_clouds",
  "alpine_lake",
  "moonlit_coast",
  "granite_valley",
  "pastel_dusk_lake",
  "starry_fjord",
  "sunset_lighthouse",
] as const;

function makeCtx(
  width: number,
  height: number,
  opts?: {
    readonly seed?: number;
    readonly nodeId?: string;
    readonly frameIndex?: number;
    readonly frameCount?: number;
    readonly palette?: PaletteRgb;
  },
): NodeEvalContext {
  return {
    size: Math.min(width, height),
    width,
    height,
    seed: opts?.seed ?? 7319,
    nodeId: opts?.nodeId ?? "test_node",
    palette: opts?.palette ?? LANDSCAPE_PALETTE,
    frameIndex: opts?.frameIndex ?? 0,
    frameCount: opts?.frameCount ?? 16,
  };
}

function getPx(buf: Uint8Array, w: number, x: number, y: number): [number, number, number, number] {
  const o = (y * w + x) * 4;
  return [buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!];
}

function setPx(
  buf: Uint8Array,
  w: number,
  x: number,
  y: number,
  rgba: readonly [number, number, number, number],
): void {
  const o = (y * w + x) * 4;
  buf[o] = rgba[0];
  buf[o + 1] = rgba[1];
  buf[o + 2] = rgba[2];
  buf[o + 3] = rgba[3];
}

test("expanded 64-node graph limit accepts 64 nodes and rejects 65", () => {
  const makeNodes = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `n${i}`,
      type: i === 0 ? "circle" : "levels",
      inputs: i === 0 ? {} : { image: `n${i - 1}` },
    }));

  const ok64 = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 1,
    palette: ["#000000", "#FFFFFF"],
    nodes: makeNodes(64),
    output: "n63",
  });
  assert.equal(ok64.effect, "graph");
  assert.equal(ok64.nodes.length, 64);

  assert.throws(
    () =>
      parseRecipe({
        effect: "graph",
        size: 16,
        frames: 1,
        fps: 12,
        seed: 1,
        palette: ["#000000", "#FFFFFF"],
        nodes: makeNodes(65),
        output: "n64",
      }),
    /between 1 and 64/,
  );
});

test("extended blend modes and transform flipX/flipY work cleanly without mutating inputs", () => {
  const ctx = makeCtx(4, 4);
  const base = new Uint8Array(4 * 4 * 4);
  const layer = new Uint8Array(4 * 4 * 4);
  setPx(base, 4, 0, 0, [64, 128, 192, 255]);
  setPx(layer, 4, 0, 0, [200, 100, 50, 255]);

  const blendSpec = getNodeSpec("blend")!;
  for (const mode of [
    "overlay",
    "softLight",
    "hardLight",
    "darken",
    "lighten",
    "subtract",
    "colorDodge",
  ]) {
    const out = blendSpec.run({ base, layer }, { mode, opacity: 1 }, ctx);
    const px = getPx(out, 4, 0, 0);
    assert.equal(px[3], 255, `${mode} should stay opaque`);
    if (mode === "darken") {
      assert.deepEqual(px.slice(0, 3), [64, 100, 50]);
    } else if (mode === "lighten") {
      assert.deepEqual(px.slice(0, 3), [200, 128, 192]);
    } else if (mode === "subtract") {
      assert.deepEqual(px.slice(0, 3), [0, 28, 142]);
    }
  }

  // Transform flipX / flipY
  const tSrc = new Uint8Array(4 * 4 * 4);
  setPx(tSrc, 4, 0, 0, [255, 10, 20, 255]);
  const snap = Buffer.from(tSrc);
  const tSpec = getNodeSpec("transform")!;
  const flipped = tSpec.run(
    { image: tSrc },
    {
      offsetX: 0,
      offsetY: 0,
      angle: 0,
      scaleX: 1,
      scaleY: 1,
      anchorX: 0.5,
      anchorY: 0.5,
      flipX: true,
      flipY: true,
      boundary: "transparent",
    },
    ctx,
  );
  assert.equal(Buffer.from(tSrc).equals(snap), true, "transform must not mutate input");
  assert.deepEqual(getPx(flipped, 4, 3, 3), [255, 10, 20, 255]);
  assert.equal(getPx(flipped, 4, 0, 0)[3], 0);
});

test("dither supports graphic screentone patterns, palette-native nearest-2 matching, RGB steps, and alpha screen-door", () => {
  const w = 16;
  const h = 8;
  const grad = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = Math.round((x / (w - 1)) * 255);
      setPx(grad, w, x, y, [v, Math.round(v * 0.8), 255 - v, Math.round((y / (h - 1)) * 255)]);
    }
  }
  const snap = Buffer.from(grad);
  const spec = getNodeSpec("dither")!;
  assert.match(describeNode(spec).palette.behavior, /screentone\/ordered dithering/);

  const allowed = new Set(LANDSCAPE_PALETTE.map((c) => `${c[0]},${c[1]},${c[2]}`));
  for (const pattern of [
    "bayer2",
    "bayer4",
    "bayer8",
    "checker",
    "dots",
    "screentone",
    "hatch45",
    "hatch135",
    "crosshatch",
    "stripes",
    "noise",
  ]) {
    const outLum = spec.run(
      { image: grad },
      {
        pattern,
        colorMode: "luminance",
        contrast: 2.2,
        steps: 4,
        scale: 1,
        gamma: 1,
        invert: false,
        alphaThreshold: 0,
      },
      makeCtx(w, h),
    );
    for (let o = 0; o < outLum.length; o += 4) {
      if (outLum[o + 3] === 0) continue;
      assert.ok(
        allowed.has(`${outLum[o]},${outLum[o + 1]},${outLum[o + 2]}`),
        `pattern ${pattern} emitted non-palette color`,
      );
    }
  }

  // Perceptual nearest-2 RGB palette matching
  const outPal = spec.run(
    { image: grad },
    {
      pattern: "screentone",
      colorMode: "palette",
      contrast: 2,
      steps: 4,
      scale: 1,
      gamma: 1,
      invert: false,
      alphaThreshold: 0,
    },
    makeCtx(w, h),
  );
  for (let o = 0; o < outPal.length; o += 4) {
    if (outPal[o + 3] === 0) continue;
    assert.ok(allowed.has(`${outPal[o]},${outPal[o + 1]},${outPal[o + 2]}`));
  }

  // Screen-door alpha mode outputs strictly 0 or 255 alpha while preserving RGB
  const outAlpha = spec.run(
    { image: grad },
    {
      pattern: "dots",
      colorMode: "alpha",
      contrast: 1.8,
      steps: 4,
      scale: 1,
      gamma: 1,
      invert: false,
      alphaThreshold: 0,
    },
    makeCtx(w, h),
  );
  let zeroA = 0;
  let fullA = 0;
  for (let o = 0; o < outAlpha.length; o += 4) {
    const a = outAlpha[o + 3]!;
    assert.ok(a === 0 || a === 255, `alpha mode must output binary alpha (got ${a})`);
    if (a === 0) zeroA++;
    else fullA++;
  }
  assert.ok(zeroA > 0 && fullA > 0);
  assert.equal(Buffer.from(grad).equals(snap), true, "dither must not mutate input");
});

test("sky, cumulus, and ridge generate deterministic full/layered landscape elements with seamless looping", () => {
  const skySpec = getNodeSpec("sky")!;
  assert.match(describeNode(skySpec).palette.behavior, /zenith-to-horizon/);
  const skySmooth = skySpec.run(
    {},
    {
      horizonY: 0.8,
      angle: -15,
      curve: 1,
      mode: "smooth",
      ditherPattern: "bayer4",
      ditherContrast: 2,
      sunX: 0.2,
      sunY: 0.2,
      sunGlow: 0.5,
      sunRadius: 0.5,
      hazeStrength: 0.2,
      hazeHeight: 0.15,
      invert: false,
    },
    makeCtx(48, 24),
  );
  // Full opaque sky, brighter near sun/horizon than dark zenith corner
  for (let o = 0; o < skySmooth.length; o += 4) {
    assert.equal(skySmooth[o + 3], 255);
  }
  assert.notDeepEqual(getPx(skySmooth, 48, 47, 0), getPx(skySmooth, 48, 9, 4));

  // Cumulus loop periodicity: frameIndex=0 and frameIndex=frameCount wrap identically!
  const cumSpec = getNodeSpec("cumulus")!;
  const cumParams = {
    shape: "bank",
    baseY: 0.6,
    bottomY: 0.85,
    height: 0.4,
    slope: -0.25,
    coverage: 0.6,
    puffScale: 16,
    billow: 0.75,
    octaves: 3,
    internalLobes: 0.6,
    lightX: 0.15,
    lightY: 0.18,
    rimWidth: 0.3,
    contrast: 1.2,
    sunGapX: 0.15,
    sunGapY: 0.18,
    sunGapRadius: 0.18,
    edgeSoftness: 0,
    outputMode: "shaded",
    offsetX: 0,
    offsetY: 0,
    flowX: 1,
    flowY: 0,
    loop: true,
    period: 4,
  };
  const c0 = Buffer.from(cumSpec.run({}, cumParams, makeCtx(48, 24, { frameIndex: 0, frameCount: 8 })));
  const cWrap = Buffer.from(cumSpec.run({}, cumParams, makeCtx(48, 24, { frameIndex: 8, frameCount: 8 })));
  const cMid = Buffer.from(cumSpec.run({}, cumParams, makeCtx(48, 24, { frameIndex: 4, frameCount: 8 })));
  assert.equal(c0.equals(cWrap), true, "cumulus loop=true must wrap bit-for-bit across period");
  assert.equal(c0.equals(cMid), false, "cumulus flowX=1 must animate across frames");
  // Below bottomY=0.85 (row 23 of 24) stays completely transparent
  assert.equal(getPx(c0, 48, 24, 23)[3], 0);

  // Ridge styles & seamless loop
  const ridgeSpec = getNodeSpec("ridge")!;
  const ridgeBase = {
    horizonY: 0.72,
    bottomY: 0.85,
    amplitude: 0.3,
    slope: 0.1,
    scale: 20,
    octaves: 4,
    roughness: 0.52,
    style: "ridged",
    shading: "lit",
    snowLine: 0,
    valleyX: 0.5,
    valleyWidth: 0.38,
    lightSide: -0.7,
    rimStrength: 0.5,
    fogBottom: 0.3,
    invert: false,
    offsetX: 0,
    flowX: 1,
    loop: true,
    period: 4,
  };
  const r0 = Buffer.from(ridgeSpec.run({}, ridgeBase, makeCtx(48, 24, { frameIndex: 0, frameCount: 8 })));
  const rWrap = Buffer.from(ridgeSpec.run({}, ridgeBase, makeCtx(48, 24, { frameIndex: 8, frameCount: 8 })));
  const rMid = Buffer.from(ridgeSpec.run({}, ridgeBase, makeCtx(48, 24, { frameIndex: 4, frameCount: 8 })));
  assert.equal(r0.equals(rWrap), true, "ridge loop=true must wrap bit-for-bit across period");
  assert.equal(r0.equals(rMid), false);
  assert.equal(getPx(r0, 48, 24, 23)[3], 0, "ridge must clip cleanly below bottomY");

  // Painterly cumulus closed shapes (floating, ribbon, parted) loop bit-for-bit across period
  for (const shape of ["floating", "ribbon", "parted"] as const) {
    const pShape = {
      ...cumParams,
      shape,
      baseY: shape === "parted" ? 0.52 : 0.35,
      lightY: 0.75,
      sunGapX: 0.5,
      sunGapY: 0.55,
      sunGapRadius: shape === "parted" ? 0.35 : 0,
    };
    const s0 = Buffer.from(cumSpec.run({}, pShape, makeCtx(48, 24, { frameIndex: 0, frameCount: 8 })));
    const sWrap = Buffer.from(cumSpec.run({}, pShape, makeCtx(48, 24, { frameIndex: 8, frameCount: 8 })));
    const sMid = Buffer.from(cumSpec.run({}, pShape, makeCtx(48, 24, { frameIndex: 4, frameCount: 8 })));
    assert.equal(s0.equals(sWrap), true, `cumulus shape=${shape} must wrap bit-for-bit`);
    assert.equal(s0.equals(sMid), false, `cumulus shape=${shape} must animate`);
  }

  // Painterly ridge styles (alpine, mesa, canyon) + snowLine loop bit-for-bit
  for (const style of ["alpine", "mesa", "canyon"] as const) {
    const pRidge = {
      ...ridgeBase,
      style,
      shading: "painterly",
      snowLine: style === "alpine" ? 0.5 : 0,
    };
    const a0 = Buffer.from(ridgeSpec.run({}, pRidge, makeCtx(48, 24, { frameIndex: 0, frameCount: 8 })));
    const aWrap = Buffer.from(ridgeSpec.run({}, pRidge, makeCtx(48, 24, { frameIndex: 8, frameCount: 8 })));
    assert.equal(a0.equals(aWrap), true, `ridge style=${style} must wrap bit-for-bit`);
  }
});

test("treeline, celestial, dotted sparkle, and glassy reflect produce painterly pixel features and cache accurately", () => {
  // 1. treeline: all 4 styles, vista gap, clipping, and seamless horizontal looping
  const treeSpec = getNodeSpec("treeline")!;
  const treeBase = {
    baseY: 0.72,
    bottomY: 0.75,
    density: 0.8,
    treeHeight: 16,
    heightVar: 0.5,
    hillAmp: 0.08,
    gapCenter: 0.5,
    gapWidth: 0.35,
    style: "mixed",
    lightSide: -0.7,
    fogBottom: 0.2,
    offsetX: 0,
    flowX: 1,
    loop: true,
    period: 4,
  };
  const t0 = Buffer.from(treeSpec.run({}, treeBase, makeCtx(64, 32, { frameIndex: 0, frameCount: 8 })));
  const tWrap = Buffer.from(treeSpec.run({}, treeBase, makeCtx(64, 32, { frameIndex: 8, frameCount: 8 })));
  const tMid = Buffer.from(treeSpec.run({}, treeBase, makeCtx(64, 32, { frameIndex: 4, frameCount: 8 })));
  assert.equal(t0.equals(tWrap), true, "treeline loop=true must wrap bit-for-bit");
  assert.equal(t0.equals(tMid), false, "treeline flowX=1 must animate");
  // Below bottomY=0.75 stays transparent; center vista gap (x=32, y=22) stays open
  assert.equal(getPx(t0, 64, 8, 30)[3], 0);
  assert.equal(getPx(t0, 64, 32, 22)[3], 0);
  for (const style of ["conifer", "deciduous", "rocks"] as const) {
    const buf = treeSpec.run({}, { ...treeBase, style, gapWidth: 0, flowX: 0 }, makeCtx(48, 32));
    let opaque = 0;
    for (let o = 3; o < buf.length; o += 4) if (buf[o]! > 0) opaque++;
    assert.ok(opaque > 40, `treeline style=${style} should render opaque pixels`);
  }

  // 2. celestial: palette-native sun, fullMoon, crescent with stepped concentric halo rings
  const celSpec = getNodeSpec("celestial")!;
  assert.match(describeNode(celSpec).palette.behavior, /sun\/moon disc/);
  const crescent = celSpec.run(
    {},
    {
      cx: 0.5,
      cy: 0.5,
      radius: 0.16,
      kind: "crescent",
      phase: 0.45,
      crescentAngle: 0,
      haloRings: 2,
      haloScale: 2.4,
      haloOpacity: 0.45,
      craterDetail: 0,
    },
    makeCtx(48, 48),
  );
  // Left edge of crescent disc is bright opaque; right carved side shows translucent halo ring; far corner transparent
  assert.equal(getPx(crescent, 48, 19, 24)[3], 255);
  assert.ok(getPx(crescent, 48, 28, 24)[3]! > 0 && getPx(crescent, 48, 28, 24)[3]! < 255);
  assert.equal(getPx(crescent, 48, 0, 0)[3], 0);

  // 3. sparkle dotted style renders 1px-gapped dotted crosses / diamonds / pinpoints
  const spSpec = getNodeSpec("sparkle")!;
  const dotted = spSpec.run(
    {},
    {
      count: 24,
      sizeMin: 1,
      sizeMax: 4,
      points: "four",
      style: "dotted",
      margin: 0.08,
      duty: 0.9,
      twinkleSpeed: 1,
      loop: true,
      brightness: 1,
      softness: 0.2,
    },
    makeCtx(64, 32),
  );
  let litPx = 0;
  for (let o = 3; o < dotted.length; o += 4) if (dotted[o]! > 0) litPx++;
  assert.ok(litPx > 12, "dotted sparkle should emit visible starry pixels");

  // 4. static cache classifies static celestial and static treeline as static, flowing treeline as dynamic
  const cacheRecipe = parseRecipe({
    effect: "graph",
    width: 32,
    height: 24,
    frames: 4,
    fps: 8,
    seed: 1,
    palette: ["#112233", "#FFFFFF"],
    nodes: [
      { id: "moon", type: "celestial", params: { kind: "crescent" } },
      { id: "static_trees", type: "treeline", params: { flowX: 0 } },
      { id: "moving_trees", type: "treeline", params: { flowX: 1, loop: true } },
      { id: "c1", type: "blend", inputs: { base: "moon", layer: "static_trees" } },
      { id: "out", type: "blend", inputs: { base: "c1", layer: "moving_trees" } },
    ],
    output: "out",
  }) as GraphRecipe;
  const staticIds = getStaticNodeIds(getCompiledGraph(cacheRecipe));
  assert.equal(staticIds.has("moon"), true);
  assert.equal(staticIds.has("static_trees"), true);
  assert.equal(staticIds.has("c1"), true);
  assert.equal(staticIds.has("moving_trees"), false);
  assert.equal(staticIds.has("out"), false);
});

test("godRays physically occludes sun behind cloud mask and casts shadow shafts, and rimLight illuminates sun-facing edge", () => {
  const w = 48;
  const h = 32;
  // Build an occluder wall covering the right half & lower half of a sun at (10, 10)
  const occ = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y >= 16 && x >= 6 && x <= 26) {
        setPx(occ, w, x, y, [80, 80, 80, 255]);
      }
    }
  }

  const godSpec = getNodeSpec("godRays")!;
  const occludedSun = godSpec.run(
    { occluder: occ },
    {
      cx: 10 / (w - 1),
      cy: 10 / (h - 1),
      sunRadius: 0.25,
      samples: 24,
      length: 0.9,
      decay: 0.96,
      intensity: 1.1,
      alphaThreshold: 0.3,
      lightWrap: 0.2,
      mode: "occludedSun",
    },
    makeCtx(w, h),
  );
  // Open sky right at the sun core (10, 10) is blazing bright
  assert.ok(getPx(occludedSun, w, 10, 10)[0]! > 220);
  // Deep inside solid occluder (14, 26) stays dark (sun physically tucked behind occluder!)
  assert.ok(getPx(occludedSun, w, 14, 26)[0]! < 80);

  const shadow = godSpec.run(
    { occluder: occ },
    {
      cx: 10 / (w - 1),
      cy: 10 / (h - 1),
      sunRadius: 0.2,
      samples: 24,
      length: 0.9,
      decay: 0.96,
      intensity: 1.2,
      alphaThreshold: 0.3,
      lightWrap: 0,
      mode: "shadow",
    },
    makeCtx(w, h),
  );
  // Unobstructed sky above sun stays near white (neutral for multiply), while area behind occluder is darkened
  assert.ok(getPx(shadow, w, 40, 4)[0]! > 235);
  assert.ok(getPx(shadow, w, 14, 30)[0]! < 200);

  // rimLight: illuminate top-left facing rim of the rectangular occluder block
  const rimSpec = getNodeSpec("rimLight")!;
  const rim = rimSpec.run(
    { image: occ },
    {
      lightMode: "directional",
      angle: -135,
      lightX: 0.1,
      lightY: 0.1,
      width: 3,
      wrap: 0.1,
      softness: 0.2,
      threshold: 0.1,
      intensity: 1,
      shadowStrength: 0.35,
      outputMode: "rim",
    },
    makeCtx(w, h),
  );
  // Top-left corner (6, 16) faces upper-left light -> bright rim; bottom-right corner (26, 31) faces away -> dark
  assert.ok(getPx(rim, w, 6, 16)[0]! > 160);
  assert.equal(getPx(rim, w, 26, 31)[0], 0);
});

test("reflect, bloom, chromaticAberration, vignette, and colorAdjust preserve invariants and produce expected optical effects", () => {
  const w = 32;
  const h = 32;
  const scene = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Bright sun dot at (16, 8) over dark blue sky
      const isSun = Math.hypot(x - 16, y - 8) <= 3;
      setPx(scene, w, x, y, isSun ? [255, 240, 200, 255] : [20, 45, 70, 255]);
    }
  }

  // reflect preserves everything above horizonY and mirrors below
  const reflectOut = getNodeSpec("reflect")!.run(
    { image: scene },
    {
      horizonY: 0.5,
      squish: 1,
      waveAmp: 2,
      waveFreq: 3,
      waveSpeed: 1,
      loop: true,
      dampening: 0.2,
      haze: 0.1,
      hazeHeight: 0.2,
      glintStrength: 0.5,
      glintX: 0.5,
      glintWidth: 0.3,
      horizonLine: 0.3,
      rippleStyle: "wavy",
    },
    makeCtx(w, h),
  );
  assert.deepEqual(getPx(reflectOut, w, 16, 8), [255, 240, 200, 255], "above horizon must stay intact");
  // Reflected sun appears near row 23 around x=16 (much brighter than dark sky [20, 45, 70])
  let maxReflLum = 0;
  for (let x = 12; x <= 20; x++) {
    maxReflLum = Math.max(maxReflLum, getPx(reflectOut, w, x, 23)[0]!);
  }
  assert.ok(maxReflLum > 120, `expected bright reflection in water, got ${maxReflLum}`);

  // glassy reflect keeps mirror reflection crystal clear with subtle dashes
  const glassyOut = getNodeSpec("reflect")!.run(
    { image: scene },
    {
      horizonY: 0.5,
      squish: 1,
      waveAmp: 1.5,
      waveFreq: 3,
      waveSpeed: 1,
      loop: true,
      dampening: 0.12,
      haze: 0.1,
      hazeHeight: 0.2,
      glintStrength: 0.45,
      glintX: 0.5,
      glintWidth: 0.3,
      horizonLine: 0.2,
      rippleStyle: "glassy",
    },
    makeCtx(w, h),
  );
  assert.deepEqual(getPx(glassyOut, w, 16, 8), [255, 240, 200, 255]);
  assert.ok(getPx(glassyOut, w, 16, 23)[0]! > 150, "glassy reflection should preserve crisp sun mirror");

  // bloom spreads warm halo around bright sun pixel without brightening far dark corners
  const bloomOut = getNodeSpec("bloom")!.run(
    { image: scene },
    {
      threshold: 0.7,
      knee: 0.1,
      radius: 6,
      intensity: 1,
      saturation: 1.1,
      warmth: 0.2,
      blendMode: "screen",
      bloomOnly: false,
    },
    makeCtx(w, h),
  );
  assert.ok(getPx(bloomOut, w, 21, 8)[0]! > 35, "bloom should spread glow halo past sun radius");

  // chromaticAberration separates R and B horizontally around sharp sun edge
  const caOut = getNodeSpec("chromaticAberration")!.run(
    { image: scene },
    {
      mode: "horizontal",
      strength: 3,
      cx: 0.5,
      cy: 0.5,
      intensity: 1,
      falloff: 1,
      boundary: "clamp",
    },
    makeCtx(w, h),
  );
  const leftEdge = getPx(caOut, w, 13, 8);
  const rightEdge = getPx(caOut, w, 19, 8);
  assert.ok(leftEdge[2]! > leftEdge[0]!, "horizontal CA shifts blue to left of bright edge");
  assert.ok(rightEdge[0]! > rightEdge[2]!, "horizontal CA shifts red to right of bright edge");

  // vignette keeps focal center bright and darkens far corner
  const vigOut = getNodeSpec("vignette")!.run(
    { image: scene },
    { strength: 0.7, radius: 0.4, softness: 0.5, cx: 0.5, cy: 0.25, warmth: 0 },
    makeCtx(w, h),
  );
  assert.deepEqual(getPx(vigOut, w, 16, 8), [255, 240, 200, 255]);
  assert.ok(getPx(vigOut, w, 0, 31)[2]! < 45, "vignette should darken far corner");

  // colorAdjust exposure & temperature shift work cleanly
  const gradeOut = getNodeSpec("colorAdjust")!.run(
    { image: scene },
    {
      brightness: 0.1,
      contrast: 1.1,
      exposure: 1.2,
      saturation: 1.1,
      hue: 0,
      temperature: 0.4,
      tint: 0,
      alpha: 1,
    },
    makeCtx(w, h),
  );
  assert.ok(getPx(gradeOut, w, 2, 2)[0]! > getPx(scene, w, 2, 2)[0]!);
});

test("static subgraph cache classifies static vs animated landscape nodes accurately with byte-for-byte parity", () => {
  const loaded = JSON.parse(
    fs.readFileSync("presets/sunbreak_clouds.json", "utf8"),
  ) as Record<string, unknown>;
  const recipe = parseRecipe(loaded) as GraphRecipe;
  const compiled = getCompiledGraph(recipe);
  const staticIds = getStaticNodeIds(compiled);

  // Sky, background/left/hero/fg static clouds, dither, shadow_rays, rimLight are static!
  for (const id of ["sky_bg", "bg_emerald", "left_cloud", "shadow_rays", "hero_cloud", "hero_rim", "fg_peak"]) {
    assert.equal(staticIds.has(id), true, `${id} should be cached as static`);
  }
  // Animated occluded_sun_raw (keyframed sunRadius) and animated water (waveSpeed=1) MUST stay dynamic!
  for (const id of ["occluded_sun_raw", "occluded_sun", "water", "post_bloom", "out"]) {
    assert.equal(staticIds.has(id), false, `${id} must stay dynamic`);
  }

  const withCache = createRendererWithStats(recipe);
  const noCache = createRendererWithStats(recipe, undefined, { disableCache: true });
  for (const fi of [0, 7, 15]) {
    assert.equal(
      Buffer.from(withCache.render(fi)).equals(Buffer.from(noCache.render(fi))),
      true,
      `frame ${fi} cache parity mismatch`,
    );
  }
  assert.equal(withCache.stats.nodeEvalCounts.sky_bg, 1);
  assert.equal(withCache.stats.nodeEvalCounts.hero_cloud, 1);
  assert.equal(withCache.stats.nodeEvalCounts.water, 3);
});

test("all 7 landscape presets cover all 14 landscape nodes, stay 100% opaque, loop cleanly, and discover via EN/ZH queries", () => {
  const used = new Set<string>();
  for (const name of LANDSCAPE_PRESETS) {
    const raw = JSON.parse(fs.readFileSync(`presets/${name}.json`, "utf8")) as Record<string, unknown>;
    const recipe = parseRecipe(raw) as GraphRecipe;
    const compiled = getCompiledGraph(recipe);
    for (const node of compiled.reachableOrder) {
      used.add(node.type);
    }

    const report = analyzeFrames(recipe);
    assert.equal(report.summary.emptyFrames.length, 0, `${name} must have no empty frames`);
    assert.equal(report.summary.avgCoverage, 1, `${name} must be 100% opaque full-frame`);
    assert.equal(report.loopSeam.status, "ok", `${name} seam: ${report.loopSeam.reason}`);
    assert.equal(report.loopSeam.warnings.length, 0);

    // Confirm real frame-to-frame motion and deterministic out-of-order sampling
    const frames = renderFrames(recipe);
    assert.equal(Buffer.from(frames[0]!).equals(Buffer.from(frames[8]!)), false, `${name} must animate`);
    assert.equal(
      Buffer.from(renderFrame(recipe, 8)).equals(Buffer.from(frames[8]!)),
      true,
      `${name} out-of-order frame mismatch`,
    );
  }

  for (const required of [
    "sky",
    "cumulus",
    "ridge",
    "treeline",
    "landmark",
    "celestial",
    "godRays",
    "rimLight",
    "dither",
    "reflect",
    "bloom",
    "chromaticAberration",
    "vignette",
    "colorAdjust",
  ]) {
    assert.ok(used.has(required), `expected landscape presets to cover "${required}"`);
  }

  // Bilingual discovery for landscape presets & palettes
  assert.ok(searchPresets({ query: "风景" }).length >= 6);
  assert.ok(searchPresets({ query: "landscape", loop: true }).some((p) => p.name === "granite_valley"));
  assert.ok(searchPresets({ query: "手绘", loop: true }).some((p) => p.name === "starry_fjord"));
  assert.ok(searchBuiltinPalettes({ query: "风景" }).length >= 8);
  assert.equal(getBuiltinPalette("emerald_sunbreak").colors.length, 8);
  assert.equal(getBuiltinPalette("pastel_sunset_lake").colors.length, 8);
  assert.equal(getBuiltinPalette("granite_canyon_gold").colors.length, 8);
  assert.equal(getBuiltinPalette("starry_fjord_night").colors.length, 8);
  assert.equal(getBuiltinPalette("storm_lighthouse_dusk").colors.length, 8);

  const cliPresets = spawnSync(
    process.execPath,
    [CLI_PATH, "presets", "--query", "风景", "--compact"],
    { encoding: "utf8" },
  );
  assert.equal(cliPresets.status, 0, cliPresets.stderr);
  const parsed = JSON.parse(cliPresets.stdout.trim()) as { presets: Array<{ name: string }> };
  assert.deepEqual(
    parsed.presets.map((p) => p.name).sort(),
    [
      "alpine_lake",
      "granite_valley",
      "moonlit_coast",
      "pastel_dusk_lake",
      "starry_fjord",
      "sunbreak_clouds",
      "sunset_lighthouse",
    ],
  );
});

test("cumulus storm/cauliflower modes, landmark focal subjects, and reflect rippleContrast/glint phase work seamlessly", () => {
  // 1. Cumulus storm mode creates twin parted banks with open central V-valley and seamless loop
  const stormSpec = getNodeSpec("cumulus")!;
  const stormParams = {
    shape: "storm",
    baseY: 0.56,
    bottomY: 0.68,
    height: 0.62,
    slope: -0.2,
    coverage: 0.74,
    puffScale: 16,
    billow: 0.8,
    octaves: 3,
    internalLobes: 0.6,
    lightX: 0.35,
    lightY: 0.66,
    rimWidth: 0.4,
    underlight: 0.8,
    contrast: 1.15,
    sunGapX: 0.46,
    sunGapY: 0.46,
    sunGapRadius: 0.22,
    edgeSoftness: 0,
    outputMode: "shaded",
    offsetX: 0,
    offsetY: 0,
    flowX: 1,
    flowY: 0,
    loop: true,
    period: 8,
  };
  const st0 = stormSpec.run({}, stormParams, makeCtx(128, 72, { frameIndex: 0, frameCount: 8 }));
  const st4 = stormSpec.run({}, stormParams, makeCtx(128, 72, { frameIndex: 4, frameCount: 8 }));
  const stWrap = stormSpec.run({}, stormParams, makeCtx(128, 72, { frameIndex: 8, frameCount: 8 }));
  assert.equal(Buffer.from(st0).equals(Buffer.from(stWrap)), true, "storm loop must wrap cleanly");
  assert.equal(Buffer.from(st0).equals(Buffer.from(st4)), false, "storm loop must animate");
  // Open sky cleft at top center stays transparent while left/right storm flanks are opaque
  assert.equal(getPx(st0, 128, 59, 2)[3], 0, "storm V-cleft top center should remain open sky");
  assert.equal(getPx(st0, 128, 8, 8)[3], 255, "storm left wing should be opaque");
  assert.equal(getPx(st0, 128, 120, 8)[3], 255, "storm right wing should be opaque");

  // Cauliflower mode wraps seamlessly across tileSpanX
  const caulParams = { ...stormParams, shape: "cauliflower", baseY: 0.64, sunGapRadius: 0 };
  const c0 = stormSpec.run({}, caulParams, makeCtx(128, 72, { frameIndex: 0, frameCount: 8 }));
  const cWrap = stormSpec.run({}, caulParams, makeCtx(128, 72, { frameIndex: 8, frameCount: 8 }));
  assert.equal(Buffer.from(c0).equals(Buffer.from(cWrap)), true, "cauliflower loop must wrap cleanly");

  // Cascade mode builds grounded diagonal backlit cauliflower waves with seamless looping
  const cascParams = {
    ...stormParams,
    shape: "cascade",
    baseY: 0.58,
    bottomY: 0.85,
    slope: -1.7,
    coverage: 0.5,
    sunGapRadius: 0,
  };
  const k0 = stormSpec.run({}, cascParams, makeCtx(128, 72, { frameIndex: 0, frameCount: 8 }));
  const k4 = stormSpec.run({}, cascParams, makeCtx(128, 72, { frameIndex: 4, frameCount: 8 }));
  const kWrap = stormSpec.run({}, cascParams, makeCtx(128, 72, { frameIndex: 8, frameCount: 8 }));
  assert.equal(Buffer.from(k0).equals(Buffer.from(kWrap)), true, "cascade loop must wrap cleanly");
  assert.equal(Buffer.from(k0).equals(Buffer.from(k4)), false, "cascade loop must animate");
  assert.equal(getPx(k0, 128, 6, 6)[3], 0, "cascade upper-left sky should remain open");
  assert.equal(getPx(k0, 128, 118, 56)[3], 255, "cascade lower-right belly should be grounded opaque");

  // 2. Landmark supports all 6 focal kinds, natural vs palette colorMode, integrated boat reflection, and static caching
  const lmSpec = getNodeSpec("landmark")!;
  assert.match(describeNode(lmSpec).palette.behavior, /colorMode='natural'/);
  for (const kind of ["lighthouse", "island", "boat", "sailboat", "cabin", "birds"] as const) {
    const out = lmSpec.run(
      {},
      {
        kind,
        cx: 0.5,
        cy: 0.68,
        scale: 1,
        spread: 0.24,
        count: 5,
        flipX: false,
        lightSide: -0.75,
        warmth: 0.5,
        colorMode: "natural",
        detail: true,
        islandBase: kind === "lighthouse",
        glow: 0.85,
        wake: 0.75,
        reflect: kind === "boat" || kind === "sailboat",
        bobAmp: 0.5,
        driftX: 0,
        loop: true,
      },
      makeCtx(160, 90, { frameIndex: 0, frameCount: 8 }),
    );
    let opaqueCount = 0;
    for (let o = 3; o < out.length; o += 4) {
      if (out[o]! > 0) opaqueCount++;
    }
    assert.ok(opaqueCount > 20, `landmark kind "${kind}" should render visible pixels (got ${opaqueCount})`);
    if (kind === "boat" || kind === "sailboat") {
      // Integrated reflection paints below waterline cy = 0.68 * 89 ≈ 61
      let belowCount = 0;
      for (let y = 64; y < 86; y++) {
        for (let x = 40; x < 120; x++) {
          if (getPx(out, 160, x, y)[3]! > 0) belowCount++;
        }
      }
      assert.ok(belowCount > 10, `landmark "${kind}" with reflect=true should draw reflection below waterline`);
    }
  }

  // Palette colorMode maps strictly onto ctx.palette
  const allowed = new Set(LANDSCAPE_PALETTE.map((c) => `${c[0]},${c[1]},${c[2]}`));
  const palIsland = lmSpec.run(
    {},
    {
      kind: "island",
      cx: 0.5,
      cy: 0.68,
      scale: 1,
      spread: 0.24,
      count: 5,
      flipX: false,
      lightSide: -0.75,
      warmth: 0,
      colorMode: "palette",
      detail: false,
      islandBase: false,
      glow: 0,
      wake: 0,
      reflect: false,
      bobAmp: 0,
      driftX: 0,
      loop: true,
    },
    makeCtx(128, 72),
  );
  for (let o = 0; o < palIsland.length; o += 4) {
    if (palIsland[o + 3] === 0) continue;
    assert.ok(allowed.has(`${palIsland[o]},${palIsland[o + 1]},${palIsland[o + 2]}`));
  }

  // Static cache classifies static island vs dynamic glowing lighthouse/boat/birds accurately
  const lhRecipe = parseRecipe(
    JSON.parse(fs.readFileSync("presets/sunset_lighthouse.json", "utf8")) as Record<string, unknown>,
  ) as GraphRecipe;
  const lhStatic = getStaticNodeIds(getCompiledGraph(lhRecipe));
  assert.equal(lhStatic.has("distant_skerry"), true, "static island should be cached");
  assert.equal(lhStatic.has("right_headland"), true, "static headland should be cached");
  assert.equal(lhStatic.has("hero_lighthouse"), false, "glowing lighthouse should remain dynamic");
  assert.equal(lhStatic.has("fg_boat"), false, "animated boat should remain dynamic");
  assert.equal(lhStatic.has("seabirds"), false, "flapping birds should remain dynamic");

  // 3. Glassy reflect sparkle phase stays balanced across frames (no synchronized mid-loop flash)
  const w = 96;
  const h = 64;
  const flatSky = new Uint8Array(w * h * 4);
  for (let o = 0; o < flatSky.length; o += 4) {
    flatSky[o] = 50;
    flatSky[o + 1] = 80;
    flatSky[o + 2] = 120;
    flatSky[o + 3] = 255;
  }
  const reflectSpec = getNodeSpec("reflect")!;
  const glintCounts: number[] = [];
  for (let fi = 0; fi < 8; fi++) {
    const out = reflectSpec.run(
      { image: flatSky },
      {
        horizonY: 0.5,
        squish: 1,
        waveAmp: 1.5,
        waveFreq: 3,
        waveSpeed: 1,
        loop: true,
        dampening: 0.1,
        haze: 0.1,
        hazeHeight: 0.2,
        glintStrength: 0.85,
        glintX: 0.5,
        glintWidth: 0.5,
        horizonLine: 0.2,
        rippleStyle: "glassy",
        rippleContrast: 0.4,
        glintWarmth: 0.5,
      },
      makeCtx(w, h, { frameIndex: fi, frameCount: 8 }),
    );
    let bright = 0;
    for (let y = 34; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (getPx(out, w, x, y)[0]! > 110) bright++;
      }
    }
    glintCounts.push(bright);
  }
  const minGlint = Math.min(...glintCounts);
  const maxGlint = Math.max(...glintCounts);
  assert.ok(minGlint > 5, `expected visible glints on every frame (got ${glintCounts.join(",")})`);
  assert.ok(
    maxGlint <= minGlint * 2.5,
    `glint counts should stay balanced across frames (got ${glintCounts.join(",")})`,
  );
});
