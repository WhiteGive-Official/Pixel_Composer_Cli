import assert from "node:assert/strict";
import test from "node:test";
import { getNodeSpec, listNodeTypes } from "../src/nodes/index.ts";
import type { NodeEvalContext } from "../src/nodes/index.ts";

const DEFAULT_PALETTE = [
  [0x11, 0x22, 0x33],
  [0x44, 0x66, 0x88],
  [0x77, 0xaa, 0xcc],
  [0xff, 0xff, 0xff],
] as const;

function makeCtx(
  size = 8,
  seed = 42,
  nodeId = "test",
  frameIndex = 0,
  frameCount = 12,
): NodeEvalContext {
  return { size, seed, nodeId, palette: DEFAULT_PALETTE, frameIndex, frameCount };
}

function getPx(img: Uint8Array, size: number, x: number, y: number) {
  const o = (y * size + x) * 4;
  return [img[o], img[o + 1], img[o + 2], img[o + 3]];
}

function setPx(
  img: Uint8Array,
  size: number,
  x: number,
  y: number,
  rgba: readonly [number, number, number, number],
) {
  const o = (y * size + x) * 4;
  img[o] = rgba[0];
  img[o + 1] = rgba[1];
  img[o + 2] = rgba[2];
  img[o + 3] = rgba[3];
}

test("registry exports all 44 required nodes with complete metadata", () => {
  const types = listNodeTypes().map((n) => n.type).sort();
  assert.deepEqual(types, [
    "blend",
    "blobify",
    "bloom",
    "caustics",
    "celestial",
    "cellular",
    "chromaticAberration",
    "circle",
    "colorAdjust",
    "colorize",
    "cumulus",
    "displace",
    "dissolve",
    "dither",
    "extrude2d",
    "fractalNoise",
    "glow",
    "godRays",
    "gradient",
    "landmark",
    "levels",
    "mask",
    "noise",
    "normalLight",
    "outline",
    "paletteCycle",
    "paletteMap",
    "particles",
    "pixelClean",
    "png",
    "polar",
    "posterize",
    "reflect",
    "ridge",
    "rimLight",
    "ring",
    "ripples",
    "sky",
    "smear",
    "sparkle",
    "stroke",
    "transform",
    "treeline",
    "vignette",
  ]);
});

test("circle and ring render crisp centered shapes and honor parameters", () => {
  const ctx = makeCtx(9);
  const circle = getNodeSpec("circle")!.run(
    {},
    { cx: 0.5, cy: 0.5, radius: 0.25, brightness: 0.8, softness: 0 },
    ctx,
  );
  assert.deepEqual(getPx(circle, 9, 4, 4), [204, 204, 204, 255]);
  assert.deepEqual(getPx(circle, 9, 0, 0), [0, 0, 0, 0]);

  const ring = getNodeSpec("ring")!.run(
    {},
    { cx: 0.5, cy: 0.5, radius: 0.35, width: 0.15, brightness: 1, softness: 0 },
    ctx,
  );
  assert.equal(getPx(ring, 9, 4, 4)[3], 0, "ring center should be transparent");
  assert.equal(getPx(ring, 9, 4, 1)[3], 255, "ring edge should be opaque");
});

test("noise depends deterministically on seed and nodeId and shifts smoothly with offset", () => {
  const spec = getNodeSpec("noise")!;
  const params = {
    scale: 4,
    offsetX: 0,
    offsetY: 0,
    contrast: 1,
    brightness: 1,
    threshold: 0,
  };
  const a1 = Buffer.from(spec.run({}, params, makeCtx(8, 42, "n1")));
  const a2 = Buffer.from(spec.run({}, params, makeCtx(8, 42, "n1")));
  const b = Buffer.from(spec.run({}, params, makeCtx(8, 42, "n2")));
  const c = Buffer.from(spec.run({}, params, makeCtx(8, 99, "n1")));
  const shifted = Buffer.from(
    spec.run({}, { ...params, offsetX: 1.5 }, makeCtx(8, 42, "n1")),
  );

  assert.equal(a1.equals(a2), true);
  assert.equal(a1.equals(b), false);
  assert.equal(a1.equals(c), false);
  assert.equal(a1.equals(shifted), false);
});

