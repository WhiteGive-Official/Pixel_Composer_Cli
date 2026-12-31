import fs from "node:fs";
import path from "node:path";
import { GifWriter } from "omggif";
import { PNG } from "pngjs";
import type { Recipe } from "./recipe.ts";

export interface FrameRect {
  readonly index: number;
  readonly file: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Metadata {
  readonly effect: Recipe["effect"];
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly frameCount: number;
  readonly fps: number;
  readonly seed: number;
  readonly palette: Recipe["palette"];
  readonly spritesheet: {
    readonly file: "spritesheet.png";
    readonly width: number;
    readonly height: number;
    readonly layout: "horizontal";
  };
  readonly preview: {
    readonly file: "preview.gif";
    readonly delayMs: number;
  };
  readonly frames: readonly FrameRect[];
}

export interface ExportResult {
  readonly outDir: string;
  readonly preview: string;
  readonly spritesheet: string;
  readonly metadata: string;
  readonly frames: readonly string[];
}

export function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new RangeError(
      `Invalid RGBA buffer length for PNG ${width}x${height}: expected ${expected}, got ${rgba.length}`,
    );
  }
  const png = new PNG({
    width,
    height,
    colorType: 6,
    inputColorType: 6,
    inputHasAlpha: true,
  });
  png.data.set(rgba);
  return PNG.sync.write(png, { colorType: 6 });
}

export function composeSpritesheet(
  frames: readonly Uint8Array[],
  size: number,
): { readonly width: number; readonly height: number; readonly rgba: Uint8Array } {
  if (frames.length === 0) {
    throw new RangeError("Cannot compose spritesheet from 0 frames");
  }
  const expectedFrameLen = size * size * 4;
  const width = size * frames.length;
  const height = size;
  const out = new Uint8Array(width * height * 4);
  const rowBytes = size * 4;
  const sheetRowBytes = width * 4;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    if (frame.length !== expectedFrameLen) {
      throw new RangeError(
        `Invalid frame ${i} buffer length: expected ${expectedFrameLen}, got ${frame.length}`,
      );
    }
    const dstXOffset = i * rowBytes;
    for (let y = 0; y < size; y++) {
      const srcStart = y * rowBytes;
      const dstStart = y * sheetRowBytes + dstXOffset;
      out.set(frame.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
  }

  return { width, height, rgba: out };
}

function nextPowerOfTwo(n: number): number {
  let p = 2;
  while (p < n && p < 256) {
    p <<= 1;
  }
  return p;
}

function quantizeRgb332(r: number, g: number, b: number): number {
  const rq = Math.round((r / 255) * 7) * (255 / 7);
  const gq = Math.round((g / 255) * 7) * (255 / 7);
  const bq = Math.round((b / 255) * 3) * (255 / 3);
  return (Math.round(rq) << 16) | (Math.round(gq) << 8) | Math.round(bq);
}

export function fpsToGifDelayCentiseconds(fps: number): number {
  return Math.max(2, Math.round(100 / fps));
}

export function encodeGif(
  frames: readonly Uint8Array[],
  width: number,
  height: number,
  fps: number,
): Buffer {
  if (frames.length === 0) {
    throw new RangeError("Cannot encode GIF from 0 frames");
  }
  const pixelCount = width * height;
  const expectedLen = pixelCount * 4;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]!.length !== expectedLen) {
      throw new RangeError(
        `Invalid frame ${i} buffer length for GIF ${width}x${height}: expected ${expectedLen}, got ${frames[i]!.length}`,
      );
    }
  }

  // Reserve index 0 as transparent.
  const uniqueColors = new Set<number>();
  for (const frame of frames) {
    for (let i = 0; i < frame.length; i += 4) {
      if (frame[i + 3]! < 128) continue;
      const packed = (frame[i]! << 16) | (frame[i + 1]! << 8) | frame[i + 2]!;
      uniqueColors.add(packed);
      if (uniqueColors.size > 255) break;
    }
    if (uniqueColors.size > 255) break;
  }

  const useLossless = uniqueColors.size <= 255;
  const palette: number[] = [0x000000];
  const colorToIndex = new Map<number, number>();

  if (useLossless) {
    const sorted = Array.from(uniqueColors).sort((a, b) => a - b);
    for (const color of sorted) {
      colorToIndex.set(color, palette.length);
      palette.push(color);
    }
  } else {
    // Popularity-capped fallback palette for frames with >255 opaque colors.
    const counts = new Map<number, number>();
    for (const frame of frames) {
      for (let i = 0; i < frame.length; i += 4) {
        if (frame[i + 3]! < 128) continue;
        const q = quantizeRgb332(frame[i]!, frame[i + 1]!, frame[i + 2]!);
        counts.set(q, (counts.get(q) ?? 0) + 1);
      }
    }
    const topColors = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, 255)
      .map(([color]) => color);
    for (const color of topColors) {
      colorToIndex.set(color, palette.length);
      palette.push(color);
    }
  }

  const paddedSize = nextPowerOfTwo(palette.length);
  while (palette.length < paddedSize) {
    palette.push(0x000000);
  }

  const delayCs = fpsToGifDelayCentiseconds(fps);
  const maxBytes = Math.max(4096, frames.length * pixelCount * 2 + 8192);
  const outBuf = Buffer.allocUnsafe(maxBytes);
  const writer = new GifWriter(outBuf, width, height, {
    loop: 0,
    palette,
  });

  const nearestCache = new Map<number, number>();
  const findNearestIndex = (packed: number): number => {
    const cached = nearestCache.get(packed);
    if (cached !== undefined) return cached;
    const r = (packed >> 16) & 0xff;
    const g = (packed >> 8) & 0xff;
    const b = packed & 0xff;
    let bestIdx = 1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 1; i < palette.length; i++) {
      const p = palette[i]!;
      const dr = r - ((p >> 16) & 0xff);
      const dg = g - ((p >> 8) & 0xff);
      const db = b - (p & 0xff);
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    nearestCache.set(packed, bestIdx);
    return bestIdx;
  };

  for (const frame of frames) {
    const indexed = new Array<number>(pixelCount);
    for (let p = 0; p < pixelCount; p++) {
      const o = p * 4;
      if (frame[o + 3]! < 128) {
        indexed[p] = 0;
        continue;
      }
      if (useLossless) {
        const packed = (frame[o]! << 16) | (frame[o + 1]! << 8) | frame[o + 2]!;
        indexed[p] = colorToIndex.get(packed) ?? 0;
      } else {
        const q = quantizeRgb332(frame[o]!, frame[o + 1]!, frame[o + 2]!);
        indexed[p] = colorToIndex.get(q) ?? findNearestIndex(q);
      }
    }
    writer.addFrame(0, 0, width, height, indexed, {
      transparent: 0,
      disposal: 2,
      delay: delayCs,
    });
  }

  const totalBytes = writer.end();
  return Buffer.from(outBuf.subarray(0, totalBytes));
}

