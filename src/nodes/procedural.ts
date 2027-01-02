import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function wrapMod(value: number, mod: number): number {
  const r = value % mod;
  return r < 0 ? r + mod : r;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

export const fractalNoiseNode: NodeSpec = {
  type: "fractalNoise",
  summary:
    "Multi-octave deterministic fractal value noise with continuous flow and optional seamless looping.",
  inputs: [],
  params: [
    {
      name: "scale",
      type: "number",
      default: 10,
      min: 2,
      max: 64,
      unit: "px",
      animatable: true,
      description: "Base octave lattice cell size in pixels.",
    },
    {
      name: "octaves",
      type: "integer",
      default: 3,
      min: 1,
      max: 5,
      unit: "layers",
      animatable: false,
      description: "Number of stacked noise octaves.",
    },
    {
      name: "persistence",
      type: "number",
      default: 0.5,
      min: 0.1,
      max: 0.9,
      unit: "factor",
      animatable: false,
      description: "Amplitude decay multiplier between octaves.",
    },
    {
      name: "lacunarity",
      type: "number",
      default: 2,
      min: 1.5,
      max: 4,
      unit: "factor",
      animatable: false,
      description: "Frequency multiplier between octaves.",
    },
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Horizontal offset in pixels (supports negative values).",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Vertical offset in pixels (supports negative values).",
    },
    {
      name: "flowX",
      type: "number",
      default: 0,
      min: -16,
      max: 16,
      unit: "flow",
      animatable: false,
      description:
        "Horizontal drift. When loop=true, cycles per loop (rounded to integer for seamless wrap); otherwise px/frame.",
    },
    {
      name: "flowY",
      type: "number",
      default: 0,
      min: -16,
      max: 16,
      unit: "flow",
      animatable: false,
      description:
        "Vertical drift. When loop=true, cycles per loop (rounded to integer for seamless wrap); otherwise px/frame.",
    },
    {
      name: "loop",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Wrap noise periodically across frameCount using phase i / frameCount.",
    },
    {
      name: "period",
      type: "integer",
      default: 8,
      min: 2,
      max: 32,
      unit: "cells",
      animatable: false,
      description: "Base lattice repeat period in cells when loop=true.",
    },
    {
      name: "contrast",
      type: "number",
      default: 1,
      min: 0.2,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Contrast multiplier centered around 0.5.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Output amplitude multiplier.",
    },
    {
      name: "threshold",
      type: "number",
      default: 0,
      min: 0,
      max: 0.95,
      unit: "factor",
      animatable: true,
      description: "Values below this threshold become fully transparent.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const scale = params.scale as number;
    const octaves = params.octaves as number;
    const persistence = params.persistence as number;
    const lacunarity = params.lacunarity as number;
    const offsetX = params.offsetX as number;
    const offsetY = params.offsetY as number;
    const flowX = params.flowX as number;
    const flowY = params.flowY as number;
    const loop = params.loop as boolean;
    const basePeriod = params.period as number;
    const contrast = params.contrast as number;
    const brightness = params.brightness as number;
    const threshold = params.threshold as number;

    const baseSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const phase = ctx.frameIndex / Math.max(1, ctx.frameCount);

    const shiftCellsX = loop
      ? Math.round(flowX) * basePeriod * phase
      : (flowX * ctx.frameIndex) / scale;
    const shiftCellsY = loop
      ? Math.round(flowY) * basePeriod * phase
      : (flowY * ctx.frameIndex) / scale;

    const pixelCount = width * height;
    const sumBuf = new Float64Array(pixelCount);
    const wx0Arr = new Int32Array(width);
    const wx1Arr = new Int32Array(width);
    const fxArr = new Float64Array(width);
    const row0Cache = new Float64Array(width);
    const row1Cache = new Float64Array(width);
    const row0Alt = new Float64Array(width);
    const row1Alt = new Float64Array(width);

    let freq = 1;
    let amp = 1;
    let ampSum = 0;

    // Invert octave loop outside (y, x) and reuse per-row lattice hashes across consecutive rows.
    for (let oct = 0; oct < octaves; oct++) {
      const intFreq = loop ? Math.max(1, Math.round(freq)) : freq;
      const p = loop ? basePeriod * intFreq : 0;
      const octSeed = (baseSeed + Math.imul(oct + 1, 0x9e3779b1)) >>> 0;

      for (let x = 0; x < width; x++) {
        const sx = ((x + offsetX) / scale + shiftCellsX) * intFreq;
        const ix0 = Math.floor(sx);
        wx0Arr[x] = p > 0 ? wrapMod(ix0, p) : ix0;
        wx1Arr[x] = p > 0 ? wrapMod(ix0 + 1, p) : ix0 + 1;
        fxArr[x] = smoothstep(sx - ix0);
      }

      let prevWy0 = -2147483648;
      let prevWy1 = -2147483648;
      let hasPrev = false;

      for (let y = 0; y < height; y++) {
        const sy = ((y + offsetY) / scale + shiftCellsY) * intFreq;
        const iy0 = Math.floor(sy);
        const fy = smoothstep(sy - iy0);
        const wy0 = p > 0 ? wrapMod(iy0, p) : iy0;
        const wy1 = p > 0 ? wrapMod(iy0 + 1, p) : iy0 + 1;

        if (!hasPrev || wy0 !== prevWy0) {
          if (hasPrev && wy0 === prevWy1) {
            row0Cache.set(row0Alt);
            row1Cache.set(row1Alt);
          } else {
            for (let x = 0; x < width; x++) {
              row0Cache[x] = hash2D(wx0Arr[x]!, wy0, octSeed);
              row1Cache[x] = hash2D(wx1Arr[x]!, wy0, octSeed);
            }
          }
          for (let x = 0; x < width; x++) {
            row0Alt[x] = hash2D(wx0Arr[x]!, wy1, octSeed);
            row1Alt[x] = hash2D(wx1Arr[x]!, wy1, octSeed);
          }
          prevWy0 = wy0;
          prevWy1 = wy1;
          hasPrev = true;
        }

        const rowBase = y * width;
        for (let x = 0; x < width; x++) {
          const fx = fxArr[x]!;
          const top = row0Cache[x]! + (row1Cache[x]! - row0Cache[x]!) * fx;
          const bot = row0Alt[x]! + (row1Alt[x]! - row0Alt[x]!) * fx;
          sumBuf[rowBase + x]! += (top + (bot - top) * fy) * amp;
        }
      }

      ampSum += amp;
      freq *= lacunarity;
      amp *= persistence;
    }

    for (let pIdx = 0; pIdx < pixelCount; pIdx++) {
      const raw = ampSum > 0 ? sumBuf[pIdx]! / ampSum : 0;
      const shaped = clamp01((raw - 0.5) * contrast + 0.5);
      if (shaped < threshold) continue;
      const normalized =
        threshold > 0
          ? clamp01((shaped - threshold) / (1 - threshold))
          : shaped;
      const lum = unitToByte(normalized * brightness);
      const o = pIdx * 4;
      out[o] = lum;
      out[o + 1] = lum;
      out[o + 2] = lum;
      out[o + 3] = 255;
    }
    return out;
  },
};

export const dissolveNode: NodeSpec = {
  type: "dissolve",
  summary:
    "Progressively remove pixels where map luminance * alpha falls below progress; guaranteed monotonic on fixed maps.",
  inputs: [
    { name: "image", description: "Source RGBA8 image to dissolve." },
    { name: "map", description: "Dissolve threshold map (luminance * alpha)." },
  ],
  params: [
    {
      name: "progress",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "ratio",
      animatable: true,
      description: "0 preserves original image; 1 removes all pixels.",
    },
    {
      name: "edgeWidth",
      type: "number",
      default: 0.06,
      min: 0,
      max: 0.3,
      unit: "ratio",
      animatable: true,
      description: "Bright rim band just above the dissolve cutoff.",
    },
    {
      name: "edgeBrightness",
      type: "number",
      default: 0.9,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Target luminance boost inside the dissolve edge band.",
    },
  ],
  run(inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const src = inputs.image!;
    const map = inputs.map!;
    const progress = params.progress as number;
    if (progress <= 0) {
      return new Uint8Array(src);
    }
    if (progress >= 1) {
      return createEmptyImage(width, height);
    }

    const edgeWidth = params.edgeWidth as number;
    const edgeByte = unitToByte(params.edgeBrightness as number);
    const out = createEmptyImage(width, height);

    for (let i = 0; i < out.length; i += 4) {
      const sa = src[i + 3]!;
      if (sa === 0) continue;

      const m = clamp01(luminance(map[i]!, map[i + 1]!, map[i + 2]!) * (map[i + 3]! / 255));
      if (m < progress) continue;

      if (edgeWidth > 0 && m < progress + edgeWidth) {
        out[i] = Math.max(src[i]!, edgeByte);
        out[i + 1] = Math.max(src[i + 1]!, edgeByte);
        out[i + 2] = Math.max(src[i + 2]!, edgeByte);
      } else {
        out[i] = src[i]!;
        out[i + 1] = src[i + 1]!;
        out[i + 2] = src[i + 2]!;
      }
      out[i + 3] = sa;
    }

    return out;
  },
};

export const strokeNode: NodeSpec = {
  type: "stroke",
  summary:
    "Draw a quadratic Bezier line or curved arc with configurable width, tip tapering, and animated trim range.",
  inputs: [],
  params: [
    {
      name: "x1",
      type: "number",
      default: 0.2,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized start X coordinate.",
    },
    {
      name: "y1",
      type: "number",
      default: 0.7,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized start Y coordinate.",
    },
    {
      name: "x2",
      type: "number",
      default: 0.8,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized end X coordinate.",
    },
    {
      name: "y2",
      type: "number",
      default: 0.3,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized end Y coordinate.",
    },
    {
      name: "curve",
      type: "number",
      default: 0,
      min: -1.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Signed perpendicular arch offset for the quadratic control point.",
    },
    {
      name: "width",
      type: "number",
      default: 0.08,
      min: 0.01,
      max: 0.5,
      unit: "norm",
      animatable: true,
      description: "Maximum stroke width as a fraction of canvas size.",
    },
    {
      name: "taperStart",
      type: "number",
      default: 0.8,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Tip narrowing strength at trimStart (0=flat, 1=sharp point).",
    },
    {
      name: "taperEnd",
      type: "number",
      default: 0.8,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Tip narrowing strength at trimEnd (0=flat, 1=sharp point).",
    },
    {
      name: "trimStart",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "ratio",
      animatable: true,
      description: "Normalized start of visible stroke span along the curve.",
    },
    {
      name: "trimEnd",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "ratio",
      animatable: true,
      description: "Normalized end of visible stroke span along the curve.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Peak stroke brightness.",
    },
    {
      name: "softness",
      type: "number",
      default: 0.35,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "0 produces a hard stroke edge; higher values soften edge luminance.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const brightness = params.brightness as number;
    const trimStart = params.trimStart as number;
    const trimEnd = params.trimEnd as number;
    if (brightness <= 0 || trimEnd <= trimStart) return out;

    const x1 = (params.x1 as number) * (width - 1);
    const y1 = (params.y1 as number) * (height - 1);
    const x2 = (params.x2 as number) * (width - 1);
    const y2 = (params.y2 as number) * (height - 1);
    const curvePx = (params.curve as number) * shortSide;
    const halfMaxW = (params.width as number) * shortSide * 0.5;
    const taperStart = params.taperStart as number;
    const taperEnd = params.taperEnd as number;
    const softness = params.softness as number;

    const dx = x2 - x1;
    const dy = y2 - y1;
    const chord = Math.hypot(dx, dy);

    // Coincident endpoints with zero curve collapse safely to a bounded dot.
    if (chord < 1e-4 && Math.abs(curvePx) < 1e-4) {
      const r = Math.max(0.5, halfMaxW);
      const minX = Math.max(0, Math.floor(x1 - r - 1));
      const maxX = Math.min(width - 1, Math.ceil(x1 + r + 1));
      const minY = Math.max(0, Math.floor(y1 - r - 1));
      const maxY = Math.min(height - 1, Math.ceil(y1 + r + 1));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const d = Math.hypot(x - x1, y - y1);
          if (d > r) continue;
          const norm = d / r;
          const falloff =
            softness <= 0
              ? 1
              : norm <= 1 - softness
                ? 1
                : smoothstep(clamp01((1 - norm) / softness));
          const lum = unitToByte(brightness * falloff);
          const o = (y * width + x) * 4;
          out[o] = lum;
          out[o + 1] = lum;
          out[o + 2] = lum;
          out[o + 3] = softness <= 0 ? 255 : unitToByte(clamp01(falloff * 1.15));
        }
      }
      return out;
    }

    const nx = chord >= 1e-4 ? -dy / chord : 0;
    const ny = chord >= 1e-4 ? dx / chord : -1;
    const cx = (x1 + x2) * 0.5 + nx * curvePx;
    const cy = (y1 + y2) * 0.5 + ny * curvePx;

    const approxLen = chord + Math.abs(curvePx) * 1.25;
    const trimLen = approxLen * (trimEnd - trimStart);
    const steps = Math.min(180, Math.max(24, Math.ceil(trimLen * 2.5)));

    const samplesX = new Float32Array(steps + 1);
    const samplesY = new Float32Array(steps + 1);
    const samplesW = new Float32Array(steps + 1);

    let bbMinX = Number.POSITIVE_INFINITY;
    let bbMaxX = Number.NEGATIVE_INFINITY;
    let bbMinY = Number.POSITIVE_INFINITY;
    let bbMaxY = Number.NEGATIVE_INFINITY;

    for (let s = 0; s <= steps; s++) {
      const localU = s / steps;
      const t = trimStart + (trimEnd - trimStart) * localU;
      const it = 1 - t;
      const px = it * it * x1 + 2 * it * t * cx + t * t * x2;
      const py = it * it * y1 + 2 * it * t * cy + t * t * y2;

      const startRamp = Math.sin(clamp01(localU * 2) * (Math.PI / 2));
      const endRamp = Math.sin(clamp01((1 - localU) * 2) * (Math.PI / 2));
      const wFactor =
        (1 - taperStart + taperStart * startRamp) *
        (1 - taperEnd + taperEnd * endRamp);
      const localHalfW = Math.max(0.45, halfMaxW * wFactor);

      samplesX[s] = px;
      samplesY[s] = py;
      samplesW[s] = localHalfW;

      if (px - localHalfW < bbMinX) bbMinX = px - localHalfW;
      if (px + localHalfW > bbMaxX) bbMaxX = px + localHalfW;
      if (py - localHalfW < bbMinY) bbMinY = py - localHalfW;
      if (py + localHalfW > bbMaxY) bbMaxY = py + localHalfW;
    }

    const x0 = Math.max(0, Math.floor(bbMinX - 1));
    const x1i = Math.min(width - 1, Math.ceil(bbMaxX + 1));
    const y0 = Math.max(0, Math.floor(bbMinY - 1));
    const y1i = Math.min(height - 1, Math.ceil(bbMaxY + 1));

    for (let y = y0; y <= y1i; y++) {
      for (let x = x0; x <= x1i; x++) {
        let bestNorm = Number.POSITIVE_INFINITY;
        for (let s = 0; s <= steps; s++) {
          const sx = samplesX[s]!;
          const sy = samplesY[s]!;
          const hw = samplesW[s]!;
          const d = Math.hypot(x - sx, y - sy);
          if (d <= hw) {
            const norm = d / hw;
            if (norm < bestNorm) {
              bestNorm = norm;
              if (bestNorm <= 0.05) break;
            }
          }
        }
        if (bestNorm > 1) continue;
        const falloff =
          softness <= 0
            ? 1
            : bestNorm <= 1 - softness
              ? 1
              : smoothstep(clamp01((1 - bestNorm) / softness));
        const val = brightness * falloff;
        if (val <= 0) continue;
        const lum = unitToByte(val);
        const o = (y * width + x) * 4;
        out[o] = lum;
        out[o + 1] = lum;
        out[o + 2] = lum;
        out[o + 3] = softness <= 0 ? 255 : unitToByte(clamp01(falloff * 1.2));
      }
    }

    return out;
  },
};

