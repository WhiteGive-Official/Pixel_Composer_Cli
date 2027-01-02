import {
  BAYER_4X4,
  byteToUnit,
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec, PaletteRgb } from "./types.ts";

export const DITHER_PATTERNS = [
  "bayer2",
  "bayer4",
  "bayer8",
  "checker",
  "dots",
  "screentone",
  "hatch45",
  "hatch135",
  "crosshatch",
  "stripes",
  "noise",
  "atkinson",
  "floydSteinberg",
] as const;

export type DitherPattern = (typeof DITHER_PATTERNS)[number];

const BAYER_2X2 = [0, 2, 3, 1] as const;

const BAYER_8X8 = [
  0, 32, 8, 40, 2, 34, 10, 42,
  48, 16, 56, 24, 50, 18, 58, 26,
  12, 44, 4, 36, 14, 46, 6, 38,
  60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41,
  51, 19, 59, 27, 49, 17, 57, 25,
  15, 47, 7, 39, 13, 45, 5, 37,
  63, 31, 55, 23, 61, 29, 53, 21,
] as const;

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

/**
 * Evaluate whether a transition fraction `t` in [0, 1] selects the higher tone (`true`)
 * or lower tone (`false`) at pixel `(x, y)` using ordered Bayer or graphic pixel-art screentone patterns.
 */
export function ditherSelectHigh(
  t: number,
  pattern: DitherPattern,
  x: number,
  y: number,
  scale: number,
  invert: boolean,
  seed: number,
): boolean {
  const u = clamp01(t);
  if (u <= 0) return false;
  if (u >= 1) return true;

  const px = scale > 1 ? Math.floor(x / scale) : x;
  const py = scale > 1 ? Math.floor(y / scale) : y;

  if (pattern === "bayer2") {
    const raw = (BAYER_2X2[((py & 1) << 1) | (px & 1)]! + 0.5) / 4;
    return u > (invert ? 1 - raw : raw);
  }
  if (pattern === "bayer4" || pattern === "atkinson" || pattern === "floydSteinberg") {
    const raw = (BAYER_4X4[((py & 3) << 2) | (px & 3)]! + 0.5) / 16;
    return u > (invert ? 1 - raw : raw);
  }
  if (pattern === "bayer8") {
    const raw = (BAYER_8X8[((py & 7) << 3) | (px & 7)]! + 0.5) / 64;
    return u > (invert ? 1 - raw : raw);
  }
  if (pattern === "noise") {
    const raw = hash2D(px, py, seed);
    return u > (invert ? 1 - raw : raw);
  }

  // Graphic pixel-art screentone patterns keep flat solids crisp and step cleanly across transition zones.
  const sx = invert ? px + 1 : px;
  const sy = py;

  if (pattern === "checker") {
    if (u < 0.25) return false;
    if (u >= 0.75) return true;
    return ((sx + sy) & 1) === 0;
  }

  if (pattern === "dots") {
    if (u < 0.2) return false;
    if (u >= 0.8) return true;
    if (u < 0.5) {
      return (sx & 1) === 0 && (sy & 1) === 0;
    }
    return !((sx & 1) === 1 && (sy & 1) === 1);
  }

  if (pattern === "screentone") {
    if (u < 0.14) return false;
    if (u < 0.36) return (sx & 1) === 0 && (sy & 1) === 0;
    if (u < 0.64) return ((sx + sy) & 1) === 0;
    if (u < 0.86) return !((sx & 1) === 1 && (sy & 1) === 1);
    return true;
  }

  if (pattern === "hatch45") {
    const d = (sx + sy) & 3;
    if (u < 0.18) return false;
    if (u < 0.42) return d === 0;
    if (u < 0.64) return (d & 1) === 0;
    if (u < 0.84) return d !== 3;
    return true;
  }

  if (pattern === "hatch135") {
    const d = (sx - sy) & 3;
    if (u < 0.18) return false;
    if (u < 0.42) return d === 0;
    if (u < 0.64) return (d & 1) === 0;
    if (u < 0.84) return d !== 3;
    return true;
  }

  if (pattern === "stripes") {
    const row = (invert ? py + 1 : py) & 3;
    if (u < 0.18) return false;
    if (u < 0.42) return row === 0;
    if (u < 0.64) return (row & 1) === 0;
    if (u < 0.84) return row !== 3;
    return true;
  }

  // crosshatch
  const d45 = (sx + sy) & 3;
  const d135 = (sx - sy) & 3;
  if (u < 0.16) return false;
  if (u < 0.36) return d45 === 0;
  if (u < 0.56) return d45 === 0 || d135 === 0;
  if (u < 0.78) return (d45 & 1) === 0 || d135 === 0;
  return true;
}

