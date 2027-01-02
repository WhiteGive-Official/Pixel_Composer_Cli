import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { applyRecipeOverrides } from "../src/engine.ts";
import { analyzeFrames } from "../src/inspect.ts";
import { searchPresets } from "../src/presets.ts";
import { getCompiledGraph, hexToRgb, parseRecipe } from "../src/recipe.ts";
import type { GraphRecipe } from "../src/recipe.ts";
import { renderFrames } from "../src/render.ts";

const FULLFRAME_PRESETS = [
  "cloudscape",
  "nebula",
  "water_ripples",
  "aurora",
  "rain",
] as const;

const SPRITE_PRESETS = [
  "shield",
  "heal_motes",
  "hit_spark",
] as const;

const LOOPING_NEW_PRESETS = [
  "cloudscape",
  "nebula",
  "water_ripples",
  "aurora",
  "rain",
  "shield",
  "heal_motes",
] as const;

function loadRawPreset(name: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(`presets/${name}.json`, "utf8")) as Record<string, unknown>;
}

test("all 8 new P4.3 presets use all 6 new nodes in reachable paths and keep water_ripples under 32 nodes", () => {
  const reachableTypes = new Set<string>();
  for (const name of [...FULLFRAME_PRESETS, ...SPRITE_PRESETS]) {
    const raw = loadRawPreset(name);
    const recipe = parseRecipe(raw) as GraphRecipe;
    const compiled = getCompiledGraph(recipe);
    assert.ok(recipe.nodes.length < 32, `${name} should stay under 32 nodes`);
    for (const node of compiled.reachableOrder) {
      reachableTypes.add(node.type);
    }
  }
  for (const required of ["posterize", "levels", "gradient", "cellular", "ripples", "sparkle"]) {
    assert.ok(reachableTypes.has(required), `expected P4.3 presets to use "${required}"`);
  }

  const water = loadRawPreset("water_ripples");
  const waterNodes = water.nodes as Array<{ type: string }>;
  assert.ok(waterNodes.length <= 12, `expected water_ripples to stay compact (got ${waterNodes.length})`);
});

test("full-frame scenes have 100% opaque coverage and transparent sprites stay inside bounds without empty frames", () => {
  for (const name of FULLFRAME_PRESETS) {
    const recipe = parseRecipe(loadRawPreset(name));
    const report = analyzeFrames(recipe);
    assert.equal(report.summary.emptyFrames.length, 0, `${name} must have no empty frames`);
    assert.equal(report.summary.avgCoverage, 1, `${name} full-frame must have no transparent edge gaps`);
    for (const fm of report.frames) {
      assert.equal(fm.coverage, 1, `${name} frame ${fm.index} has transparent holes`);
    }
  }

  for (const name of SPRITE_PRESETS) {
    const recipe = parseRecipe(loadRawPreset(name));
    const report = analyzeFrames(recipe);
    assert.equal(report.summary.emptyFrames.length, 0, `${name} must have no empty frames`);
    assert.equal(report.summary.edgeTouchingFrames.length, 0, `${name} sprite must not clip edges`);
    assert.ok(report.summary.avgCoverage > 0.05 && report.summary.avgCoverage < 0.7);
  }
});

test("looping P4.3 presets animate smoothly and pass loopSeam diagnostics", () => {
  for (const name of LOOPING_NEW_PRESETS) {
    const recipe = parseRecipe(loadRawPreset(name));
    const report = analyzeFrames(recipe);
    assert.equal(report.loopSeam.status, "ok", `${name} seam status: ${report.loopSeam.reason}`);
    assert.equal(report.loopSeam.warnings.length, 0);
    assert.ok(report.loopSeam.seam!.changedPixels > 0, `${name} must stay in motion across seam`);
  }
});

test("cloudscape palette-swap variant changes colors only and preserves exact shape and rhythm", () => {
  const baseRaw = loadRawPreset("cloudscape");
  const sunsetSpec = JSON.parse(fs.readFileSync("examples/cloudscape_variants.json", "utf8")) as {
    variants: Array<{ name: string; overrides: Record<string, unknown> }>;
  };
  const sunsetOverride = sunsetSpec.variants.find((v) => v.name === "cloudscape_sunset")!.overrides;
  const sunsetRaw = applyRecipeOverrides(baseRaw, sunsetOverride);

  const baseRecipe = parseRecipe(baseRaw);
  const sunsetRecipe = parseRecipe(sunsetRaw);
  const baseFrames = renderFrames(baseRecipe);
  const sunsetFrames = renderFrames(sunsetRecipe);

  const baseIdxMap = new Map(
    baseRecipe.palette.map((hex, i) => [hexToRgb(hex).join(","), i]),
  );
  const sunsetIdxMap = new Map(
    sunsetRecipe.palette.map((hex, i) => [hexToRgb(hex).join(","), i]),
  );

  for (let fi = 0; fi < baseFrames.length; fi++) {
    const bf = baseFrames[fi]!;
    const sf = sunsetFrames[fi]!;
    for (let o = 0; o < bf.length; o += 4) {
      const bi = baseIdxMap.get(`${bf[o]},${bf[o + 1]},${bf[o + 2]}`);
      const si = sunsetIdxMap.get(`${sf[o]},${sf[o + 1]},${sf[o + 2]}`);
      assert.equal(bi, si, `frame ${fi} pixel ${o / 4} palette index diverged between clear and sunset`);
      assert.equal(bf[o + 3], sf[o + 3]);
    }
  }
});

