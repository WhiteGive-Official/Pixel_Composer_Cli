import fs from "node:fs";
import path from "node:path";
import { encodePng } from "./export.ts";
import { getRecipeDimensions } from "./recipe.ts";
import type { Recipe } from "./recipe.ts";

export const ENGINE_TARGETS = ["godot4", "unity6"] as const;
export type EngineTarget = (typeof ENGINE_TARGETS)[number];

export const ENGINE_ATLAS_LIMITS = {
  maxSide: 4096,
  maxPixels: 4_194_304,
  maxPadding: 16,
  maxColumns: 64,
} as const;

export const ATLAS_SCHEMA_VERSION = 1;

export interface PivotPoint {
  readonly x: number;
  readonly y: number;
}

export interface EngineExportOptions {
  readonly targets: readonly EngineTarget[];
  readonly columns?: number;
  readonly padding?: number;
  readonly extrude?: boolean;
  readonly pivot?: PivotPoint;
  readonly loop?: boolean;
  readonly animationName?: string;
  readonly pixelsPerUnit?: number;
}

export interface AtlasFrameRect {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly durationMs: number;
}

export interface PortableAtlasManifest {
  readonly schemaVersion: typeof ATLAS_SCHEMA_VERSION;
  readonly animation: string;
  readonly texture: "atlas.png";
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly origin: "top-left";
  readonly layout: {
    readonly type: "grid";
    readonly columns: number;
    readonly rows: number;
    readonly padding: number;
    readonly frameWidth: number;
    readonly frameHeight: number;
  };
  readonly frameCount: number;
  readonly fps: number;
  readonly frameDurationMs: number;
  readonly loop: boolean;
  readonly pivot: PivotPoint;
  readonly frames: readonly AtlasFrameRect[];
}

export interface EngineExportResult {
  readonly targets: readonly EngineTarget[];
  readonly atlas: string;
  readonly manifest: string;
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly padding: number;
  readonly loop: boolean;
  readonly pivot: PivotPoint;
  readonly files: Readonly<Partial<Record<EngineTarget, readonly string[]>>>;
}