function redmeanDistance(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const rm = (r1 + r2) * 0.5;
  return Math.sqrt(
    (2 + rm / 256) * dr * dr +
      4 * dg * dg +
      (2 + (255 - rm) / 256) * db * db,
  );
}

function findTwoClosestPaletteEntries(
  r: number,
  g: number,
  b: number,
  palette: PaletteRgb,
): readonly [number, number, number] {
  let best1Idx = 0;
  let best1Dist = Number.POSITIVE_INFINITY;
  let best2Idx = 0;
  let best2Dist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < palette.length; i++) {
    const c = palette[i]!;
    const d = redmeanDistance(r, g, b, c[0], c[1], c[2]);
    if (d < best1Dist) {
      best2Dist = best1Dist;
      best2Idx = best1Idx;
      best1Dist = d;
      best1Idx = i;
    } else if (d < best2Dist) {
      const c1 = palette[best1Idx]!;
      // Skip exact duplicate RGB of best1 so dithering blends between two distinct colors when possible.
      if (c[0] === c1[0] && c[1] === c1[1] && c[2] === c1[2]) continue;
      best2Dist = d;
      best2Idx = i;
    }
  }

  if (best1Dist <= 1e-4 || !Number.isFinite(best2Dist) || best1Idx === best2Idx) {
    return [best1Idx, best1Idx, 0];
  }

  const denom = best1Dist + best2Dist;
  if (denom <= 1e-6) {
    return [best1Idx, best1Idx, 0];
  }

  // Canonicalize pair order (loIdx < hiIdx) so ratio sweeps smoothly across midpoints without seam flips.
  if (best1Idx < best2Idx) {
    return [best1Idx, best2Idx, best1Dist / denom];
  }
  return [best2Idx, best1Idx, best2Dist / denom];
}

function findNearestPaletteColor(
  r: number,
  g: number,
  b: number,
  palette: PaletteRgb,
): readonly [number, number, number] {
  let best = palette[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < palette.length; i++) {
    const c = palette[i]!;
    const d = redmeanDistance(r, g, b, c[0], c[1], c[2]);
    if (d < bestDist) {
      bestDist = d;
      best = c;
      if (d === 0) break;
    }
  }
  return best;
}

