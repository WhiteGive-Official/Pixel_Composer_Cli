import { DITHER_PATTERNS, ditherSelectHigh } from "./dither.ts";
import type { DitherPattern } from "./dither.ts";
import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function wrapMod(value: number, mod: number): number {
  const r = value % mod;
  return r < 0 ? r + mod : r;
}

function hash1D(ix: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

function valueNoise1D(x: number, seed: number, period: number): number {
  const ix = Math.floor(x);
  const fx = smoothstep(x - ix);
  const x0 = period > 0 ? wrapMod(ix, period) : ix;
  const x1 = period > 0 ? wrapMod(ix + 1, period) : ix + 1;
  const v0 = hash1D(x0, seed);
  const v1 = hash1D(x1, seed);
  return v0 + (v1 - v0) * fx;
}

function linearNoise1D(x: number, seed: number, period: number): number {
  const ix = Math.floor(x);
  const fx = x - ix;
  const x0 = period > 0 ? wrapMod(ix, period) : ix;
  const x1 = period > 0 ? wrapMod(ix + 1, period) : ix + 1;
  const v0 = hash1D(x0, seed);
  const v1 = hash1D(x1, seed);
  return v0 + (v1 - v0) * fx;
}

function valueNoise2D(
  x: number,
  y: number,
  seed: number,
  periodX: number,
  periodY: number,
): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smoothstep(x - ix);
  const fy = smoothstep(y - iy);
  const x0 = periodX > 0 ? wrapMod(ix, periodX) : ix;
  const x1 = periodX > 0 ? wrapMod(ix + 1, periodX) : ix + 1;
  const y0 = periodY > 0 ? wrapMod(iy, periodY) : iy;
  const y1 = periodY > 0 ? wrapMod(iy + 1, periodY) : iy + 1;
  const v00 = hash2D(x0, y0, seed);
  const v10 = hash2D(x1, y0, seed);
  const v01 = hash2D(x0, y1, seed);
  const v11 = hash2D(x1, y1, seed);
  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

function fbm2D(
  x: number,
  y: number,
  seed: number,
  octaves: number,
  periodX: number,
  periodY: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    const px = periodX > 0 ? Math.max(1, Math.round(periodX * freq)) : 0;
    const py = periodY > 0 ? Math.max(1, Math.round(periodY * freq)) : 0;
    sum +=
      valueNoise2D(
        x * freq,
        y * freq,
        (seed + Math.imul(i + 1, 1013)) >>> 0,
        px,
        py,
      ) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return norm > 0 ? sum / norm : 0.5;
}

/**
 * Worley/Voronoi billowing dome field (1 - F1), creating organic cauliflower cumulus puffs
 * with crisp convex domes and concave cusps where puffs meet.
 */
function worleyBillow2D(
  x: number,
  y: number,
  seed: number,
  periodX: number,
  periodY: number,
): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const seedB = (seed ^ 0x9e3779b9) >>> 0;
  let minDistSq = 4;

  for (let oy = -1; oy <= 1; oy++) {
    const cy = iy + oy;
    const wy = periodY > 0 ? wrapMod(cy, periodY) : cy;
    for (let ox = -1; ox <= 1; ox++) {
      const cx = ix + ox;
      const wx = periodX > 0 ? wrapMod(cx, periodX) : cx;
      const rx = 0.15 + hash2D(wx, wy, seed) * 0.7;
      const ry = 0.15 + hash2D(wx, wy, seedB) * 0.7;
      const dx = cx + rx - x;
      const dy = cy + ry - y;
      const dSq = dx * dx + dy * dy;
      if (dSq < minDistSq) {
        minDistSq = dSq;
      }
    }
  }
  return clamp01(1 - Math.sqrt(minDistSq));
}

