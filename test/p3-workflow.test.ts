import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import {
  analyzeRecipe,
  applyRecipeOverrides,
  copyPresetToFile,
  generateVariantsToDir,
  loadRawRecipeFile,
  previewRecipe,
  renderValidatedToDir,
  runBatchManifest,
  tuneRecipe,
  validateRecipeValue,
} from "../src/engine.ts";
import { searchPresets } from "../src/presets.ts";
import { computeVisibleFrameDiff } from "../src/inspect.ts";
import { renderFrames } from "../src/render.ts";

const CLI_PATH = path.resolve("src/cli.ts");

function runCli(args: readonly string[], cwd?: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    ...(cwd ? { cwd } : {}),
  });
}

function makeTinyPng(width: number, height: number, color: [number, number, number, number]): Buffer {
  const png = new PNG({ width, height, colorType: 6 });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      png.data[o] = color[0];
      png.data[o + 1] = color[1];
      png.data[o + 2] = color[2];
      png.data[o + 3] = color[3];
    }
  }
  return PNG.sync.write(png);
}

test("preset search supports Chinese and English keywords and loop filter", () => {
  const fireZh = searchPresets({ query: "火焰" });
  assert.deepEqual(fireZh.map((p) => p.name), ["fire"]);

  const loopOnly = searchPresets({ loop: true });
  assert.deepEqual(
    loopOnly.map((p) => p.name).sort(),
    [
      "alpine_lake",
      "arcane_vortex",
      "aurora",
      "cloudscape",
      "fire",
      "granite_valley",
      "heal_motes",
      "moonlit_coast",
      "nebula",
      "pastel_dusk_lake",
      "portal",
      "rain",
      "rune_relic",
      "shield",
      "starry_fjord",
      "sunbreak_clouds",
      "sunset_lighthouse",
      "water_ripples",
    ],
  );

  const slashEn = searchPresets({ query: "sword" });
  assert.deepEqual(slashEn.map((p) => p.name), ["slash"]);
});

