import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GifReader } from "omggif";
import { PNG } from "pngjs";
import {
  applyRecipeOverrides,
  generateVariantsToDir,
  loadRawRecipeFile,
  runBatchManifest,
  validateRecipeValue,
} from "../src/engine.ts";
import { buildMetadata, encodeGif } from "../src/export.ts";
import {
  applyPaletteMapping,
  describeNode,
  getNodeSpec,
} from "../src/nodes/index.ts";
import { bayerThreshold, luminance } from "../src/nodes/types.ts";
import type { PaletteRgb } from "../src/nodes/index.ts";
import {
  RECIPE_LIMITS,
  RecipeValidationError,
  getNodePalettes,
  hexToRgb,
  parseRecipe,
} from "../src/recipe.ts";
import { createRenderer, renderFrame } from "../src/render.ts";

const CLI_PATH = path.resolve("src/cli.ts");

const LEGACY_21_RECIPES = [
  "examples/comet.json",
  "examples/landscape_horizon.json",
  "examples/loop_pulse.json",
  "examples/orb.json",
  "examples/portrait_drift.json",
  "examples/shockwave.json",
  "examples/sword_glow.json",
  "presets/aurora.json",
  "presets/cloudscape.json",
  "presets/explosion.json",
  "presets/fire.json",
  "presets/heal_motes.json",
  "presets/hit_spark.json",
  "presets/lightning.json",
  "presets/nebula.json",
  "presets/portal.json",
  "presets/rain.json",
  "presets/shield.json",
  "presets/slash.json",
  "presets/smoke.json",
  "presets/water_ripples.json",
] as const;

const LEGACY_BASELINE_SHA256 =
  "50af1334c0456985ddf2e76f33439e116587a7fa47eddbf0d60fe766bc0514c2";
const LEGACY_BASELINE_FRAMES = 372;

function makeRamp(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const t = count === 1 ? 0 : i / (count - 1);
    const r = Math.round(t * 255)
      .toString(16)
      .padStart(2, "0");
    const g = Math.round(((i * 73) % 256))
      .toString(16)
      .padStart(2, "0");
    const b = Math.round((1 - t) * 255)
      .toString(16)
      .padStart(2, "0");
    return `#${r}${g}${b}`;
  });
}

function makeGrayscaleRamp(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const v = count === 1 ? 0 : Math.round((i * 255) / (count - 1));
    const h = v.toString(16).padStart(2, "0").toUpperCase();
    return `#${h}${h}${h}`;
  });
}

function toRgbPalette(hexes: readonly string[]): PaletteRgb {
  return hexes.map(hexToRgb);
}

function rgbaKey(buf: Uint8Array, offset: number): string {
  return `${buf[offset]},${buf[offset + 1]},${buf[offset + 2]}`;
}

function getPx(buf: Uint8Array, w: number, x: number, y: number): [number, number, number, number] {
  const o = (y * w + x) * 4;
  return [buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!];
}

function setPx(buf: Uint8Array, w: number, x: number, y: number, rgba: [number, number, number, number]): void {
  const o = (y * w + x) * 4;
  buf[o] = rgba[0];
  buf[o + 1] = rgba[1];
  buf[o + 2] = rgba[2];
  buf[o + 3] = rgba[3];
}

function baseGraphRecipe(palette: string[], nodePalette?: unknown) {
  const node: Record<string, unknown> = {
    id: "src",
    type: "circle",
    inputs: {},
    params: { radius: 0.35, brightness: 1, softness: 0.8 },
  };
  if (nodePalette !== undefined) {
    node.palette = nodePalette;
  }
  return {
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 1,
    palette,
    nodes: [node],
    output: "src",
  };
}

