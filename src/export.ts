import fs from "node:fs";
import path from "node:path";
import { GifWriter } from "omggif";
import { PNG } from "pngjs";
import { getNodePalettes, getRecipeDimensions } from "./recipe.ts";
import type { Palette, Recipe } from "./recipe.ts";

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
  readonly nodePalettes?: Readonly<Record<string, Palette>>;
  readonly spritesheet: {
    readonly file: "spritesheet.png";
    readonly width: number;
    readonly height: number;
    readonly layout: "horizontal" | "grid";
    readonly columns?: number;
    readonly rows?: number;
  };
  readonly preview: {
    readonly file: "preview.gif";
    readonly delayMs: number;
    readonly frameDelaysMs: readonly number[];
    readonly durationMs: number;
    readonly minDelayClamped: boolean;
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

export const MAX_HORIZONTAL_SPRITESHEET_WIDTH = 4096;

export interface SpritesheetLayout {
  readonly layout: "horizontal" | "grid";
  readonly columns: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
}

export function resolveSpritesheetLayout(
  frameCount: number,
  frameWidth: number,
  frameHeight: number,
): SpritesheetLayout {
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    throw new RangeError(`Cannot compose spritesheet from ${frameCount} frames`);
  }
  const singleRowWidth = frameWidth * frameCount;
  // Preserve exact single-row horizontal layout for legacy recipe ranges (<= 1M px) and narrow sheets.
  const keepHorizontal =
    singleRowWidth <= MAX_HORIZONTAL_SPRITESHEET_WIDTH ||
    (frameCount <= 64 &&
      Math.max(frameWidth, frameHeight) <= 256 &&
      frameWidth * frameHeight * frameCount <= 1_048_576);
  if (keepHorizontal) {
    return {
      layout: "horizontal",
      columns: frameCount,
      rows: 1,
      width: singleRowWidth,
      height: frameHeight,
    };
  }
  const maxColsForWidth = Math.max(1, Math.floor(MAX_HORIZONTAL_SPRITESHEET_WIDTH / frameWidth));
  const balancedCols = Math.ceil(Math.sqrt((frameCount * frameHeight) / Math.max(1, frameWidth)));
  const columns = Math.max(1, Math.min(frameCount, maxColsForWidth, balancedCols));
  const rows = Math.ceil(frameCount / columns);
  return {
    layout: "grid",
    columns,
    rows,
    width: columns * frameWidth,
    height: rows * frameHeight,
  };
}

export function composeSpritesheet(
  frames: readonly Uint8Array[],
  frameWidth: number,
  frameHeight: number = frameWidth,
): {
  readonly width: number;
  readonly height: number;
  readonly layout: "horizontal" | "grid";
  readonly columns: number;
  readonly rows: number;
  readonly rgba: Uint8Array;
} {
  if (frames.length === 0) {
    throw new RangeError("Cannot compose spritesheet from 0 frames");
  }
  const expectedFrameLen = frameWidth * frameHeight * 4;
  const spec = resolveSpritesheetLayout(frames.length, frameWidth, frameHeight);
  const out = new Uint8Array(spec.width * spec.height * 4);
  const rowBytes = frameWidth * 4;
  const sheetRowBytes = spec.width * 4;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    if (frame.length !== expectedFrameLen) {
      throw new RangeError(
        `Invalid frame ${i} buffer length: expected ${expectedFrameLen}, got ${frame.length}`,
      );
    }
    const col = i % spec.columns;
    const row = Math.floor(i / spec.columns);
    const dstXOffset = col * rowBytes;
    const dstYBase = row * frameHeight;
    for (let y = 0; y < frameHeight; y++) {
      const srcStart = y * rowBytes;
      const dstStart = (dstYBase + y) * sheetRowBytes + dstXOffset;
      out.set(frame.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
  }

  return {
    width: spec.width,
    height: spec.height,
    layout: spec.layout,
    columns: spec.columns,
    rows: spec.rows,
    rgba: out,
  };
}

function nextPowerOfTwo(n: number): number {
  let p = 2;
  while (p < n && p < 256) {
    p <<= 1;
  }
  return p;
}

export const MIN_GIF_DELAY_CS = 2;
const MAX_GIF_OPAQUE_COLORS = 255;
const MAX_EXACT_COLOR_ENTRIES = 65_536;
const MAX_NEAREST_CACHE_ENTRIES = 65_536;

export function fpsToGifDelayCentiseconds(fps: number): number {
  return Math.max(MIN_GIF_DELAY_CS, Math.round(100 / fps));
}

export function computeGifFrameDelaysCs(frameCount: number, fps: number): number[] {
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    throw new RangeError(`frameCount must be a positive integer (got ${frameCount})`);
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`fps must be a positive finite number (got ${fps})`);
  }
  const delays: number[] = [];
  let prevEndCs = 0;
  for (let i = 0; i < frameCount; i++) {
    const idealEndCs = Math.round(((i + 1) * 100) / fps);
    const delayCs = Math.max(MIN_GIF_DELAY_CS, idealEndCs - prevEndCs);
    delays.push(delayCs);
    prevEndCs += delayCs;
  }
  return delays;
}