function runErrorDiffusionDither(
  src: Uint8Array,
  width: number,
  height: number,
  pattern: "atkinson" | "floydSteinberg",
  colorMode: string,
  steps: number,
  gamma: number,
  alphaThreshold: number,
  palette: PaletteRgb,
): Uint8Array {
  const out = createEmptyImage(width, height);
  const pixelCount = width * height;
  const errR = new Float32Array(pixelCount);
  const errG = new Float32Array(pixelCount);
  const errB = new Float32Array(pixelCount);
  const errA = new Float32Array(pixelCount);
  const last = palette.length - 1;

  const addErr = (
    nx: number,
    ny: number,
    er: number,
    eg: number,
    eb: number,
    ea: number,
    weight: number,
  ): void => {
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) return;
    const idx = ny * width + nx;
    errR[idx] = errR[idx]! + er * weight;
    errG[idx] = errG[idx]! + eg * weight;
    errB[idx] = errB[idx]! + eb * weight;
    errA[idx] = errA[idx]! + ea * weight;
  };

  // Serpentine scan order eliminates directional diagonal worm artifacts
  for (let y = 0; y < height; y++) {
    const leftToRight = (y & 1) === 0;
    const dir = leftToRight ? 1 : -1;
    const startX = leftToRight ? 0 : width - 1;

    for (let step = 0; step < width; step++) {
      const x = startX + step * dir;
      const idx = y * width + x;
      const o = idx * 4;
      const aByte = src[o + 3]!;
      if (aByte === 0) continue;

      if (colorMode === "alpha") {
        const aBase = Math.pow(byteToUnit(aByte), gamma) * 255;
        const aCur = Math.max(0, Math.min(255, aBase + errA[idx]!));
        const qA = aCur >= 127.5 ? 255 : 0;
        const ea = aCur - qA;
        if (qA > 0) {
          out[o] = src[o]!;
          out[o + 1] = src[o + 1]!;
          out[o + 2] = src[o + 2]!;
          out[o + 3] = 255;
        }
        if (pattern === "atkinson") {
          const w = 1 / 8;
          addErr(x + dir, y, 0, 0, 0, ea, w);
          addErr(x + 2 * dir, y, 0, 0, 0, ea, w);
          addErr(x - dir, y + 1, 0, 0, 0, ea, w);
          addErr(x, y + 1, 0, 0, 0, ea, w);
          addErr(x + dir, y + 1, 0, 0, 0, ea, w);
          addErr(x, y + 2, 0, 0, 0, ea, w);
        } else {
          addErr(x + dir, y, 0, 0, 0, ea, 7 / 16);
          addErr(x - dir, y + 1, 0, 0, 0, ea, 3 / 16);
          addErr(x, y + 1, 0, 0, 0, ea, 5 / 16);
          addErr(x + dir, y + 1, 0, 0, 0, ea, 1 / 16);
        }
        continue;
      }

      const a = byteToUnit(aByte);
      if (alphaThreshold > 0 && a < alphaThreshold) continue;
      const outAlpha = alphaThreshold > 0 ? 255 : aByte;

      let qr = 0;
      let qg = 0;
      let qb = 0;
      let er = 0;
      let eg = 0;
      let eb = 0;

      if (colorMode === "palette") {
        const cr = Math.max(0, Math.min(255, src[o]! + errR[idx]!));
        const cg = Math.max(0, Math.min(255, src[o + 1]! + errG[idx]!));
        const cb = Math.max(0, Math.min(255, src[o + 2]! + errB[idx]!));
        const match = findNearestPaletteColor(cr, cg, cb, palette);
        qr = match[0];
        qg = match[1];
        qb = match[2];
        er = cr - qr;
        eg = cg - qg;
        eb = cb - qb;
      } else if (colorMode === "rgb") {
        const cr = clamp01(Math.pow(byteToUnit(src[o]!), gamma) + errR[idx]! / 255);
        const cg = clamp01(Math.pow(byteToUnit(src[o + 1]!), gamma) + errG[idx]! / 255);
        const cb = clamp01(Math.pow(byteToUnit(src[o + 2]!), gamma) + errB[idx]! / 255);
        qr = unitToByte(Math.round(cr * steps) / steps);
        qg = unitToByte(Math.round(cg * steps) / steps);
        qb = unitToByte(Math.round(cb * steps) / steps);
        er = cr * 255 - qr;
        eg = cg * 255 - qg;
        eb = cb * 255 - qb;
      } else {
        // luminance ramp across palette
        const lumBase = Math.pow(luminance(src[o]!, src[o + 1]!, src[o + 2]!), gamma);
        const lumCur = clamp01(lumBase + errR[idx]!);
        const pIdx = Math.max(0, Math.min(last, Math.round(lumCur * last)));
        const c = palette[pIdx]!;
        qr = c[0];
        qg = c[1];
        qb = c[2];
        const qLum = last > 0 ? pIdx / last : 0;
        er = lumCur - qLum;
      }

      out[o] = qr;
      out[o + 1] = qg;
      out[o + 2] = qb;
      out[o + 3] = outAlpha;

      if (pattern === "atkinson") {
        // Classic Atkinson dithering: diffuses 6/8 of error to keep high pixel-art contrast!
        const w = 1 / 8;
        addErr(x + dir, y, er, eg, eb, 0, w);
        addErr(x + 2 * dir, y, er, eg, eb, 0, w);
        addErr(x - dir, y + 1, er, eg, eb, 0, w);
        addErr(x, y + 1, er, eg, eb, 0, w);
        addErr(x + dir, y + 1, er, eg, eb, 0, w);
        addErr(x, y + 2, er, eg, eb, 0, w);
      } else {
        addErr(x + dir, y, er, eg, eb, 0, 7 / 16);
        addErr(x - dir, y + 1, er, eg, eb, 0, 3 / 16);
        addErr(x, y + 1, er, eg, eb, 0, 5 / 16);
        addErr(x + dir, y + 1, er, eg, eb, 0, 1 / 16);
      }
    }
  }

  return out;
}

