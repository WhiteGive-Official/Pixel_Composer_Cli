import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GifReader } from "omggif";
import { PNG } from "pngjs";
import {
  buildMetadata,
  composeSpritesheet,
  computeGifFrameDelaysCs,
  encodeGif,
  encodePng,
  exportArtifacts,
} from "../src/export.ts";
import { parseRecipe } from "../src/recipe.ts";

function makeSolidPixelFrame(
  size: number,
  x: number,
  y: number,
  rgba: readonly [number, number, number, number],
): Uint8Array {
  const buf = new Uint8Array(size * size * 4);
  const o = (y * size + x) * 4;
  buf[o] = rgba[0];
  buf[o + 1] = rgba[1];
  buf[o + 2] = rgba[2];
  buf[o + 3] = rgba[3];
  return buf;
}

test("encodePng preserves exact RGBA8 colors and transparency", () => {
  const frame = makeSolidPixelFrame(4, 1, 2, [0x66, 0xdd, 0xff, 255]);
  // Add a semi-transparent pixel to verify non-premultiplied RGBA8 preservation.
  const semi = (3 * 4 + 0) * 4;
  frame[semi] = 0x88;
  frame[semi + 1] = 0x55;
  frame[semi + 2] = 0xff;
  frame[semi + 3] = 128;

  const pngBuf = encodePng(frame, 4, 4);
  const decoded = PNG.sync.read(pngBuf);
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 4);
  assert.equal(Buffer.from(decoded.data).equals(Buffer.from(frame)), true);
});

test("composeSpritesheet lays frames in a single horizontal row", () => {
  const f0 = makeSolidPixelFrame(4, 0, 0, [255, 0, 0, 255]);
  const f1 = makeSolidPixelFrame(4, 1, 1, [0, 255, 0, 255]);
  const f2 = makeSolidPixelFrame(4, 2, 2, [0, 0, 255, 255]);

  const sheet = composeSpritesheet([f0, f1, f2], 4);
  assert.equal(sheet.width, 12);
  assert.equal(sheet.height, 4);

  const readPx = (x: number, y: number) => {
    const o = (y * sheet.width + x) * 4;
    return [sheet.rgba[o], sheet.rgba[o + 1], sheet.rgba[o + 2], sheet.rgba[o + 3]];
  };

  assert.deepEqual(readPx(0, 0), [255, 0, 0, 255]);
  assert.deepEqual(readPx(4 + 1, 1), [0, 255, 0, 255]);
  assert.deepEqual(readPx(8 + 2, 2), [0, 0, 255, 255]);
  assert.deepEqual(readPx(1, 0), [0, 0, 0, 0]);
});

test("encodeGif encodes transparent frames with disposal=2 (no ghosting)", () => {
  const f0 = makeSolidPixelFrame(8, 1, 1, [0x66, 0xdd, 0xff, 255]);
  const f1 = makeSolidPixelFrame(8, 6, 6, [0xff, 0xff, 0xff, 255]);
  const f2 = makeSolidPixelFrame(8, 3, 4, [0x88, 0x55, 0xff, 255]);

  const gifBuf = encodeGif([f0, f1, f2], 8, 8, 16);
  const reader = new GifReader(gifBuf);

  assert.equal(reader.numFrames(), 3);
  assert.equal(reader.width, 8);
  assert.equal(reader.height, 8);
  assert.equal(reader.loopCount(), 0);

  const expectedDelays = [6, 7, 6];
  for (let i = 0; i < 3; i++) {
    const info = reader.frameInfo(i);
    assert.equal(info.disposal, 2, `frame ${i} should use disposal=2 to prevent ghosting`);
    assert.equal(info.delay, expectedDelays[i], `16 fps frame ${i} should use cumulative centisecond delay`);
  }

  // Frame 1 should not carry over pixel (1,1) from frame 0.
  const rgba1 = new Uint8Array(8 * 8 * 4);
  reader.decodeAndBlitFrameRGBA(1, rgba1);
  assert.equal(rgba1[(1 * 8 + 1) * 4 + 3], 0, "previous pixel should remain cleared");
  assert.equal(rgba1[(6 * 8 + 6) * 4 + 3], 255, "current pixel should be opaque");
  assert.equal(rgba1[(6 * 8 + 6) * 4], 255);
});