const ANIM_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const ALLOWED_ENGINE_OPTION_KEYS = new Set([
  "targets",
  "columns",
  "padding",
  "extrude",
  "pivot",
  "loop",
  "animationName",
  "pixelsPerUnit",
]);
const ALLOWED_PIVOT_KEYS = new Set(["x", "y"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function normalizeEngineExportOptions(
  opts: EngineExportOptions,
  frameCount: number,
): {
  readonly targets: readonly EngineTarget[];
  readonly columns?: number;
  readonly padding: number;
  readonly extrude: boolean;
  readonly pivot: PivotPoint;
  readonly loop: boolean;
  readonly animationName: string;
  readonly pixelsPerUnit: number;
} {
  if (!isPlainObject(opts)) {
    throw new TypeError("engineExport options must be a plain object");
  }
  for (const key of Object.keys(opts)) {
    if (!ALLOWED_ENGINE_OPTION_KEYS.has(key)) {
      throw new RangeError(`Unknown engineExport option "${key}"`);
    }
  }
  if (!Array.isArray(opts.targets) || opts.targets.length === 0) {
    throw new RangeError("Engine export requires at least one target (godot4 or unity6)");
  }
  const seen = new Set<EngineTarget>();
  const targets: EngineTarget[] = [];
  for (const t of opts.targets) {
    if (t !== "godot4" && t !== "unity6") {
      throw new RangeError(
        `Unknown engine export target "${String(t)}" (supported: ${ENGINE_TARGETS.join(", ")})`,
      );
    }
    if (!seen.has(t)) {
      seen.add(t);
      targets.push(t);
    }
  }

  let columns: number | undefined;
  if (opts.columns !== undefined) {
    if (
      typeof opts.columns !== "number" ||
      !Number.isInteger(opts.columns) ||
      opts.columns < 1 ||
      opts.columns > ENGINE_ATLAS_LIMITS.maxColumns
    ) {
      throw new RangeError(
        `atlas columns (${String(opts.columns)}) must be an integer between 1 and ${ENGINE_ATLAS_LIMITS.maxColumns}`,
      );
    }
    columns = Math.min(opts.columns, Math.max(1, frameCount));
  }

  let padding = 0;
  if (Object.hasOwn(opts, "padding") && opts.padding !== undefined) {
    if (
      typeof opts.padding !== "number" ||
      !Number.isInteger(opts.padding) ||
      opts.padding < 0 ||
      opts.padding > ENGINE_ATLAS_LIMITS.maxPadding
    ) {
      throw new RangeError(
        `atlas padding (${String(opts.padding)}) must be an integer between 0 and ${ENGINE_ATLAS_LIMITS.maxPadding}`,
      );
    }
    padding = opts.padding;
  }

  let extrude = false;
  if (Object.hasOwn(opts, "extrude") && opts.extrude !== undefined) {
    if (typeof opts.extrude !== "boolean") {
      throw new TypeError(
        `engineExport.extrude must be a boolean (got ${JSON.stringify(opts.extrude)})`,
      );
    }
    extrude = opts.extrude;
  }

  let pivotX = 0.5;
  let pivotY = 0.5;
  if (opts.pivot !== undefined) {
    if (!isPlainObject(opts.pivot)) {
      throw new TypeError("engineExport.pivot must be a plain object with x and y fields");
    }
    for (const key of Object.keys(opts.pivot)) {
      if (!ALLOWED_PIVOT_KEYS.has(key)) {
        throw new RangeError(`Unknown engineExport.pivot field "${key}"`);
      }
    }
    pivotX = opts.pivot.x;
    pivotY = opts.pivot.y;
  }
  if (
    typeof pivotX !== "number" ||
    !Number.isFinite(pivotX) ||
    pivotX < 0 ||
    pivotX > 1 ||
    typeof pivotY !== "number" ||
    !Number.isFinite(pivotY) ||
    pivotY < 0 ||
    pivotY > 1
  ) {
    throw new RangeError(
      `pivot (${String(pivotX)}, ${String(pivotY)}) coordinates must be finite numbers in [0, 1]`,
    );
  }

  let loop = false;
  if (Object.hasOwn(opts, "loop") && opts.loop !== undefined) {
    if (typeof opts.loop !== "boolean") {
      throw new TypeError(
        `engineExport.loop must be a boolean (got ${JSON.stringify(opts.loop)})`,
      );
    }
    loop = opts.loop;
  }

  let animationName = "effect";
  if (Object.hasOwn(opts, "animationName") && opts.animationName !== undefined) {
    if (typeof opts.animationName !== "string") {
      throw new TypeError(
        `engineExport.animationName must be a string (got ${JSON.stringify(opts.animationName)})`,
      );
    }
    animationName = opts.animationName;
  }
  if (!ANIM_NAME_RE.test(animationName)) {
    throw new RangeError(
      `animationName "${animationName}" must match /^[A-Za-z][A-Za-z0-9_-]{0,47}$/`,
    );
  }

  let pixelsPerUnit = 16;
  if (Object.hasOwn(opts, "pixelsPerUnit") && opts.pixelsPerUnit !== undefined) {
    if (typeof opts.pixelsPerUnit !== "number") {
      throw new TypeError(
        `engineExport.pixelsPerUnit must be a number (got ${JSON.stringify(opts.pixelsPerUnit)})`,
      );
    }
    pixelsPerUnit = opts.pixelsPerUnit;
  }
  if (
    !Number.isFinite(pixelsPerUnit) ||
    pixelsPerUnit <= 0 ||
    pixelsPerUnit > 1024
  ) {
    throw new RangeError(
      `pixelsPerUnit (${String(pixelsPerUnit)}) must be a finite number in (0, 1024]`,
    );
  }

  return {
    targets,
    ...(columns !== undefined ? { columns } : {}),
    padding,
    extrude,
    pivot: { x: pivotX, y: pivotY },
    loop,
    animationName,
    pixelsPerUnit,
  };
}

export function computeGridAtlasLayout(
  frameCount: number,
  frameWidth: number,
  frameHeight: number,
  options?: {
    readonly columns?: number;
    readonly padding?: number;
  },
): {
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly padding: number;
} {
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    throw new RangeError(`Cannot compose grid atlas from ${frameCount} frames`);
  }
  const padding = options?.padding ?? 0;
  if (!Number.isInteger(padding) || padding < 0 || padding > ENGINE_ATLAS_LIMITS.maxPadding) {
    throw new RangeError(
      `atlas padding (${padding}) must be an integer between 0 and ${ENGINE_ATLAS_LIMITS.maxPadding}`,
    );
  }

  const evalCols = (cols: number) => {
    const r = Math.ceil(frameCount / cols);
    const tw = cols * frameWidth + (cols - 1) * padding;
    const th = r * frameHeight + (r - 1) * padding;
    const valid =
      tw <= ENGINE_ATLAS_LIMITS.maxSide &&
      th <= ENGINE_ATLAS_LIMITS.maxSide &&
      tw * th <= ENGINE_ATLAS_LIMITS.maxPixels;
    return { columns: cols, rows: r, textureWidth: tw, textureHeight: th, valid };
  };

  if (options?.columns !== undefined) {
    const columns = Math.max(1, Math.min(frameCount, options.columns));
    const res = evalCols(columns);
    if (!res.valid) {
      throw new RangeError(
        `Atlas dimensions ${res.textureWidth}x${res.textureHeight} (${res.textureWidth * res.textureHeight} px) exceed limit (${ENGINE_ATLAS_LIMITS.maxSide}px per side, ${ENGINE_ATLAS_LIMITS.maxPixels} total px)`,
      );
    }
    return {
      textureWidth: res.textureWidth,
      textureHeight: res.textureHeight,
      columns: res.columns,
      rows: res.rows,
      padding,
    };
  }

  const maxAutoCols = Math.max(1, Math.min(frameCount, ENGINE_ATLAS_LIMITS.maxColumns));
  const balancedCols = Math.ceil(Math.sqrt((frameCount * frameHeight) / Math.max(1, frameWidth)));
  const preferredCols = Math.max(1, Math.min(maxAutoCols, balancedCols));
  const preferred = evalCols(preferredCols);
  if (preferred.valid) {
    return {
      textureWidth: preferred.textureWidth,
      textureHeight: preferred.textureHeight,
      columns: preferred.columns,
      rows: preferred.rows,
      padding,
    };
  }

  // Fallback search for a fitting layout within [1, maxAutoCols] (handles padding & partial last rows).
  let best: ReturnType<typeof evalCols> | null = null;
  for (let c = 1; c <= maxAutoCols; c++) {
    const cand = evalCols(c);
    if (!cand.valid) continue;
    if (!best) {
      best = cand;
      continue;
    }
    const candArea = cand.textureWidth * cand.textureHeight;
    const bestArea = best.textureWidth * best.textureHeight;
    const candDiff = Math.abs(cand.textureWidth - cand.textureHeight);
    const bestDiff = Math.abs(best.textureWidth - best.textureHeight);
    if (candArea < bestArea || (candArea === bestArea && candDiff < bestDiff)) {
      best = cand;
    }
  }

  if (best) {
    return {
      textureWidth: best.textureWidth,
      textureHeight: best.textureHeight,
      columns: best.columns,
      rows: best.rows,
      padding,
    };
  }

  throw new RangeError(
    `Atlas dimensions ${preferred.textureWidth}x${preferred.textureHeight} (${preferred.textureWidth * preferred.textureHeight} px) exceed limit (${ENGINE_ATLAS_LIMITS.maxSide}px per side, ${ENGINE_ATLAS_LIMITS.maxPixels} total px)`,
  );
}

export function composeGridAtlas(
  frames: readonly Uint8Array[],
  frameWidth: number,
  frameHeight: number,
  options?: {
    readonly columns?: number;
    readonly padding?: number;
    readonly extrude?: boolean;
  },
): {
  readonly rgba: Uint8Array;
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly columns: number;
  readonly rows: number;
  readonly padding: number;
  readonly rects: readonly { index: number; x: number; y: number; width: number; height: number }[];
} {
  const layout = computeGridAtlasLayout(frames.length, frameWidth, frameHeight, options);
  const { textureWidth, textureHeight, columns, rows, padding } = layout;
  const doExtrude = options?.extrude === true && padding >= 1;

  const expectedFrameLen = frameWidth * frameHeight * 4;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]!.length !== expectedFrameLen) {
      throw new RangeError(
        `Invalid frame ${i} buffer length for atlas ${frameWidth}x${frameHeight}: expected ${expectedFrameLen}, got ${frames[i]!.length}`,
      );
    }
  }

  const out = new Uint8Array(textureWidth * textureHeight * 4);
  const rowBytes = frameWidth * 4;
  const atlasRowBytes = textureWidth * 4;
  const rects: Array<{ index: number; x: number; y: number; width: number; height: number }> = [];

  for (let i = 0; i < frames.length; i++) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const dstX = col * (frameWidth + padding);
    const dstY = row * (frameHeight + padding);
    const frame = frames[i]!;

    for (let y = 0; y < frameHeight; y++) {
      const srcStart = y * rowBytes;
      const dstStart = (dstY + y) * atlasRowBytes + dstX * 4;
      out.set(frame.subarray(srcStart, srcStart + rowBytes), dstStart);
      if (doExtrude) {
        if (dstX > 0) {
          out.set(frame.subarray(srcStart, srcStart + 4), dstStart - 4);
        }
        if (dstX + frameWidth < textureWidth) {
          out.set(
            frame.subarray(srcStart + rowBytes - 4, srcStart + rowBytes),
            dstStart + rowBytes,
          );
        }
      }
    }

    if (doExtrude) {
      if (dstY > 0) {
        out.set(frame.subarray(0, rowBytes), (dstY - 1) * atlasRowBytes + dstX * 4);
        if (dstX > 0) {
          out.set(frame.subarray(0, 4), (dstY - 1) * atlasRowBytes + (dstX - 1) * 4);
        }
        if (dstX + frameWidth < textureWidth) {
          out.set(
            frame.subarray(rowBytes - 4, rowBytes),
            (dstY - 1) * atlasRowBytes + (dstX + frameWidth) * 4,
          );
        }
      }
      if (dstY + frameHeight < textureHeight) {
        const lastRowStart = (frameHeight - 1) * rowBytes;
        out.set(
          frame.subarray(lastRowStart, lastRowStart + rowBytes),
          (dstY + frameHeight) * atlasRowBytes + dstX * 4,
        );
        if (dstX > 0) {
          out.set(
            frame.subarray(lastRowStart, lastRowStart + 4),
            (dstY + frameHeight) * atlasRowBytes + (dstX - 1) * 4,
          );
        }
        if (dstX + frameWidth < textureWidth) {
          out.set(
            frame.subarray(lastRowStart + rowBytes - 4, lastRowStart + rowBytes),
            (dstY + frameHeight) * atlasRowBytes + (dstX + frameWidth) * 4,
          );
        }
      }
    }

    rects.push({ index: i, x: dstX, y: dstY, width: frameWidth, height: frameHeight });
  }

  return { rgba: out, textureWidth, textureHeight, columns, rows, padding, rects };
}