test("RECIPE_LIMITS accepts 2, 3, 4, 8, 16, 256 global & node palettes, preserves order/duplicates, uppercases, and freezes", () => {
  assert.deepEqual(RECIPE_LIMITS.palette, { min: 2, max: 256 });

  for (const count of [2, 3, 4, 8, 16, 256]) {
    const rawGlobal = makeRamp(count).map((c) => c.toLowerCase());
    const rawLocal = makeRamp(count).reverse();
    // Inject an intentional duplicate when possible to ensure duplicates and order are preserved.
    if (count >= 3) {
      rawGlobal[1] = rawGlobal[0]!;
      rawLocal[count - 2] = rawLocal[count - 1]!;
    }
    const rawGlobalSnapshot = [...rawGlobal];
    const rawLocalSnapshot = [...rawLocal];

    const input = baseGraphRecipe(rawGlobal, rawLocal);
    const parsed = parseRecipe(input);
    assert.equal(parsed.effect, "graph");

    // Mutate source arrays after parsing: parsed recipe must stay immutable and unaffected.
    rawGlobal[0] = "#010203";
    rawLocal[0] = "#040506";

    assert.equal(parsed.palette.length, count);
    assert.deepEqual(
      parsed.palette,
      rawGlobalSnapshot.map((c) => c.toUpperCase()),
    );
    assert.equal(Object.isFrozen(parsed.palette), true);

    const local = parsed.nodes[0]!.palette!;
    assert.equal(local.length, count);
    assert.deepEqual(
      local,
      rawLocalSnapshot.map((c) => c.toUpperCase()),
    );
    assert.equal(Object.isFrozen(local), true);
  }
});

test("rejects empty, 1, 257, sparse, null, undefined, and invalid hex palettes globally and on nodes", () => {
  const palette257 = makeGrayscaleRamp(257);
  const sparse = new Array<string>(3);
  sparse[0] = "#000000";
  sparse[2] = "#FFFFFF";

  const badPalettes: Array<{ label: string; value: unknown }> = [
    { label: "empty", value: [] },
    { label: "single", value: ["#112233"] },
    { label: "257", value: palette257 },
    { label: "string", value: "#112233" },
    { label: "null", value: null },
    { label: "sparse", value: sparse },
    { label: "short hex", value: ["#123", "#FFFFFF"] },
    { label: "no hash", value: ["112233", "#FFFFFF"] },
    { label: "rgba hex", value: ["#112233FF", "#FFFFFF"] },
    { label: "non-hex", value: ["#1122GG", "#FFFFFF"] },
    { label: "number entry", value: [123456, "#FFFFFF"] },
    { label: "bool entry", value: [true, "#FFFFFF"] },
  ];

  for (const { label, value } of badPalettes) {
    assert.throws(
      () => parseRecipe(baseGraphRecipe(value as string[])),
      (err) => {
        assert.ok(err instanceof RecipeValidationError, `global ${label}`);
        assert.match(err.message, /field "palette/);
        return true;
      },
      `Expected global palette (${label}) to be rejected`,
    );

    assert.throws(
      () => parseRecipe(baseGraphRecipe(["#000000", "#FFFFFF"], value)),
      (err) => {
        assert.ok(err instanceof RecipeValidationError, `node ${label}`);
        assert.match(err.message, /nodes\[0\]\.palette/);
        return true;
      },
      `Expected node palette (${label}) to be rejected`,
    );
  }

  // Explicit own property with value `undefined` on a node must also fail cleanly.
  const explicitUndef = baseGraphRecipe(["#000000", "#FFFFFF"]);
  (explicitUndef.nodes[0] as Record<string, unknown>).palette = undefined;
  assert.throws(
    () => parseRecipe(explicitUndef),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /nodes\[0\]\.palette/);
      return true;
    },
  );
});