const DEG_TO_RAD = Math.PI / 180;
const TAU = Math.PI * 2;

function mod289(x: number): number {
  return x - Math.floor(x / 289) * 289;
}

function permuteSimplex(x: number): number {
  return mod289((x * 34 + 1) * x);
}

/**
 * 3D Simplex noise returning analytic 3D gradient [gx, gy, gz] and value w,
 * adapted from jaybird's caustic noise (sh_water_caustic.fsh).
 */
function snoise3DGrad(
  vx: number,
  vy: number,
  vz: number,
): readonly [number, number, number, number] {
  const Cx = 1 / 6;
  const Cy = 1 / 3;

  const s = (vx + vy + vz) * Cy;
  const ix = Math.floor(vx + s);
  const iy = Math.floor(vy + s);
  const iz = Math.floor(vz + s);

  const t = (ix + iy + iz) * Cx;
  const x0x = vx - ix + t;
  const x0y = vy - iy + t;
  const x0z = vz - iz + t;

  const gx = x0y <= x0x ? 1 : 0;
  const gy = x0z <= x0y ? 1 : 0;
  const gz = x0x <= x0z ? 1 : 0;
  const lx = 1 - gx;
  const ly = 1 - gy;
  const lz = 1 - gz;

  const i1x = Math.min(gx, lz);
  const i1y = Math.min(gy, lx);
  const i1z = Math.min(gz, ly);
  const i2x = Math.max(gx, lz);
  const i2y = Math.max(gy, lx);
  const i2z = Math.max(gz, ly);

  const x1x = x0x - i1x + Cx;
  const x1y = x0y - i1y + Cx;
  const x1z = x0z - i1z + Cx;

  const x2x = x0x - i2x + Cy;
  const x2y = x0y - i2y + Cy;
  const x2z = x0z - i2z + Cy;

  const x3x = x0x - 0.5;
  const x3y = x0y - 0.5;
  const x3z = x0z - 0.5;

  const corners = [
    [0, 0, 0, x0x, x0y, x0z],
    [i1x, i1y, i1z, x1x, x1y, x1z],
    [i2x, i2y, i2z, x2x, x2y, x2z],
    [1, 1, 1, x3x, x3y, x3z],
  ] as const;

  let gradX = 0;
  let gradY = 0;
  let gradZ = 0;
  let val = 0;

  for (let c = 0; c < 4; c++) {
    const corner = corners[c]!;
    const p = permuteSimplex(
      permuteSimplex(permuteSimplex(iz + corner[2]) + iy + corner[1]) + ix + corner[0],
    );
    const j = p - 49 * Math.floor(p / 49);
    const x_ = Math.floor(j / 7);
    const y_ = Math.floor(j - 7 * x_);
    const bx = (x_ * 2 + 0.5) / 7 - 1;
    const by = (y_ * 2 + 0.5) / 7 - 1;
    const h = 1 - Math.abs(bx) - Math.abs(by);
    const sx = Math.floor(bx) * 2 + 1;
    const sy = Math.floor(by) * 2 + 1;
    const sh = h <= 0 ? -1 : 0;
    const grx = bx + sx * sh;
    const gry = by + sy * sh;
    const grz = h;

    const dx = corner[3];
    const dy = corner[4];
    const dz = corner[5];
    const m = Math.max(0.6 - (dx * dx + dy * dy + dz * dz), 0);
    if (m <= 0) continue;
    const m2 = m * m;
    const m3 = m2 * m;
    const m4 = m2 * m2;
    const dotXG = dx * grx + dy * gry + dz * grz;

    gradX += -6 * m3 * dx * dotXG + m4 * grx;
    gradY += -6 * m3 * dy * dotXG + m4 * gry;
    gradZ += -6 * m3 * dz * dotXG + m4 * grz;
    val += m4 * dotXG;
  }

  return [42 * gradX, 42 * gradY, 42 * gradZ, 42 * val];
}