export const ditherNode: NodeSpec = {
  type: "dither",
  summary:
    "Apply graphic pixel-art screentone or ordered Bayer dithering (luminance palette ramp, perceptual nearest-2 RGB palette match, RGB steps, or alpha screen-door) with contrast band tightening.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "pattern",
      type: "enum",
      default: "screentone",
      values: [...DITHER_PATTERNS],
      unit: "none",
      animatable: false,
      description:
        "Dither pattern: screentone (solid->dots->checker->inv-dots->solid), checker, dots (25% halftone), hatch45, hatch135, crosshatch, stripes (1px horizontal pixel sky banding), bayer2, bayer4, bayer8, noise, atkinson (6/8 high-contrast pixel-art error diffusion), or floydSteinberg.",
    },
    {
      name: "colorMode",
      type: "enum",
      default: "luminance",
      values: ["luminance", "palette", "rgb", "alpha"],
      unit: "none",
      animatable: false,
      description:
        "luminance maps grayscale across palette; palette dithers RGB between the 2 nearest palette colors; rgb quantizes each channel; alpha applies screen-door alpha dithering.",
    },
    {
      name: "contrast",
      type: "number",
      default: 2,
      min: 0.5,
      max: 6,
      unit: "factor",
      animatable: true,
      description:
        "Transition band tightening (>1 keeps clean flat color blocks and restricts dithering strictly to narrow tone boundaries).",
    },
    {
      name: "steps",
      type: "integer",
      default: 4,
      min: 2,
      max: 16,
      unit: "steps",
      animatable: false,
      description: "Quantization levels per channel when colorMode is rgb.",
    },
    {
      name: "scale",
      type: "integer",
      default: 1,
      min: 1,
      max: 4,
      unit: "px",
      animatable: false,
      description: "Pixel block scale of the dither matrix (1 = native pixel crispness).",
    },
    {
      name: "gamma",
      type: "number",
      default: 1,
      min: 0.25,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Gamma curve applied before quantization in luminance or alpha mode.",
    },
    {
      name: "invert",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Invert pattern phase / threshold polarity.",
    },
    {
      name: "alphaThreshold",
      type: "number",
      default: 0,
      min: 0,
      max: 0.95,
      unit: "factor",
      animatable: true,
      description: "Optional hard alpha cutoff (in color modes) below which pixels become transparent.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const pattern = params.pattern as DitherPattern;
    const colorMode = params.colorMode as string;
    const contrast = params.contrast as number;
    const steps = Math.max(1, (params.steps as number) - 1);
    const scale = params.scale as number;
    const gamma = params.gamma as number;
    const invert = params.invert as boolean;
    const alphaThreshold = params.alphaThreshold as number;
    const seed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const palette = ctx.palette;
    const last = palette.length - 1;

    if (pattern === "atkinson" || pattern === "floydSteinberg") {
      return runErrorDiffusionDither(
        src,
        width,
        height,
        pattern,
        colorMode,
        steps,
        gamma,
        alphaThreshold,
        palette,
      );
    }

    const pairCache =
      colorMode === "palette"
        ? new Map<number, readonly [number, number, number]>()
        : undefined;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const aByte = src[o + 3]!;
        if (aByte === 0) continue;

        if (colorMode === "alpha") {
          const aNorm = clamp01(Math.pow(byteToUnit(aByte), gamma));
          const rat = clamp01((aNorm - 0.5) * contrast + 0.5);
          if (!ditherSelectHigh(rat, pattern, x, y, scale, invert, seed)) {
            continue;
          }
          out[o] = src[o]!;
          out[o + 1] = src[o + 1]!;
          out[o + 2] = src[o + 2]!;
          out[o + 3] = 255;
          continue;
        }

        const a = byteToUnit(aByte);
        if (alphaThreshold > 0 && a < alphaThreshold) continue;
        const outAlpha = alphaThreshold > 0 ? 255 : aByte;

        if (colorMode === "palette") {
          const r = src[o]!;
          const g = src[o + 1]!;
          const b = src[o + 2]!;
          const packed = (r << 16) | (g << 8) | b;
          let entry = pairCache!.get(packed);
          if (entry === undefined) {
            entry = findTwoClosestPaletteEntries(r, g, b, palette);
            pairCache!.set(packed, entry);
          }
          const [loIdx, hiIdx, baseRatio] = entry;
          let chosenIdx = loIdx;
          if (loIdx !== hiIdx) {
            const rat = clamp01((baseRatio - 0.5) * contrast + 0.5);
            chosenIdx = ditherSelectHigh(rat, pattern, x, y, scale, invert, seed)
              ? hiIdx
              : loIdx;
          }
          const c = palette[chosenIdx]!;
          out[o] = c[0];
          out[o + 1] = c[1];
          out[o + 2] = c[2];
          out[o + 3] = outAlpha;
          continue;
        }

        if (colorMode === "rgb") {
          for (let ch = 0; ch < 3; ch++) {
            const v = clamp01(Math.pow(byteToUnit(src[o + ch]!), gamma));
            const scaled = v * steps;
            const lo = Math.min(steps, Math.floor(scaled));
            const frac = scaled - lo;
            const rat = clamp01((frac - 0.5) * contrast + 0.5);
            const q =
              lo < steps && ditherSelectHigh(rat, pattern, x, y, scale, invert, seed)
                ? lo + 1
                : lo;
            out[o + ch] = unitToByte(q / steps);
          }
          out[o + 3] = outAlpha;
          continue;
        }

        // Default: luminance ramp mapped across ctx.palette
        const lumRaw = luminance(src[o]!, src[o + 1]!, src[o + 2]!);
        const lum = clamp01(Math.pow(lumRaw, gamma));
        const scaled = lum * last;
        const idx0 = Math.min(last, Math.floor(scaled));
        const frac = scaled - idx0;
        const rat = clamp01((frac - 0.5) * contrast + 0.5);
        const idx =
          idx0 < last && ditherSelectHigh(rat, pattern, x, y, scale, invert, seed)
            ? idx0 + 1
            : idx0;
        const c = palette[idx]!;
        out[o] = c[0];
        out[o + 1] = c[1];
        out[o + 2] = c[2];
        out[o + 3] = outAlpha;
      }
    }

    return out;
  },
};
