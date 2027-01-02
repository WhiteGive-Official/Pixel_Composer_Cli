import fs from "node:fs";
import path from "node:path";
import { decodePngFile } from "./assets.ts";
import { RECIPE_LIMITS } from "./recipe.ts";
import { PathBoundaryError, resolveSafeReadPath } from "./security.ts";

export interface BuiltinPaletteEntry {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly colors: readonly string[];
}

export type PaletteFileFormat = "hex" | "gpl" | "pal" | "json";

export interface ImportedPaletteResult {
  readonly source: string;
  readonly format: PaletteFileFormat;
  readonly name?: string;
  readonly colorCount: number;
  readonly colors: readonly string[];
}

export interface ExtractedPaletteResult {
  readonly source: string;
  readonly width: number;
  readonly height: number;
  readonly sourceColorCount: number;
  readonly colorCount: number;
  readonly truncated: boolean;
  readonly ignoredTransparentPixels: number;
  readonly colors: readonly string[];
}

export const PALETTE_TEXT_MAX_BYTES = 1024 * 1024;

export class PaletteImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaletteImportError";
  }
}

function freezeColors(colors: readonly string[]): readonly string[] {
  return Object.freeze(colors.map((c) => c.toUpperCase()));
}

export const BUILTIN_PALETTES: readonly BuiltinPaletteEntry[] = Object.freeze([
  Object.freeze({
    id: "gameboy_moss",
    name: "GameBoy Moss",
    summary: "Classic 4-color monochrome olive-green handheld palette.",
    tags: ["retro", "lowcolor", "handheld", "green", "monochrome", "复古", "低色", "掌机", "绿色", "像素"],
    colors: freezeColors(["#0F2B1D", "#2E5E3A", "#7EA85A", "#D8F0A8"]),
  }),
  Object.freeze({
    id: "amber_crt",
    name: "Amber CRT",
    summary: "Warm 4-color retro amber phosphor terminal ramp.",
    tags: ["retro", "lowcolor", "warm", "amber", "crt", "复古", "低色", "暖色", "琥珀", "终端"],
    colors: freezeColors(["#1C0E06", "#5E2A0B", "#C86A14", "#FFD278"]),
  }),
  Object.freeze({
    id: "twilight_cga",
    name: "Twilight CGA",
    summary: "Retro 8-color cool-to-warm dusk palette pairing indigo, cyan, magenta, and cream.",
    tags: ["retro", "cool", "warm", "dusk", "neon", "复古", "冷暖", "黄昏", "紫青", "8色"],
    colors: freezeColors([
      "#120B2B",
      "#291E5C",
      "#4F2D8C",
      "#9B3A9E",
      "#DF559C",
      "#36B5D9",
      "#8CEBFF",
      "#FFF2D6",
    ]),
  }),
  Object.freeze({
    id: "frost_fire",
    name: "Frost & Fire",
    summary: "High-contrast 8-color cool-to-warm dual-temperature ramp from deep ice to white-hot ember.",
    tags: ["cool", "warm", "ice", "fire", "contrast", "冷暖", "冰火", "对比", "蓝橙", "8色"],
    colors: freezeColors([
      "#0B1B3B",
      "#1D4E89",
      "#3DA9E6",
      "#A8E6FF",
      "#FFF3D1",
      "#FFA836",
      "#DE441B",
      "#590E16",
    ]),
  }),
  Object.freeze({
    id: "ocean_caustics",
    name: "Ocean Caustics",
    summary: "Natural 12-color water surface ramp from abyssal navy to sunlit seafoam.",
    tags: ["water", "ocean", "natural", "cool", "caustics", "loop", "水面", "海洋", "自然", "冷色", "波光", "循环"],
    colors: freezeColors([
      "#071A2F",
      "#0C2B4D",
      "#11406E",
      "#165A8E",
      "#1B77A8",
      "#2297BD",
      "#32B6CC",
      "#55D1D9",
      "#83E5E3",
      "#B3F2EC",
      "#D9FAF5",
      "#F5FFFD",
    ]),
  }),
  Object.freeze({
    id: "molten_lava",
    name: "Molten Lava",
    summary: "Volcanic 12-color magma ramp shifting from charred obsidian crust to bright incandescent core.",
    tags: ["lava", "magma", "fire", "warm", "volcano", "loop", "熔岩", "岩浆", "火焰", "暖色", "火山", "循环"],
    colors: freezeColors([
      "#1E080A",
      "#360D12",
      "#541416",
      "#781E17",
      "#A12E15",
      "#CC4612",
      "#E86814",
      "#FA8F1B",
      "#FFB833",
      "#FFDB5C",
      "#FFF2A6",
      "#FFFFE3",
    ]),
  }),
  Object.freeze({
    id: "cyber_neon",
    name: "Cyber Neon",
    summary: "Vivid 12-color night synthwave palette cycling from midnight violet to electric pink and cyan.",
    tags: ["neon", "cyber", "synthwave", "night", "loop", "霓虹", "赛博", "夜色", "电光", "循环"],
    colors: freezeColors([
      "#0D0726",
      "#1D0F47",
      "#39156E",
      "#6B1B94",
      "#B01EAE",
      "#F02B9E",
      "#FF5CC0",
      "#FFA8DE",
      "#D4F7FF",
      "#6CEEFF",
      "#24BCEE",
      "#1A5EC2",
    ]),
  }),
  Object.freeze({
    id: "forest_canopy",
    name: "Forest Canopy",
    summary: "Natural 8-color woodland ramp from shaded pine bark to sunlit fresh moss.",
    tags: ["nature", "forest", "green", "woodland", "自然", "森林", "草木", "绿色", "8色"],
    colors: freezeColors([
      "#101F14",
      "#1C3820",
      "#2C592B",
      "#467D34",
      "#6BA33E",
      "#99C74E",
      "#C8E378",
      "#F0F7C6",
    ]),
  }),
  Object.freeze({
    id: "sunset_dune",
    name: "Sunset Dune",
    summary: "Warm 8-color desert evening gradient from plum shadows through coral to pale gold.",
    tags: ["warm", "sunset", "sky", "dusk", "desert", "晚霞", "暖色", "日落", "天空", "沙丘"],
    colors: freezeColors([
      "#241333",
      "#4A1E47",
      "#7D2B52",
      "#B54454",
      "#E06C4C",
      "#F59E56",
      "#FFD180",
      "#FFF3C9",
    ]),
  }),
  Object.freeze({
    id: "rainbow_prism",
    name: "Rainbow Prism",
    summary: "Balanced 16-color spectral ramp designed for prism gradients and cyclic color rotation.",
    tags: ["rainbow", "prism", "spectrum", "multicolor", "loop", "彩虹", "光谱", "棱镜", "循环", "16色"],
    colors: freezeColors([
      "#FF2E54",
      "#FF5A36",
      "#FF8E24",
      "#FFC928",
      "#F2F238",
      "#9BE83C",
      "#43D45B",
      "#22C28E",
      "#1EB8C7",
      "#2798E8",
      "#3E6CF0",
      "#6B46E8",
      "#A439DC",
      "#DB36BA",
      "#FF4F96",
      "#FF85A6",
    ]),
  }),
  Object.freeze({
    id: "emerald_sunbreak",
    name: "Emerald Sunbreak",
    summary: "Dramatic 8-color landscape palette pairing deep marine teal and emerald shadows with golden backlit cloud rims.",
    tags: ["landscape", "scenery", "clouds", "emerald", "teal", "gold", "sunbreak", "风景", "风景画", "云海", "青绿", "金边", "丁达尔"],
    colors: freezeColors([
      "#041D22",
      "#0B3D42",
      "#16615B",
      "#3B5E44",
      "#86744A",
      "#CDA25A",
      "#FCE08A",
      "#FFF9DC",
    ]),
  }),
  Object.freeze({
    id: "alpine_dusk",
    name: "Alpine Dusk",
    summary: "Atmospheric 8-color mountain sunset ramp shifting from twilight indigo and plum valleys to peach-gold peaks.",
    tags: ["landscape", "scenery", "mountain", "sunset", "dusk", "lake", "alpine", "风景", "风景画", "山脉", "日落", "晚霞", "湖泊"],
    colors: freezeColors([
      "#161530",
      "#2C2654",
      "#4E3873",
      "#7E497A",
      "#B95F72",
      "#E58868",
      "#FBC47F",
      "#FFF1C6",
    ]),
  }),
  Object.freeze({
    id: "misty_peaks",
    name: "Misty Peaks",
    summary: "Serene 8-color moonlit landscape palette spanning midnight pine ink, coastal slate, seafoam fog, and silver moonlight.",
    tags: ["landscape", "scenery", "night", "moon", "mist", "coast", "mountain", "风景", "风景画", "月夜", "迷雾", "海岸", "山峰"],
    colors: freezeColors([
      "#0A1522",
      "#152B3E",
      "#24485E",
      "#3A6E7F",
      "#5C9AA1",
      "#8CC4BC",
      "#C4E8D8",
      "#F2FFF8",
    ]),
  }),
  Object.freeze({
    id: "golden_horizon",
    name: "Golden Horizon",
    summary: "Warm 8-color backlit sky and sunlit cloud ramp from deep bronze shadow through honey amber to white-hot sun.",
    tags: ["landscape", "scenery", "sun", "warm", "gold", "clouds", "horizon", "风景", "风景画", "太阳", "金色", "暖光", "地平线"],
    colors: freezeColors([
      "#26180F",
      "#56351E",
      "#8F592E",
      "#C68443",
      "#E7AC5B",
      "#FAD37E",
      "#FFF0B8",
      "#FFFDF2",
    ]),
  }),
  Object.freeze({
    id: "pastel_sunset_lake",
    name: "Pastel Sunset Lake",
    summary: "Painterly 8-color pastel dusk ramp pairing plum-lavender lakeside mountains with rose-pink skies and warm cream sunset glow.",
    tags: ["landscape", "scenery", "pastel", "sunset", "pink", "lake", "dusk", "painterly", "风景", "风景画", "粉紫", "晚霞", "日落", "湖泊", "手绘"],
    colors: freezeColors([
      "#262040",
      "#493C6E",
      "#715F96",
      "#9D78A8",
      "#D48E9E",
      "#F5B1A6",
      "#FAD4B4",
      "#FFF6D6",
    ]),
  }),
  Object.freeze({
    id: "granite_canyon_gold",
    name: "Granite Canyon Gold",
    summary: "Painterly 8-color daylight Yosemite-style palette contrasting slate-blue granite shadows with golden-lit cliff faces and autumn pines.",
    tags: ["landscape", "scenery", "granite", "canyon", "mesa", "mountain", "gold", "autumn", "painterly", "风景", "风景画", "峡谷", "花岗岩", "金秋", "山脉"],
    colors: freezeColors([
      "#1C2538",
      "#31425E",
      "#4E6382",
      "#73859C",
      "#9E825E",
      "#C99D5B",
      "#EBC574",
      "#FCE9B8",
    ]),
  }),
  Object.freeze({
    id: "starry_fjord_night",
    name: "Starry Fjord Night",
    summary: "Crisp 8-color starry alpine fjord night ramp spanning deep pine indigo, striped cobalt sky, snow-lit blue peaks, and silver moonlight.",
    tags: ["landscape", "scenery", "night", "fjord", "moon", "stars", "snow", "blue", "painterly", "风景", "风景画", "星夜", "峡湾", "弯月", "雪山", "月夜"],
    colors: freezeColors([
      "#0A1529",
      "#12274A",
      "#1E4278",
      "#2F639E",
      "#4D86BA",
      "#79AED4",
      "#B5D9EE",
      "#EFF9FF",
    ]),
  }),
  Object.freeze({
    id: "storm_lighthouse_dusk",
    name: "Storm Lighthouse Dusk",
    summary: "Dramatic 8-color coastal dusk palette contrasting towering slate-blue storm clouds with blazing golden-cream horizon undersides.",
    tags: ["landscape", "scenery", "storm", "clouds", "coast", "sunset", "gold", "slate", "painterly", "风景", "风景画", "风暴云", "海边", "夕阳", "金边", "冷暖对比"],
    colors: freezeColors([
      "#182233",
      "#2B3B52",
      "#445A73",
      "#687C91",
      "#A38B68",
      "#D9AD6A",
      "#F7D78C",
      "#FFF6D1",
    ]),
  }),
]);