test("encodeGif falls back cleanly when frames exceed 255 unique colors", () => {
  const frame = new Uint8Array(20 * 20 * 4);
  for (let i = 0; i < 400; i++) {
    const o = i * 4;
    frame[o] = (i * 7) & 0xff;
    frame[o + 1] = (i * 13) & 0xff;
    frame[o + 2] = (i * 29) & 0xff;
    frame[o + 3] = 255;
  }
  const gifBuf = encodeGif([frame], 20, 20, 10);
  const reader = new GifReader(gifBuf);
  assert.equal(reader.numFrames(), 1);
  assert.equal(reader.width, 20);
  assert.equal(reader.height, 20);
});

test("computeGifFrameDelaysCs achieves exact cumulative timing for 1-50 fps and discloses clamping for 51-60 fps", () => {
  const d48 = computeGifFrameDelaysCs(48, 12);
  assert.equal(d48.length, 48);
  assert.equal(d48.reduce((a, b) => a + b, 0) * 10, 4000);
  assert.deepEqual(d48.slice(0, 6), [8, 9, 8, 8, 9, 8]);

  const d36 = computeGifFrameDelaysCs(36, 12);
  assert.equal(d36.reduce((a, b) => a + b, 0) * 10, 3000);

  for (let fps = 1; fps <= 50; fps++) {
    const delays = computeGifFrameDelaysCs(60, fps);
    let cumulativeCs = 0;
    for (let i = 0; i < delays.length; i++) {
      assert.ok(delays[i]! >= 2, `fps=${fps} frame=${i} below 2cs minimum`);
      cumulativeCs += delays[i]!;
      const idealMs = ((i + 1) * 1000) / fps;
      const errMs = Math.abs(cumulativeCs * 10 - idealMs);
      assert.ok(errMs <= 5.0001, `fps=${fps} frame=${i} cumulative error ${errMs}ms > 5ms`);
    }
  }

  const d60 = computeGifFrameDelaysCs(30, 60);
  assert.equal(d60.every((d) => d === 2), true);
  assert.equal(d60.reduce((a, b) => a + b, 0) * 10, 600);

  const r12 = parseRecipe({
    effect: "shockwave",
    size: 16,
    frames: 36,
    fps: 12,
    seed: 1,
    palette: ["#111111", "#222222", "#333333", "#444444"],
  });
  const m12 = buildMetadata(r12);
  assert.equal(m12.preview.delayMs, 80); // legacy nominal value preserved
  assert.equal(m12.preview.durationMs, 3000);
  assert.equal(m12.preview.frameDelaysMs.length, 36);
  assert.equal(m12.preview.minDelayClamped, false);

  const r60 = parseRecipe({
    effect: "shockwave",
    size: 16,
    frames: 10,
    fps: 60,
    seed: 1,
    palette: ["#111111", "#222222", "#333333", "#444444"],
  });
  const m60 = buildMetadata(r60);
  assert.equal(m60.preview.minDelayClamped, true);
  assert.equal(m60.preview.durationMs, 200);
  assert.deepEqual(m60.preview.frameDelaysMs, Array(10).fill(20));
});

test("encodeGif handles all-transparent frames and alpha<128 cutoff cleanly", () => {
  const empty = new Uint8Array(8 * 8 * 4);
  const semi = new Uint8Array(8 * 8 * 4);
  // alpha=127 -> transparent, alpha=128 -> opaque
  semi[0] = 0xff;
  semi[1] = 0x22;
  semi[2] = 0x44;
  semi[3] = 127;
  semi[4] = 0x11;
  semi[5] = 0xee;
  semi[6] = 0xaa;
  semi[7] = 128;

  const gifEmpty = encodeGif([empty, empty], 8, 8, 12);
  const rEmpty = new GifReader(gifEmpty);
  assert.equal(rEmpty.numFrames(), 2);
  const d0 = new Uint8Array(8 * 8 * 4);
  rEmpty.decodeAndBlitFrameRGBA(0, d0);
  for (let i = 3; i < d0.length; i += 4) {
    assert.equal(d0[i], 0);
  }
  assert.equal(rEmpty.frameInfo(0).disposal, 2);

  const gifSemi = encodeGif([semi], 8, 8, 12);
  const rSemi = new GifReader(gifSemi);
  const ds = new Uint8Array(8 * 8 * 4);
  rSemi.decodeAndBlitFrameRGBA(0, ds);
  assert.equal(ds[3], 0, "alpha 127 must become transparent");
  assert.deepEqual([ds[4], ds[5], ds[6], ds[7]], [0x11, 0xee, 0xaa, 255]);
});