function buildGifPalette(frames: readonly Uint8Array[]): {
  readonly palette: number[];
  readonly activePaletteLen: number;
  readonly colorToIndex: Map<number, number>;
  readonly useLossless: boolean;
} {
  // Reserve index 0 as transparent.
  const exactCounts = new Map<number, number>();
  let overflowed = false;

  for (const frame of frames) {
    for (let i = 0; i < frame.length; i += 4) {
      if (frame[i + 3]! < 128) continue;
      const packed = (frame[i]! << 16) | (frame[i + 1]! << 8) | frame[i + 2]!;
      const prev = exactCounts.get(packed);
      if (prev !== undefined) {
        exactCounts.set(packed, prev + 1);
      } else if (exactCounts.size < MAX_EXACT_COLOR_ENTRIES) {
        exactCounts.set(packed, 1);
      } else {
        overflowed = true;
      }
    }
  }

  const palette: number[] = [0x000000];
  const colorToIndex = new Map<number, number>();

  if (!overflowed && exactCounts.size <= MAX_GIF_OPAQUE_COLORS) {
    const sorted = Array.from(exactCounts.keys()).sort((a, b) => a - b);
    for (const color of sorted) {
      colorToIndex.set(color, palette.length);
      palette.push(color);
    }
    const activePaletteLen = palette.length;
    const paddedSize = nextPowerOfTwo(activePaletteLen);
    while (palette.length < paddedSize) {
      palette.push(0x000000);
    }
    return { palette, activePaletteLen, colorToIndex, useLossless: true };
  }

  // >255 opaque colors: preserve exact high-frequency colors verbatim first.
  // If there is a frequency tie at the 255th slot (e.g., flat gradients with count=1),
  // spread the remaining slots deterministically across the tied colors sorted by RGB value.
  const entries = Array.from(exactCounts.entries()).sort(
    (a, b) => b[1] - a[1] || a[0] - b[0],
  );
  const cutoffCount = entries[MAX_GIF_OPAQUE_COLORS - 1]![1];
  const chosen: number[] = [];
  const tied: number[] = [];

  for (const [color, count] of entries) {
    if (count > cutoffCount) {
      chosen.push(color);
    } else if (count === cutoffCount) {
      tied.push(color);
    } else {
      break;
    }
  }

  const remaining = MAX_GIF_OPAQUE_COLORS - chosen.length;
  if (remaining > 0) {
    if (tied.length <= remaining) {
      for (const color of tied) {
        chosen.push(color);
      }
    } else {
      for (let i = 0; i < remaining; i++) {
        const idx =
          remaining === 1
            ? Math.floor(tied.length / 2)
            : Math.round((i * (tied.length - 1)) / (remaining - 1));
        chosen.push(tied[idx]!);
      }
    }
  }

  // Canonical order for active palette slots 1..activePaletteLen-1.
  chosen.sort((a, b) => a - b);
  for (const color of chosen) {
    colorToIndex.set(color, palette.length);
    palette.push(color);
  }

  const activePaletteLen = palette.length;
  const paddedSize = nextPowerOfTwo(activePaletteLen);
  while (palette.length < paddedSize) {
    palette.push(0x000000);
  }
  return { palette, activePaletteLen, colorToIndex, useLossless: false };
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

  const { palette, activePaletteLen, colorToIndex, useLossless } = buildGifPalette(frames);
  const palR = new Uint8Array(activePaletteLen);
  const palG = new Uint8Array(activePaletteLen);
  const palB = new Uint8Array(activePaletteLen);
  for (let i = 1; i < activePaletteLen; i++) {
    const p = palette[i]!;
    palR[i] = (p >> 16) & 0xff;
    palG[i] = (p >> 8) & 0xff;
    palB[i] = p & 0xff;
  }

  const delaysCs = computeGifFrameDelaysCs(frames.length, fps);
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
    // Search only active palette slots [1, activePaletteLen); ignore zero-padded tail.
    for (let i = 1; i < activePaletteLen; i++) {
      const dr = r - palR[i]!;
      const dg = g - palG[i]!;
      const db = b - palB[i]!;
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist === 0) break;
      }
    }
    if (nearestCache.size < MAX_NEAREST_CACHE_ENTRIES) {
      nearestCache.set(packed, bestIdx);
    }
    return bestIdx;
  };

  const indexed = new Uint8Array(pixelCount);
  for (let f = 0; f < frames.length; f++) {
    const frame = frames[f]!;
    for (let p = 0; p < pixelCount; p++) {
      const o = p * 4;
      if (frame[o + 3]! < 128) {
        indexed[p] = 0;
        continue;
      }
      const packed = (frame[o]! << 16) | (frame[o + 1]! << 8) | frame[o + 2]!;
      const exact = colorToIndex.get(packed);
      if (exact !== undefined) {
        indexed[p] = exact;
      } else if (useLossless) {
        indexed[p] = 0;
      } else {
        indexed[p] = findNearestIndex(packed);
      }
    }
    writer.addFrame(0, 0, width, height, indexed as unknown as number[], {
      transparent: 0,
      disposal: 2,
      delay: delaysCs[f]!,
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
  const { width, height } = getRecipeDimensions(recipe);
  const sheetLayout = resolveSpritesheetLayout(recipe.frames, width, height);
  const frames: FrameRect[] = [];
  for (let i = 0; i < recipe.frames; i++) {
    const col = i % sheetLayout.columns;
    const row = Math.floor(i / sheetLayout.columns);
    frames.push({
      index: i,
      file: `frames/${formatFrameFileName(i, recipe.frames)}`,
      x: col * width,
      y: row * height,
      width,
      height,
    });
  }
  const frameDelaysCs = computeGifFrameDelaysCs(recipe.frames, recipe.fps);
  const frameDelaysMs = frameDelaysCs.map((cs) => cs * 10);
  const durationMs = frameDelaysMs.reduce((sum, ms) => sum + ms, 0);
  const nodePalettes = getNodePalettes(recipe);
  return {
    effect: recipe.effect,
    frameWidth: width,
    frameHeight: height,
    frameCount: recipe.frames,
    fps: recipe.fps,
    seed: recipe.seed,
    palette: recipe.palette,
    ...(nodePalettes ? { nodePalettes } : {}),
    spritesheet: {
      file: "spritesheet.png",
      width: sheetLayout.width,
      height: sheetLayout.height,
      layout: sheetLayout.layout,
      ...(sheetLayout.layout === "grid"
        ? { columns: sheetLayout.columns, rows: sheetLayout.rows }
        : {}),
    },
    preview: {
      file: "preview.gif",
      delayMs: fpsToGifDelayCentiseconds(recipe.fps) * 10,
      frameDelaysMs,
      durationMs,
      minDelayClamped: recipe.fps > Math.floor(100 / MIN_GIF_DELAY_CS),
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

  const { width, height } = getRecipeDimensions(recipe);
  // Never clear or remove existing files in outDir.
  const resolvedOut = path.resolve(outDir);
  const framesDir = path.join(resolvedOut, "frames");
  fs.mkdirSync(framesDir, { recursive: true });

  const framePaths: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const fileName = formatFrameFileName(i, recipe.frames);
    const framePath = path.join(framesDir, fileName);
    const pngBuf = encodePng(frames[i]!, width, height);
    fs.writeFileSync(framePath, pngBuf);
    framePaths.push(path.join(outDir, "frames", fileName).replace(/\\/g, "/"));
  }

  const sheet = composeSpritesheet(frames, width, height);
  const sheetPath = path.join(resolvedOut, "spritesheet.png");
  fs.writeFileSync(sheetPath, encodePng(sheet.rgba, sheet.width, sheet.height));

  const gifBuf = encodeGif(frames, width, height, recipe.fps);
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
