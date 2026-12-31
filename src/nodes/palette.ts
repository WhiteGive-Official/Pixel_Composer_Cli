import { createEmptyImage, getContextDims } from "./types.ts";
import type { NodeSpec, PaletteRgb, Rgb } from "./types.ts";

export type PaletteDistanceMetric = "rgb" | "redmean";

function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
}

function posMod(value: number, mod: number): number {
  return ((value % mod) + mod) % mod;
}

export function findNearestPaletteIndex(
  r: number,
  g: number,
  b: number,
  palette: PaletteRgb,
  metric: PaletteDistanceMetric = "rgb",
): number {
  if (palette.length < 2 || palette.length > 256) {
    throw new RangeError(
      `Palette must contain between 2 and 256 colors (got ${palette.length})`,
    );
  }
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < palette.length; i++) {
    const c = palette[i]!;
    const dr = r - c[0];
    const dg = g - c[1];
    const db = b - c[2];
    let dist: number;
    if (metric === "redmean") {
      const rm = (r + c[0]) * 0.5;
      dist =
        (2 + rm / 256) * dr * dr +
        4 * dg * dg +
        (2 + (255 - rm) / 256) * db * db;
    } else {
      dist = dr * dr + dg * dg + db * db;
    }
    // Strict '<' ensures equidistant ties deterministically pick the smallest palette index.
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
      if (dist === 0) break;
    }
  }
  return bestIdx;
}

export const paletteMapNode: NodeSpec = {
  type: "paletteMap",
  summary:
    "Match each pixel's actual RGB color to the nearest color in the node or recipe palette while preserving alpha (equidistant ties pick the smallest index).",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "metric",
      type: "enum",
      default: "rgb",
      values: ["rgb", "redmean"],
      unit: "none",
      animatable: false,
      description:
        "Color distance metric: rgb (squared Euclidean RGB) or redmean (perceptually weighted RGB).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const pal = ctx.palette;
    if (pal.length < 2 || pal.length > 256) {
      throw new RangeError(
        `Palette must contain between 2 and 256 colors (got ${pal.length})`,
      );
    }
    const metric = params.metric === "redmean" ? "redmean" : "rgb";
    const out = createEmptyImage(width, height);
    const cache = new Map<number, Rgb>();

    for (let o = 0; o < out.length; o += 4) {
      const a = src[o + 3]!;
      if (a === 0) continue;

      const r = src[o]!;
      const g = src[o + 1]!;
      const b = src[o + 2]!;
      const packed = packRgb(r, g, b);
      let mapped = cache.get(packed);
      if (mapped === undefined) {
        const idx = findNearestPaletteIndex(r, g, b, pal, metric);
        mapped = pal[idx]!;
        cache.set(packed, mapped);
      }

      out[o] = mapped[0];
      out[o + 1] = mapped[1];
      out[o + 2] = mapped[2];
      out[o + 3] = a;
    }

    return out;
  },
};

