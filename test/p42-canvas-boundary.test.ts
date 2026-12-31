import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GifReader } from "omggif";
import { PNG } from "pngjs";
import { applyRecipeOverrides, generateVariantsToDir, runBatchManifest } from "../src/engine.ts";
import { exportArtifacts } from "../src/export.ts";
import { analyzeFrames, renderPreview } from "../src/inspect.ts";
import { getNodeSpec } from "../src/nodes/index.ts";
import { RecipeValidationError, getRecipeDimensions, parseRecipe } from "../src/recipe.ts";
import { renderFrames } from "../src/render.ts";

const CLI_PATH = path.resolve("src/cli.ts");
const PALETTE = ["#111122", "#335588", "#66BBDD", "#FFFFFF"] as const;
const PALETTE_RGB: readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] = [
  [0x11, 0x11, 0x22],
  [0x33, 0x55, 0x88],
  [0x66, 0xbb, 0xdd],
  [0xff, 0xff, 0xff],
];

function px(buf: Uint8Array, w: number, x: number, y: number): [number, number, number, number] {
  const o = (y * w + x) * 4;
  return [buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!];
}

function setPx(buf: Uint8Array, w: number, x: number, y: number, rgba: readonly [number, number, number, number]) {
  const o = (y * w + x) * 4;
  buf[o] = rgba[0];
  buf[o + 1] = rgba[1];
  buf[o + 2] = rgba[2];
  buf[o + 3] = rgba[3];
}

function makePatternImage(w: number, h: number): Uint8Array {
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Unique non-repeating per-pixel color so clamp vs wrap vs transparent is unmistakable.
      setPx(buf, w, x, y, [
        Math.round((x / Math.max(1, w - 1)) * 240) + 10,
        Math.round((y / Math.max(1, h - 1)) * 240) + 10,
        ((x * 37 + y * 73) % 240) + 10,
        255,
      ]);
    }
  }
  return buf;
}