export function formatFrameFileName(index: number, frameCount: number): string {
  const digits = Math.max(2, String(Math.max(0, frameCount - 1)).length);
  return `${String(index).padStart(digits, "0")}.png`;
}

export function buildMetadata(recipe: Recipe): Metadata {
  const frames: FrameRect[] = [];
  for (let i = 0; i < recipe.frames; i++) {
    frames.push({
      index: i,
      file: `frames/${formatFrameFileName(i, recipe.frames)}`,
      x: i * recipe.size,
      y: 0,
      width: recipe.size,
      height: recipe.size,
    });
  }
  return {
    effect: recipe.effect,
    frameWidth: recipe.size,
    frameHeight: recipe.size,
    frameCount: recipe.frames,
    fps: recipe.fps,
    seed: recipe.seed,
    palette: recipe.palette,
    spritesheet: {
      file: "spritesheet.png",
      width: recipe.size * recipe.frames,
      height: recipe.size,
      layout: "horizontal",
    },
    preview: {
      file: "preview.gif",
      delayMs: fpsToGifDelayCentiseconds(recipe.fps) * 10,
    },
    frames,
  };
}

export function exportArtifacts(
  recipe: Recipe,
  frames: readonly Uint8Array[],
  outDir: string,
): ExportResult {
  if (frames.length !== recipe.frames) {
    throw new RangeError(
      `Expected ${recipe.frames} frames for export, got ${frames.length}`,
    );
  }

  // Never clear or remove existing files in outDir.
  const resolvedOut = path.resolve(outDir);
  const framesDir = path.join(resolvedOut, "frames");
  fs.mkdirSync(framesDir, { recursive: true });

  const framePaths: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const fileName = formatFrameFileName(i, recipe.frames);
    const framePath = path.join(framesDir, fileName);
    const pngBuf = encodePng(frames[i]!, recipe.size, recipe.size);
    fs.writeFileSync(framePath, pngBuf);
    framePaths.push(path.join(outDir, "frames", fileName).replace(/\\/g, "/"));
  }

  const sheet = composeSpritesheet(frames, recipe.size);
  const sheetPath = path.join(resolvedOut, "spritesheet.png");
  fs.writeFileSync(sheetPath, encodePng(sheet.rgba, sheet.width, sheet.height));

  const gifBuf = encodeGif(frames, recipe.size, recipe.size, recipe.fps);
  const previewPath = path.join(resolvedOut, "preview.gif");
  fs.writeFileSync(previewPath, gifBuf);

  const metadata = buildMetadata(recipe);
  const metadataPath = path.join(resolvedOut, "metadata.json");
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

  return {
    outDir: outDir.replace(/\\/g, "/"),
    preview: path.join(outDir, "preview.gif").replace(/\\/g, "/"),
    spritesheet: path.join(outDir, "spritesheet.png").replace(/\\/g, "/"),
    metadata: path.join(outDir, "metadata.json").replace(/\\/g, "/"),
    frames: framePaths,
  };
}