export const paletteCycleNode: NodeSpec = {
  type: "paletteCycle",
  summary:
    "Cyclically rotate matched palette color indices across frames with forward/reverse direction, integer cycles, initial offset, and optional local segment (first index wins on duplicate colors).",
  inputs: [
    {
      name: "image",
      description:
        "Source RGBA8 image (pair with paletteMap first when cycling arbitrary colorful inputs).",
    },
  ],
  params: [
    {
      name: "direction",
      type: "enum",
      default: "forward",
      values: ["forward", "reverse"],
      unit: "none",
      animatable: false,
      description: "Index rotation direction: forward (+index) or reverse (-index).",
    },
    {
      name: "cycles",
      type: "integer",
      default: 1,
      min: 1,
      max: 16,
      unit: "cycles",
      animatable: false,
      description: "Integer number of full segment cycles completed across frameCount.",
    },
    {
      name: "offset",
      type: "integer",
      default: 0,
      min: -256,
      max: 256,
      unit: "steps",
      animatable: false,
      description: "Initial index offset applied with Euclidean modulo inside the active segment.",
    },
    {
      name: "rangeStart",
      type: "integer",
      default: 0,
      min: 0,
      max: 255,
      unit: "index",
      animatable: false,
      description: "Inclusive start palette index of the cycling segment.",
    },
    {
      name: "rangeEnd",
      type: "integer",
      default: -1,
      min: -1,
      max: 255,
      unit: "index",
      animatable: false,
      description: "Inclusive end palette index of the cycling segment (-1 uses the last palette index).",
    },
    {
      name: "exactMatch",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description:
        "When true, pixels whose RGB is not in the palette stay unchanged; when false, nearest RGB color is snapped before cycling.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const pal = ctx.palette;
    if (pal.length < 2 || pal.length > 256) {
      throw new RangeError(
        `Palette must contain between 2 and 256 colors (got ${pal.length})`,
      );
    }

    const rangeStart = params.rangeStart as number;
    const rawEnd = params.rangeEnd as number;
    const effEnd = rawEnd === -1 ? pal.length - 1 : rawEnd;

    if (
      !Number.isInteger(rangeStart) ||
      !Number.isInteger(rawEnd) ||
      rangeStart < 0 ||
      rangeStart >= pal.length ||
      effEnd < 0 ||
      effEnd >= pal.length ||
      rangeStart > effEnd
    ) {
      throw new RangeError(
        `Invalid paletteCycle segment [${rangeStart}, ${rawEnd}] on node "${ctx.nodeId}" for palette length ${pal.length} (expected 0 <= rangeStart <= rangeEnd < ${pal.length}, or rangeEnd = -1)`,
      );
    }

    const direction = params.direction === "reverse" ? "reverse" : "forward";
    const cycles = params.cycles as number;
    const offset = params.offset as number;
    const exactMatch = params.exactMatch as boolean;

    // Duplicate color rule: first occurrence (smallest palette index) wins deterministically.
    const indexByRgb = new Map<number, number>();
    for (let i = 0; i < pal.length; i++) {
      const c = pal[i]!;
      const packed = packRgb(c[0], c[1], c[2]);
      if (!indexByRgb.has(packed)) {
        indexByRgb.set(packed, i);
      }
    }

    const segLen = effEnd - rangeStart + 1;
    const frameCount = Math.max(1, ctx.frameCount);
    const phase = Math.floor((ctx.frameIndex * cycles * segLen) / frameCount);
    const signedShift = direction === "reverse" ? -phase : phase;
    const totalShift = offset + signedShift;

    const out = createEmptyImage(width, height);
    const nearestCache = new Map<number, number>();

    for (let o = 0; o < out.length; o += 4) {
      const a = src[o + 3]!;
      if (a === 0) continue;

      const r = src[o]!;
      const g = src[o + 1]!;
      const b = src[o + 2]!;
      const packed = packRgb(r, g, b);

      let idx = indexByRgb.get(packed);
      if (idx === undefined) {
        if (exactMatch) {
          out[o] = r;
          out[o + 1] = g;
          out[o + 2] = b;
          out[o + 3] = a;
          continue;
        }
        idx = nearestCache.get(packed);
        if (idx === undefined) {
          idx = findNearestPaletteIndex(r, g, b, pal, "rgb");
          nearestCache.set(packed, idx);
        }
      }

      if (idx < rangeStart || idx > effEnd) {
        const kept = pal[idx]!;
        out[o] = kept[0];
        out[o + 1] = kept[1];
        out[o + 2] = kept[2];
        out[o + 3] = a;
        continue;
      }

      const targetIdx = rangeStart + posMod(idx - rangeStart + totalShift, segLen);
      const mapped = pal[targetIdx]!;
      out[o] = mapped[0];
      out[o + 1] = mapped[1];
      out[o + 2] = mapped[2];
      out[o + 3] = a;
    }

    return out;
  },
};