function hash3D(ix: number, iy: number, iz: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 15), 2_246_822_519);
  h ^= Math.imul(iz | 0, 326_648_991);
  h = Math.imul(h ^ (h >>> 16), 2_654_435_761);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

/**
 * ENDESGA-style directional Gabor shard noise (sh_noise_shard.fsh).
 */
function sampleShardNoise3D(
  px: number,
  py: number,
  pz: number,
  sharpness: number,
  seed: number,
): number {
  const ix0 = Math.floor(px);
  const iy0 = Math.floor(py);
  const iz0 = Math.floor(pz);
  const fx = px - ix0;
  const fy = py - iy0;
  const fz = pz - iz0;

  let v = 0;
  let wSum = 0;
  const seedB = (seed ^ 0x9e3779b1) >>> 0;
  const seedC = (seed ^ 0x85ebca6b) >>> 0;
  const seedD = (seed ^ 0xc2b2ae35) >>> 0;

  for (let oz = -1; oz <= 1; oz++) {
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const cx = ix0 + ox;
        const cy = iy0 + oy;
        const cz = iz0 + oz;

        const jx = ox + hash3D(cx, cy, cz, seed) - fx;
        const jy = oy + hash3D(cx, cy, cz, seedB) - fy;
        const jz = oz + hash3D(cx, cy, cz, seedC) - fz;
        const r2 = jx * jx + jy * jy + jz * jz;
        if (r2 > 2.2) continue;

        const ang1 = hash3D(cx, cy, cz, seedD) * TAU;
        const ang2 = (hash3D(cx + 19, cy - 7, cz + 3, seed) - 0.5) * Math.PI;
        const dx = Math.cos(ang1) * Math.cos(ang2);
        const dy = Math.sin(ang1) * Math.cos(ang2);
        const dz = Math.sin(ang2);

        const w = Math.pow(2, -TAU * r2);
        const s = sharpness * (jx * dx + jy * dy + jz * dz);
        v += w * (s / Math.sqrt(1 + s * s));
        wSum += w;
      }
    }
  }

  return clamp01(0.5 + (wSum > 1e-5 ? (v / wSum) * 0.65 : 0));
}

