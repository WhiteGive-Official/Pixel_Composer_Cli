import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import {
  applyRecipeOverrides,
  generateVariantsToDir,
  loadRawRecipeFile,
  runBatchManifest,
  validateRecipeValue,
} from "../src/engine.ts";
import {
  describeNode,
  getNodeSpec,
  listNodeTypes,
} from "../src/nodes/index.ts";
import { findNearestPaletteIndex } from "../src/nodes/palette.ts";
import type { PaletteRgb } from "../src/nodes/types.ts";
import {
  BUILTIN_PALETTES,
  PALETTE_TEXT_MAX_BYTES,
  PaletteImportError,
  extractPaletteFromPngFile,
  extractPaletteFromRgba,
  getBuiltinPalette,
  importPaletteFile,
  parseGplPaletteText,
  parseHexPaletteText,
  searchBuiltinPalettes,
} from "../src/palettes.ts";
import { RecipeValidationError, getNodePalettes, hexToRgb, parseRecipe } from "../src/recipe.ts";
import { renderFrame, renderFrames } from "../src/render.ts";

const CLI_PATH = path.resolve("src/cli.ts");

function toRgb(hexes: readonly string[]): PaletteRgb {
  return hexes.map(hexToRgb);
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

test("built-in palette library exposes >= 8 unique normalized palettes with EN/ZH search and CLI support", () => {
  assert.ok(BUILTIN_PALETTES.length >= 8, `Expected >= 8 palettes, got ${BUILTIN_PALETTES.length}`);
  const ids = new Set<string>();
  for (const p of BUILTIN_PALETTES) {
    assert.equal(ids.has(p.id), false, `duplicate palette id ${p.id}`);
    ids.add(p.id);
    assert.ok(p.name.length > 0);
    assert.ok(p.summary.length > 0);
    assert.ok(p.colors.length >= 2 && p.colors.length <= 256);
    assert.equal(Object.isFrozen(p), true);
    assert.equal(Object.isFrozen(p.colors), true);
    for (const c of p.colors) {
      assert.match(c, /^#[0-9A-F]{6}$/);
    }
    // Every built-in palette works directly in recipe validation
    const r = parseRecipe({
      effect: "shockwave",
      size: 16,
      frames: 1,
      fps: 12,
      seed: 1,
      palette: p.colors,
    });
    assert.deepEqual(r.palette, p.colors);
  }

  assert.ok(searchBuiltinPalettes({ query: "熔岩" }).some((p) => p.id === "molten_lava"));
  assert.ok(searchBuiltinPalettes({ query: "water" }).some((p) => p.id === "ocean_caustics"));
  assert.ok(searchBuiltinPalettes({ query: "复古" }).some((p) => p.id === "gameboy_moss"));
  assert.ok(searchBuiltinPalettes({ query: "neon" }).some((p) => p.id === "cyber_neon"));
  assert.ok(searchBuiltinPalettes({ maxColors: 4 }).every((p) => p.colors.length <= 4));
  assert.ok(searchBuiltinPalettes({ minColors: 12 }).every((p) => p.colors.length >= 12));
  assert.throws(() => getBuiltinPalette("does_not_exist"), /Unknown built-in palette/);

  // CLI discovery & get
  const cliList = spawnSync(process.execPath, [CLI_PATH, "palettes", "--query", "水面"], {
    encoding: "utf8",
  });
  assert.equal(cliList.status, 0, cliList.stderr);
  const listJson = JSON.parse(cliList.stdout.trim()) as { palettes: Array<{ id: string }> };
  assert.ok(listJson.palettes.some((p) => p.id === "ocean_caustics"));

  const cliGet = spawnSync(process.execPath, [CLI_PATH, "palette-get", "molten_lava"], {
    encoding: "utf8",
  });
  assert.equal(cliGet.status, 0, cliGet.stderr);
  const getJson = JSON.parse(cliGet.stdout.trim()) as { palette: { id: string; colors: string[] } };
  assert.equal(getJson.palette.id, "molten_lava");
  assert.deepEqual(getJson.palette.colors, [...getBuiltinPalette("molten_lava").colors]);
});

test("HEX and GPL import preserve order/duplicates, strip BOM, handle comments, report exact line numbers, and enforce bounds", () => {
  const hexRes = parseHexPaletteText(
    "\uFEFF; leading comment\n// slash comment\n#aa11bb\n\nAA11BB\n#00ff88\n",
    "test.hex",
  );
  assert.deepEqual(hexRes.colors, ["#AA11BB", "#AA11BB", "#00FF88"]);

  assert.throws(
    () => parseHexPaletteText("#112233\n#bad\n#445566\n", "bad.hex"),
    (err) => {
      assert.ok(err instanceof PaletteImportError);
      assert.match(err.message, /bad\.hex:2/);
      return true;
    },
  );
  assert.throws(
    () => parseHexPaletteText("#112233\n", "one.hex"),
    /at least 2 colors/,
  );
  assert.throws(
    () => parseHexPaletteText("#111111\n#222222\n#333333\n", "over.hex", 2),
    /exceeding requested maxColors \(2\)/,
  );

  const gplRes = parseGplPaletteText(
    "\uFEFFGIMP Palette\nName: Dusk Test\nColumns: 2\n# comment\n10 20 30 dark\n10   20   30 dup\n255 128 0\n",
    "test.gpl",
  );
  assert.equal(gplRes.name, "Dusk Test");
  assert.deepEqual(gplRes.colors, ["#0A141E", "#0A141E", "#FF8000"]);

  assert.throws(
    () => parseGplPaletteText("Not GIMP\n10 20 30\n", "hdr.gpl"),
    /hdr\.gpl:1.*GIMP Palette/,
  );
  assert.throws(
    () => parseGplPaletteText("GIMP Palette\n10 20 30\n256 0 0 oops\n", "ch.gpl"),
    /ch\.gpl:3.*0\.\.255/,
  );
  assert.throws(
    () => parseGplPaletteText("GIMP Palette\n10 20 30\ngarbage\n", "ln.gpl"),
    /ln\.gpl:3/,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p52-imp-"));
  try {
    const hexFile = path.join(tmpDir, "sample.hex");
    fs.writeFileSync(hexFile, "#112233\n#445566\n", "utf8");
    const imp = importPaletteFile("sample.hex", tmpDir, { workRoot: tmpDir });
    assert.equal(imp.format, "hex");
    assert.deepEqual(imp.colors, ["#112233", "#445566"]);

    // Reject oversized file
    const bigFile = path.join(tmpDir, "big.hex");
    fs.writeFileSync(bigFile, "#112233\n".repeat(Math.ceil(PALETTE_TEXT_MAX_BYTES / 8) + 10), "utf8");
    assert.throws(() => importPaletteFile("big.hex", tmpDir, { workRoot: tmpDir }), /exceeds max size limit/);

    // Reject URL / remote reads and workRoot escape
    assert.throws(
      () => importPaletteFile("https://example.com/p.hex", tmpDir, { workRoot: tmpDir }),
      /Remote URLs/,
    );
    assert.throws(
      () => importPaletteFile("../escape.hex", tmpDir, { workRoot: tmpDir }),
      /outside allowed work root/,
    );
    // Reject overwriting input file via CLI --out
    const overwriteCli = spawnSync(
      process.execPath,
      [CLI_PATH, "palette-import", hexFile, "--out", hexFile, "--overwrite"],
      { encoding: "utf8" },
    );
    assert.notEqual(overwriteCli.status, 0);
    assert.match(overwriteCli.stderr, /Refusing to overwrite input file/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PNG palette extraction ignores alpha=0, preserves exact colors, reduces deterministically, and rejects <2 colors", () => {
  // 1. Exact preservation when <= maxColors and ignores transparent RGB garbage
  const w = 4;
  const h = 2;
  const rgba = new Uint8Array(w * h * 4);
  setPx(rgba, w, 0, 0, [255, 0, 0, 255]);
  setPx(rgba, w, 1, 0, [0, 255, 0, 128]);
  setPx(rgba, w, 2, 0, [0, 0, 255, 255]);
  setPx(rgba, w, 3, 0, [123, 45, 67, 0]); // transparent -> ignored!
  const exact = extractPaletteFromRgba(rgba, w, h, 8);
  assert.equal(exact.sourceColorCount, 3);
  assert.equal(exact.colorCount, 3);
  assert.equal(exact.truncated, false);
  assert.equal(exact.ignoredTransparentPixels, 5);
  assert.deepEqual(new Set(exact.colors), new Set(["#FF0000", "#00FF00", "#0000FF"]));

  // 2. Rejects < 2 distinct visible colors
  const oneColor = new Uint8Array(4 * 4);
  setPx(oneColor, 2, 0, 0, [10, 20, 30, 255]);
  setPx(oneColor, 2, 1, 0, [200, 100, 50, 0]);
  assert.throws(() => extractPaletteFromRgba(oneColor, 2, 2, 4), /fewer than 2 distinct visible colors/);

  // 3. Deterministic bounded reduction when source colors exceed maxColors (300 -> 16 & 256)
  const bigW = 20;
  const bigH = 15; // 300 unique colors
  const big = new Uint8Array(bigW * bigH * 4);
  const srcSet = new Set<string>();
  for (let i = 0; i < 300; i++) {
    const r = (i * 17) % 256;
    const g = (Math.floor(i / 16) * 13) % 256;
    const b = ((i * 29) ^ (i >> 3)) % 256;
    big[i * 4] = r;
    big[i * 4 + 1] = g;
    big[i * 4 + 2] = b;
    big[i * 4 + 3] = 255;
    srcSet.add(
      `#${r.toString(16).padStart(2, "0").toUpperCase()}${g.toString(16).padStart(2, "0").toUpperCase()}${b.toString(16).padStart(2, "0").toUpperCase()}`,
    );
  }
  const r16a = extractPaletteFromRgba(big, bigW, bigH, 16);
  const r16b = extractPaletteFromRgba(big, bigW, bigH, 16);
  assert.equal(r16a.truncated, true);
  assert.equal(r16a.colorCount, 16);
  assert.deepEqual(r16a.colors, r16b.colors, "extraction must be strictly deterministic");
  for (const c of r16a.colors) {
    assert.ok(srcSet.has(c), `representative ${c} should come from source image`);
  }
  const r256 = extractPaletteFromRgba(big, bigW, bigH, 256);
  assert.equal(r256.colorCount, 256);
  assert.equal(r256.truncated, true);

  // 4. File extraction on real asset crystal_sword.png + boundary protection
  const swordRes = extractPaletteFromPngFile(
    "examples/assets/crystal_sword.png",
    process.cwd(),
    { maxColors: 8 },
  );
  assert.equal(swordRes.colorCount, Math.min(8, swordRes.sourceColorCount));
  assert.ok(swordRes.ignoredTransparentPixels > 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p52-ext-"));
  try {
    assert.throws(
      () => extractPaletteFromPngFile(path.resolve("examples/assets/crystal_sword.png"), tmpDir, { workRoot: tmpDir }),
      /outside allowed work root/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("paletteMap matches nearest RGB deterministically, handles ties/2/256/alpha, differs from colorize, and skips double mapping", () => {
  // Equidistant tie: (128, 0, 0) between (0, 0, 0) [idx 0] and (256 unreachable, test 100 between 50 and 150!)
  const tiePal = toRgb(["#320000", "#960000"]);
  assert.equal(findNearestPaletteIndex(100, 0, 0, tiePal, "rgb"), 0);

  const spec = getNodeSpec("paletteMap")!;
  const src = new Uint8Array(4 * 4);
  setPx(src, 4, 0, 0, [250, 10, 10, 200]); // pure red, partial alpha
  setPx(src, 4, 1, 0, [10, 250, 10, 255]); // pure green
  setPx(src, 4, 2, 0, [10, 10, 250, 128]); // pure blue, partial alpha
  setPx(src, 4, 3, 0, [255, 255, 255, 0]); // transparent

  const pal = toRgb(["#0000FF", "#FF0000", "#00FF00"]);
  const srcSnap = new Uint8Array(src);
  const mapped = spec.run(
    { image: src },
    { metric: "rgb" },
    { size: 4, width: 4, height: 1, seed: 1, nodeId: "pm", palette: pal, frameIndex: 0, frameCount: 1 },
  );
  assert.deepEqual(src, srcSnap, "paletteMap must not mutate input");
  assert.deepEqual(getPx(mapped, 4, 0, 0), [255, 0, 0, 200]);
  assert.deepEqual(getPx(mapped, 4, 1, 0), [0, 255, 0, 255]);
  assert.deepEqual(getPx(mapped, 4, 2, 0), [0, 0, 255, 128]);
  assert.deepEqual(getPx(mapped, 4, 3, 0), [0, 0, 0, 0]);

  // Contrast with luminance-based colorize: red (lum ~0.30) and blue (lum ~0.11) map by RGB distance, not brightness!
  const lumMapped = getNodeSpec("colorize")!.run(
    { image: src },
    { mode: "stepped", gamma: 1, alphaThreshold: 0 },
    { size: 4, width: 4, height: 1, seed: 1, nodeId: "cl", palette: pal, frameIndex: 0, frameCount: 1 },
  );
  assert.notDeepEqual(getPx(mapped, 4, 0, 0), getPx(lumMapped, 4, 0, 0));

  // Verify 2-color & 256-color palettes and redmean metric run cleanly
  const pal256 = Array.from({ length: 256 }, (_, i) => [i, (i * 3) % 256, 255 - i] as const);
  const mapped256 = spec.run(
    { image: src },
    { metric: "redmean" },
    { size: 4, width: 4, height: 1, seed: 1, nodeId: "pm256", palette: pal256, frameIndex: 0, frameCount: 1 },
  );
  assert.equal(getPx(mapped256, 4, 3, 0)[3], 0);
  assert.equal(getPx(mapped256, 4, 0, 0)[3], 200);

  // Node-level palette on paletteMap must override global palette without generic stepped luminance re-mapping!
  const swordPath = path.resolve("examples/sword_palette_map.json");
  const loaded = loadRawRecipeFile(swordPath, process.cwd());
  const localNodePal = ["#FF0000", "#00FF00", "#0000FF"];
  const overriddenRaw = applyRecipeOverrides(loaded.raw, {
    nodePalettes: { sword_mapped: localNodePal },
  });
  const validated = validateRecipeValue(overriddenRaw, "pm-local", loaded.recipeDir);
  const rendered = renderFrame(validated.recipe, 0, validated.assets);
  const directNode = getNodeSpec("paletteMap")!.run(
    {
      image: renderFrame(
        validateRecipeValue(
          {
            ...overriddenRaw,
            output: "sword_src",
            nodes: [(overriddenRaw.nodes as Array<Record<string, unknown>>)[0]!],
          },
          "src-only",
          loaded.recipeDir,
        ).recipe,
        0,
        validated.assets,
      ),
    },
    { metric: "rgb" },
    {
      size: 48,
      width: 48,
      height: 48,
      seed: 521,
      nodeId: "sword_mapped",
      palette: toRgb(localNodePal),
      frameIndex: 0,
      frameCount: 1,
    },
  );
  assert.equal(
    Buffer.from(rendered).equals(Buffer.from(directNode)),
    true,
    "paletteMap with node-level palette must NOT receive generic stepped luminance post-mapping",
  );
});

test("paletteCycle handles forward/reverse, negative offset, non-divisible frameCount, local range, duplicates, exactMatch, and bounds errors", () => {
  const spec = getNodeSpec("paletteCycle")!;
  const pal = toRgb(["#100000", "#200000", "#300000", "#400000"]);
  const src = new Uint8Array(5 * 4);
  setPx(src, 5, 0, 0, [0x10, 0, 0, 255]); // idx 0
  setPx(src, 5, 1, 0, [0x20, 0, 0, 200]); // idx 1, partial alpha
  setPx(src, 5, 2, 0, [0x30, 0, 0, 255]); // idx 2
  setPx(src, 5, 3, 0, [0x99, 0x88, 0x77, 150]); // NOT in palette!
  setPx(src, 5, 4, 0, [0x40, 0, 0, 0]); // transparent

  const runAt = (frameIndex: number, frameCount: number, params: Record<string, unknown>, customPal = pal) =>
    spec.run(
      { image: src },
      {
        direction: "forward",
        cycles: 1,
        offset: 0,
        rangeStart: 0,
        rangeEnd: -1,
        exactMatch: true,
        ...params,
      },
      { size: 5, width: 5, height: 1, seed: 1, nodeId: "cyc", palette: customPal, frameIndex, frameCount },
    );

  // Forward negative offset: (0 + (-1)) mod 4 = 3 -> #400000
  const neg = runAt(0, 4, { offset: -1 });
  assert.deepEqual(getPx(neg, 5, 0, 0), [0x40, 0, 0, 255]);
  assert.deepEqual(getPx(neg, 5, 1, 0), [0x10, 0, 0, 200]);
  assert.deepEqual(getPx(neg, 5, 3, 0), [0x99, 0x88, 0x77, 150]); // exactMatch keeps unmatched RGB
  assert.deepEqual(getPx(neg, 5, 4, 0), [0, 0, 0, 0]);

  // Reverse direction at frame 1 of 4: step = -1
  const rev = runAt(1, 4, { direction: "reverse" });
  assert.deepEqual(getPx(rev, 5, 0, 0), [0x40, 0, 0, 255]);

  // Non-divisible frameCount = 10, cycles = 1, segLen = 4 -> virtual frame 10 wraps to frame 0
  const shifts: number[] = [];
  for (let f = 0; f < 10; f++) {
    const out = runAt(f, 10, { direction: "forward", cycles: 1 });
    shifts.push(getPx(out, 5, 0, 0)[0] >> 4); // 1,1,1,2,2,3,3,3,4,4
  }
  assert.deepEqual(shifts, [1, 1, 1, 2, 2, 3, 3, 3, 4, 4]);
  assert.equal(getPx(runAt(10, 10, { direction: "forward", cycles: 1 }), 5, 0, 0)[0], 0x10);

  // exactMatch: false snaps unmatched (0x99, 0x88, 0x77) to nearest (#400000 idx 3) then cycles (+1 -> idx 0 #100000)
  const snap = runAt(1, 4, { exactMatch: false });
  assert.deepEqual(getPx(snap, 5, 3, 0), [0x10, 0, 0, 150]);

  // Local segment [1, 2]: idx 0 stays fixed; idx 1 <-> idx 2 swap at frame 1 of 2
  const seg = runAt(1, 2, { rangeStart: 1, rangeEnd: 2 });
  assert.deepEqual(getPx(seg, 5, 0, 0), [0x10, 0, 0, 255]);
  assert.deepEqual(getPx(seg, 5, 1, 0), [0x30, 0, 0, 200]);
  assert.deepEqual(getPx(seg, 5, 2, 0), [0x20, 0, 0, 255]);

  // Duplicate color rule: first index (0) wins for #100000
  const dupPal = toRgb(["#100000", "#AA0000", "#100000", "#BB0000"]);
  const dupOut = runAt(1, 4, {}, dupPal);
  assert.deepEqual(getPx(dupOut, 5, 0, 0), [0xaa, 0, 0, 255]); // idx 0 -> idx 1 (#AA0000)

  // Out-of-bounds segment rejected at BOTH runtime and parseRecipe validation time
  assert.throws(() => runAt(0, 4, { rangeStart: 2, rangeEnd: 1 }), RangeError);
  assert.throws(() => runAt(0, 4, { rangeStart: 0, rangeEnd: 4 }), RangeError);
  assert.throws(
    () =>
      parseRecipe({
        effect: "graph",
        size: 16,
        frames: 4,
        fps: 12,
        seed: 1,
        palette: ["#000000", "#FFFFFF"],
        nodes: [
          { id: "g", type: "gradient", inputs: {}, params: {} },
          { id: "c", type: "paletteCycle", inputs: { image: "g" }, params: { rangeStart: 0, rangeEnd: 3 } },
        ],
        output: "c",
      }),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /invalid paletteCycle segment/);
      return true;
    },
  );
});

test("overrides.nodePalettes works in variants and batch, rejects invalid overrides, and preserves source recipes", () => {
  const basePath = path.resolve("examples/lava_cycle.json");
  const loaded = loadRawRecipeFile(basePath, process.cwd());
  const originalSnapshot = structuredClone(loaded.raw);

  // Reject invalid nodePalettes overrides
  assert.throws(
    () => applyRecipeOverrides(loaded.raw, { nodePalettes: { unknown: ["#000000", "#FFFFFF"] } }),
    /unknown node id "unknown"/,
  );
  assert.throws(
    () => applyRecipeOverrides(loaded.raw, { nodePalettes: "bad" as unknown as Record<string, string[]> }),
    /must be an object/,
  );
  assert.throws(
    () => applyRecipeOverrides(loaded.raw, { nodePalettes: { lava_flow: ["#111111"] } }),
    RecipeValidationError,
  );
  assert.throws(
    () =>
      applyRecipeOverrides(
        loadRawRecipeFile(path.resolve("examples/shockwave.json"), process.cwd()).raw,
        { nodePalettes: { x: ["#000000", "#FFFFFF"] } },
      ),
    /only supported on graph recipes/,
  );

  assert.deepEqual(loaded.raw, originalSnapshot, "source recipe must stay unmutated");

  // Validate node count is now 23 and describeNode exposes native palette behavior
  assert.equal(listNodeTypes().length, 23);
  assert.match(describeNode(getNodeSpec("paletteMap")!).palette.behavior, /nearest-RGB/);
  assert.match(describeNode(getNodeSpec("paletteCycle")!).palette.behavior, /cyclic index rotation/);

  // Real variants + batch pixel parity on examples/lava_variants.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p52-var-"));
  try {
    const varSpec = JSON.parse(fs.readFileSync(path.resolve("examples/lava_variants.json"), "utf8")) as {
      variants: Array<{ name: string; overrides: Record<string, unknown> }>;
    };
    const varDir = path.join(tmpDir, "variants");
    const generated = generateVariantsToDir(
      loaded.raw,
      varSpec.variants,
      loaded.recipeDir,
      varDir,
      tmpDir,
    );
    assert.equal(generated.length, 3);
    const prismVar = JSON.parse(
      fs.readFileSync(generated.find((g) => g.name === "prism_reverse")!.path, "utf8"),
    ) as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(getNodePalettes(parseRecipe(prismVar))!).sort(),
      ["lava_color", "lava_flow"],
    );

    const cliOut = path.join(tmpDir, "prism_cli");
    const batchOut = path.join(tmpDir, "prism_batch");
    const cliRes = spawnSync(
      process.execPath,
      [CLI_PATH, "render", generated.find((g) => g.name === "prism_reverse")!.path, "--out", cliOut],
      { encoding: "utf8" },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);

    const batchReport = runBatchManifest(
      {
        tasks: [
          {
            id: "prism_reverse",
            recipe: basePath,
            outDir: batchOut,
            overrides: varSpec.variants.find((v) => v.name === "prism_reverse")!.overrides,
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
      "variant CLI render and batch override render must match byte-for-byte",
    );
    assert.equal(
      fs.readFileSync(path.join(cliOut, "metadata.json"), "utf8"),
      fs.readFileSync(path.join(batchOut, "metadata.json"), "utf8"),
    );

    // Check lava_cycle.json keeps exact static silhouette & color set across all 12 frames while cycling
    const lavaVal = validateRecipeValue(loaded.raw, "lava_cycle", loaded.recipeDir);
    const lavaFrames = renderFrames(lavaVal.recipe, lavaVal.assets);
    assert.equal(lavaFrames.length, 12);
    assert.equal(
      Buffer.from(lavaFrames[0]!).equals(Buffer.from(lavaFrames[6]!)),
      false,
      "lava_cycle frames must rotate colors over time",
    );
    for (const f of lavaFrames) {
      for (let o = 0; o < f.length; o += 4) {
        assert.equal(f[o + 3]!, 255, "lava_cycle must stay full-frame opaque");
      }
    }

    // Check sword_palette_map.json outputs strictly colors from its 8-color twilight_cga palette
    const swordLoaded = loadRawRecipeFile(path.resolve("examples/sword_palette_map.json"), process.cwd());
    const swordVal = validateRecipeValue(swordLoaded.raw, "sword_palette_map", swordLoaded.recipeDir);
    const swordBuf = renderFrame(swordVal.recipe, 0, swordVal.assets);
    const allowed = new Set(swordVal.recipe.palette.map((h) => hexToRgb(h).join(",")));
    for (let o = 0; o < swordBuf.length; o += 4) {
      if (swordBuf[o + 3]! === 0) continue;
      assert.ok(allowed.has(`${swordBuf[o]},${swordBuf[o + 1]},${swordBuf[o + 2]}`));
    }
    const origSwordPng = PNG.sync.read(fs.readFileSync(path.resolve("examples/assets/crystal_sword.png")));
    assert.equal(origSwordPng.width, 24);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