test("png node loads Unicode/space paths, non-square aspect ratio, preserves colors, and rejects bad inputs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-png-"));
  try {
    const assetDir = path.join(tmpDir, "素材 目录");
    fs.mkdirSync(assetDir, { recursive: true });
    const goodPng = path.join(assetDir, "青色 道具.png");
    fs.writeFileSync(goodPng, makeTinyPng(12, 6, [0x22, 0xdd, 0x88, 255]));

    const recipe = {
      effect: "graph",
      size: 24,
      frames: 2,
      fps: 12,
      seed: 1,
      palette: ["#000000", "#444444", "#888888", "#FFFFFF"],
      nodes: [
        {
          id: "sprite",
          type: "png",
          params: { path: "素材 目录/青色 道具.png", fit: "center" },
        },
      ],
      output: "sprite",
    };

    const validated = validateRecipeValue(recipe, "inline", tmpDir);
    assert.equal(validated.assetPaths.length, 1);
    const frames = renderFrames(validated.recipe, validated.assets);
    const centerOff = (12 * 24 + 12) * 4;
    // Center keeps exact non-palette original color!
    assert.deepEqual(
      [frames[0]![centerOff], frames[0]![centerOff + 1], frames[0]![centerOff + 2], frames[0]![centerOff + 3]],
      [0x22, 0xdd, 0x88, 255],
    );
    // Top-left transparent margin
    assert.equal(frames[0]![3], 0);
    // Non-square aspect ratio preserved (width 12, height 6 -> top row y=6 is transparent, y=10 opaque)
    assert.equal(frames[0]![(6 * 24 + 12) * 4 + 3], 0);
    assert.equal(frames[0]![(10 * 24 + 12) * 4 + 3], 255);

    // Non-PNG file rejected with node & field location
    const fakePng = path.join(assetDir, "not.png");
    fs.writeFileSync(fakePng, "hello world", "utf8");
    assert.throws(
      () =>
        validateRecipeValue(
          {
            ...recipe,
            nodes: [{ id: "bad", type: "png", params: { path: "素材 目录/not.png" } }],
            output: "bad",
          },
          "bad",
          tmpDir,
        ),
      /bad.*params\.path.*not a valid PNG/i,
    );

    // Missing PNG rejected
    assert.throws(
      () =>
        validateRecipeValue(
          {
            ...recipe,
            nodes: [{ id: "miss", type: "png", params: { path: "missing.png" } }],
            output: "miss",
          },
          "miss",
          tmpDir,
        ),
      /miss.*missing or unreadable/i,
    );

    // Overwriting input PNG (e.g. spritesheet.png collision) is refused
    const collidePng = path.join(assetDir, "spritesheet.png");
    fs.writeFileSync(collidePng, makeTinyPng(12, 6, [0x22, 0xdd, 0x88, 255]));
    assert.throws(
      () =>
        renderValidatedToDir(validated.recipe, validated.assets, assetDir, tmpDir, {
          protectedFiles: [collidePng],
        }),
      /overwrite/i,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("preset-copy, variants rewrite relative PNG paths cleanly, and raw format stays intact", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-var-"));
  try {
    const copiedPath = path.join(tmpDir, "my_fire.json");
    copyPresetToFile("fire", copiedPath, tmpDir);
    assert.equal(fs.existsSync(copiedPath), true);
    // Refuses overwrite without flag
    assert.throws(() => copyPresetToFile("fire", copiedPath, tmpDir), /overwrite/i);

    const loaded = loadRawRecipeFile("examples/sword_glow.json", process.cwd());
    const variantDir = path.join(tmpDir, "variants");
    const variants = generateVariantsToDir(
      loaded.raw,
      [
        { name: "v1", overrides: { seed: 101, palette: ["#111133", "#2244AA", "#66BBFF", "#FFFFFF"] } },
        { name: "v2", overrides: { seed: 202, nodeParams: { back_halo: { radius: 3 } } } },
      ],
      loaded.recipeDir,
      variantDir,
      tmpDir,
    );
    assert.equal(variants.length, 2);

    const v1Raw = JSON.parse(fs.readFileSync(variants[0]!.path, "utf8")) as {
      nodes: Array<{ id: string; type: string; params: Record<string, unknown> }>;
    };
    const pngNode = v1Raw.nodes.find((n) => n.type === "png")!;
    // Rewritten relative path still resolves to the original crystal_sword.png!
    assert.equal(
      fs.existsSync(path.resolve(variantDir, String(pngNode.params.path))),
      true,
    );
    // No internal { kind: "static" } objects leaked into JSON!
    assert.equal(JSON.stringify(v1Raw).includes('"kind":"static"'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("preview matches full render pixels at scale=1 transparent and analyze distinguishes empty frames", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-inspect-"));
  try {
    const raw = {
      effect: "graph",
      size: 16,
      frames: 3,
      fps: 12,
      seed: 1,
      palette: ["#000000", "#555555", "#AAAAAA", "#FFFFFF"],
      nodes: [
        {
          id: "c",
          type: "circle",
          params: {
            radius: 0.25,
            softness: 0,
            brightness: {
              keyframes: [
                { frame: 0, value: 0, easing: "step" },
                { frame: 1, value: 1, easing: "step" },
                { frame: 2, value: 0.5 },
              ],
            },
          },
        },
      ],
      output: "c",
    };

    const validated = validateRecipeValue(raw, "inline", tmpDir);
    const full = renderFrames(validated.recipe, validated.assets);

    const preview = previewRecipe(validated.recipe, validated.assets, {
      frames: [1],
      scale: 1,
      layout: "single",
      background: "transparent",
    });
    const decoded = PNG.sync.read(preview.png);
    assert.equal(Buffer.from(decoded.data).equals(Buffer.from(full[1]!)), true);

    const report = analyzeRecipe(validated.recipe, validated.assets);
    assert.deepEqual(report.summary.emptyFrames, [0]);
    assert.equal(report.frames[0]!.empty, true);
    assert.equal(report.frames[1]!.empty, false);
    assert.ok(report.frames[1]!.coverage > 0.1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("auto-tune improves coverage monotonically and refuses animated keyframe params", () => {
  const raw: Record<string, unknown> = {
    effect: "graph",
    size: 32,
    frames: 4,
    fps: 12,
    seed: 1,
    palette: ["#111111", "#444444", "#888888", "#FFFFFF"],
    nodes: [
      {
        id: "disc",
        type: "circle",
        params: {
          radius: 0.1,
          softness: 0,
          brightness: {
            keyframes: [
              { frame: 0, value: 1, easing: "linear" },
              { frame: 3, value: 1 },
            ],
          },
        },
      },
    ],
    output: "disc",
  };
  const originalSnapshot = JSON.stringify(raw);
  const validated = validateRecipeValue(raw, "tune-test", process.cwd());
  const tuned = tuneRecipe(raw, validated.assets, {
    nodeId: "disc",
    param: "radius",
    targetCoverage: 0.28,
    steps: 9,
  });

  assert.equal(tuned.improved, true);
  assert.ok(tuned.after.loss < tuned.before.loss);
  assert.ok(tuned.selectedValue > tuned.originalValue);
  assert.equal(JSON.stringify(raw), originalSnapshot, "original recipe must not be mutated");

  // Animated parameter must be refused
  assert.throws(
    () =>
      tuneRecipe(raw, validated.assets, {
        nodeId: "disc",
        param: "brightness",
        targetCoverage: 0.28,
      }),
    /keyframes/i,
  );
});

test("batch manifest supports partial failure, rejects duplicate outDirs, and CLI returns parseable report with nonzero exit", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-batch-"));
  try {
    const manifestPath = path.join(tmpDir, "batch.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        tasks: [
          {
            id: "good",
            recipe: path.resolve("examples/shockwave.json"),
            outDir: "out_good",
          },
          {
            id: "bad",
            recipe: path.join(tmpDir, "does-not-exist.json"),
            outDir: "out_bad",
          },
        ],
      }),
      "utf8",
    );

    const res = runCli(["batch", manifestPath]);
    assert.notEqual(res.status, 0);
    const report = JSON.parse(res.stdout.trim()) as {
      ok: boolean;
      total: number;
      succeeded: number;
      failed: number;
      results: Array<{ id: string; status: string }>;
    };
    assert.equal(report.ok, false);
    assert.equal(report.total, 2);
    assert.equal(report.succeeded, 1);
    assert.equal(report.failed, 1);
    assert.equal(fs.existsSync(path.join(tmpDir, "out_good/spritesheet.png")), true);

    // Duplicate output directory rejected at preflight
    assert.throws(
      () =>
        runBatchManifest(
          {
            tasks: [
              { id: "a", recipe: path.resolve("examples/shockwave.json"), outDir: "same" },
              { id: "b", recipe: path.resolve("examples/shockwave.json"), outDir: "same" },
            ],
          },
          tmpDir,
        ),
      /Duplicate batch output directory/,
    );

    // Nested output directories rejected in both orders at preflight
    assert.throws(
      () =>
        runBatchManifest(
          {
            tasks: [
              { id: "a", recipe: path.resolve("examples/shockwave.json"), outDir: "nested_out" },
              { id: "b", recipe: path.resolve("examples/shockwave.json"), outDir: "nested_out/frames" },
            ],
          },
          tmpDir,
        ),
      /Nested batch output directory/,
    );
    assert.throws(
      () =>
        runBatchManifest(
          {
            tasks: [
              { id: "a", recipe: path.resolve("examples/shockwave.json"), outDir: "nested_rev/frames" },
              { id: "b", recipe: path.resolve("examples/shockwave.json"), outDir: "nested_rev" },
            ],
          },
          tmpDir,
        ),
      /Nested batch output directory/,
    );

    // Cross-task input protection: task A must not overwrite task B's input PNG even with overwrite: true
    const crossDir = path.join(tmpDir, "cross");
    const taskADir = path.join(crossDir, "a_out");
    fs.mkdirSync(taskADir, { recursive: true });
    const taskBAsset = path.join(taskADir, "spritesheet.png");
    const taskBBytes = makeTinyPng(8, 8, [0x22, 0xdd, 0x55, 255]);
    fs.writeFileSync(taskBAsset, taskBBytes);
    const taskBRecipe = path.join(crossDir, "b.json");
    fs.writeFileSync(
      taskBRecipe,
      JSON.stringify({
        effect: "graph",
        size: 16,
        frames: 2,
        fps: 12,
        seed: 1,
        palette: ["#111111", "#444444", "#888888", "#FFFFFF"],
        nodes: [{ id: "p", type: "png", params: { path: "a_out/spritesheet.png" } }],
        output: "p",
      }),
      "utf8",
    );
    const crossReport = runBatchManifest(
      {
        tasks: [
          {
            id: "writer-a",
            recipe: path.resolve("examples/shockwave.json"),
            outDir: "cross/a_out",
            overwrite: true,
          },
          {
            id: "reader-b",
            recipe: taskBRecipe,
            outDir: "cross/b_out",
          },
        ],
      },
      tmpDir,
    );
    assert.equal(crossReport.ok, false);
    assert.equal(crossReport.results[0]!.status, "error");
    assert.match(crossReport.results[0]!.error ?? "", /overwrite input file/i);
    assert.equal(crossReport.results[1]!.status, "ok");
    assert.equal(fs.readFileSync(taskBAsset).equals(taskBBytes), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tune, preview, and variants refuse overwriting source recipe or input PNG even with overwrite=true", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-protect-"));
  try {
    const assetPath = path.join(tmpDir, "sprite.png");
    const assetBytes = makeTinyPng(8, 8, [0x11, 0xaa, 0xff, 255]);
    fs.writeFileSync(assetPath, assetBytes);

    const recipePath = path.join(tmpDir, "src.json");
    const recipeText = JSON.stringify(
      {
        effect: "graph",
        size: 32,
        frames: 4,
        fps: 12,
        seed: 7,
        palette: ["#111111", "#444444", "#888888", "#FFFFFF"],
        nodes: [
          { id: "img", type: "png", params: { path: "sprite.png" } },
          { id: "halo", type: "circle", params: { radius: 0.15 } },
          { id: "out", type: "blend", inputs: { base: "halo", layer: "img" }, params: { mode: "normal" } },
        ],
        output: "out",
      },
      null,
      2,
    );
    fs.writeFileSync(recipePath, recipeText, "utf8");

    // CLI tune --out src.json --overwrite must fail without modifying src.json
    const tuneRes = runCli([
      "tune",
      recipePath,
      "--node",
      "halo",
      "--param",
      "radius",
      "--target",
      "0.3",
      "--out",
      recipePath,
      "--overwrite",
    ]);
    assert.notEqual(tuneRes.status, 0);
    assert.match(tuneRes.stderr, /Refusing to overwrite input file/);
    assert.equal(fs.readFileSync(recipePath, "utf8"), recipeText);

    // CLI preview --out sprite.png --overwrite must fail without modifying sprite.png
    const prevRes = runCli([
      "preview",
      recipePath,
      "--out",
      assetPath,
      "--overwrite",
    ]);
    assert.notEqual(prevRes.status, 0);
    assert.match(prevRes.stderr, /Refusing to overwrite input file/);
    assert.equal(fs.readFileSync(assetPath).equals(assetBytes), true);

    // generateVariantsToDir must refuse colliding with source recipe even with overwrite: true
    const loaded = loadRawRecipeFile(recipePath, tmpDir);
    assert.throws(
      () =>
        generateVariantsToDir(
          loaded.raw,
          [{ name: "src", overrides: { seed: 9 } }],
          loaded.recipeDir,
          tmpDir,
          tmpDir,
          { overwrite: true, protectedFiles: [recipePath, assetPath] },
        ),
      /Refusing to overwrite input file/,
    );
    assert.equal(fs.readFileSync(recipePath, "utf8"), recipeText);

    // CLI variants must refuse overwriting its own --spec file even with --overwrite
    const specPath = path.join(tmpDir, "self_spec.json");
    const specText = JSON.stringify({
      variants: [{ name: "self_spec", overrides: { seed: 11 } }],
    });
    fs.writeFileSync(specPath, specText, "utf8");
    const varSpecRes = runCli([
      "variants",
      recipePath,
      "--spec",
      specPath,
      "--out",
      tmpDir,
      "--overwrite",
    ]);
    assert.notEqual(varSpecRes.status, 0);
    assert.match(varSpecRes.stderr, /Refusing to overwrite input file/);
    assert.equal(fs.readFileSync(specPath, "utf8"), specText);

    // CLI batch must refuse overwriting its own manifest file (named metadata.json) even with overwrite: true
    const manifestPath = path.join(tmpDir, "metadata.json");
    const manifestText = JSON.stringify({
      tasks: [
        {
          id: "clobber-manifest",
          recipe: path.resolve("examples/shockwave.json"),
          outDir: ".",
          overwrite: true,
        },
      ],
    });
    fs.writeFileSync(manifestPath, manifestText, "utf8");
    const batchSelfRes = runCli(["batch", manifestPath]);
    assert.notEqual(batchSelfRes.status, 0);
    const batchSelfReport = JSON.parse(batchSelfRes.stdout.trim()) as {
      ok: boolean;
      results: Array<{ status: string; error?: string }>;
    };
    assert.equal(batchSelfReport.ok, false);
    assert.equal(batchSelfReport.results[0]!.status, "error");
    assert.match(batchSelfReport.results[0]!.error ?? "", /Refusing to overwrite input file/);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestText);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("applyRecipeOverrides rejects unknown override keys and keeps untouched fields", () => {
  const raw = {
    effect: "shockwave",
    size: 64,
    frames: 12,
    fps: 16,
    seed: 42,
    palette: ["#5522CC", "#8855FF", "#66DDFF", "#FFFFFF"],
  };
  const updated = applyRecipeOverrides(raw, { seed: 99 });
  assert.equal(updated.seed, 99);
  assert.equal(updated.fps, 16);
  assert.equal(raw.seed, 42);
  assert.throws(() => applyRecipeOverrides(raw, { bogus: 1 } as never), /Unknown override field/);
});

test("computeVisibleFrameDiff ignores hidden RGB under alpha=0 and counts alpha changes", () => {
  const a = new Uint8Array([
    255, 0, 0, 0,
    10, 20, 30, 0,
    40, 50, 60, 255,
  ]);
  const b = new Uint8Array([
    0, 255, 0, 0,    // hidden RGB differs, both transparent -> ignored
    10, 20, 30, 128, // alpha changed -> counted
    40, 50, 60, 255, // identical
  ]);
  const diff = computeVisibleFrameDiff(a, b);
  assert.equal(diff.changedPixels, 1);
  assert.equal(Number(diff.changedRatio.toFixed(6)), Number((1 / 3).toFixed(6)));
  assert.ok(diff.meanDiff > 0);

  // Two completely transparent frames with totally different hidden RGB have 0 diff.
  const t0 = new Uint8Array([255, 0, 0, 0, 0, 255, 0, 0]);
  const t1 = new Uint8Array([0, 0, 255, 0, 255, 255, 0, 0]);
  const tDiff = computeVisibleFrameDiff(t0, t1);
  assert.equal(tDiff.changedPixels, 0);
  assert.equal(tDiff.meanDiff, 0);
});

test("analyzeRecipe loopSeam covers smooth loop, identical endpoints, jump warning, single frame, subsampled, static, and empty", () => {
  const base = {
    effect: "graph",
    size: 24,
    fps: 12,
    seed: 1,
    palette: ["#111111", "#444444", "#888888", "#FFFFFF"],
  };

  // 1. Smooth cyclic loop (wraps across frame 0, endpoints differ smoothly)
  const smoothRaw = {
    ...base,
    frames: 16,
    nodes: [
      {
        id: "c",
        type: "circle",
        params: {
          radius: {
            loop: true,
            keyframes: [
              { frame: 4, value: 0.18, easing: "easeInOut" },
              { frame: 12, value: 0.38, easing: "easeInOut" },
            ],
          },
          softness: 0,
        },
      },
    ],
    output: "c",
  };
  const smoothVal = validateRecipeValue(smoothRaw, "smooth", process.cwd());
  const smoothReport = analyzeRecipe(smoothVal.recipe, smoothVal.assets);
  assert.equal(smoothReport.loopSeam.status, "ok");
  assert.equal(smoothReport.loopSeam.sampledAllInOrder, true);
  assert.equal(smoothReport.loopSeam.warnings.length, 0);
  assert.ok(smoothReport.loopSeam.seam!.changedPixels > 0);
  assert.ok(smoothReport.loopSeam.adjacent!.count === 15);
  // Auto-tune must still refuse to overwrite a loop: true animated track
  assert.throws(
    () =>
      tuneRecipe(smoothRaw, smoothVal.assets, {
        nodeId: "c",
        param: "radius",
        targetCoverage: 0.3,
      }),
    /keyframes/i,
  );

  // 2. Subsampled / out-of-order frames -> insufficient_data
  const keyReport = analyzeRecipe(smoothVal.recipe, smoothVal.assets, "key");
  assert.equal(keyReport.loopSeam.status, "insufficient_data");
  assert.equal(keyReport.loopSeam.sampledAllInOrder, false);
  assert.equal(keyReport.loopSeam.seam, null);

  const reversed = Array.from({ length: 16 }, (_, i) => 15 - i);
  const revReport = analyzeRecipe(smoothVal.recipe, smoothVal.assets, reversed);
  assert.equal(revReport.loopSeam.status, "insufficient_data");

  // 3. Identical endpoints (symmetric triangle returning to frame 0 value)
  const sameEndRaw = {
    ...base,
    frames: 9,
    nodes: [
      {
        id: "c",
        type: "circle",
        params: {
          radius: {
            keyframes: [
              { frame: 0, value: 0.15, easing: "linear" },
              { frame: 4, value: 0.35, easing: "linear" },
              { frame: 8, value: 0.15 },
            ],
          },
          softness: 0,
        },
      },
    ],
    output: "c",
  };
  const sameEndVal = validateRecipeValue(sameEndRaw, "same-end", process.cwd());
  const sameEndReport = analyzeRecipe(sameEndVal.recipe, sameEndVal.assets);
  assert.equal(sameEndReport.loopSeam.status, "ok");
  assert.equal(sameEndReport.loopSeam.seam!.changedPixels, 0);
  assert.match(sameEndReport.loopSeam.reason, /pixel-identical/i);

  // 4. Explicit jump across seam (monotone ramp with loop: false) -> warning
  const jumpRaw = {
    ...base,
    frames: 16,
    nodes: [
      {
        id: "c",
        type: "circle",
        params: {
          radius: {
            loop: false,
            keyframes: [
              { frame: 0, value: 0.08, easing: "linear" },
              { frame: 15, value: 0.45 },
            ],
          },
          softness: 0,
        },
      },
    ],
    output: "c",
  };
  const jumpVal = validateRecipeValue(jumpRaw, "jump", process.cwd());
  const jumpReport = analyzeRecipe(jumpVal.recipe, jumpVal.assets);
  assert.equal(jumpReport.loopSeam.status, "warning");
  assert.ok(jumpReport.loopSeam.warnings.length > 0);
  assert.ok(
    jumpReport.loopSeam.seam!.changedRatio >
      jumpReport.loopSeam.adjacent!.changedRatioP95,
  );

  // 5. Single-frame recipe -> insufficient_data
  const singleRaw = {
    ...base,
    frames: 1,
    nodes: [{ id: "c", type: "circle", params: { radius: 0.25 } }],
    output: "c",
  };
  const singleVal = validateRecipeValue(singleRaw, "single", process.cwd());
  const singleReport = analyzeRecipe(singleVal.recipe, singleVal.assets);
  assert.equal(singleReport.loopSeam.status, "insufficient_data");
  assert.equal(singleReport.loopSeam.sampledAllInOrder, true);

  // 6. Static non-empty multi-frame recipe -> static
  const staticRaw = {
    ...base,
    frames: 6,
    nodes: [{ id: "c", type: "circle", params: { radius: 0.25 } }],
    output: "c",
  };
  const staticVal = validateRecipeValue(staticRaw, "static", process.cwd());
  const staticReport = analyzeRecipe(staticVal.recipe, staticVal.assets);
  assert.equal(staticReport.loopSeam.status, "static");

  // 7. All-empty multi-frame recipe -> empty (distinct from static)
  const emptyRaw = {
    ...base,
    frames: 6,
    nodes: [{ id: "c", type: "circle", params: { radius: 0.25, brightness: 0 } }],
    output: "c",
  };
  const emptyVal = validateRecipeValue(emptyRaw, "empty", process.cwd());
  const emptyReport = analyzeRecipe(emptyVal.recipe, emptyVal.assets);
  assert.equal(emptyReport.loopSeam.status, "empty");
});