test("colorize modes (stepped, dither, smooth) map endpoints, last color, gamma, Bayer 4x4, and alpha across 2..256 colors", () => {
  for (const count of [2, 3, 4, 8, 16, 256]) {
    const palHex = makeRamp(count);
    const pal = toRgbPalette(palHex);
    const first = pal[0]!;
    const last = pal[count - 1]!;

    // Endpoints + transparent + semi-transparent check across all 3 modes
    const w = 4;
    const h = 1;
    const endpoints = new Uint8Array(w * h * 4);
    setPx(endpoints, w, 0, 0, [0, 0, 0, 255]); // lum = 0
    setPx(endpoints, w, 1, 0, [255, 255, 255, 255]); // lum = 1
    setPx(endpoints, w, 2, 0, [255, 255, 255, 0]); // fully transparent
    setPx(endpoints, w, 3, 0, [255, 255, 255, 128]); // partial alpha

    for (const mode of ["stepped", "dither", "smooth"] as const) {
      const out = applyPaletteMapping(endpoints, w, h, pal, {
        mode,
        gamma: 1,
        alphaThreshold: 0,
      });
      assert.deepEqual(getPx(out, w, 0, 0), [...first, 255], `N=${count} ${mode} lum=0`);
      assert.deepEqual(getPx(out, w, 1, 0), [...last, 255], `N=${count} ${mode} lum=1`);
      assert.deepEqual(getPx(out, w, 2, 0), [0, 0, 0, 0], `N=${count} ${mode} alpha=0`);
      assert.deepEqual(getPx(out, w, 3, 0), [...last, 128], `N=${count} ${mode} partial alpha`);

      const cut = applyPaletteMapping(endpoints, w, h, pal, {
        mode,
        gamma: 1,
        alphaThreshold: 0.6,
      });
      assert.deepEqual(getPx(cut, w, 3, 0), [0, 0, 0, 0], `N=${count} ${mode} threshold cut`);
      assert.deepEqual(getPx(cut, w, 1, 0), [...last, 255], `N=${count} ${mode} threshold snap`);
    }

    // Reachability of EVERY color in stepped mode (including last stop)
    const stripW = count;
    const strip = new Uint8Array(stripW * 4);
    for (let i = 0; i < count; i++) {
      // Gray byte chosen strictly inside bucket [i/count, (i+1)/count)
      const lumTarget = (i + 0.5) / count;
      const g = Math.min(255, Math.max(0, Math.round(lumTarget * 255)));
      setPx(strip, stripW, i, 0, [g, g, g, 255]);
    }
    const steppedOut = applyPaletteMapping(strip, stripW, 1, pal, { mode: "stepped" });
    const seen = new Set<string>();
    for (let i = 0; i < count; i++) {
      seen.add(rgbaKey(steppedOut, i * 4));
    }
    assert.equal(seen.size, count, `Expected all ${count} colors reachable in stepped mode`);
    assert.equal(seen.has(`${last[0]},${last[1]},${last[2]}`), true);
  }

  // Verify gamma shifts luminance mapping across an 8-color grayscale ramp
  const pal8 = toRgbPalette(makeGrayscaleRamp(8));
  const mid = new Uint8Array(4);
  setPx(mid, 1, 0, 0, [128, 128, 128, 255]);
  const g1 = applyPaletteMapping(mid, 1, 1, pal8, { mode: "stepped", gamma: 1 });
  const gBright = applyPaletteMapping(mid, 1, 1, pal8, { mode: "stepped", gamma: 0.4 });
  const gDark = applyPaletteMapping(mid, 1, 1, pal8, { mode: "stepped", gamma: 2.5 });
  assert.ok(gBright[0]! > g1[0]!, "gamma < 1 must brighten mapped index");
  assert.ok(gDark[0]! < g1[0]!, "gamma > 1 must darken mapped index");

  // Verify exact Bayer 4x4 threshold behavior on a 4x4 patch for 5-color dither
  const pal5 = toRgbPalette(["#000000", "#404040", "#808080", "#C0C0C0", "#FFFFFF"]);
  const patch = new Uint8Array(4 * 4 * 4);
  const grayByte = 160; // lum = 160/255 ≈ 0.62745 -> scaled = 2.5098 -> frac ≈ 0.5098
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      setPx(patch, 4, x, y, [grayByte, grayByte, grayByte, 255]);
    }
  }
  const dithered = applyPaletteMapping(patch, 4, 4, pal5, { mode: "dither" });
  const lum = luminance(grayByte, grayByte, grayByte);
  const scaled = lum * 4;
  const idx0 = Math.floor(scaled);
  const frac = scaled - idx0;
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const expectedIdx = frac > bayerThreshold(x, y) ? idx0 + 1 : idx0;
      const c = pal5[expectedIdx]!;
      assert.deepEqual(getPx(dithered, 4, x, y), [c[0], c[1], c[2], 255]);
    }
  }
});