export const skyNode: NodeSpec = {
  type: "sky",
  summary:
    "Generate a full-frame atmospheric sky gradient using the node or recipe palette with optional solar glow, horizon haze, and smooth/dithered/stepped color mapping.",
  inputs: [],
  params: [
    {
      name: "horizonY",
      type: "number",
      default: 0.82,
      min: 0.1,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical horizon line where sky reaches its brightest stop.",
    },
    {
      name: "angle",
      type: "number",
      default: 0,
      min: -90,
      max: 90,
      unit: "deg",
      animatable: true,
      description: "Optional tilt angle of the sky gradient (0 = vertical zenith to horizon).",
    },
    {
      name: "curve",
      type: "number",
      default: 1,
      min: 0.25,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Exponent shaping zenith-to-horizon ramp distribution.",
    },
    {
      name: "mode",
      type: "enum",
      default: "smooth",
      values: ["smooth", "dither", "stepped"],
      unit: "none",
      animatable: false,
      description: "Palette interpolation style across the sky ramp.",
    },
    {
      name: "ditherPattern",
      type: "enum",
      default: "bayer4",
      values: [...DITHER_PATTERNS],
      unit: "none",
      animatable: false,
      description: "Dither pattern used when mode is dither.",
    },
    {
      name: "ditherContrast",
      type: "number",
      default: 2,
      min: 0.5,
      max: 6,
      unit: "factor",
      animatable: false,
      description: "Band tightening factor when mode is dither.",
    },
    {
      name: "sunX",
      type: "number",
      default: 0.25,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized X center of atmospheric solar/lunar scattering glow.",
    },
    {
      name: "sunY",
      type: "number",
      default: 0.28,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized Y center of atmospheric solar/lunar scattering glow.",
    },
    {
      name: "sunGlow",
      type: "number",
      default: 0.35,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: true,
      description: "Strength of radial atmospheric scattering glow around (sunX, sunY).",
    },
    {
      name: "sunRadius",
      type: "number",
      default: 0.55,
      min: 0.05,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Atmospheric scattering radius as a fraction of the shorter canvas side.",
    },
    {
      name: "hazeStrength",
      type: "number",
      default: 0.2,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Atmospheric mist lift concentrated along horizonY.",
    },
    {
      name: "hazeHeight",
      type: "number",
      default: 0.16,
      min: 0.02,
      max: 0.5,
      unit: "norm",
      animatable: false,
      description: "Vertical thickness of the horizon mist band.",
    },
    {
      name: "invert",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Reverse palette direction (index 0 at horizon instead of zenith).",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const palette = ctx.palette;
    const last = palette.length - 1;

    const horizonY = Math.max(0.05, params.horizonY as number);
    const rad = (params.angle as number) * DEG_TO_RAD;
    const tiltX = Math.sin(rad);
    const tiltY = Math.cos(rad);
    const curve = params.curve as number;
    const mode = params.mode as string;
    const ditherPattern = params.ditherPattern as DitherPattern;
    const ditherContrast = params.ditherContrast as number;
    const sunPx = (params.sunX as number) * Math.max(1, width - 1);
    const sunPy = (params.sunY as number) * Math.max(1, height - 1);
    const sunGlow = params.sunGlow as number;
    const sunRadPx = Math.max(1, (params.sunRadius as number) * shortSide);
    const hazeStrength = params.hazeStrength as number;
    const hazeHeight = params.hazeHeight as number;
    const invert = params.invert as boolean;
    const seed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;

    const invW = width > 1 ? 1 / (width - 1) : 0;
    const invH = height > 1 ? 1 / (height - 1) : 0;

    for (let y = 0; y < height; y++) {
      const ny = y * invH;
      const distHorizon = Math.abs(ny - horizonY) / hazeHeight;
      const haze =
        hazeStrength > 0 ? hazeStrength * Math.exp(-distHorizon * distHorizon) : 0;

      for (let x = 0; x < width; x++) {
        const nx = x * invW;
        const projY = (ny / horizonY) * tiltY + (nx - 0.5) * tiltX;
        let t = Math.pow(clamp01(projY), curve);

        if (sunGlow > 0) {
          const dSun = Math.hypot(x - sunPx, y - sunPy) / sunRadPx;
          if (dSun < 1) {
            const scatter = Math.pow(1 - dSun, 1.9) * sunGlow;
            t = clamp01(t + scatter * (1 - t * 0.45));
          }
        }

        if (haze > 0) {
          t = clamp01(t + haze * (1 - t));
        }

        if (invert) t = 1 - t;

        const o = (y * width + x) * 4;
        if (mode === "smooth") {
          const scaled = t * last;
          const i0 = Math.min(last - 1, Math.floor(scaled));
          const f = scaled - i0;
          const c0 = palette[i0]!;
          const c1 = palette[i0 + 1]!;
          out[o] = Math.round(c0[0] + (c1[0] - c0[0]) * f);
          out[o + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * f);
          out[o + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * f);
        } else if (mode === "dither") {
          const scaled = t * last;
          const i0 = Math.min(last, Math.floor(scaled));
          const frac = scaled - i0;
          const rat = clamp01((frac - 0.5) * ditherContrast + 0.5);
          const idx =
            i0 < last && ditherSelectHigh(rat, ditherPattern, x, y, 1, false, seed)
              ? i0 + 1
              : i0;
          const c = palette[idx]!;
          out[o] = c[0];
          out[o + 1] = c[1];
          out[o + 2] = c[2];
        } else {
          const idx = Math.min(last, Math.floor(t * palette.length));
          const c = palette[idx]!;
          out[o] = c[0];
          out[o + 1] = c[1];
          out[o + 2] = c[2];
        }
        out[o + 3] = 255;
      }
    }

    return out;
  },
};

export const cumulusNode: NodeSpec = {
  type: "cumulus",
  summary:
    "Generate sculpted volumetric pixel-art cumulus clouds (bottom-grounded banks, detached flat-bottomed floating puffs, swept diagonal ribbons, or parted storm clouds with underside lighting) and seamless looping.",
  inputs: [],
  params: [
    {
      name: "shape",
      type: "enum",
      default: "bank",
      values: ["bank", "floating", "ribbon", "parted"],
      unit: "none",
      animatable: false,
      description:
        "bank = full bottom-grounded cumulus wall; floating = detached flat-bottomed cumulus puffs; ribbon = swept diagonal sunset/night cloud banners; parted = towering twin storm clouds parted around sunGapX with glowing undersides.",
    },
    {
      name: "baseY",
      type: "number",
      default: 0.68,
      min: 0,
      max: 1.2,
      unit: "norm",
      animatable: true,
      description: "Normalized center baseline Y of the cloud crest spine.",
    },
    {
      name: "bottomY",
      type: "number",
      default: 1,
      min: 0.05,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Lower clipping boundary (set to horizonY to stop clouds cleanly at waterline).",
    },
    {
      name: "height",
      type: "number",
      default: 0.42,
      min: 0.05,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Vertical billowing amplitude of the cumulus domes.",
    },
    {
      name: "slope",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Diagonal incline across width (<0 rises left-to-right; >0 descends left-to-right).",
    },
    {
      name: "coverage",
      type: "number",
      default: 0.58,
      min: 0.05,
      max: 0.98,
      unit: "factor",
      animatable: true,
      description: "Cloud bank density / vertical fill.",
    },
    {
      name: "puffScale",
      type: "number",
      default: 26,
      min: 6,
      max: 96,
      unit: "px",
      animatable: false,
      description: "Macro billowing cumulus dome size in pixels.",
    },
    {
      name: "billow",
      type: "number",
      default: 0.68,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Cauliflower dome crispness (blends smooth fBM with Worley billowing puffs).",
    },
    {
      name: "octaves",
      type: "integer",
      default: 3,
      min: 1,
      max: 5,
      unit: "layers",
      animatable: false,
      description: "Detail octaves for silhouette edge roughness and folds.",
    },
    {
      name: "internalLobes",
      type: "number",
      default: 0.55,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Strength of nested interior cloud folds and secondary sunlit crescent ridges.",
    },
    {
      name: "lightX",
      type: "number",
      default: 0.15,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized sun/light X position for directional rim and volume shading.",
    },
    {
      name: "lightY",
      type: "number",
      default: 0.18,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized sun/light Y position for directional rim and volume shading.",
    },
    {
      name: "rimWidth",
      type: "number",
      default: 0.32,
      min: 0.04,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Thickness of the sunlit backlit cloud rim relative to puff scale.",
    },
    {
      name: "contrast",
      type: "number",
      default: 1.15,
      min: 0.3,
      max: 3,
      unit: "factor",
      animatable: true,
      description: "Tonal contrast between sunlit crests and deep cloud belly shadows.",
    },
    {
      name: "sunGapX",
      type: "number",
      default: 0.15,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized X center of optional jagged sun gap carved out of the cloud bank.",
    },
    {
      name: "sunGapY",
      type: "number",
      default: 0.18,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized Y center of optional jagged sun gap.",
    },
    {
      name: "sunGapRadius",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Radius of carved sun gap (0 disables carving; >0 opens a cloud cleft around the sun).",
    },
    {
      name: "edgeSoftness",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "0 = crisp opaque pixel-art silhouette; >0 feathers outer alpha (pairs with dither alpha mode).",
    },
    {
      name: "outputMode",
      type: "enum",
      default: "shaded",
      values: ["shaded", "mask", "rim", "depth"],
      unit: "none",
      animatable: false,
      description:
        "shaded = full lit volume map; mask = opaque white silhouette (for godRays occluder); rim = backlit edge highlight only; depth = interior distance.",
    },
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Horizontal noise coordinate offset in pixels.",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Vertical noise coordinate offset in pixels.",
    },
    {
      name: "flowX",
      type: "number",
      default: 0,
      min: -8,
      max: 8,
      unit: "flow",
      animatable: false,
      description: "Horizontal cloud drift (cycles per loop when loop=true, else px/frame).",
    },
    {
      name: "flowY",
      type: "number",
      default: 0,
      min: -8,
      max: 8,
      unit: "flow",
      animatable: false,
      description: "Vertical cloud drift (cycles per loop when loop=true, else px/frame).",
    },
    {
      name: "loop",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Wrap cloud noise lattice periodically across frames for seamless looping.",
    },
    {
      name: "period",
      type: "integer",
      default: 8,
      min: 2,
      max: 32,
      unit: "cells",
      animatable: false,
      description: "Periodic cell count when loop=true.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const shape = params.shape as string;
    const baseY = params.baseY as number;
    const bottomY = params.bottomY as number;
    const bankHeight = params.height as number;
    const slope = params.slope as number;
    const coverage = params.coverage as number;
    const puffScale = params.puffScale as number;
    const billow = params.billow as number;
    const octaves = params.octaves as number;
    const internalLobes = params.internalLobes as number;
    const lightPx = (params.lightX as number) * Math.max(1, width - 1);
    const lightPy = (params.lightY as number) * Math.max(1, height - 1);
    const rimWidth = params.rimWidth as number;
    const contrast = params.contrast as number;
    const sunGapPx = (params.sunGapX as number) * Math.max(1, width - 1);
    const sunGapPy = (params.sunGapY as number) * Math.max(1, height - 1);
    const sunGapRadPx = (params.sunGapRadius as number) * shortSide;
    const edgeSoftness = params.edgeSoftness as number;
    const outputMode = params.outputMode as string;
    const offsetX = params.offsetX as number;
    const offsetY = params.offsetY as number;
    const flowX = params.flowX as number;
    const flowY = params.flowY as number;
    const loop = params.loop as boolean;
    const period = params.period as number;

    const baseSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const warpSeedX = (baseSeed ^ 0x2c1b3c6d) >>> 0;
    const warpSeedY = (baseSeed ^ 0x517cc1b7) >>> 0;
    const billowSeed = (baseSeed ^ 0x7f4a7c15) >>> 0;
    const lobeSeed = (baseSeed ^ 0x94d049bb) >>> 0;

    const phase = ctx.frameIndex / Math.max(1, ctx.frameCount);
    const baseCellPx = puffScale * 2;
    const shiftX = loop
      ? Math.round(flowX) * period * phase
      : (flowX * ctx.frameIndex) / baseCellPx;
    const shiftY = loop
      ? Math.round(flowY) * period * phase
      : (flowY * ctx.frameIndex) / baseCellPx;

    const pCells = loop ? period : 0;
    const pCells2 = pCells > 0 ? pCells * 2 : 0;
    const pCells4 = pCells > 0 ? pCells * 4 : 0;
    const bottomRow = Math.min(height - 1, Math.round(bottomY * (height - 1)));
    const invW = width > 1 ? 1 / (width - 1) : 0;
    const bankHeightPx = Math.max(4, bankHeight * height);

    // Pass 1: Build scalar signed cloud density field (< 0 inside cloud, > 0 outside)
    // using a continuous 1D billowing macro dome profile + gentle isotropic 2D cauliflower puffs.
    // All frequency multipliers are exact powers of 2 relative to baseCellPx so loop=true wraps
    // with exact mathematical periodicity across every octave and Worley layer.
    const sdf = new Float32Array(width * height);
    const lobeBuf = internalLobes > 0 ? new Float32Array(width * height) : undefined;
    const invBaseCell = 1 / baseCellPx;

    const macroCrestY = new Float32Array(width);
    const macroBotY = shape === "floating" ? new Float32Array(width) : undefined;
    const macroArch = shape === "floating" ? new Float32Array(width) : undefined;
    const ribbonBands =
      shape === "ribbon"
        ? ([
            { yOff: -0.58, thickness: 0.21, phase: 0.0, seedSalt: 0x1111 },
            { yOff: 0.0, thickness: 0.30, phase: 2.3, seedSalt: 0x2222 },
            { yOff: 0.56, thickness: 0.19, phase: 4.7, seedSalt: 0x3333 },
          ] as const)
        : undefined;
    const ribbonCenterY = ribbonBands ? new Float32Array(width * 3) : undefined;
    const ribbonHalfT = ribbonBands ? new Float32Array(width * 3) : undefined;
    const ribbonArch = ribbonBands ? new Float32Array(width * 3) : undefined;

    const crestSeedA = (baseSeed ^ 0x1b873593) >>> 0;
    const crestSeedB = (baseSeed ^ 0x85ebca6b) >>> 0;
    const flatSeed = (baseSeed ^ 0x6c8e9cf5) >>> 0;

    for (let x = 0; x < width; x++) {
      const nx = x * invW;
      const uCell = (x + offsetX) * invBaseCell + shiftX;
      const nMacro = valueNoise1D(uCell, crestSeedA, pCells);
      const nMid = valueNoise1D(uCell * 2, crestSeedB, pCells2);
      const nFine = valueNoise1D(uCell * 4, (crestSeedA ^ 0x45d9f3b) >>> 0, pCells4);
      const spineY = baseY + slope * (nx - 0.5);

      if (shape === "floating") {
        const presence = nMacro * 0.68 + nMid * 0.32;
        const thresh = 1 - coverage * 0.84;
        const arch = (presence - thresh) / Math.max(0.14, 1 - thresh);
        macroArch![x] = arch;
        const botJitter = (valueNoise1D(uCell, flatSeed, pCells) - 0.5) * bankHeightPx * 0.15;
        const botY = spineY * height + botJitter;
        macroBotY![x] = botY;
        const domeLift =
          arch > 0
            ? (Math.pow(arch, 0.72) * (0.76 + 0.24 * Math.sin(clamp01(nMid) * Math.PI)) +
                nFine * 0.08 * billow) *
              bankHeightPx
            : arch * bankHeightPx * 0.8;
        macroCrestY[x] = botY - domeLift;
      } else if (shape === "ribbon") {
        const spinePx = spineY * height;
        for (let r = 0; r < 3; r++) {
          const band = ribbonBands![r]!;
          const sA = (crestSeedA ^ band.seedSalt) >>> 0;
          const sB = (crestSeedB ^ (band.seedSalt * 3)) >>> 0;
          const rMacro = valueNoise1D(uCell + band.phase, sA, pCells);
          const rMid = valueNoise1D(uCell * 2 + band.phase * 2, sB, pCells2);
          const pres = rMacro * 0.72 + rMid * 0.28;
          const thresh = 1 - coverage * 0.86;
          const arch = (pres - thresh) / Math.max(0.15, 1 - thresh);
          const rIdx = r * width + x;
          ribbonArch![rIdx] = arch;
          const wave = (valueNoise1D(uCell + band.phase * 0.5, (flatSeed ^ band.seedSalt) >>> 0, pCells) - 0.5) * bankHeightPx * 0.22;
          ribbonCenterY![rIdx] = spinePx + band.yOff * bankHeightPx + wave;
          ribbonHalfT![rIdx] =
            arch > 0
              ? Math.pow(arch, 0.82) * bankHeightPx * band.thickness
              : arch * bankHeightPx * 0.35;
        }
      } else if (shape === "parted") {
        // Wing cloud underside hangs around spineY, undulating with billowing macro waves
        const domeA = Math.sin(clamp01(nMacro) * Math.PI);
        const undul =
          (nMacro * 0.55 + domeA * 0.3 + nMid * 0.15 - 0.5) * bankHeightPx * 0.42;
        macroCrestY[x] =
          spineY * height - (1 - coverage) * bankHeightPx * 0.45 + undul;
      } else {
        const domeA = Math.sin(clamp01(nMacro) * Math.PI);
        const domeB = Math.sin(clamp01(nMid) * Math.PI);
        const crestVal =
          nMacro * (1 - billow * 0.45) +
          (domeA * 0.62 + domeB * 0.28 + nFine * 0.1) * (billow * 0.62);
        macroCrestY[x] =
          spineY * height - (crestVal - (1 - coverage) * 0.78) * bankHeightPx;
      }
    }

    const partedGapHalfBase =
      shape === "parted"
        ? Math.max(0.12, sunGapRadPx > 0 ? (sunGapRadPx / Math.max(1, width)) * 0.85 : 0.2)
        : 0;

    for (let y = 0; y <= bottomRow; y++) {
      const vCellBase = (y + offsetY) * invBaseCell + shiftY;
      for (let x = 0; x < width; x++) {
        const uCellBase = (x + offsetX) * invBaseCell + shiftX;

        // Gentle curl warp periodic on pCells keeps cauliflower lobes organic without seam breaks.
        const wx =
          (fbm2D(uCellBase, vCellBase, warpSeedX, 2, pCells, pCells) - 0.5) * 0.26;
        const wy =
          (fbm2D(uCellBase, vCellBase, warpSeedY, 2, pCells, pCells) - 0.5) * 0.26;
        const sx = uCellBase + wx;
        const sy = vCellBase + wy;

        const puffA = worleyBillow2D(sx * 2, sy * 2, billowSeed, pCells2, pCells2);
        const puffB = worleyBillow2D(
          sx * 4,
          sy * 4,
          (billowSeed ^ 0x3333) >>> 0,
          pCells4,
          pCells4,
        );
        const fineFbm = fbm2D(sx * 2, sy * 2, baseSeed, octaves, pCells2, pCells2);

        const puffOffsetPx =
          (puffA * 0.58 + puffB * 0.24 + fineFbm * 0.18 - 0.48) *
          puffScale *
          (0.45 + 0.55 * billow);

        let d: number;
        if (shape === "floating") {
          const arch = macroArch![x]!;
          const dTop = macroCrestY[x]! - y - puffOffsetPx * 0.82;
          const dBot = y - macroBotY![x]! - puffOffsetPx * 0.16;
          d = Math.max(dTop, dBot);
          if (arch < 0) {
            d += -arch * puffScale * 0.95;
          }
        } else if (shape === "ribbon") {
          d = 1000;
          for (let r = 0; r < 3; r++) {
            const rIdx = r * width + x;
            const arch = ribbonArch![rIdx]!;
            const cyR = ribbonCenterY![rIdx]!;
            const halfT = ribbonHalfT![rIdx]!;
            const dTop = cyR - halfT - y - puffOffsetPx * 0.62;
            const dBot = y - (cyR + halfT * 0.58) - puffOffsetPx * 0.14;
            let dR = Math.max(dTop, dBot);
            if (arch < 0) {
              dR += -arch * puffScale * 0.72;
            }
            if (dR < d) d = dR;
          }
        } else if (shape === "parted") {
          const underY = macroCrestY[x]!;
          const yOpen = clamp01(y / Math.max(8, underY));
          // Cathedral-like V parting with organic billowing cloud arches along the canyon walls
          const wallSway =
            (valueNoise1D(
              (y + offsetY) * invBaseCell * 2 + shiftY * 2,
              (crestSeedA ^ 0x55aa) >>> 0,
              pCells2,
            ) -
              0.5) *
            puffScale *
            1.45;
          const rowGapHalfPx =
            partedGapHalfBase * (0.28 + 0.96 * Math.pow(yOpen, 1.08)) * width +
            wallSway;
          const dWall = rowGapHalfPx - Math.abs(x - sunGapPx);
          const dUnder = y - underY;
          // Smooth union of exterior sky regions (central clearing + open horizon below)
          const kCorner = Math.max(8, puffScale * 0.85);
          const hSmooth = clamp01(0.5 + (0.5 * (dUnder - dWall)) / kCorner);
          const dBase =
            dWall * (1 - hSmooth) + dUnder * hSmooth + kCorner * hSmooth * (1 - hSmooth);
          d = dBase - puffOffsetPx * 1.18;
        } else {
          d = macroCrestY[x]! - y - puffOffsetPx;
          if (sunGapRadPx > 0) {
            const gDist = Math.hypot(x - sunGapPx, y - sunGapPy);
            const gJitter = (puffA * 0.65 + puffB * 0.35 - 0.45) * sunGapRadPx * 0.42;
            const dGap = sunGapRadPx + gJitter - gDist;
            if (dGap > d) {
              d = dGap;
            }
          }
        }

        const idx = y * width + x;
        sdf[idx] = d;

        if (lobeBuf) {
          const lMacro = worleyBillow2D(
            sx * 2 + 2.3,
            sy * 2 - 1.1,
            lobeSeed,
            pCells2,
            pCells2,
          );
          const lFbm = fbm2D(
            sx * 2 + 5.1,
            sy * 2 + 1.9,
            (lobeSeed ^ 0x5a5a) >>> 0,
            2,
            pCells2,
            pCells2,
          );
          lobeBuf[idx] = lMacro * 0.62 + lFbm * 0.38;
        }
      }
    }

    // Fill rows below bottomRow as outside (+1000)
    if (bottomRow < height - 1) {
      sdf.fill(1000, (bottomRow + 1) * width);
    }

    const rimPx = Math.max(2.5, rimWidth * puffScale * 0.9);
    const softPx = edgeSoftness > 0 ? Math.max(1.5, edgeSoftness * puffScale * 0.45) : 0;

    // Pass 2: Shade volume using SDF normals toward (lightX, lightY) + sweeping interior cloud tiers
    for (let y = 0; y <= bottomRow; y++) {
      const yPrev = Math.max(0, y - 2);
      const yNext = Math.min(bottomRow, y + 2);
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const d = sdf[idx]!;
        if (d > softPx) continue;

        const alphaNorm =
          softPx <= 0 ? 1 : d <= 0 ? 1 : clamp01(1 - d / softPx);
        const alphaByte = unitToByte(alphaNorm);
        if (alphaByte === 0) continue;

        const o = idx * 4;
        if (outputMode === "mask") {
          out[o] = 255;
          out[o + 1] = 255;
          out[o + 2] = 255;
          out[o + 3] = alphaByte;
          continue;
        }

        const insidePx = Math.max(0, -d);
        if (outputMode === "depth") {
          const dep = clamp01(insidePx / Math.max(4, bankHeightPx * 0.5));
          const b = unitToByte(dep);
          out[o] = b;
          out[o + 1] = b;
          out[o + 2] = b;
          out[o + 3] = alphaByte;
          continue;
        }

        const xPrev = Math.max(0, x - 2);
        const xNext = Math.min(width - 1, x + 2);
        // Outward normal points in the direction of increasing SDF (from cloud toward sky)
        const gx = sdf[y * width + xNext]! - sdf[y * width + xPrev]!;
        const gy = sdf[yNext * width + x]! - sdf[yPrev * width + x]!;
        const gLen = Math.max(1e-4, Math.hypot(gx, gy));
        const nx = gx / gLen;
        const ny = gy / gLen;

        const ldx = lightPx - x;
        const ldy = lightPy - y;
        const lLen = Math.max(1e-4, Math.hypot(ldx, ldy));
        const lx = ldx / lLen;
        const ly = ldy / lLen;

        const sunDot = nx * lx + ny * ly;
        const sunFacing = clamp01(sunDot * 0.72 + 0.32);

        // Crisp sunlit silver/gold lining concentrated strictly along the outer sun-facing crest
        const edgeFactor = clamp01(1 - insidePx / rimPx);
        const rimGlow = Math.pow(edgeFactor, 1.45) * Math.pow(sunFacing, 1.2);

        // Broad sunlit midtone shelf extending smoothly beneath the outer crest before dropping to shadow belly
        const midBandPx =
          shape === "ribbon"
            ? Math.max(4, bankHeightPx * 0.22)
            : shape === "floating"
              ? Math.max(5, bankHeightPx * 0.34)
              : shape === "parted"
                ? Math.max(8, bankHeightPx * 0.46)
                : Math.max(6, bankHeightPx * 0.42);
        const depthDecay = Math.exp(-insidePx / midBandPx);

        // Secondary internal billowing cloud tiers (only in mid-upper belly; deep base stays cleanly shaded!)
        let lobeShade = 0;
        let lobeRim = 0;
        if (lobeBuf) {
          const lgx = lobeBuf[y * width + xNext]! - lobeBuf[y * width + xPrev]!;
          const lgy = lobeBuf[yNext * width + x]! - lobeBuf[yPrev * width + x]!;
          const lSlope = clamp01((lgx * lx + lgy * ly) * 4.5 + 0.5);
          const lVal = lobeBuf[idx]!;
          const bellyWindow = clamp01(1 - insidePx / (midBandPx * 1.65));
          lobeShade = ((lSlope - 0.5) * 0.42 + (lVal - 0.46) * 0.34) * internalLobes * (0.35 + 0.65 * bellyWindow);
          // Crisp secondary sunlit crescent hook tucked inside the upper cloud mass
          const hookZone =
            clamp01((insidePx - rimPx * 0.45) / Math.max(2, rimPx * 0.5)) *
            bellyWindow;
          lobeRim =
            hookZone *
            clamp01((lVal - 0.56) * 3.4) *
            clamp01((lSlope - 0.54) * 3.0) *
            internalLobes;
        }

        if (outputMode === "rim") {
          const rVal = clamp01(rimGlow * 1.15 + lobeRim * 0.45);
          if (rVal <= 0.02) continue;
          const b = unitToByte(rVal);
          out[o] = b;
          out[o + 1] = b;
          out[o + 2] = b;
          out[o + 3] = unitToByte(rVal * alphaNorm);
          continue;
        }

        // Clean volumetric hierarchy:
        // crisp sunlit outer rim -> warm sunlit upper face + sculpted secondary crescent -> deep dark belly shadow
        const distFalloff = clamp01(1 - lLen / (Math.max(width, height) * 1.5));
        const baseShade =
          shape === "bank"
            ? 0.08 +
              depthDecay * (0.28 + 0.38 * sunFacing) +
              rimGlow * 0.62 +
              lobeShade * 0.28 +
              lobeRim * 0.42 +
              distFalloff * 0.12
            : 0.06 +
              depthDecay * (0.14 + 0.56 * sunFacing) +
              rimGlow * 0.72 +
              lobeShade * 0.26 +
              lobeRim * 0.48 +
              distFalloff * 0.1;

        const lum = clamp01((baseShade - 0.5) * contrast + 0.5);
        const b = unitToByte(lum);
        out[o] = b;
        out[o + 1] = b;
        out[o + 2] = b;
        out[o + 3] = alphaByte;
      }
    }

    return out;
  },
};