test("encodeGif handles 255/256 color boundary, dominant blocks + highlights, gradients, and multi-frame shared palette", () => {
  const colorFromId = (id: number): [number, number, number] => [
    100 + ((id * 17) % 156),
    80 + ((id * 29) % 176),
    90 + ((id * 43) % 166),
  ];
  const distinctColors: Array<[number, number, number]> = [];
  const seen = new Set<number>();
  for (let i = 1; distinctColors.length < 260; i++) {
    const c = colorFromId(i);
    const k = (c[0] << 16) | (c[1] << 8) | c[2];
    if (!seen.has(k)) {
      seen.add(k);
      distinctColors.push(c);
    }
  }

  // Exact 255 opaque colors -> lossless 100% match
  const f255 = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 255; i++) {
    const o = i * 4;
    const c = distinctColors[i]!;
    f255[o] = c[0];
    f255[o + 1] = c[1];
    f255[o + 2] = c[2];
    f255[o + 3] = 255;
  }
  const gif255 = encodeGif([f255], 16, 16, 12);
  const dec255 = new Uint8Array(16 * 16 * 4);
  new GifReader(gif255).decodeAndBlitFrameRGBA(0, dec255);
  for (let i = 0; i < 255; i++) {
    const o = i * 4;
    assert.deepEqual(
      [dec255[o], dec255[o + 1], dec255[o + 2], dec255[o + 3]],
      [f255[o], f255[o + 1], f255[o + 2], 255],
    );
  }
  assert.equal(dec255[255 * 4 + 3], 0);

  // 256 opaque colors: first 255 repeated twice (high frequency), 256th appears once -> exact 255 kept, 256th mapped to nearest active
  const f256 = new Uint8Array(32 * 32 * 4);
  let p = 0;
  for (let i = 0; i < 255; i++) {
    const c = distinctColors[i]!;
    for (let rep = 0; rep < 2; rep++) {
      const o = p++ * 4;
      f256[o] = c[0];
      f256[o + 1] = c[1];
      f256[o + 2] = c[2];
      f256[o + 3] = 255;
    }
  }
  const rare = distinctColors[255]!;
  const rareOff = p++ * 4;
  f256[rareOff] = rare[0];
  f256[rareOff + 1] = rare[1];
  f256[rareOff + 2] = rare[2];
  f256[rareOff + 3] = 255;

  const gif256 = encodeGif([f256], 32, 32, 12);
  const dec256 = new Uint8Array(32 * 32 * 4);
  new GifReader(gif256).decodeAndBlitFrameRGBA(0, dec256);
  for (let i = 0; i < 255 * 2; i++) {
    const o = i * 4;
    assert.deepEqual(
      [dec256[o], dec256[o + 1], dec256[o + 2]],
      [f256[o], f256[o + 1], f256[o + 2]],
    );
  }
  // Rare pixel must NOT map to black padding (all active colors have R>=100, G>=80, B>=90).
  assert.ok(dec256[rareOff]! >= 100 && dec256[rareOff + 1]! >= 80 && dec256[rareOff + 2]! >= 90);

  // Large flat blocks + small highlights (>255 colors across 2 frames)
  const blockColors: Array<[number, number, number]> = [
    [0x37, 0x1d, 0x52],
    [0x2f, 0x58, 0x8c],
    [0x12, 0x08, 0x1f],
    [0x64, 0xc2, 0xde],
  ];
  const makeScene = (shift: number) => {
    const buf = new Uint8Array(32 * 32 * 4);
    for (let i = 0; i < 32 * 32; i++) {
      const o = i * 4;
      const c = blockColors[i % 4]!;
      buf[o] = c[0];
      buf[o + 1] = c[1];
      buf[o + 2] = c[2];
      buf[o + 3] = 255;
    }
    // Inject 160 unique highlight pixels per frame (320 total unique > 255)
    for (let h = 0; h < 160; h++) {
      const o = h * 4;
      buf[o] = (200 + h + shift) & 0xff;
      buf[o + 1] = (150 + h * 3 + shift) & 0xff;
      buf[o + 2] = (120 + h * 5 + shift) & 0xff;
      buf[o + 3] = 255;
    }
    return buf;
  };
  const s0 = makeScene(0);
  const s1 = makeScene(50);
  const gifScene = encodeGif([s0, s1], 32, 32, 12);
  const rScene = new GifReader(gifScene);
  for (let fi = 0; fi < 2; fi++) {
    const src = fi === 0 ? s0 : s1;
    const dec = new Uint8Array(32 * 32 * 4);
    rScene.decodeAndBlitFrameRGBA(fi, dec);
    for (let i = 160; i < 32 * 32; i++) {
      const o = i * 4;
      assert.deepEqual(
        [dec[o], dec[o + 1], dec[o + 2]],
        [src[o], src[o + 1], src[o + 2]],
        `dominant block pixel ${i} frame ${fi} must stay exact`,
      );
    }
  }

  // Smooth gradient (>255 count-1 colors): both dark and bright ends must be preserved
  const grad = new Uint8Array(24 * 24 * 4);
  for (let i = 0; i < 511; i++) {
    const o = i * 4;
    const v = Math.floor(i / 2);
    grad[o] = v;
    grad[o + 1] = v;
    grad[o + 2] = Math.min(255, v + (i & 1));
    grad[o + 3] = 255;
  }
  const gifGrad = encodeGif([grad], 24, 24, 12);
  const decGrad = new Uint8Array(24 * 24 * 4);
  new GifReader(gifGrad).decodeAndBlitFrameRGBA(0, decGrad);
  assert.ok(decGrad[0]! <= 5, "dark end of gradient preserved");
  assert.ok(decGrad[510 * 4]! >= 250, "bright end of gradient preserved");
});