test("outline draws around foreground without mutating input", () => {
  const ctx = makeCtx(5);
  const src = new Uint8Array(5 * 5 * 4);
  setPx(src, 5, 2, 2, [255, 255, 255, 255]);
  const snapshot = Buffer.from(src);

  const out = getNodeSpec("outline")!.run(
    { image: src },
    { width: 1, brightness: 0.5, alpha: 1, threshold: 0.1, mode: "four" },
    ctx,
  );
  assert.equal(Buffer.from(src).equals(snapshot), true, "input must not be mutated");
  assert.deepEqual(getPx(out, 5, 2, 2), [255, 255, 255, 255]);
  assert.deepEqual(getPx(out, 5, 2, 1), [128, 128, 128, 255]);
  assert.deepEqual(getPx(out, 5, 1, 1), [0, 0, 0, 0], "four mode skips diagonals");
  assert.deepEqual(getPx(out, 5, 0, 0), [0, 0, 0, 0]);
});

test("glow expands halo around bright pixel while keeping far background transparent", () => {
  const ctx = makeCtx(9);
  const src = new Uint8Array(9 * 9 * 4);
  setPx(src, 9, 4, 4, [255, 255, 255, 255]);

  const out = getNodeSpec("glow")!.run(
    { image: src },
    { radius: 2, intensity: 1 },
    ctx,
  );
  assert.equal(getPx(out, 9, 4, 4)[3], 255);
  assert.ok(getPx(out, 9, 4, 3)[3]! > 0, "adjacent pixel should glow");
  assert.equal(getPx(out, 9, 0, 0)[3], 0, "far corner stays transparent");
});

test("blend supports normal and add without introducing background color", () => {
  const ctx = makeCtx(2);
  const base = new Uint8Array(2 * 2 * 4);
  const layer = new Uint8Array(2 * 2 * 4);
  setPx(base, 2, 0, 0, [100, 0, 0, 255]);
  setPx(layer, 2, 0, 0, [0, 100, 50, 255]);
  setPx(layer, 2, 1, 0, [200, 100, 0, 128]);

  const normal = getNodeSpec("blend")!.run(
    { base, layer },
    { mode: "normal", opacity: 1 },
    ctx,
  );
  assert.deepEqual(getPx(normal, 2, 0, 0), [0, 100, 50, 255]);
  assert.deepEqual(getPx(normal, 2, 0, 1), [0, 0, 0, 0]);

  const add = getNodeSpec("blend")!.run(
    { base, layer },
    { mode: "add", opacity: 1 },
    ctx,
  );
  assert.deepEqual(getPx(add, 2, 0, 0), [100, 100, 50, 255]);
  assert.deepEqual(getPx(add, 2, 0, 1), [0, 0, 0, 0]);
});

test("colorize maps luminance to 4 palette colors and preserves transparency", () => {
  const ctx = makeCtx(4);
  const src = new Uint8Array(4 * 4 * 4);
  setPx(src, 4, 0, 0, [10, 10, 10, 255]);
  setPx(src, 4, 1, 0, [90, 90, 90, 255]);
  setPx(src, 4, 2, 0, [170, 170, 170, 255]);
  setPx(src, 4, 3, 0, [255, 255, 255, 200]);

  const out = getNodeSpec("colorize")!.run(
    { image: src },
    { mode: "stepped", gamma: 1, alphaThreshold: 0 },
    ctx,
  );
  assert.deepEqual(getPx(out, 4, 0, 0), [0x11, 0x22, 0x33, 255]);
  assert.deepEqual(getPx(out, 4, 1, 0), [0x44, 0x66, 0x88, 255]);
  assert.deepEqual(getPx(out, 4, 2, 0), [0x77, 0xaa, 0xcc, 255]);
  assert.deepEqual(getPx(out, 4, 3, 0), [0xff, 0xff, 0xff, 200]);
  assert.deepEqual(getPx(out, 4, 0, 1), [0, 0, 0, 0]);
});

test("mask restricts image alpha using mask luminance and alpha", () => {
  const ctx = makeCtx(3);
  const src = new Uint8Array(3 * 3 * 4);
  const mask = new Uint8Array(3 * 3 * 4);
  setPx(src, 3, 0, 0, [255, 255, 255, 255]);
  setPx(src, 3, 1, 0, [255, 255, 255, 255]);
  setPx(src, 3, 2, 0, [255, 255, 255, 255]);

  setPx(mask, 3, 0, 0, [255, 255, 255, 255]); // keep full
  setPx(mask, 3, 1, 0, [128, 128, 128, 255]); // half
  setPx(mask, 3, 2, 0, [255, 255, 255, 0]); // transparent -> hide

  const out = getNodeSpec("mask")!.run(
    { image: src, mask },
    { invert: false, strength: 1, threshold: 0 },
    ctx,
  );
  assert.equal(getPx(out, 3, 0, 0)[3], 255);
  assert.ok(getPx(out, 3, 1, 0)[3]! > 120 && getPx(out, 3, 1, 0)[3]! < 135);
  assert.deepEqual(getPx(out, 3, 2, 0), [0, 0, 0, 0]);
});
