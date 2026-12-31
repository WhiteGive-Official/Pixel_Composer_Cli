import assert from "node:assert/strict";
import test from "node:test";
import { hexToRgb, parseRecipe } from "../src/recipe.ts";
import { renderFrame } from "../src/render.ts";

const DEFAULT_RECIPE = parseRecipe({
  effect: "shockwave",
  size: 64,
  frames: 12,
  fps: 16,
  seed: 42,
  palette: ["#5522CC", "#8855FF", "#66DDFF", "#FFFFFF"],
});

function countOpaque(rgba: Uint8Array): number {
  let count = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! > 0) count++;
  }
  return count;
}

function measureStats(rgba: Uint8Array, size: number) {
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  let opaque = 0;
  let distSum = 0;
  let maxDist = 0;
  let borderOpaque = 0;
  const colors = new Set<string>();

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const a = rgba[o + 3]!;
      if (a === 0) continue;
      opaque++;
      const d = Math.hypot(x - cx, y - cy);
      distSum += d;
      if (d > maxDist) maxDist = d;
      if (x <= 1 || y <= 1 || x >= size - 2 || y >= size - 2) {
        borderOpaque++;
      }
      colors.add(`${rgba[o]},${rgba[o + 1]},${rgba[o + 2]},${a}`);
    }
  }

  return {
    opaque,
    meanDist: opaque > 0 ? distSum / opaque : 0,
    maxDist,
    borderOpaque,
    colors,
  };
}

test("returns non-premultiplied RGBA8 buffer of exact length", () => {
  const frame = renderFrame(DEFAULT_RECIPE, 0);
  assert.ok(frame instanceof Uint8Array);
  assert.equal(frame.length, 64 * 64 * 4);
});

test("rejects out-of-range or non-integer frame indices", () => {
  for (const bad of [-1, 12, 100, 1.5, Number.NaN]) {
    assert.throws(() => renderFrame(DEFAULT_RECIPE, bad), RangeError);
  }
});

test("is deterministic across repeated and out-of-order calls", () => {
  const forward = Array.from({ length: 12 }, (_, i) =>
    Buffer.from(renderFrame(DEFAULT_RECIPE, i)),
  );
  const reverse = new Map<number, Buffer>();
  for (const i of [11, 4, 0, 9, 2, 7, 1, 10, 5, 3, 8, 6, 4, 0]) {
    reverse.set(i, Buffer.from(renderFrame(DEFAULT_RECIPE, i)));
  }

  for (let i = 0; i < 12; i++) {
    assert.equal(reverse.get(i)!.equals(forward[i]!), true, `frame ${i} mismatch`);
  }
});

test("expands radially, keeps transparent borders, and dissipates at the end", () => {
  const stats = Array.from({ length: 12 }, (_, i) =>
    measureStats(renderFrame(DEFAULT_RECIPE, i), 64),
  );

  for (let i = 0; i < 12; i++) {
    const s = stats[i]!;
    assert.ok(s.opaque > 0, `frame ${i} should not be empty`);
    assert.equal(s.borderOpaque, 0, `frame ${i} should preserve transparent margin`);
  }

  // Mean radius grows monotonically from ignition through expansion.
  assert.ok(stats[0]!.meanDist < 10, "frame 0 should start near the center");
  assert.ok(stats[3]!.meanDist > stats[0]!.meanDist + 4, "shockwave should expand outward");
  assert.ok(stats[7]!.meanDist > stats[3]!.meanDist + 3, "shockwave should continue expanding");

  // Dissipation: final frame has significantly fewer opaque pixels than peak expansion.
  const peakOpaque = Math.max(...stats.map((s) => s.opaque));
  assert.ok(
    stats[11]!.opaque < peakOpaque * 0.35,
    `final frame (${stats[11]!.opaque}) should dissipate vs peak (${peakOpaque})`,
  );

  // Adjacent frames are distinct animations.
  for (let i = 0; i < 11; i++) {
    const a = Buffer.from(renderFrame(DEFAULT_RECIPE, i));
    const b = Buffer.from(renderFrame(DEFAULT_RECIPE, i + 1));
    assert.equal(a.equals(b), false, `frames ${i} and ${i + 1} should differ`);
  }
});

test("uses exact palette colors and crisp alpha", () => {
  const allowed = new Set(
    DEFAULT_RECIPE.palette.map((hex) => {
      const [r, g, b] = hexToRgb(hex);
      return `${r},${g},${b},255`;
    }),
  );

  for (let i = 0; i < 12; i++) {
    const { colors } = measureStats(renderFrame(DEFAULT_RECIPE, i), 64);
    for (const c of colors) {
      assert.ok(allowed.has(c), `frame ${i} emitted unexpected RGBA ${c}`);
    }
  }
});

test("changing seed changes visual details while keeping same canvas bounds", () => {
  const otherSeed = parseRecipe({ ...DEFAULT_RECIPE, seed: 999 });
  let diffFrames = 0;
  for (let i = 0; i < 12; i++) {
    const a = Buffer.from(renderFrame(DEFAULT_RECIPE, i));
    const b = Buffer.from(renderFrame(otherSeed, i));
    if (!a.equals(b)) diffFrames++;
    assert.equal(measureStats(b, 64).borderOpaque, 0);
  }
  assert.equal(diffFrames, 12);
});

test("changing palette remaps rendered pixel colors cleanly", () => {
  const custom = parseRecipe({
    ...DEFAULT_RECIPE,
    palette: ["#AA1100", "#FF5500", "#FFCC22", "#FFF8E0"],
  });
  const baseFrame = renderFrame(DEFAULT_RECIPE, 3);
  const customFrame = renderFrame(custom, 3);

  assert.equal(countOpaque(baseFrame), countOpaque(customFrame));
  const customAllowed = new Set(
    custom.palette.map((hex) => {
      const [r, g, b] = hexToRgb(hex);
      return `${r},${g},${b},255`;
    }),
  );
  for (const c of measureStats(customFrame, 64).colors) {
    assert.ok(customAllowed.has(c), `unexpected custom palette color ${c}`);
  }
  assert.equal(Buffer.from(baseFrame).equals(Buffer.from(customFrame)), false);
});

test("supports alternate canvas sizes", () => {
  for (const size of [32, 96]) {
    const recipe = parseRecipe({ ...DEFAULT_RECIPE, size, frames: 6 });
    const frame = renderFrame(recipe, 2);
    assert.equal(frame.length, size * size * 4);
    const s = measureStats(frame, size);
    assert.ok(s.opaque > 0);
    assert.equal(s.borderOpaque, 0);
  }
});