export const causticsNode: NodeSpec = {
  type: "caustics",
  summary:
    "Generate dual-gradient-warped refractive water/arcane caustics, harmonic flow wisps, or crystalline shard noise with seamless loop animation.",
  inputs: [],
  params: [
    {
      name: "style",
      type: "enum",
      default: "caustics",
      values: ["caustics", "flow", "shard"],
      unit: "none",
      animatable: false,
      description:
        "caustics = refractive Simplex gradient-warped caustics; flow = iterative harmonic domain-warped silk/plasma wisps; shard = directional crystalline facet noise.",
    },
    {
      name: "scale",
      type: "number",
      default: 28,
      min: 4,
      max: 128,
      unit: "px",
      animatable: true,
      description: "Base spatial feature size in pixels.",
    },
    {
      name: "octaves",
      type: "integer",
      default: 2,
      min: 1,
      max: 5,
      unit: "layers",
      animatable: false,
      description: "Octave or harmonic iteration count.",
    },
    {
      name: "warp",
      type: "number",
      default: 0.08,
      min: 0,
      max: 0.35,
      unit: "factor",
      animatable: true,
      description: "Gradient back-march focusing strength (caustics) or harmonic amplitude (flow).",
    },
    {
      name: "sharpness",
      type: "number",
      default: 3,
      min: 0.5,
      max: 8,
      unit: "factor",
      animatable: true,
      description: "Refractive ridge sharpness (caustics) or crystal facet hardness (shard).",
    },
    {
      name: "speed",
      type: "integer",
      default: 1,
      min: 0,
      max: 8,
      unit: "cycles",
      animatable: false,
      description: "Temporal evolution cycles across frameCount (0 = static texture).",
    },
    {
      name: "flowX",
      type: "number",
      default: 0,
      min: -8,
      max: 8,
      unit: "px/frame",
      animatable: false,
      description: "Additional horizontal drift.",
    },
    {
      name: "flowY",
      type: "number",
      default: 0,
      min: -8,
      max: 8,
      unit: "px/frame",
      animatable: false,
      description: "Additional vertical drift.",
    },
    {
      name: "angle",
      type: "number",
      default: 0,
      min: -180,
      max: 180,
      unit: "deg",
      animatable: true,
      description: "Pattern rotation angle in degrees.",
    },
    {
      name: "loop",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description: "Evolve noise along a closed periodic trajectory for zero-jump seamless looping.",
    },
    {
      name: "contrast",
      type: "number",
      default: 1.15,
      min: 0.2,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Contrast multiplier centered around 0.5.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1.5,
      unit: "factor",
      animatable: true,
      description: "Output brightness multiplier.",
    },
    {
      name: "threshold",
      type: "number",
      default: 0,
      min: 0,
      max: 0.95,
      unit: "factor",
      animatable: true,
      description: "Values below threshold become transparent (ideal for isolated glowing caustic webs).",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const style = params.style as string;
    const scale = params.scale as number;
    const octaves = params.octaves as number;
    const warp = params.warp as number;
    const sharpness = params.sharpness as number;
    const speed = params.speed as number;
    const flowX = params.flowX as number;
    const flowY = params.flowY as number;
    const angleRad = (params.angle as number) * DEG_TO_RAD;
    const loop = params.loop as boolean;
    const contrast = params.contrast as number;
    const brightness = params.brightness as number;
    const threshold = params.threshold as number;

    const baseSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const seedOffX = ((baseSeed & 0xffff) / 65536) * 37.3;
    const seedOffY = (((baseSeed >>> 16) & 0xffff) / 65536) * 43.7;

    const cosA = Math.cos(angleRad);
    const sinA = Math.sin(angleRad);
    const phase = ctx.frameIndex / Math.max(1, ctx.frameCount);
    const theta = loop ? phase * TAU * speed : ctx.frameIndex * 0.12 * speed;

    // Closed 3D orbit for zero-jump seamless temporal evolution
    const orbitR = speed > 0 ? 0.62 : 0;
    const timeU = loop ? Math.cos(theta) * orbitR : theta;
    const timeV = loop ? Math.sin(theta) * orbitR : 0;
    const driftX = loop ? 0 : (flowX * ctx.frameIndex) / scale;
    const driftY = loop ? 0 : (flowY * ctx.frameIndex) / scale;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const rx = (x * cosA - y * sinA) / scale + seedOffX + driftX;
        const ry = (x * sinA + y * cosA) / scale + seedOffY + driftY;

        let raw = 0;
        if (style === "flow") {
          // sh_noise_flow.fsh iterative harmonic domain warp
          let ux = rx * 2.4;
          let uy = ry * 2.4;
          const wScale = Math.max(0.1, warp * 6.25);
          const iters = Math.max(1, octaves + 1);
          for (let i = 1; i <= iters; i++) {
            ux += (0.5 * wScale / i) * Math.sin(i * 3 * uy + theta);
            uy += (0.3 * wScale / i) * Math.cos(i * 3 * ux + theta);
          }
          raw = 0.5 + 0.5 * Math.sin(ux);
        } else if (style === "shard") {
          let amp = 1;
          let ampSum = 0;
          let freq = 1;
          for (let oct = 0; oct < octaves; oct++) {
            const octSeed = (baseSeed + Math.imul(oct + 1, 0x9e3779b1)) >>> 0;
            raw +=
              sampleShardNoise3D(
                rx * freq + timeV * 0.65,
                ry * freq,
                timeU * freq,
                sharpness * 1.6,
                octSeed,
              ) * amp;
            ampSum += amp;
            amp *= 0.5;
            freq *= 2;
          }
          raw = ampSum > 0 ? raw / ampSum : 0.5;
        } else {
          // Default: jaybird refractive Simplex gradient-warped caustics
          let amp = Math.pow(2, octaves - 1) / Math.max(1, Math.pow(2, octaves) - 1);
          let freq = 1;
          let cc = 0;
          for (let oct = 0; oct < octaves; oct++) {
            let px = rx * freq + timeV * 0.55;
            let py = timeU + oct * 3.17;
            let pz = ry * freq;

            let n = snoise3DGrad(px, py, pz);
            px -= warp * n[0];
            py -= warp * n[1];
            pz -= warp * n[2];

            n = snoise3DGrad(px, py, pz);
            px -= warp * n[0];
            py -= warp * n[1];
            pz -= warp * n[2];

            n = snoise3DGrad(px, py, pz);
            cc += Math.exp(n[3] * sharpness - sharpness * 0.5) * amp;
            amp *= 0.5;
            freq *= 2;
          }
          raw = clamp01(cc * 0.72);
        }

        const shaped = clamp01((raw - 0.5) * contrast + 0.5);
        if (shaped < threshold) continue;
        const norm =
          threshold > 0 ? clamp01((shaped - threshold) / (1 - threshold)) : shaped;
        const lum = unitToByte(clamp01(norm * brightness));
        const o = (y * width + x) * 4;
        out[o] = lum;
        out[o + 1] = lum;
        out[o + 2] = lum;
        out[o + 3] = 255;
      }
    }

    return out;
  },
};