export function listBuiltinPalettes(): readonly BuiltinPaletteEntry[] {
  return BUILTIN_PALETTES;
}

export function findBuiltinPalette(id: string): BuiltinPaletteEntry | undefined {
  return BUILTIN_PALETTES.find((p) => p.id === id);
}

export function getBuiltinPalette(id: string): BuiltinPaletteEntry {
  const entry = findBuiltinPalette(id);
  if (!entry) {
    const valid = BUILTIN_PALETTES.map((p) => p.id).join(", ");
    throw new Error(`Unknown built-in palette "${id}". Available palettes: ${valid}`);
  }
  return entry;
}

export function searchBuiltinPalettes(options?: {
  readonly query?: string;
  readonly minColors?: number;
  readonly maxColors?: number;
}): readonly BuiltinPaletteEntry[] {
  const q = options?.query?.trim().toLowerCase() ?? "";
  const minColors = options?.minColors;
  const maxColors = options?.maxColors;
  return BUILTIN_PALETTES.filter((entry) => {
    if (minColors !== undefined && entry.colors.length < minColors) {
      return false;
    }
    if (maxColors !== undefined && entry.colors.length > maxColors) {
      return false;
    }
    if (!q) return true;
    const haystack = [entry.id, entry.name, entry.summary, ...entry.tags]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

function validateTargetMaxColors(maxColors: number | undefined): number {
  const { min, max } = RECIPE_LIMITS.palette;
  if (maxColors === undefined) return max;
  if (
    typeof maxColors !== "number" ||
    !Number.isFinite(maxColors) ||
    !Number.isInteger(maxColors) ||
    maxColors < min ||
    maxColors > max
  ) {
    throw new PaletteImportError(
      `maxColors (${JSON.stringify(maxColors)}) must be an integer between ${min} and ${max}`,
    );
  }
  return maxColors;
}

function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function byteToHex(value: number): string {
  return value.toString(16).padStart(2, "0").toUpperCase();
}

function packedToHex(packed: number): string {
  return `#${byteToHex((packed >> 16) & 0xff)}${byteToHex((packed >> 8) & 0xff)}${byteToHex(packed & 0xff)}`;
}

const HEX_LINE_RE = /^#?([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/;
const GPL_COLOR_RE = /^(\d+)\s+(\d+)\s+(\d+)(?:\s+.*)?$/;
const PAL_COLOR_RE = /^(\d+)\s+(\d+)\s+(\d+)(?:\s+\d+)?$/;

function finalizeTextColors(
  colors: string[],
  label: string,
  maxColors: number,
): readonly string[] {
  const { min } = RECIPE_LIMITS.palette;
  if (colors.length < min) {
    throw new PaletteImportError(
      `Palette "${label}" must contain at least ${min} colors (got ${colors.length})`,
    );
  }
  if (colors.length > maxColors) {
    throw new PaletteImportError(
      `Palette "${label}" contains ${colors.length} colors, exceeding requested maxColors (${maxColors})`,
    );
  }
  return Object.freeze(colors);
}

export function parseHexPaletteText(
  rawText: string,
  label: string,
  maxColors?: number,
): { readonly colors: readonly string[] } {
  const limit = validateTargetMaxColors(maxColors);
  const lines = stripBom(rawText).split(/\r?\n/);
  const colors: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("//")) {
      continue;
    }
    const match = HEX_LINE_RE.exec(trimmed);
    if (!match) {
      throw new PaletteImportError(
        `Invalid .hex color at ${label}:${lineNo}: ${JSON.stringify(trimmed)} (expected #RRGGBB or RRGGBB; comments use ";" or "//")`,
      );
    }
    colors.push(`#${match[1]!.toUpperCase()}`);
  }

  return { colors: finalizeTextColors(colors, label, limit) };
}

export function parseGplPaletteText(
  rawText: string,
  label: string,
  maxColors?: number,
): { readonly name?: string; readonly colors: readonly string[] } {
  const limit = validateTargetMaxColors(maxColors);
  const lines = stripBom(rawText).split(/\r?\n/);
  const colors: string[] = [];
  let sawHeader = false;
  let name: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;

    if (!sawHeader) {
      if (trimmed !== "GIMP Palette") {
        throw new PaletteImportError(
          `Invalid .gpl header at ${label}:${lineNo}: expected "GIMP Palette", got ${JSON.stringify(trimmed)}`,
        );
      }
      sawHeader = true;
      continue;
    }

    if (trimmed.startsWith("#")) {
      continue;
    }

    if (colors.length === 0 && /^Name:\s*/i.test(trimmed)) {
      const val = trimmed.replace(/^Name:\s*/i, "").trim();
      if (val) name = val;
      continue;
    }

    if (colors.length === 0 && /^Columns:\s*/i.test(trimmed)) {
      const colStr = trimmed.replace(/^Columns:\s*/i, "").trim();
      if (!/^\d+$/.test(colStr)) {
        throw new PaletteImportError(
          `Invalid .gpl Columns metadata at ${label}:${lineNo}: ${JSON.stringify(trimmed)}`,
        );
      }
      continue;
    }

    const match = GPL_COLOR_RE.exec(trimmed);
    if (!match) {
      throw new PaletteImportError(
        `Invalid .gpl color entry at ${label}:${lineNo}: ${JSON.stringify(trimmed)} (expected "R G B [name]")`,
      );
    }

    const r = Number.parseInt(match[1]!, 10);
    const g = Number.parseInt(match[2]!, 10);
    const b = Number.parseInt(match[3]!, 10);
    if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) {
      throw new PaletteImportError(
        `Out-of-range .gpl RGB channel at ${label}:${lineNo}: (${r}, ${g}, ${b}) must be in 0..255`,
      );
    }
    colors.push(`#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`);
  }

  if (!sawHeader) {
    throw new PaletteImportError(
      `Invalid .gpl file "${label}": missing "GIMP Palette" header`,
    );
  }

  return {
    ...(name !== undefined ? { name } : {}),
    colors: finalizeTextColors(colors, label, limit),
  };
}