test("colorize prioritizes node palette without double colorizing, and shared branches stay isolated", () => {
  const globalPal = ["#000000", "#111111", "#222222", "#333333"];
  const localSmoothPal = ["#102030", "#F04020", "#FFE060"];
  const localNodePal = ["#0000AA", "#00FF00", "#FF00FF"];

  // 1. colorize smooth with local palette must produce intermediate blended colors (NOT re-stepped!)
  const smoothRecipe = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 5,
    palette: globalPal,
    nodes: [
      {
        id: "g",
        type: "gradient",
        inputs: {},
        params: { mode: "linear", angle: 0, startValue: 0, endValue: 1 },
      },
      {
        id: "c",
        type: "colorize",
        inputs: { image: "g" },
        palette: localSmoothPal,
        params: { mode: "smooth", gamma: 1, alphaThreshold: 0 },
      },
    ],
    output: "c",
  });
  const smoothFrame = renderFrame(smoothRecipe, 0);
  const smoothColors = new Set<string>();
  for (let o = 0; o < smoothFrame.length; o += 4) {
    smoothColors.add(rgbaKey(smoothFrame, o));
  }
  assert.ok(
    smoothColors.size > localSmoothPal.length,
    `Expected smooth colorize with local palette to preserve intermediate colors (got ${smoothColors.size})`,
  );

  // 2. colorize without local palette inherits global palette
  const inheritRecipe = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 5,
    palette: globalPal,
    nodes: [
      {
        id: "g",
        type: "gradient",
        inputs: {},
        params: { mode: "linear", angle: 0, startValue: 0, endValue: 1 },
      },
      {
        id: "c",
        type: "colorize",
        inputs: { image: "g" },
        params: { mode: "stepped", gamma: 1, alphaThreshold: 0 },
      },
    ],
    output: "c",
  });
  const inheritFrame = renderFrame(inheritRecipe, 0);
  const allowedGlobal = new Set(globalPal.map((h) => hexToRgb(h).join(",")));
  for (let o = 0; o < inheritFrame.length; o += 4) {
    assert.ok(allowedGlobal.has(rgbaKey(inheritFrame, o)));
  }

  // 3. Shared upstream branch: node `a` has local palette; sibling `b` does NOT.
  // Outputting `b` must return exact unmodified grayscale gradient from `g`.
  const sharedRecipe = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 5,
    palette: globalPal,
    nodes: [
      {
        id: "g",
        type: "gradient",
        inputs: {},
        params: { mode: "linear", angle: 0, startValue: 0, endValue: 1 },
      },
      {
        id: "colored_branch",
        type: "levels",
        inputs: { image: "g" },
        palette: localNodePal,
        params: { blackPoint: 0, whitePoint: 1, gamma: 1, outBlack: 0, outWhite: 1 },
      },
      {
        id: "plain_branch",
        type: "levels",
        inputs: { image: "g" },
        params: { blackPoint: 0, whitePoint: 1, gamma: 1, outBlack: 0, outWhite: 1 },
      },
      {
        id: "comp",
        type: "blend",
        inputs: { base: "plain_branch", layer: "colored_branch" },
        params: { mode: "normal", opacity: 0 },
      },
    ],
    output: "comp",
  });
  const plainOnlyRecipe = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 5,
    palette: globalPal,
    nodes: [
      {
        id: "g",
        type: "gradient",
        inputs: {},
        params: { mode: "linear", angle: 0, startValue: 0, endValue: 1 },
      },
    ],
    output: "g",
  });
  assert.equal(
    Buffer.from(renderFrame(sharedRecipe, 0)).equals(Buffer.from(renderFrame(plainOnlyRecipe, 0))),
    true,
    "Sibling branch with local palette must never pollute shared upstream buffer",
  );

  // When opacity=1, colored_branch uses strictly localNodePal (default stepped luminance mapping).
  const coloredOnlyRecipe = parseRecipe({
    effect: "graph",
    size: 16,
    frames: 1,
    fps: 12,
    seed: 5,
    palette: globalPal,
    nodes: [
      {
        id: "g",
        type: "gradient",
        inputs: {},
        params: { mode: "linear", angle: 0, startValue: 0, endValue: 1 },
      },
      {
        id: "colored_branch",
        type: "levels",
        inputs: { image: "g" },
        palette: localNodePal,
        params: { blackPoint: 0, whitePoint: 1, gamma: 1, outBlack: 0, outWhite: 1 },
      },
    ],
    output: "colored_branch",
  });
  const coloredFrame = renderFrame(coloredOnlyRecipe, 0);
  const allowedLocal = new Set(localNodePal.map((h) => hexToRgb(h).join(",")));
  const usedLocal = new Set<string>();
  for (let o = 0; o < coloredFrame.length; o += 4) {
    const key = rgbaKey(coloredFrame, o);
    assert.ok(allowedLocal.has(key), `Unexpected color ${key}`);
    usedLocal.add(key);
  }
  assert.equal(usedLocal.size, localNodePal.length);
});