test("encodeGif bounds work cleanly on >65536 unique opaque colors", () => {
  const w = 260;
  const h = 260; // 67,600 unique colors
  const big = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    big[o] = i & 0xff;
    big[o + 1] = (i >> 8) & 0xff;
    big[o + 2] = (i >> 16) & 0xff;
    big[o + 3] = 255;
  }
  const gif = encodeGif([big], w, h, 12);
  const reader = new GifReader(gif);
  assert.equal(reader.numFrames(), 1);
  assert.equal(reader.width, w);
  assert.equal(reader.height, h);
});

test("buildMetadata produces expected frame rectangles and summary fields", () => {
  const recipe = parseRecipe({
    effect: "shockwave",
    size: 16,
    frames: 3,
    fps: 16,
    seed: 7,
    palette: ["#111111", "#222222", "#333333", "#444444"],
  });
  const meta = buildMetadata(recipe);
  assert.equal(meta.frameWidth, 16);
  assert.equal(meta.frameHeight, 16);
  assert.equal(meta.frameCount, 3);
  assert.equal(meta.fps, 16);
  assert.equal(meta.seed, 7);
  assert.equal(meta.spritesheet.width, 48);
  assert.equal(meta.spritesheet.height, 16);
  assert.deepEqual(meta.frames.map((f) => [f.file, f.x, f.y]), [
    ["frames/00.png", 0, 0],
    ["frames/01.png", 16, 0],
    ["frames/02.png", 32, 0],
  ]);
});

test("exportArtifacts preserves existing unrelated files in outDir", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-export-"));
  try {
    const keepFile = path.join(tmpDir, "keep-me.txt");
    fs.writeFileSync(keepFile, "do not delete", "utf8");

    const recipe = parseRecipe({
      effect: "shockwave",
      size: 16,
      frames: 2,
      fps: 12,
      seed: 1,
      palette: ["#5522CC", "#8855FF", "#66DDFF", "#FFFFFF"],
    });
    const frames = [
      makeSolidPixelFrame(16, 4, 4, [0x66, 0xdd, 0xff, 255]),
      makeSolidPixelFrame(16, 10, 10, [0xff, 0xff, 0xff, 255]),
    ];

    exportArtifacts(recipe, frames, tmpDir);

    assert.equal(fs.readFileSync(keepFile, "utf8"), "do not delete");
    assert.equal(fs.existsSync(path.join(tmpDir, "preview.gif")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "spritesheet.png")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "metadata.json")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "frames/00.png")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "frames/01.png")), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