export function buildPortableAtlasManifest(
  recipe: Recipe,
  atlasLayout: {
    readonly textureWidth: number;
    readonly textureHeight: number;
    readonly columns: number;
    readonly rows: number;
    readonly padding: number;
    readonly rects: readonly { index: number; x: number; y: number; width: number; height: number }[];
  },
  options: {
    readonly animationName: string;
    readonly loop: boolean;
    readonly pivot: PivotPoint;
  },
): PortableAtlasManifest {
  const { width: frameWidth, height: frameHeight } = getRecipeDimensions(recipe);
  const frameDurationMs = Number((1000 / recipe.fps).toFixed(6));
  return {
    schemaVersion: ATLAS_SCHEMA_VERSION,
    animation: options.animationName,
    texture: "atlas.png",
    textureWidth: atlasLayout.textureWidth,
    textureHeight: atlasLayout.textureHeight,
    origin: "top-left",
    layout: {
      type: "grid",
      columns: atlasLayout.columns,
      rows: atlasLayout.rows,
      padding: atlasLayout.padding,
      frameWidth,
      frameHeight,
    },
    frameCount: recipe.frames,
    fps: recipe.fps,
    frameDurationMs,
    loop: options.loop,
    pivot: { x: options.pivot.x, y: options.pivot.y },
    frames: atlasLayout.rects.map((r) => ({
      ...r,
      durationMs: frameDurationMs,
    })),
  };
}