test("PNG node preserves original colors when palette is omitted and maps once when explicitly set", () => {
  const swordPath = path.resolve("examples/assets/crystal_sword.png");
  const baseDir = path.dirname(swordPath);
  const decodedSword = PNG.sync.read(fs.readFileSync(swordPath));

  const plainRaw = {
    effect: "graph",
    size: 24,
    frames: 1,
    fps: 12,
    seed: 1,
    palette: ["#000000", "#FFFFFF"],
    nodes: [
      {
        id: "sword",
        type: "png",
        inputs: {},
        params: { path: "crystal_sword.png", fit: "center" },
      },
    ],
    output: "sword",
  };
  const plainVal = validateRecipeValue(plainRaw, "plain-png", baseDir);
  const plainOut = renderFrame(plainVal.recipe, 0, plainVal.assets);
  assert.equal(
    Buffer.from(plainOut).equals(Buffer.from(decodedSword.data)),
    true,
    "PNG without explicit node palette must keep exact original RGBA pixels",
  );

  const pal = ["#200010", "#901840", "#FF6840", "#FFF0B0", "#FFFFFF"];
  const mappedRaw = {
    ...plainRaw,
    nodes: [
      {
        id: "sword",
        type: "png",
        inputs: {},
        palette: pal,
        params: { path: "crystal_sword.png", fit: "center" },
      },
    ],
  };
  const mappedVal = validateRecipeValue(mappedRaw, "mapped-png", baseDir);
  const mappedOut = renderFrame(mappedVal.recipe, 0, mappedVal.assets);
  const expected = applyPaletteMapping(
    new Uint8Array(decodedSword.data),
    24,
    24,
    toRgbPalette(pal),
    { mode: "stepped", gamma: 1, alphaThreshold: 0 },
  );
  assert.equal(
    Buffer.from(mappedOut).equals(Buffer.from(expected)),
    true,
    "PNG with explicit node palette must match applyPaletteMapping(stepped, gamma=1)",
  );
});

test("legacy shockwave maps 4 tiers via round(i*(N-1)/3) and preserves silhouette", () => {
  const refPalette = ["#000001", "#000002", "#000003", "#000004"];
  const refRecipe = parseRecipe({
    effect: "shockwave",
    size: 48,
    frames: 1,
    fps: 16,
    seed: 42,
    palette: refPalette,
  });
  const refFrame = renderFrame(refRecipe, 0);

  for (const count of [2, 3, 4, 8, 16, 256]) {
    const dynPal = makeRamp(count);
    const dynRecipe = parseRecipe({
      effect: "shockwave",
      size: 48,
      frames: 1,
      fps: 16,
      seed: 42,
      palette: dynPal,
    });
    const dynFrame = renderFrame(dynRecipe, 0);
    const dynRgb = toRgbPalette(dynPal);

    for (let o = 0; o < refFrame.length; o += 4) {
      const refA = refFrame[o + 3]!;
      assert.equal(dynFrame[o + 3]!, refA, `alpha mismatch at offset ${o}`);
      if (refA === 0) continue;
      const tier = refFrame[o + 2]! - 1; // 0..3 from refPalette
      const mapped = Math.round((tier * (count - 1)) / 3);
      const rgb = dynRgb[mapped]!;
      assert.deepEqual(
        [dynFrame[o], dynFrame[o + 1], dynFrame[o + 2]],
        [rgb[0], rgb[1], rgb[2]],
        `N=${count} tier=${tier} pixel offset=${o}`,
      );
    }
  }
});