test("recipe validation supports paired width/height, enforces 8388608 pixel budget, and forbids mixing with size", () => {
  const minimalGraph = {
    effect: "graph",
    frames: 32,
    fps: 12,
    seed: 1,
    palette: [...PALETTE],
    nodes: [{ id: "c", type: "circle" }],
    output: "c",
  };

  // 512x512x32 = 8,388,608 -> allowed
  const portraitOk = parseRecipe({ ...minimalGraph, width: 256, height: 1024 });
  assert.deepEqual(getRecipeDimensions(portraitOk), { width: 256, height: 1024 });

  // 1024x256x32 = 8,388,608 -> allowed
  const landscapeOk = parseRecipe({ ...minimalGraph, width: 1024, height: 256 });
  assert.deepEqual(getRecipeDimensions(landscapeOk), { width: 1024, height: 256 });

  // 256x1024x33 = 8,650,752 -> rejected
  assert.throws(
    () => parseRecipe({ ...minimalGraph, width: 256, height: 1024, frames: 33 }),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /256x1024x33.*exceeds limit 8388608/);
      return true;
    },
  );

  // Mixing size with width/height, or single width/height, rejected cleanly.
  const badCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...minimalGraph, size: 64, width: 64, height: 128 }, /cannot mix "size"/],
    [{ ...minimalGraph, size: 64, width: 64 }, /cannot mix "size"/],
    [{ ...minimalGraph, width: 64 }, /together/],
    [{ ...minimalGraph, height: 64 }, /together/],
    [{ ...minimalGraph, width: 15, height: 64 }, /between 16 and 1024/],
    [{ ...minimalGraph, width: 64, height: 1025 }, /between 16 and 1024/],
    [
      {
        effect: "shockwave",
        width: 64,
        height: 128,
        frames: 8,
        fps: 12,
        seed: 1,
        palette: [...PALETTE],
      },
      /unknown field "width"/,
    ],
  ];
  for (const [raw, pattern] of badCases) {
    assert.throws(() => parseRecipe(raw), pattern);
  }

  // applyRecipeOverrides handles square <-> rect cleanly and rejects mixed overrides.
  const sq = { ...minimalGraph, size: 32, frames: 4 };
  const toRect = applyRecipeOverrides(sq, { width: 32, height: 64 });
  assert.equal(toRect.width, 32);
  assert.equal(toRect.height, 64);
  assert.equal(Object.hasOwn(toRect, "size"), false);

  const backToSq = applyRecipeOverrides(toRect, { size: 48 });
  assert.equal(backToSq.size, 48);
  assert.equal(Object.hasOwn(backToSq, "width"), false);
  assert.equal(Object.hasOwn(backToSq, "height"), false);

  assert.throws(
    () => applyRecipeOverrides(sq, { size: 32, width: 32, height: 64 }),
    /cannot mix "size"/,
  );

  // Single-sided width/height overrides must be rejected even on an already-rectangular recipe!
  assert.throws(
    () => applyRecipeOverrides(toRect, { width: 64 }),
    /provided together/,
  );
  assert.throws(
    () => applyRecipeOverrides(toRect, { height: 96 }),
    /provided together/,
  );
  assert.throws(
    () => applyRecipeOverrides(toRect, { size: 64, width: 64 }),
    /cannot mix "size"/,
  );

  // Variants and batch must propagate the same paired-override rejection.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-ovr-"));
  try {
    assert.throws(
      () =>
        generateVariantsToDir(
          toRect,
          [{ name: "bad_w", overrides: { width: 64 } }],
          tmpDir,
          path.join(tmpDir, "vars"),
          tmpDir,
        ),
      /provided together/,
    );

    const rectPath = path.join(tmpDir, "rect.json");
    fs.writeFileSync(rectPath, JSON.stringify(toRect), "utf8");
    const batchReport = runBatchManifest(
      {
        tasks: [
          {
            id: "bad-single-height",
            recipe: rectPath,
            outDir: "out_bad",
            overrides: { height: 96 },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(batchReport.ok, false);
    assert.equal(batchReport.results[0]!.status, "error");
    assert.match(batchReport.results[0]!.error ?? "", /provided together/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("circle and ring stay perfectly circular and coordinates scale per axis on both portrait and landscape", () => {
  for (const [width, height] of [
    [48, 96],
    [96, 48],
  ] as const) {
    const recipe = parseRecipe({
      effect: "graph",
      width,
      height,
      frames: 1,
      fps: 12,
      seed: 1,
      palette: [...PALETTE],
      nodes: [
        {
          id: "c",
          type: "circle",
          params: { cx: 0.5, cy: 0.5, radius: 0.25, softness: 0 },
        },
      ],
      output: "c",
    });
    const report = analyzeFrames(recipe);
    const bbox = report.frames[0]!.bbox!;
    assert.equal(report.width, width);
    assert.equal(report.height, height);
    assert.equal(
      bbox.width,
      bbox.height,
      `circle should stay round on ${width}x${height} (got ${bbox.width}x${bbox.height})`,
    );

    const ringRecipe = parseRecipe({
      effect: "graph",
      width,
      height,
      frames: 1,
      fps: 12,
      seed: 1,
      palette: [...PALETTE],
      nodes: [
        {
          id: "r",
          type: "ring",
          params: { cx: 0.5, cy: 0.5, radius: 0.3, width: 0.08, softness: 0 },
        },
      ],
      output: "r",
    });
    const rBox = analyzeFrames(ringRecipe).frames[0]!.bbox!;
    assert.equal(
      rBox.width,
      rBox.height,
      `ring should stay round on ${width}x${height} (got ${rBox.width}x${rBox.height})`,
    );
  }
});

test("transform and displace boundary modes (transparent default, clamp, wrap) handle negative, corner, multi-period, and hard-edge rotation", () => {
  const transform = getNodeSpec("transform")!;
  const displace = getNodeSpec("displace")!;
  const w = 8;
  const h = 6;
  const src = makePatternImage(w, h);
  const ctx = {
    size: Math.min(w, h),
    width: w,
    height: h,
    seed: 1,
    nodeId: "t",
    palette: PALETTE_RGB,
    frameIndex: 0,
    frameCount: 1,
  };

  // Multi-period shift: offsetX=+1.5 (+12px on width=8), offsetY=+2.0 (+12px on height=6) -> src coords (-12,-12) for pixel (0,0)
  const baseParams = {
    offsetX: 1.5,
    offsetY: 2.0,
    angle: 0,
    scaleX: 1,
    scaleY: 1,
    anchorX: 0.5,
    anchorY: 0.5,
  };

  const tDefault = transform.run({ image: src }, baseParams, ctx);
  const tTrans = transform.run({ image: src }, { ...baseParams, boundary: "transparent" }, ctx);
  assert.equal(Buffer.from(tDefault).equals(Buffer.from(tTrans)), true);
  assert.equal(px(tTrans, w, 0, 0)[3], 0);
  assert.equal(px(tTrans, w, w - 1, h - 1)[3], 0);

  const tClamp = transform.run({ image: src }, { ...baseParams, boundary: "clamp" }, ctx);
  assert.deepEqual(px(tClamp, w, 0, 0), px(src, w, 0, 0)); // (-12, -12) -> (0, 0)
  assert.deepEqual(px(tClamp, w, 5, 3), px(src, w, 0, 0)); // (-7, -9) -> (0, 0)

  const tWrap = transform.run({ image: src }, { ...baseParams, boundary: "wrap" }, ctx);
  // (0-12) mod 8 = 4, (0-12) mod 6 = 0
  assert.deepEqual(px(tWrap, w, 0, 0), px(src, w, 4, 0));
  // (7-12) mod 8 = 3, (5-12) mod 6 = 5
  assert.deepEqual(px(tWrap, w, 7, 5), px(src, w, 3, 5));

  // Hard-edge nearest-neighbor rotation check: every output pixel color comes verbatim from src or transparent.
  const srcColors = new Set<string>();
  for (let i = 0; i < src.length; i += 4) {
    srcColors.add(`${src[i]},${src[i + 1]},${src[i + 2]},${src[i + 3]}`);
  }
  const rotated = transform.run(
    { image: src },
    { ...baseParams, offsetX: 0, offsetY: 0, angle: 33, boundary: "wrap" },
    ctx,
  );
  for (let i = 0; i < rotated.length; i += 4) {
    const key = `${rotated[i]},${rotated[i + 1]},${rotated[i + 2]},${rotated[i + 3]}`;
    assert.ok(srcColors.has(key), `rotation invented non-source color ${key}`);
  }

  // Displace map: white (luminance=1 -> delta=+1) shifts lookup by (-strengthX, -strengthY)
  const whiteMap = new Uint8Array(w * h * 4);
  whiteMap.fill(255);
  const dParams = { strengthX: 19, strengthY: 14 }; // > 2x w and > 2x h!
  const dDefault = displace.run({ image: src, map: whiteMap }, dParams, ctx);
  const dTrans = displace.run(
    { image: src, map: whiteMap },
    { ...dParams, boundary: "transparent" },
    ctx,
  );
  assert.equal(Buffer.from(dDefault).equals(Buffer.from(dTrans)), true);
  assert.equal(px(dTrans, w, 0, 0)[3], 0);

  const dClamp = displace.run(
    { image: src, map: whiteMap },
    { ...dParams, boundary: "clamp" },
    ctx,
  );
  assert.deepEqual(px(dClamp, w, 0, 0), px(src, w, 0, 0));

  // Positive corner overflow with black map (luminance=0 -> delta=-1 -> lookup +(19, 14))
  const blackMap = new Uint8Array(w * h * 4);
  for (let i = 3; i < blackMap.length; i += 4) blackMap[i] = 255;
  const dClampPos = displace.run(
    { image: src, map: blackMap },
    { ...dParams, boundary: "clamp" },
    ctx,
  );
  assert.deepEqual(px(dClampPos, w, w - 1, h - 1), px(src, w, w - 1, h - 1));

  const dWrap = displace.run(
    { image: src, map: whiteMap },
    { ...dParams, boundary: "wrap" },
    ctx,
  );
  // (0 - 19) mod 8 = 5, (0 - 14) mod 6 = 4
  assert.deepEqual(px(dWrap, w, 0, 0), px(src, w, 5, 4));
  // (7 - 19) mod 8 = 4, (5 - 14) mod 6 = 3
  assert.deepEqual(px(dWrap, w, 7, 5), px(src, w, 4, 3));
});

test("all 15 built-in nodes handle rectangular portrait and landscape canvases cleanly", () => {
  const pngAsset = {
    width: 12,
    height: 6,
    data: makePatternImage(12, 6),
  };
  for (const [width, height] of [
    [32, 64],
    [64, 32],
  ] as const) {
    const baseCtx = {
      size: Math.min(width, height),
      width,
      height,
      seed: 7,
      palette: PALETTE_RGB,
      frameIndex: 2,
      frameCount: 8,
    };
    const expectedLen = width * height * 4;
    const baseImg = getNodeSpec("circle")!.run(
      {},
      { cx: 0.5, cy: 0.5, radius: 0.25, brightness: 1, softness: 0.2 },
      { ...baseCtx, nodeId: "src_circle" },
    );
    const mapImg = getNodeSpec("noise")!.run(
      {},
      { scale: 8, offsetX: 0, offsetY: 0, contrast: 1, brightness: 1, threshold: 0 },
      { ...baseCtx, nodeId: "src_noise" },
    );

    const results: Array<[string, Uint8Array]> = [
      ["circle", baseImg],
      ["noise", mapImg],
      [
        "ring",
        getNodeSpec("ring")!.run(
          {},
          { cx: 0.5, cy: 0.5, radius: 0.25, width: 0.08, brightness: 1, softness: 0.2 },
          { ...baseCtx, nodeId: "n_ring" },
        ),
      ],
      [
        "fractalNoise",
        getNodeSpec("fractalNoise")!.run(
          {},
          { scale: 10, octaves: 3, persistence: 0.5, lacunarity: 2, offsetX: 0, offsetY: 0, flowX: 1, flowY: 0, loop: true, period: 4, contrast: 1, brightness: 1, threshold: 0 },
          { ...baseCtx, nodeId: "n_fn" },
        ),
      ],
      [
        "particles",
        getNodeSpec("particles")!.run(
          {},
          { mode: "stream", x: 0.5, y: 0.5, emitRadius: 0.1, count: 16, direction: -90, spread: 90, speedMin: 1, speedMax: 2, gravity: 0.1, drag: 0.02, lifeMin: 4, lifeMax: 8, sizeMin: 1, sizeMax: 2, startFrame: 0, spawnWindow: 0, brightness: 1 },
          { ...baseCtx, nodeId: "n_pt" },
        ),
      ],
      [
        "stroke",
        getNodeSpec("stroke")!.run(
          {},
          { x1: 0.1, y1: 0.2, x2: 0.9, y2: 0.8, curve: 0.15, width: 0.08, taperStart: 0.5, taperEnd: 0.5, trimStart: 0, trimEnd: 1, brightness: 1, softness: 0.2 },
          { ...baseCtx, nodeId: "n_st" },
        ),
      ],
      [
        "png",
        getNodeSpec("png")!.run(
          {},
          { path: "unused.png", fit: "contain", offsetX: 0, offsetY: 0, opacity: 1 },
          { ...baseCtx, nodeId: "n_png", assets: new Map([["n_png", pngAsset]]) },
        ),
      ],
      [
        "outline",
        getNodeSpec("outline")!.run(
          { image: baseImg },
          { width: 1, brightness: 0.2, alpha: 1, threshold: 0.1, mode: "four" },
          { ...baseCtx, nodeId: "n_out" },
        ),
      ],
      [
        "glow",
        getNodeSpec("glow")!.run(
          { image: baseImg },
          { radius: 2, intensity: 0.8 },
          { ...baseCtx, nodeId: "n_glow" },
        ),
      ],
      [
        "blend",
        getNodeSpec("blend")!.run(
          { base: mapImg, layer: baseImg },
          { mode: "add", opacity: 0.8 },
          { ...baseCtx, nodeId: "n_blend" },
        ),
      ],
      [
        "colorize",
        getNodeSpec("colorize")!.run(
          { image: baseImg },
          { mode: "dither", gamma: 1, alphaThreshold: 0 },
          { ...baseCtx, nodeId: "n_col" },
        ),
      ],
      [
        "mask",
        getNodeSpec("mask")!.run(
          { image: mapImg, mask: baseImg },
          { invert: false, strength: 1, threshold: 0 },
          { ...baseCtx, nodeId: "n_mask" },
        ),
      ],
      [
        "transform",
        getNodeSpec("transform")!.run(
          { image: baseImg },
          { offsetX: 0.1, offsetY: -0.1, angle: 25, scaleX: 1, scaleY: 1, anchorX: 0.5, anchorY: 0.5, boundary: "wrap" },
          { ...baseCtx, nodeId: "n_tr" },
        ),
      ],
      [
        "displace",
        getNodeSpec("displace")!.run(
          { image: mapImg, map: baseImg },
          { strengthX: 4, strengthY: 4, boundary: "clamp" },
          { ...baseCtx, nodeId: "n_disp" },
        ),
      ],
      [
        "dissolve",
        getNodeSpec("dissolve")!.run(
          { image: baseImg, map: mapImg },
          { progress: 0.4, edgeWidth: 0.08, edgeBrightness: 0.9 },
          { ...baseCtx, nodeId: "n_dis" },
        ),
      ],
    ];

    assert.equal(results.length, 15);
    for (const [nodeType, buf] of results) {
      assert.equal(buf.length, expectedLen, `${nodeType} buffer mismatch on ${width}x${height}`);
    }
  }
});

test("rectangular examples render full-frame without transparent gaps, preserve exact spritesheet slicing, preview, GIF, and CLI parity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p42-"));
  try {
    for (const [exampleFile, expW, expH] of [
      ["examples/portrait_drift.json", 64, 128],
      ["examples/landscape_horizon.json", 128, 64],
    ] as const) {
      const raw = JSON.parse(fs.readFileSync(exampleFile, "utf8"));
      const recipe = parseRecipe(raw);
      assert.deepEqual(getRecipeDimensions(recipe), { width: expW, height: expH });

      const frames = renderFrames(recipe);
      const outDir = path.join(tmpDir, path.basename(exampleFile, ".json"));
      exportArtifacts(recipe, frames, outDir);

      // Metadata & spritesheet slicing parity
      const meta = JSON.parse(fs.readFileSync(path.join(outDir, "metadata.json"), "utf8")) as {
        frameWidth: number;
        frameHeight: number;
        spritesheet: { width: number; height: number };
        preview: { durationMs: number; frameDelaysMs: number[] };
        frames: Array<{ index: number; file: string; x: number; y: number; width: number; height: number }>;
      };
      assert.equal(meta.frameWidth, expW);
      assert.equal(meta.frameHeight, expH);
      assert.equal(meta.spritesheet.width, expW * recipe.frames);
      assert.equal(meta.spritesheet.height, expH);

      const sheet = PNG.sync.read(fs.readFileSync(path.join(outDir, "spritesheet.png")));
      assert.equal(sheet.width, expW * recipe.frames);
      assert.equal(sheet.height, expH);

      for (const rect of meta.frames) {
        assert.equal(rect.width, expW);
        assert.equal(rect.height, expH);
        const framePng = PNG.sync.read(fs.readFileSync(path.join(outDir, rect.file)));
        assert.equal(framePng.width, expW);
        assert.equal(framePng.height, expH);
        for (let y = 0; y < expH; y++) {
          const sOff = (y * sheet.width + rect.x) * 4;
          const fOff = y * expW * 4;
          assert.equal(
            sheet.data.subarray(sOff, sOff + expW * 4).equals(framePng.data.subarray(fOff, fOff + expW * 4)),
            true,
            `sheet slice mismatch for ${exampleFile} frame ${rect.index} row ${y}`,
          );
        }
      }

      // GIF dimensions & cumulative duration
      const gifReader = new GifReader(fs.readFileSync(path.join(outDir, "preview.gif")));
      assert.equal(gifReader.width, expW);
      assert.equal(gifReader.height, expH);
      let gifMs = 0;
      for (let i = 0; i < gifReader.numFrames(); i++) gifMs += gifReader.frameInfo(i).delay * 10;
      assert.equal(gifMs, meta.preview.durationMs);
      assert.equal(gifMs, 2000);

      // Preview exact byte match at scale=1 transparent
      const prev = renderPreview(recipe, undefined, {
        frames: [0],
        scale: 1,
        layout: "single",
        background: "transparent",
      });
      assert.equal(prev.width, expW);
      assert.equal(prev.height, expH);
      assert.equal(Buffer.from(PNG.sync.read(prev.png).data).equals(Buffer.from(frames[0]!)), true);

      // Full-frame coverage (100% opaque, zero unexpected transparent edge gaps) & smooth loop seam
      const analysis = analyzeFrames(recipe);
      assert.equal(analysis.width, expW);
      assert.equal(analysis.height, expH);
      assert.equal(analysis.summary.emptyFrames.length, 0);
      assert.equal(analysis.summary.avgCoverage, 1);
      assert.equal(analysis.loopSeam.status, "ok");

      // CLI validate omits misleading `size` on rectangular recipes and reports exact width/height
      const valRes = spawnSync(process.execPath, [CLI_PATH, "validate", exampleFile], { encoding: "utf8" });
      assert.equal(valRes.status, 0, valRes.stderr);
      const valJson = JSON.parse(valRes.stdout.trim()) as Record<string, unknown>;
      assert.equal(valJson.width, expW);
      assert.equal(valJson.height, expH);
      assert.equal(Object.hasOwn(valJson, "size"), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