export function buildGodot4Metadata(manifest: PortableAtlasManifest) {
  const offsetX = Number((-manifest.pivot.x * manifest.layout.frameWidth).toFixed(4));
  const offsetY = Number((-manifest.pivot.y * manifest.layout.frameHeight).toFixed(4));
  return {
    schemaVersion: manifest.schemaVersion,
    engine: "godot4" as const,
    texture: "../atlas.png",
    origin: "top-left" as const,
    textureFilter: "TEXTURE_FILTER_NEAREST" as const,
    compression: "lossless" as const,
    mipmaps: false,
    animation: manifest.animation,
    speed: manifest.fps,
    loop: manifest.loop,
    centered: false,
    pivot: manifest.pivot,
    offset: { x: offsetX, y: offsetY },
    frames: manifest.frames.map((f) => ({
      index: f.index,
      region: { x: f.x, y: f.y, w: f.width, h: f.height },
      duration: 1.0,
      durationMs: f.durationMs,
    })),
  };
}

export function buildGodot4SpriteFramesTres(manifest: PortableAtlasManifest): string {
  const lines: string[] = [
    `[gd_resource type="SpriteFrames" load_steps=${manifest.frameCount + 2} format=3]`,
    "",
    `[ext_resource type="Texture2D" path="../atlas.png" id="1_atlas"]`,
    "",
  ];
  for (const f of manifest.frames) {
    lines.push(`[sub_resource type="AtlasTexture" id="AtlasTexture_${f.index}"]`);
    lines.push(`atlas = ExtResource("1_atlas")`);
    lines.push(`region = Rect2(${f.x}, ${f.y}, ${f.width}, ${f.height})`);
    lines.push("");
  }
  lines.push("[resource]");
  const frameRefs = manifest.frames
    .map(
      (f) =>
        `{\n"duration": 1.0,\n"texture": SubResource("AtlasTexture_${f.index}")\n}`,
    )
    .join(", ");
  lines.push(`animations = [{`);
  lines.push(`"frames": [${frameRefs}],`);
  lines.push(`"loop": ${manifest.loop ? "true" : "false"},`);
  lines.push(`"name": &"${manifest.animation}",`);
  lines.push(`"speed": ${manifest.fps}.0`);
  lines.push(`}]`);
  lines.push("");
  return lines.join("\n");
}