test("preset catalog discovers new P4.3 presets in Chinese and English with loop filter", () => {
  assert.equal(searchPresets({ query: "云海" }).some((p) => p.name === "cloudscape"), true);
  assert.deepEqual(searchPresets({ query: "星云" }).map((p) => p.name), ["nebula"]);
  assert.deepEqual(searchPresets({ query: "涟漪" }).map((p) => p.name), ["water_ripples"]);
  assert.deepEqual(searchPresets({ query: "极光" }).map((p) => p.name), ["aurora"]);
  assert.deepEqual(searchPresets({ query: "雨幕" }).map((p) => p.name), ["rain"]);
  assert.deepEqual(searchPresets({ query: "护盾" }).map((p) => p.name), ["shield"]);
  assert.deepEqual(searchPresets({ query: "治疗" }).map((p) => p.name), ["heal_motes"]);
  assert.deepEqual(searchPresets({ query: "命中" }).map((p) => p.name), ["hit_spark"]);
  assert.equal(searchPresets({ query: "topdown" }).some((p) => p.name === "water_ripples"), true);
  assert.equal(searchPresets({ loop: true }).length, 18);
  assert.equal(searchPresets({ loop: false }).length, 5);
});

test("refined P4.3 presets satisfy visual anti-repetition, highlight presence, and rain ground-isolation checks", () => {
  // 1. cloudscape must not clone its left and right halves across 128px width
  const cs = parseRecipe(loadRawPreset("cloudscape"));
  const csFrames = renderFrames(cs);
  let sameHalf = 0;
  let totalHalf = 0;
  let csSky = 0;
  let csWhite = 0;
  for (const f of csFrames) {
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const a = (y * 128 + x) * 4;
        const b = (y * 128 + x + 64) * 4;
        totalHalf++;
        if (f[a] === f[b] && f[a + 1] === f[b + 1] && f[a + 2] === f[b + 2]) sameHalf++;
      }
    }
    for (let o = 0; o < f.length; o += 4) {
      if (f[o] === 0x2e && f[o + 1] === 0x6a && f[o + 2] === 0xb0) csSky++;
      if (f[o] === 0xfc && f[o + 1] === 0xfe && f[o + 2] === 0xff) csWhite++;
    }
  }
  assert.ok(sameHalf / totalHalf < 0.5, `cloudscape half-repeat ${(sameHalf / totalHalf).toFixed(3)} should be < 0.5`);
  assert.ok(csSky / (totalHalf * 2) > 0.2, "cloudscape sky breathing room should be substantial");
  assert.ok(csWhite / (totalHalf * 2) < 0.35, "cloudscape pure white highlight should not overwhelm frame");

  // 2. nebula must have substantial glowing cyan highlight bands (#64C2DE)
  const nebFrames = renderFrames(parseRecipe(loadRawPreset("nebula")));
  let cyanPx = 0;
  for (const f of nebFrames) {
    for (let o = 0; o < f.length; o += 4) {
      if (f[o] === 0x64 && f[o + 1] === 0xc2 && f[o + 2] === 0xde) cyanPx++;
    }
  }
  assert.ok(cyanPx > 10_000, `nebula cyan highlight pixels (${cyanPx}) should exceed 10000`);

  // 3. rain splashes_ground must keep 0 pixels above the horizon (y < 41) and include bright rain streaks
  const rainRaw = loadRawPreset("rain");
  const rainFrames = renderFrames(parseRecipe(rainRaw));
  let brightRainPx = 0;
  let midRainPx = 0;
  for (const f of rainFrames) {
    for (let o = 0; o < f.length; o += 4) {
      if (f[o] === 0xe3 && f[o + 1] === 0xf4 && f[o + 2] === 0xff) brightRainPx++;
      if (f[o] === 0x7a && f[o + 1] === 0xa3 && f[o + 2] === 0xc9) midRainPx++;
    }
  }
  assert.ok(brightRainPx > 100, `rain should include crisp bright streaks (got ${brightRainPx})`);
  assert.ok(midRainPx > 500, `rain should include visible mid-tone streaks/splashes (got ${midRainPx})`);

  const splashOnly = renderFrames(parseRecipe({ ...rainRaw, output: "splashes_ground" }));
  let splashSkyPx = 0;
  let splashGroundPx = 0;
  for (const sf of splashOnly) {
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 96; x++) {
        if (sf[(y * 96 + x) * 4 + 3]! > 0) {
          if (y < 41) splashSkyPx++;
          else splashGroundPx++;
        }
      }
    }
  }
  assert.equal(splashSkyPx, 0, "rain ground splashes must not float above horizon");
  assert.ok(splashGroundPx > 0, "rain must render visible splashes on ground");

  // 4. water_ripples uses all 4 palette tones across its animation
  const wrFrames = renderFrames(parseRecipe(loadRawPreset("water_ripples")));
  const wrColors = new Set<string>();
  for (const f of wrFrames) {
    for (let o = 0; o < f.length; o += 4) {
      if (f[o + 3]! > 0) wrColors.add(`${f[o]},${f[o + 1]},${f[o + 2]}`);
    }
  }
  assert.equal(wrColors.size, 4, "water_ripples should utilize all 4 palette tones");
});