export const ridgeNode: NodeSpec = {
  type: "ridge",
  summary:
    "Generate a 2D parallax terrain silhouette (mountains, alpine ridges, rolling hills, coastal headlands, or terraced cliffs) with optional directional facet shading and seamless scrolling.",
  inputs: [],
  params: [
    {
      name: "horizonY",
      type: "number",
      default: 0.72,
      min: 0.05,
      max: 0.98,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical baseline of the mountain/terrain range.",
    },
    {
      name: "bottomY",
      type: "number",
      default: 1,
      min: 0.05,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Lower clipping boundary (set to water horizonY for lake/ocean scenes).",
    },
    {
      name: "amplitude",
      type: "number",
      default: 0.28,
      min: 0.02,
      max: 0.85,
      unit: "norm",
      animatable: true,
      description: "Peak elevation height as a fraction of canvas height.",
    },
    {
      name: "slope",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Overall diagonal tilt across width (<0 rises right; >0 rises left).",
    },
    {
      name: "scale",
      type: "number",
      default: 36,
      min: 4,
      max: 256,
      unit: "px",
      animatable: false,
      description: "Base horizontal wavelength of primary peaks in pixels.",
    },
    {
      name: "octaves",
      type: "integer",
      default: 4,
      min: 1,
      max: 6,
      unit: "layers",
      animatable: false,
      description: "Number of fractal detail octaves.",
    },
    {
      name: "roughness",
      type: "number",
      default: 0.52,
      min: 0.2,
      max: 0.85,
      unit: "factor",
      animatable: false,
      description: "Amplitude persistence of higher-frequency crags.",
    },
    {
      name: "style",
      type: "enum",
      default: "ridged",
      values: ["smooth", "ridged", "terrace", "jagged", "alpine", "mesa", "canyon"],
      unit: "none",
      animatable: false,
      description:
        "Terrain silhouette profile: smooth hills, ridged peaks, stepped terraces, jagged cliffs, broad triangular alpine summits, flat-topped granite mesas, or opposing V-valley canyon walls.",
    },
    {
      name: "shading",
      type: "enum",
      default: "lit",
      values: ["flat", "height", "lit", "painterly"],
      unit: "none",
      animatable: false,
      description:
        "Interior shading: flat silhouette, vertical height mist gradient, directional lit facets, or painterly two-tone sunlit/shadow planes with geological strata and optional snow caps.",
    },
    {
      name: "snowLine",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description:
        "Snow cap coverage from peak summits downward when shading=painterly (0 disables snow).",
    },
    {
      name: "valleyX",
      type: "number",
      default: 0.5,
      min: 0.1,
      max: 0.9,
      unit: "norm",
      animatable: true,
      description: "Normalized X center of the carved V-valley opening when style=canyon.",
    },
    {
      name: "valleyWidth",
      type: "number",
      default: 0.38,
      min: 0.05,
      max: 0.9,
      unit: "norm",
      animatable: true,
      description: "Normalized width of the carved valley opening when style=canyon.",
    },
    {
      name: "lightSide",
      type: "number",
      default: -0.7,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Horizontal light direction when shading=lit (-1 = sun on left, +1 = sun on right).",
    },
    {
      name: "rimStrength",
      type: "number",
      default: 0.45,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Sunlit crest rim highlight strength when shading=lit.",
    },
    {
      name: "fogBottom",
      type: "number",
      default: 0.3,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Atmospheric mist lift toward the base of the terrain.",
    },
    {
      name: "invert",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Invert fill to hang from the top edge (cavern ceiling or tree canopy).",
    },
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Horizontal phase offset in pixels.",
    },
    {
      name: "flowX",
      type: "number",
      default: 0,
      min: -16,
      max: 16,
      unit: "flow",
      animatable: false,
      description: "Horizontal parallax drift (cycles per loop when loop=true, else px/frame).",
    },
    {
      name: "loop",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Wrap terrain horizontally across frames for seamless parallax looping.",
    },
    {
      name: "period",
      type: "integer",
      default: 8,
      min: 2,
      max: 32,
      unit: "cells",
      animatable: false,
      description: "Horizontal cell repeat period when loop=true.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const horizonY = params.horizonY as number;
    const bottomY = params.bottomY as number;
    const amplitude = params.amplitude as number;
    const slope = params.slope as number;
    const scale = params.scale as number;
    const octaves = params.octaves as number;
    const roughness = params.roughness as number;
    const style = params.style as string;
    const shading = params.shading as string;
    const snowLine = params.snowLine as number;
    const valleyX = params.valleyX as number;
    const valleyWidth = params.valleyWidth as number;
    const lightSide = params.lightSide as number;
    const rimStrength = params.rimStrength as number;
    const fogBottom = params.fogBottom as number;
    const invert = params.invert as boolean;
    const offsetX = params.offsetX as number;
    const flowX = params.flowX as number;
    const loop = params.loop as boolean;
    const period = params.period as number;

    const baseSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const facetSeed = (baseSeed ^ 0x6a09e667) >>> 0;
    const phase = ctx.frameIndex / Math.max(1, ctx.frameCount);
    const shiftCells = loop
      ? Math.round(flowX) * period * phase
      : (flowX * ctx.frameIndex) / scale;
    const pCells = loop ? period : 0;

    const bottomRow = Math.min(height - 1, Math.round(bottomY * (height - 1)));
    const ridgeY = new Float32Array(width);
    const invW = width > 1 ? 1 / (width - 1) : 0;

    for (let x = 0; x < width; x++) {
      const u = x * invW;
      const sx = (x + offsetX) / scale + shiftCells;

      let hVal: number;
      if (style === "alpine") {
        // Broad monumental asymmetric sharp-peaked triangular alpine summits (C0 continuous, periodic)
        const ix = Math.floor(sx);
        const fx = sx - ix;
        const x0 = pCells > 0 ? wrapMod(ix, pCells) : ix;
        const x1 = pCells > 0 ? wrapMod(ix + 1, pCells) : ix + 1;
        const peakPos = 0.28 + hash1D(x0, (baseSeed ^ 0x243f6a88) >>> 0) * 0.44;
        const val0 = 0.14 + hash1D(x0, (baseSeed ^ 0x85a308d3) >>> 0) * 0.26;
        const val1 = 0.14 + hash1D(x1, (baseSeed ^ 0x85a308d3) >>> 0) * 0.26;
        const peakH = 0.58 + hash1D(x0, baseSeed) * 0.42;
        const mainTri =
          fx <= peakPos
            ? val0 + (peakH - val0) * (fx / peakPos)
            : peakH + (val1 - peakH) * ((fx - peakPos) / (1 - peakPos));

        // Secondary shoulder ridges & crisp rocky crags along slopes
        const sx2 = sx * 2;
        const ix2 = Math.floor(sx2);
        const fx2 = sx2 - ix2;
        const p2 = pCells > 0 ? pCells * 2 : 0;
        const a2 = p2 > 0 ? wrapMod(ix2, p2) : ix2;
        const b2 = p2 > 0 ? wrapMod(ix2 + 1, p2) : ix2 + 1;
        const spurPos = 0.3 + hash1D(a2, (baseSeed ^ 0x13198a2e) >>> 0) * 0.4;
        const sv0 = hash1D(a2, (baseSeed + 7919) >>> 0) * 0.4;
        const sv1 = hash1D(b2, (baseSeed + 7919) >>> 0) * 0.4;
        const spH = 0.5 + hash1D(a2, (baseSeed + 12347) >>> 0) * 0.5;
        const spur =
          fx2 <= spurPos
            ? sv0 + (spH - sv0) * (fx2 / spurPos)
            : spH + (sv1 - spH) * ((fx2 - spurPos) / (1 - spurPos));

        const crag = linearNoise1D(
          sx * 4,
          (baseSeed + 15838) >>> 0,
          pCells > 0 ? pCells * 4 : 0,
        );
        hVal = clamp01(
          mainTri * 0.72 +
            (spur - 0.35) * (0.26 * roughness) +
            (crag - 0.5) * (0.12 * roughness),
        );
      } else if (style === "mesa") {
        // Monumental Yosemite-style flat-topped granite monoliths: wide sweeping talus skirts +
        // steep craggy cliff walls + chiseled blocky summit plateau
        const nBase = valueNoise1D(sx, baseSeed, pCells);
        const nSub = valueNoise1D(
          sx * 2,
          (baseSeed + 7919) >>> 0,
          pCells > 0 ? pCells * 2 : 0,
        );
        const nCrag = valueNoise1D(
          sx * 4,
          (baseSeed + 15838) >>> 0,
          pCells > 0 ? pCells * 4 : 0,
        );
        const nFine = linearNoise1D(
          sx * 8,
          (baseSeed + 27911) >>> 0,
          pCells > 0 ? pCells * 8 : 0,
        );
        const base = nBase * 0.86 + nSub * 0.14;
        let plateau: number;
        if (base < 0.34) {
          // Broad flaring talus foothills rising gently toward cliff base
          plateau = 0.08 + base * 0.92;
        } else if (base < 0.48) {
          // Steep granite cliff face climbing dramatically from talus to tabletop
          const climb = smoothstep((base - 0.34) / 0.14);
          plateau = 0.39 + climb * 0.53;
        } else {
          // Broad flat-topped granite plateau with subtle crown stepping
          plateau = 0.92 + (base - 0.48) * 0.1;
        }
        // Chiseled granite battlements along top and cliff ledges
        const cragDetail =
          ((nCrag - 0.5) * 0.09 + (nFine - 0.5) * 0.065) * roughness;
        hVal = clamp01(plateau + cragDetail);
      } else if (style === "canyon") {
        // Opposing sheer canyon cliffs carving an open V-shaped glacial valley around valleyX
        const vDist = Math.abs(u - valleyX);
        const halfV = valleyWidth * 0.5;
        if (vDist < halfV * 0.15) {
          ridgeY[x] = bottomRow + 2;
          continue;
        }
        const wallT = clamp01((vDist - halfV * 0.15) / Math.max(0.06, halfV * 0.95));
        const lowerSlope = Math.pow(wallT, 1.32) * 0.5;
        const upperCliff = smoothstep(clamp01((wallT - 0.42) / 0.28)) * 0.46;
        const ledgeNoise =
          (valueNoise1D(sx * 2, (baseSeed + 7919) >>> 0, pCells > 0 ? pCells * 2 : 0) - 0.5) *
          0.14 *
          wallT;
        const cragNoise =
          (valueNoise1D(sx * 4, (baseSeed + 15838) >>> 0, pCells > 0 ? pCells * 4 : 0) - 0.5) *
          0.05 *
          roughness *
          wallT;
        hVal = clamp01(lowerSlope + upperCliff + ledgeNoise + cragNoise);
      } else {
        let sum = 0;
        let amp = 0.5;
        let norm = 0;
        let freq = 1;
        for (let i = 0; i < octaves; i++) {
          const octPeriod = pCells > 0 ? Math.max(1, Math.round(pCells * freq)) : 0;
          let n = valueNoise1D(
            sx * freq,
            (baseSeed + Math.imul(i + 1, 7919)) >>> 0,
            octPeriod,
          );
          if (style === "ridged") {
            const r = 1 - Math.abs(n * 2 - 1);
            n = r * r;
          } else if (style === "jagged") {
            n = Math.abs(n * 2 - 1);
          }
          sum += n * amp;
          norm += amp;
          amp *= roughness;
          freq *= 2;
        }

        hVal = norm > 0 ? sum / norm : 0.5;
        if (style === "terrace") {
          const steps = 4;
          const scaled = hVal * steps;
          const lo = Math.floor(scaled);
          const f = smoothstep(clamp01((scaled - lo - 0.45) / 0.55));
          hVal = (lo + f) / steps;
        }
      }

      const tiltOffset = slope * (u - 0.5) * 0.4;
      const normY = horizonY + tiltOffset - hVal * amplitude;
      ridgeY[x] = normY * (height - 1);
    }

    const rimBandPx = Math.max(1.5, Math.min(6, amplitude * height * 0.14));
    const macroWin = Math.max(5, Math.min(24, Math.round(scale * 0.35)));
    const strataSeed = (facetSeed ^ 0x9e3779b9) >>> 0;

    for (let x = 0; x < width; x++) {
      const ry = ridgeY[x]!;
      // Smooth 5-pixel horizontal derivative avoids vertical 1px striping on lit mountain faces.
      const ryPrev = ridgeY[Math.max(0, x - 3)]!;
      const ryNext = ridgeY[Math.min(width - 1, x + 3)]!;
      const dSlope = (ryNext - ryPrev) / 6;
      const slopeFacing = clamp01(0.5 + dSlope * lightSide * 0.55);

      const yStart = invert ? 0 : Math.max(0, Math.ceil(ry));
      const yEnd = invert ? Math.min(bottomRow, Math.floor(ry)) : bottomRow;
      const colSpan = Math.max(1, yEnd - yStart);

      for (let y = yStart; y <= yEnd; y++) {
        const distFromCrest = invert ? ry - y : y - ry;
        const depthFrac = clamp01(distFromCrest / colSpan);

        let lum = 0.5;
        if (shading === "flat") {
          lum = clamp01(0.45 + fogBottom * depthFrac * 0.45);
        } else if (shading === "height") {
          const base = 1 - depthFrac * 0.72;
          lum = clamp01(base * (1 - fogBottom * 0.4) + fogBottom * depthFrac * 0.55);
        } else if (shading === "painterly") {
          // Painterly pixel-art mountain shading: diagonal ridge-spine sunlit/shadow split,
          // vertical granite buttresses or diagonal talus bands, and crisp optional snow caps.
          const uCellX = (x + offsetX) / scale + shiftCells;
          const ribMeander =
            (fbm2D(
              uCellX * 2,
              y / Math.max(10, scale * 0.9),
              facetSeed,
              2,
              pCells > 0 ? pCells * 2 : 0,
              0,
            ) -
              0.5) *
            14;
          const spineX = Math.max(
            0,
            Math.min(
              width - 1,
              Math.round(x - distFromCrest * 0.24 * lightSide + ribMeander),
            ),
          );
          const mPrev = ridgeY[Math.max(0, spineX - macroWin)]!;
          const mNext = ridgeY[Math.min(width - 1, spineX + macroWin)]!;
          const dMacro = (mNext - mPrev) / (macroWin * 2);

          // Crisp sunlit face vs cool shadow face split (high contrast, clean cluster planes)
          let faceLit = smoothstep(clamp01(0.5 + dMacro * lightSide * 1.15));

          // Secondary branching diagonal ridge ribs
          const diagRib = fbm2D(
            uCellX * 2 + distFromCrest * 0.032 * (lightSide >= 0 ? 1 : -1),
            y / Math.max(8, scale * 0.65),
            strataSeed,
            3,
            pCells > 0 ? pCells * 2 : 0,
            0,
          );

          let detailShade = (diagRib - 0.48) * 0.34;
          if (style === "mesa" || style === "canyon") {
            // Upper sheer cliff: staggered 2D vertical granite buttresses & horizontal rock ledges
            const pillar2D = fbm2D(
              uCellX * 8,
              y / Math.max(22, scale * 0.95),
              (strataSeed ^ 0x2222) >>> 0,
              2,
              pCells > 0 ? pCells * 8 : 0,
              0,
            );
            const ledge2D = valueNoise1D(
              y / Math.max(7, scale * 0.16),
              (strataSeed ^ 0x6666) >>> 0,
              0,
            );
            const rockCluster = Math.floor((pillar2D * 0.78 + ledge2D * 0.22) * 4) / 3;
            const cliffZone = clamp01(1 - (depthFrac - 0.38) / 0.24);
            // Staggered chiseled rock columns & shadow clefts without straight vertical barcodes
            const vertStrata = (rockCluster - 0.48) * 0.48 * cliffZone;
            // Lower flaring talus skirt: dramatic diagonal golden-lit scree ledges
            const talusWave =
              Math.sin(
                distFromCrest * 0.28 +
                  x * 0.09 * (lightSide >= 0 ? -1 : 1) +
                  diagRib * 3.8,
              ) *
                0.5 +
              0.5;
            const talusBoost =
              (1 - cliffZone) *
              clamp01((talusWave - 0.56) * 2.6) *
              (0.26 + 0.74 * faceLit) *
              0.3;
            detailShade = detailShade * 0.52 + vertStrata + talusBoost;
            if (style === "canyon") {
              // Ensure opposing canyon walls naturally show sunlit wall vs cool shaded wall
              const sideSign = x * invW < valleyX ? 1 : -1;
              const canyonLight = clamp01(0.5 + sideSign * lightSide * 0.58);
              faceLit = faceLit * 0.55 + canyonLight * 0.45;
            }
          }

          const crestRim =
            distFromCrest <= rimBandPx
              ? (1 - distFromCrest / rimBandPx) * rimStrength * (0.35 + 0.65 * faceLit)
              : 0;

          let shaded = clamp01(0.14 + faceLit * 0.52 + detailShade + crestRim);

          if (snowLine > 0) {
            const snowSpanPx = Math.max(6, amplitude * height * snowLine * 0.95);
            const elev = clamp01(1 - distFromCrest / snowSpanPx);
            // High-frequency craggy rock ribs poke dramatically through the alpine snowpack
            const rockCrag = fbm2D(
              uCellX * 4 + distFromCrest * 0.045 * (lightSide >= 0 ? -1 : 1),
              y / Math.max(6, scale * 0.4),
              (strataSeed ^ 0x7777) >>> 0,
              3,
              pCells > 0 ? pCells * 4 : 0,
              0,
            );
            const snowScore =
              elev * 0.85 +
              (faceLit - 0.42) * 0.24 +
              (diagRib - 0.5) * 0.36 +
              (rockCrag - 0.52) * 0.55;
            if (snowScore > 0.56) {
              // Multi-tone alpine snow: crisp lit snow vs cool shaded snow while dark rock cliffs peek out
              const snowStrength = clamp01((snowScore - 0.56) / 0.35);
              shaded =
                faceLit > 0.5
                  ? 0.72 + snowStrength * 0.26
                  : 0.44 + snowStrength * 0.24;
            }
          }

          lum = clamp01(
            shaded * (1 - fogBottom * depthFrac * 0.52) +
              fogBottom * depthFrac * depthFrac * 0.45,
          );
        } else {
          // Directional lit facets + sunlit crest rim + subtle base mist
          // Use exact integer multiplier (2x) with 2*pCells so loop=true wraps bit-for-bit seamlessly.
          const facetNoise = fbm2D(
            ((x + offsetX) / scale + shiftCells) * 2 + (y - ry) * 0.025 * lightSide,
            y / Math.max(8, scale * 0.8),
            facetSeed,
            3,
            pCells > 0 ? pCells * 2 : 0,
            0,
          );
          const facet = clamp01(slopeFacing * 0.62 + facetNoise * 0.52 - 0.12);
          const crestRim =
            distFromCrest <= rimBandPx
              ? (1 - distFromCrest / rimBandPx) * rimStrength * (0.45 + 0.55 * slopeFacing)
              : 0;
          const shaded = 0.14 + facet * 0.62 + crestRim;
          // Atmospheric depth haze lifts dark bases smoothly toward mid-high fog tone
          lum = clamp01(
            shaded * (1 - fogBottom * depthFrac * 0.55) +
              fogBottom * depthFrac * depthFrac * 0.48,
          );
        }

        const b = unitToByte(lum);
        const o = (y * width + x) * 4;
        out[o] = b;
        out[o + 1] = b;
        out[o + 2] = b;
        out[o + 3] = 255;
      }
    }

    return out;
  },
};