export function buildUnity6Metadata(
  manifest: PortableAtlasManifest,
  pixelsPerUnit: number,
) {
  const texH = manifest.textureHeight;
  return {
    schemaVersion: manifest.schemaVersion,
    engine: "unity6" as const,
    texture: "../atlas.png",
    origin: "bottom-left" as const,
    filterMode: "Point" as const,
    compression: "Uncompressed" as const,
    alphaIsTransparency: true,
    mipmapEnabled: false,
    pixelsPerUnit,
    animation: manifest.animation,
    frameCount: manifest.frameCount,
    fps: manifest.fps,
    frameDurationMs: manifest.frameDurationMs,
    loop: manifest.loop,
    pivot: {
      x: manifest.pivot.x,
      y: Number((1 - manifest.pivot.y).toFixed(6)),
    },
    frames: manifest.frames.map((f) => {
      const digits = Math.max(2, String(Math.max(0, manifest.frameCount - 1)).length);
      return {
        index: f.index,
        name: `${manifest.animation}_${String(f.index).padStart(digits, "0")}`,
        // Convert top-left PNG rect origin into Unity bottom-left Sprite.Create rect origin.
        rect: {
          x: f.x,
          y: texH - f.y - f.height,
          width: f.width,
          height: f.height,
        },
        durationMs: f.durationMs,
      };
    }),
  };
}