test("posterize keeps independent per-channel semantics and GIF respects transparent index 0 / 255 opaque cap", () => {
  // 1. posterize with levels=4 on RGB input produces > 4 colors even with a 2-color global palette
  const src = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      setPx(src, 16, x, y, [x * 17, y * 17, ((x + y) * 8) & 0xff, 255]);
    }
  }
  const posterized = getNodeSpec("posterize")!.run(
    { image: src },
    { levels: 4, gamma: 1, dither: false },
    {
      size: 16,
      seed: 1,
      nodeId: "p",
      palette: toRgbPalette(["#000000", "#FFFFFF"]),
      frameIndex: 0,
      frameCount: 1,
    },
  );
  const pColors = new Set<string>();
  for (let o = 0; o < posterized.length; o += 4) {
    pColors.add(rgbaKey(posterized, o));
  }
  assert.ok(pColors.size > 4, `Expected posterize to produce >4 colors, got ${pColors.size}`);

  // 2. 256-color opaque palette renders all 256 exact colors in PNG buffer, while GIF stays valid (<=255 opaque + index 0 transparent)
  const pal256 = Array.from({ length: 256 }, (_, i) => {
    const r = ((i * 37) % 256).toString(16).padStart(2, "0");
    const g = ((i * 73) % 256).toString(16).padStart(2, "0");
    const b = ((i * 151) % 256).toString(16).padStart(2, "0");
    return `#${r}${g}${b}`;
  });
  const frame256 = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 256; i++) {
    const rgb = hexToRgb(pal256[i]!);
    frame256[i * 4] = rgb[0];
    frame256[i * 4 + 1] = rgb[1];
    frame256[i * 4 + 2] = rgb[2];
    frame256[i * 4 + 3] = 255;
  }
  const mapped256 = applyPaletteMapping(
    (() => {
      const grad = new Uint8Array(16 * 16 * 4);
      for (let i = 0; i < 256; i++) {
        grad[i * 4] = i;
        grad[i * 4 + 1] = i;
        grad[i * 4 + 2] = i;
        grad[i * 4 + 3] = 255;
      }
      return grad;
    })(),
    16,
    16,
    toRgbPalette(pal256),
    { mode: "stepped" },
  );
  const pngColors = new Set<string>();
  for (let o = 0; o < mapped256.length; o += 4) {
    pngColors.add(rgbaKey(mapped256, o));
  }
  assert.equal(pngColors.size, 256);

  // Add one transparent frame edge check with encodeGif
  const gifFrame = new Uint8Array(mapped256);
  gifFrame[3] = 0;
  const gifBuf = encodeGif([gifFrame], 16, 16, 12);
  const reader = new GifReader(gifBuf);
  const info = reader.frameInfo(0);
  assert.equal(info.transparent_index, 0);
  assert.equal(info.disposal, 2);
});

test("reproducible legacy 21-recipe / 372-frame SHA256 matches 8356d52 baseline exactly", () => {
  const hash = crypto.createHash("sha256");
  let totalFrames = 0;
  for (const relPath of LEGACY_21_RECIPES) {
    const loaded = loadRawRecipeFile(relPath, process.cwd());
    const validated = validateRecipeValue(loaded.raw, relPath, loaded.recipeDir);
    const draw = createRenderer(validated.recipe, validated.assets);
    for (let i = 0; i < validated.recipe.frames; i++) {
      hash.update(draw(i));
      totalFrames++;
    }
  }
  assert.equal(LEGACY_21_RECIPES.length, 21);
  assert.equal(totalFrames, LEGACY_BASELINE_FRAMES);
  assert.equal(hash.digest("hex"), LEGACY_BASELINE_SHA256);
});

