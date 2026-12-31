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

  for (let i = 0; i < 3; i++) {
    const info = reader.frameInfo(i);
    assert.equal(info.disposal, 2, `frame ${i} should use disposal=2 to prevent ghosting`);
    assert.equal(info.delay, 6, "16 fps should quantize to 6 centiseconds");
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