export function listEngineExportPaths(
  outDirResolved: string,
  targets: readonly EngineTarget[],
): string[] {
  const engineDir = path.join(outDirResolved, "engine");
  const files = [
    path.join(engineDir, "atlas.png"),
    path.join(engineDir, "atlas.json"),
  ];
  const unique = new Set(targets);
  if (unique.has("godot4")) {
    files.push(
      path.join(engineDir, "godot4", "sprite_frames.json"),
      path.join(engineDir, "godot4", "sprite_frames.tres"),
    );
  }
  if (unique.has("unity6")) {
    files.push(path.join(engineDir, "unity6", "unity6_meta.json"));
  }
  return files;
}

export function exportEngineArtifacts(
  recipe: Recipe,
  frames: readonly Uint8Array[],
  outDirResolved: string,
  displayOutDir: string,
  options: EngineExportOptions,
): EngineExportResult {
  const norm = normalizeEngineExportOptions(options, recipe.frames);
  const { width: frameWidth, height: frameHeight } = getRecipeDimensions(recipe);
  const atlas = composeGridAtlas(frames, frameWidth, frameHeight, {
    ...(norm.columns !== undefined ? { columns: norm.columns } : {}),
    padding: norm.padding,
    extrude: norm.extrude,
  });

  const manifest = buildPortableAtlasManifest(recipe, atlas, {
    animationName: norm.animationName,
    loop: norm.loop,
    pivot: norm.pivot,
  });

  const engineDir = path.join(outDirResolved, "engine");
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(
    path.join(engineDir, "atlas.png"),
    encodePng(atlas.rgba, atlas.textureWidth, atlas.textureHeight),
  );
  fs.writeFileSync(
    path.join(engineDir, "atlas.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  const dispDir = displayOutDir.replace(/\\/g, "/");
  const files: Partial<Record<EngineTarget, readonly string[]>> = {};

  if (norm.targets.includes("godot4")) {
    const gDir = path.join(engineDir, "godot4");
    fs.mkdirSync(gDir, { recursive: true });
    const gMeta = buildGodot4Metadata(manifest);
    fs.writeFileSync(
      path.join(gDir, "sprite_frames.json"),
      `${JSON.stringify(gMeta, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(gDir, "sprite_frames.tres"),
      buildGodot4SpriteFramesTres(manifest),
      "utf8",
    );
    files.godot4 = [
      path.posix.join(dispDir, "engine/godot4/sprite_frames.json"),
      path.posix.join(dispDir, "engine/godot4/sprite_frames.tres"),
    ];
  }

  if (norm.targets.includes("unity6")) {
    const uDir = path.join(engineDir, "unity6");
    fs.mkdirSync(uDir, { recursive: true });
    const uMeta = buildUnity6Metadata(manifest, norm.pixelsPerUnit);
    fs.writeFileSync(
      path.join(uDir, "unity6_meta.json"),
      `${JSON.stringify(uMeta, null, 2)}\n`,
      "utf8",
    );
    files.unity6 = [path.posix.join(dispDir, "engine/unity6/unity6_meta.json")];
  }

  return {
    targets: norm.targets,
    atlas: path.posix.join(dispDir, "engine/atlas.png"),
    manifest: path.posix.join(dispDir, "engine/atlas.json"),
    textureWidth: atlas.textureWidth,
    textureHeight: atlas.textureHeight,
    columns: atlas.columns,
    rows: atlas.rows,
    padding: atlas.padding,
    loop: norm.loop,
    pivot: norm.pivot,
    files,
  };
}