export function parseJascPalPaletteText(
  rawText: string,
  label: string,
  maxColors?: number,
): { readonly colors: readonly string[] } {
  const limit = validateTargetMaxColors(maxColors);
  const lines = stripBom(rawText).split(/\r?\n/);
  const colors: string[] = [];
  let headerStage = 0; // 0 = JASC-PAL, 1 = 0100, 2 = declared count, 3 = RGB rows

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;

    if (headerStage === 0) {
      if (trimmed !== "JASC-PAL") {
        throw new PaletteImportError(
          `Invalid .pal header at ${label}:${lineNo}: expected "JASC-PAL", got ${JSON.stringify(trimmed)}`,
        );
      }
      headerStage = 1;
      continue;
    }
    if (headerStage === 1) {
      if (!/^\d{4}$/.test(trimmed)) {
        throw new PaletteImportError(
          `Invalid .pal version at ${label}:${lineNo}: expected "0100", got ${JSON.stringify(trimmed)}`,
        );
      }
      headerStage = 2;
      continue;
    }
    if (headerStage === 2) {
      if (!/^\d+$/.test(trimmed)) {
        throw new PaletteImportError(
          `Invalid .pal color count header at ${label}:${lineNo}: ${JSON.stringify(trimmed)}`,
        );
      }
      headerStage = 3;
      continue;
    }

    const match = PAL_COLOR_RE.exec(trimmed);
    if (!match) {
      throw new PaletteImportError(
        `Invalid .pal color entry at ${label}:${lineNo}: ${JSON.stringify(trimmed)} (expected "R G B")`,
      );
    }
    const r = Number.parseInt(match[1]!, 10);
    const g = Number.parseInt(match[2]!, 10);
    const b = Number.parseInt(match[3]!, 10);
    if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) {
      throw new PaletteImportError(
        `Out-of-range .pal RGB channel at ${label}:${lineNo}: (${r}, ${g}, ${b}) must be in 0..255`,
      );
    }
    colors.push(`#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`);
  }

  if (headerStage < 3) {
    throw new PaletteImportError(
      `Invalid .pal file "${label}": incomplete JASC-PAL header`,
    );
  }

  return { colors: finalizeTextColors(colors, label, limit) };
}