test("metadata, describeNode, variants, CLI, and batch preserve dynamic and node-level palettes with pixel parity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p51-"));
  try {
    const prismPath = path.resolve("examples/palette_prism.json");
    const loaded = loadRawRecipeFile(prismPath, process.cwd());
    const validated = validateRecipeValue(loaded.raw, prismPath, loaded.recipeDir);
    assert.equal(validated.recipe.effect, "graph");
    assert.equal(validated.recipe.palette.length, 12);

    const nodePalettes = getNodePalettes(validated.recipe);
    assert.ok(nodePalettes);
    assert.deepEqual(Object.keys(nodePalettes).sort(), [
      "core_colored",
      "outer_ring",
      "stars",
    ]);

    const meta = buildMetadata(validated.recipe);
    assert.equal(meta.palette.length, 12);
    assert.deepEqual(meta.nodePalettes, nodePalettes);

    // describeNode exposes live dynamic palette metadata
    const colorizeDesc = describeNode(getNodeSpec("colorize")!);
    assert.equal(colorizeDesc.palette.minColors, 2);
    assert.equal(colorizeDesc.palette.maxColors, 256);
    assert.match(colorizeDesc.summary, /2-256/);

    // applyRecipeOverrides & variants preserve node palettes when swapping global palette
    const global8 = makeRamp(8);
    const overridden = applyRecipeOverrides(loaded.raw, { palette: global8 });
    const parsedOvr = parseRecipe(overridden);
    assert.equal(parsedOvr.palette.length, 8);
    assert.deepEqual(getNodePalettes(parsedOvr), nodePalettes);

    const variantsDir = path.join(tmpDir, "variants");
    const variants = generateVariantsToDir(
      loaded.raw,
      [{ name: "prism_8", overrides: { palette: global8 } }],
      loaded.recipeDir,
      variantsDir,
      tmpDir,
    );
    assert.equal(variants.length, 1);
    const varRaw = JSON.parse(fs.readFileSync(variants[0]!.path, "utf8")) as Record<string, unknown>;
    assert.deepEqual(getNodePalettes(parseRecipe(varRaw)), nodePalettes);

    // CLI validate
    const valRes = spawnSync(process.execPath, [CLI_PATH, "validate", prismPath], {
      encoding: "utf8",
    });
    assert.equal(valRes.status, 0, valRes.stderr);
    const valJson = JSON.parse(valRes.stdout.trim()) as {
      palette: string[];
      nodePalettes: Record<string, string[]>;
    };
    assert.equal(valJson.palette.length, 12);
    assert.deepEqual(valJson.nodePalettes, nodePalettes);

    // CLI render vs batch render pixel parity
    const cliOut = path.join(tmpDir, "cli_out");
    const renderRes = spawnSync(
      process.execPath,
      [CLI_PATH, "render", prismPath, "--out", cliOut],
      { encoding: "utf8" },
    );
    assert.equal(renderRes.status, 0, renderRes.stderr);

    const batchOut = path.join(tmpDir, "batch_out");
    const batchReport = runBatchManifest(
      {
        tasks: [
          {
            id: "prism",
            recipe: prismPath,
            outDir: batchOut,
          },
        ],
      },
      tmpDir,
    );
    assert.equal(batchReport.ok, true);

    assert.equal(
      fs.readFileSync(path.join(cliOut, "spritesheet.png")).equals(
        fs.readFileSync(path.join(batchOut, "spritesheet.png")),
      ),
      true,
      "CLI and batch spritesheet.png must match byte-for-byte",
    );

    const cliMeta = JSON.parse(fs.readFileSync(path.join(cliOut, "metadata.json"), "utf8")) as {
      palette: string[];
      nodePalettes: Record<string, string[]>;
    };
    assert.deepEqual(cliMeta.palette, validated.recipe.palette);
    assert.deepEqual(cliMeta.nodePalettes, nodePalettes);

    // Verify rendered prism actually displays > 4 distinct opaque colors across frame 0
    const f0 = PNG.sync.read(fs.readFileSync(path.join(cliOut, "frames/00.png")));
    const colors = new Set<string>();
    for (let o = 0; o < f0.data.length; o += 4) {
      if (f0.data[o + 3]! > 0) colors.add(rgbaKey(f0.data, o));
    }
    assert.ok(colors.size > 10, `Expected rich multicolor output, got ${colors.size} colors`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
