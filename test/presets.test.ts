import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { getCompiledGraph, hexToRgb, parseRecipe } from "../src/recipe.ts";
import type { GraphRecipe } from "../src/recipe.ts";
import { renderFrame, renderFrames } from "../src/render.ts";

const PRESET_FILES = [
  "presets/fire.json",
  "presets/smoke.json",
  "presets/lightning.json",
  "presets/explosion.json",
  "presets/slash.json",
  "presets/portal.json",
] as const;

function loadPreset(filePath: string): GraphRecipe {
  const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const recipe = parseRecipe(raw);
  assert.equal(recipe.effect, "graph", `${filePath} must be a graph recipe`);
  assert.equal(recipe.size, 64);
  return recipe;
}

function measureBorderAndOpaque(rgba: Uint8Array, size: number) {
  let opaque = 0;
  let borderHits = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (rgba[(y * size + x) * 4 + 3]! === 0) continue;
      opaque++;
      if (x === 0 || y === 0 || x === size - 1 || y === size - 1) {
        borderHits++;
      }
    }
  }
  return { opaque, borderHits };
}

test("all 6 presets cover every new P2 node in reachable output paths", () => {
  const used = new Set<string>();
  for (const file of PRESET_FILES) {
    const recipe = loadPreset(file);
    const compiled = getCompiledGraph(recipe);
    for (const node of compiled.reachableOrder) {
      used.add(node.type);
    }
  }
  for (const required of [
    "particles",
    "transform",
    "displace",
    "fractalNoise",
    "dissolve",
    "stroke",
  ]) {
    assert.ok(used.has(required), `expected presets to use node "${required}"`);
  }
});

test("all 6 presets render deterministically, use exact palette, and stay inside bounds", () => {
  for (const file of PRESET_FILES) {
    const recipe = loadPreset(file);
    const batch = renderFrames(recipe);
    const allowed = new Set(
      recipe.palette.map((hex) => {
        const [r, g, b] = hexToRgb(hex);
        return `${r},${g},${b},255`;
      }),
    );

    // Random out-of-order sampling matches batch
    const sampleIdx = [recipe.frames - 1, Math.floor(recipe.frames / 2), 0];
    for (const i of sampleIdx) {
      const single = Buffer.from(renderFrame(recipe, i));
      assert.equal(single.equals(Buffer.from(batch[i]!)), true, `${file} frame ${i} mismatch`);
    }

    let nonEmptyFrames = 0;
    for (let i = 0; i < batch.length; i++) {
      const f = batch[i]!;
      const { opaque, borderHits } = measureBorderAndOpaque(f, recipe.size);
      if (opaque > 0) nonEmptyFrames++;
      assert.equal(borderHits, 0, `${file} frame ${i} clipped canvas edge`);
      for (let p = 0; p < f.length; p += 4) {
        if (f[p + 3] === 0) continue;
        const key = `${f[p]},${f[p + 1]},${f[p + 2]},${f[p + 3]}`;
        assert.ok(allowed.has(key), `${file} frame ${i} emitted unexpected color ${key}`);
      }
    }
    assert.equal(nonEmptyFrames, batch.length, `${file} should have content in all frames`);

    // Ensure motion across frames
    const first = Buffer.from(batch[0]!);
    const mid = Buffer.from(batch[Math.floor(batch.length / 2)]!);
    assert.equal(first.equals(mid), false, `${file} should animate between frames`);
  }
});

test("portal stays hollow in center and fire/portal loop cleanly without extreme jump", () => {
  const portal = loadPreset("presets/portal.json");
  const portalFrames = renderFrames(portal);
  for (let i = 0; i < portalFrames.length; i++) {
    // Exact center (31,31)..(32,32) should remain open/hollow
    let centerOpaque = 0;
    for (let y = 30; y <= 33; y++) {
      for (let x = 30; x <= 33; x++) {
        if (portalFrames[i]![(y * 64 + x) * 4 + 3]! > 0) centerOpaque++;
      }
    }
    assert.equal(centerOpaque, 0, `portal frame ${i} center should stay hollow`);
  }

  // Loop continuity check: seam diff (last -> first) stays comparable to normal frame-to-frame diff
  for (const file of ["presets/fire.json", "presets/portal.json"]) {
    const recipe = loadPreset(file);
    const frames = renderFrames(recipe);
    const diffPixels = (a: Uint8Array, b: Uint8Array) => {
      let d = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (
          a[i] !== b[i] ||
          a[i + 1] !== b[i + 1] ||
          a[i + 2] !== b[i + 2] ||
          a[i + 3] !== b[i + 3]
        ) {
          d++;
        }
      }
      return d;
    };
    const seam = diffPixels(frames[frames.length - 1]!, frames[0]!);
    let maxStep = 0;
    for (let i = 0; i < frames.length - 1; i++) {
      maxStep = Math.max(maxStep, diffPixels(frames[i]!, frames[i + 1]!));
    }
    assert.ok(seam <= maxStep * 1.4, `${file} loop seam (${seam}) jumped too far vs max step (${maxStep})`);
  }
});