export function parseJsonPaletteText(
  rawText: string,
  label: string,
  maxColors?: number,
): { readonly name?: string; readonly colors: readonly string[] } {
  const limit = validateTargetMaxColors(maxColors);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(rawText));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PaletteImportError(`Invalid JSON palette "${label}": ${detail}`);
  }

  let rawColors: unknown;
  let name: string | undefined;
  if (Array.isArray(parsed)) {
    rawColors = parsed;
  } else if (typeof parsed === "object" && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    rawColors = obj.colors ?? obj.palette;
    if (typeof obj.name === "string" && obj.name.trim() !== "") {
      name = obj.name.trim();
    }
  }

  if (!Array.isArray(rawColors)) {
    throw new PaletteImportError(
      `Invalid JSON palette "${label}": expected a hex color array or an object with a "colors" array (LoSpec / PixelFX format)`,
    );
  }

  const colors: string[] = [];
  for (let i = 0; i < rawColors.length; i++) {
    const entry = rawColors[i];
    if (typeof entry !== "string") {
      throw new PaletteImportError(
        `Invalid color at ${label}[${i}]: expected hex color string, got ${JSON.stringify(entry)}`,
      );
    }
    const match = HEX_LINE_RE.exec(entry.trim());
    if (!match) {
      throw new PaletteImportError(
        `Invalid hex color at ${label}[${i}]: ${JSON.stringify(entry)} (expected #RRGGBB or RRGGBB)`,
      );
    }
    colors.push(`#${match[1]!.toUpperCase()}`);
  }

  return {
    ...(name !== undefined ? { name } : {}),
    colors: finalizeTextColors(colors, label, limit),
  };
}

export function importPaletteFile(
  filePath: string,
  baseDir: string,
  options?: {
    readonly format?: PaletteFileFormat;
    readonly maxColors?: number;
    readonly workRoot?: string;
  },
): ImportedPaletteResult {
  const limit = validateTargetMaxColors(options?.maxColors);
  let resolvedPath: string;
  try {
    resolvedPath = resolveSafeReadPath(filePath, baseDir, options?.workRoot);
  } catch (err) {
    const detail = err instanceof PathBoundaryError ? err.message : String(err);
    throw new PaletteImportError(`Failed to resolve palette file "${filePath}": ${detail}`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PaletteImportError(`Failed to read palette file "${filePath}": ${detail}`);
  }
  if (!stat.isFile()) {
    throw new PaletteImportError(`Palette path "${filePath}" is not a regular file`);
  }
  if (stat.size > PALETTE_TEXT_MAX_BYTES) {
    throw new PaletteImportError(
      `Palette file "${filePath}" (${stat.size} bytes) exceeds max size limit (${PALETTE_TEXT_MAX_BYTES} bytes)`,
    );
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const format =
    options?.format ??
    (ext === ".hex"
      ? "hex"
      : ext === ".gpl"
        ? "gpl"
        : ext === ".pal"
          ? "pal"
          : ext === ".json"
            ? "json"
            : undefined);
  if (format !== "hex" && format !== "gpl" && format !== "pal" && format !== "json") {
    throw new PaletteImportError(
      `Cannot determine palette format for "${filePath}" (expected .hex, .gpl, .pal, or .json extension, or pass explicit format)`,
    );
  }

  const text = fs.readFileSync(resolvedPath, "utf8");
  const parsed: { readonly name?: string; readonly colors: readonly string[] } =
    format === "hex"
      ? parseHexPaletteText(text, filePath, limit)
      : format === "gpl"
        ? parseGplPaletteText(text, filePath, limit)
        : format === "pal"
          ? parseJascPalPaletteText(text, filePath, limit)
          : parseJsonPaletteText(text, filePath, limit);

  return Object.freeze({
    source: filePath.replace(/\\/g, "/"),
    format,
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    colorCount: parsed.colors.length,
    colors: parsed.colors,
  });
}

interface ColorEntry {
  readonly packed: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly count: number;
}

interface ColorBox {
  entries: ColorEntry[];
  totalCount: number;
  minR: number;
  maxR: number;
  minG: number;
  maxG: number;
  minB: number;
  maxB: number;
  dominantChannel: 0 | 1 | 2;
  maxRange: number;
}

function makeColorBox(entries: ColorEntry[]): ColorBox {
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  let totalCount = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    totalCount += e.count;
    if (e.r < minR) minR = e.r;
    if (e.r > maxR) maxR = e.r;
    if (e.g < minG) minG = e.g;
    if (e.g > maxG) maxG = e.g;
    if (e.b < minB) minB = e.b;
    if (e.b > maxB) maxB = e.b;
  }

  const rangeR = maxR - minR;
  const rangeG = maxG - minG;
  const rangeB = maxB - minB;
  let dominantChannel: 0 | 1 | 2 = 0;
  let maxRange = rangeR;
  if (rangeG > maxRange) {
    dominantChannel = 1;
    maxRange = rangeG;
  }
  if (rangeB > maxRange) {
    dominantChannel = 2;
    maxRange = rangeB;
  }

  return {
    entries,
    totalCount,
    minR,
    maxR,
    minG,
    maxG,
    minB,
    maxB,
    dominantChannel,
    maxRange,
  };
}

function pickRepresentativeEntry(box: ColorBox): ColorEntry {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (const e of box.entries) {
    sumR += e.r * e.count;
    sumG += e.g * e.count;
    sumB += e.b * e.count;
  }
  const cr = sumR / box.totalCount;
  const cg = sumG / box.totalCount;
  const cb = sumB / box.totalCount;

  // Deterministic tie-break: closest actual color to weighted centroid,
  // then highest frequency count, then smallest packed RGB.
  let best = box.entries[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const e of box.entries) {
    const dr = e.r - cr;
    const dg = e.g - cg;
    const db = e.b - cb;
    const dist = dr * dr + dg * dg + db * db;
    if (
      dist < bestDist - 1e-9 ||
      (Math.abs(dist - bestDist) <= 1e-9 &&
        (e.count > best.count || (e.count === best.count && e.packed < best.packed)))
    ) {
      best = e;
      bestDist = dist;
    }
  }
  return best;
}

function sortByLuminanceThenPacked(packedList: number[]): number[] {
  return packedList.sort((a, b) => {
    const ar = (a >> 16) & 0xff;
    const ag = (a >> 8) & 0xff;
    const ab = a & 0xff;
    const br = (b >> 16) & 0xff;
    const bg = (b >> 8) & 0xff;
    const bb = b & 0xff;
    const la = 0.299 * ar + 0.587 * ag + 0.114 * ab;
    const lb = 0.299 * br + 0.587 * bg + 0.114 * bb;
    return la - lb || a - b;
  });
}

export function extractPaletteFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  maxColors?: number,
): Omit<ExtractedPaletteResult, "source"> {
  const limit = validateTargetMaxColors(maxColors);
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new RangeError(
      `Invalid RGBA buffer length for ${width}x${height}: expected ${expected}, got ${rgba.length}`,
    );
  }

  const counts = new Map<number, number>();
  let ignoredTransparentPixels = 0;
  for (let o = 0; o < rgba.length; o += 4) {
    if (rgba[o + 3]! === 0) {
      ignoredTransparentPixels++;
      continue;
    }
    const packed = (rgba[o]! << 16) | (rgba[o + 1]! << 8) | rgba[o + 2]!;
    counts.set(packed, (counts.get(packed) ?? 0) + 1);
  }

  const sourceColorCount = counts.size;
  if (sourceColorCount < RECIPE_LIMITS.palette.min) {
    throw new PaletteImportError(
      `PNG contains fewer than ${RECIPE_LIMITS.palette.min} distinct visible colors (found ${sourceColorCount}; ignored ${ignoredTransparentPixels} fully transparent pixels)`,
    );
  }

  if (sourceColorCount <= limit) {
    const sorted = sortByLuminanceThenPacked(Array.from(counts.keys()));
    return Object.freeze({
      width,
      height,
      sourceColorCount,
      colorCount: sorted.length,
      truncated: false,
      ignoredTransparentPixels,
      colors: Object.freeze(sorted.map(packedToHex)),
    });
  }

  // Deterministic bounded median-cut returning actual representative colors from the image.
  const allEntries: ColorEntry[] = Array.from(counts.entries())
    .map(([packed, count]) => ({
      packed,
      r: (packed >> 16) & 0xff,
      g: (packed >> 8) & 0xff,
      b: packed & 0xff,
      count,
    }))
    .sort((a, b) => a.packed - b.packed);

  const boxes: ColorBox[] = [makeColorBox(allEntries)];
  while (boxes.length < limit) {
    let splitBoxIdx = -1;
    let bestScore = -1;
    let bestCount = -1;
    let bestMinPacked = Number.POSITIVE_INFINITY;

    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]!;
      if (box.entries.length < 2 || box.maxRange <= 0) continue;
      const score = box.maxRange;
      const minPacked = box.entries[0]!.packed;
      if (
        score > bestScore ||
        (score === bestScore &&
          (box.totalCount > bestCount ||
            (box.totalCount === bestCount && minPacked < bestMinPacked)))
      ) {
        splitBoxIdx = i;
        bestScore = score;
        bestCount = box.totalCount;
        bestMinPacked = minPacked;
      }
    }

    if (splitBoxIdx < 0) break;

    const target = boxes[splitBoxIdx]!;
    const ch = target.dominantChannel;
    target.entries.sort((a, b) => {
      const av = ch === 0 ? a.r : ch === 1 ? a.g : a.b;
      const bv = ch === 0 ? b.r : ch === 1 ? b.g : b.b;
      return av - bv || a.packed - b.packed;
    });

    const halfCount = target.totalCount / 2;
    let running = 0;
    let splitAt = 1;
    for (let i = 0; i < target.entries.length - 1; i++) {
      running += target.entries[i]!.count;
      splitAt = i + 1;
      if (running >= halfCount) break;
    }

    const left = makeColorBox(target.entries.slice(0, splitAt));
    const right = makeColorBox(target.entries.slice(splitAt));
    boxes.splice(splitBoxIdx, 1, left, right);
  }

  const chosenSet = new Set<number>();
  for (const box of boxes) {
    chosenSet.add(pickRepresentativeEntry(box).packed);
  }

  if (chosenSet.size < limit) {
    const byFreq = [...allEntries].sort(
      (a, b) => b.count - a.count || a.packed - b.packed,
    );
    for (const entry of byFreq) {
      if (chosenSet.size >= limit) break;
      chosenSet.add(entry.packed);
    }
  }

  const sorted = sortByLuminanceThenPacked(Array.from(chosenSet));
  return Object.freeze({
    width,
    height,
    sourceColorCount,
    colorCount: sorted.length,
    truncated: true,
    ignoredTransparentPixels,
    colors: Object.freeze(sorted.map(packedToHex)),
  });
}

export function extractPaletteFromPngFile(
  filePath: string,
  baseDir: string,
  options?: {
    readonly maxColors?: number;
    readonly workRoot?: string;
  },
): ExtractedPaletteResult {
  const limit = validateTargetMaxColors(options?.maxColors);
  const decoded = decodePngFile(
    filePath,
    baseDir,
    "palette extract path",
    options?.workRoot,
  );
  const extracted = extractPaletteFromRgba(
    decoded.asset.data,
    decoded.asset.width,
    decoded.asset.height,
    limit,
  );
  return Object.freeze({
    source: filePath.replace(/\\/g, "/"),
    ...extracted,
  });
}
