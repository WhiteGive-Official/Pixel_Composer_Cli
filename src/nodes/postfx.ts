import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const TAU = Math.PI * 2;

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) {
      h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    } else if (max === g) {
      h = ((b - r) / d + 2) / 6;
    } else {
      h = ((r - g) / d + 4) / 6;
    }
  }
  const s = max > 1e-6 ? d / max : 0;
  return [h, s, max];
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const hh = ((h % 1) + 1) % 1;
  const i = Math.floor(hh * 6);
  const f = hh * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0:
      return [v, t, p];
    case 1:
      return [q, v, p];
    case 2:
      return [p, v, t];
    case 3:
      return [p, q, v];
    case 4:
      return [t, p, v];
    default:
      return [v, p, q];
  }
}

function wrapCoord(coord: number, limit: number, boundary: string): number {
  if (coord >= 0 && coord < limit) return coord;
  if (boundary === "clamp") {
    return coord < 0 ? 0 : limit - 1;
  }
  if (boundary === "wrap") {
    const m = coord % limit;
    return m < 0 ? m + limit : m === 0 ? 0 : m;
  }
  return -1;
}

function sampleBilinearChannel(
  src: Uint8Array,
  width: number,
  height: number,
  fx: number,
  fy: number,
  ch: number,
  boundary: string,
): number {
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;

  const sample = (ix: number, iy: number): number => {
    const sx = wrapCoord(ix, width, boundary);
    const sy = wrapCoord(iy, height, boundary);
    if (sx < 0 || sy < 0) return 0;
    return src[(sy * width + sx) * 4 + ch]!;
  };

  const v00 = sample(x0, y0);
  const v10 = sample(x0 + 1, y0);
  const v01 = sample(x0, y0 + 1);
  const v11 = sample(x0 + 1, y0 + 1);
  const top = v00 + (v10 - v00) * tx;
  const bot = v01 + (v11 - v01) * tx;
  return top + (bot - top) * ty;
}

export const reflectNode: NodeSpec = {
  type: "reflect",
  summary:
    "Mirror the upper scene below a water horizon line with depth-progressive animated ripples, atmospheric mist haze, and specular sun glints.",
  inputs: [{ name: "image", description: "Source landscape RGBA8 image." }],
  params: [
    {
      name: "horizonY",
      type: "number",
      default: 0.78,
      min: 0.1,
      max: 0.95,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical waterline position (pixels above stay untouched).",
    },
    {
      name: "squish",
      type: "number",
      default: 1,
      min: 0.3,
      max: 2,
      unit: "factor",
      animatable: false,
      description: "Vertical reflection compression (>1 stretches reflection, <1 compresses more sky into water).",
    },
    {
      name: "waveAmp",
      type: "number",
      default: 4,
      min: 0,
      max: 24,
      unit: "px",
      animatable: true,
      description: "Maximum horizontal ripple displacement near the bottom of the water.",
    },
    {
      name: "waveFreq",
      type: "number",
      default: 3.5,
      min: 0.5,
      max: 12,
      unit: "factor",
      animatable: false,
      description: "Vertical spatial frequency of water wave bands.",
    },
    {
      name: "waveSpeed",
      type: "integer",
      default: 1,
      min: 0,
      max: 8,
      unit: "cycles",
      animatable: false,
      description: "Wave phase cycles per animation loop (0 = static reflection).",
    },
    {
      name: "loop",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description: "Loop wave and specular glint phases seamlessly across frameCount.",
    },
    {
      name: "dampening",
      type: "number",
      default: 0.28,
      min: 0,
      max: 0.9,
      unit: "factor",
      animatable: true,
      description: "Progressive water darkening toward the bottom foreground.",
    },
    {
      name: "haze",
      type: "number",
      default: 0.25,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Atmospheric mist softness near the horizon waterline.",
    },
    {
      name: "hazeHeight",
      type: "number",
      default: 0.22,
      min: 0.02,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Relative depth of horizon mist band inside the water region.",
    },
    {
      name: "glintStrength",
      type: "number",
      default: 0.55,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Intensity of horizontal pixel-art specular sun shimmer dashes on the water.",
    },
    {
      name: "glintX",
      type: "number",
      default: 0.24,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Normalized X center of the specular reflection shimmer column.",
    },
    {
      name: "glintWidth",
      type: "number",
      default: 0.34,
      min: 0.05,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Normalized horizontal spread of water glints.",
    },
    {
      name: "horizonLine",
      type: "number",
      default: 0.3,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Subtle 1px luminous waterline accent right along horizonY.",
    },
    {
      name: "rippleStyle",
      type: "enum",
      default: "wavy",
      values: ["wavy", "glassy"],
      unit: "none",
      animatable: false,
      description:
        "wavy = continuous sinusoidal water ripples; glassy = calm crystal-clear mirror reflection with subtle sparse micro-shears and crisp 1px horizontal pixel shimmer dashes.",
    },
    {
      name: "rippleContrast",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description:
        "Subtle staggered 1px horizontal wavelet trough/crest accents across the water surface for painterly pixel-art texture.",
    },
    {
      name: "glintWarmth",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description:
        "Color temperature shift of specular water glints (<0 cool silver-blue moonlight, >0 warm golden sunset).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const out = new Uint8Array(src);

    const horizonY = params.horizonY as number;
    const squish = params.squish as number;
    const waveAmp = params.waveAmp as number;
    const waveFreq = params.waveFreq as number;
    const waveSpeed = params.waveSpeed as number;
    const loop = params.loop as boolean;
    const dampening = params.dampening as number;
    const haze = params.haze as number;
    const hazeHeight = params.hazeHeight as number;
    const glintStrength = params.glintStrength as number;
    const glintX = params.glintX as number;
    const glintWidth = params.glintWidth as number;
    const horizonLine = params.horizonLine as number;
    const rippleStyle = params.rippleStyle as string;
    const rippleContrast = (params.rippleContrast as number | undefined) ?? 0;
    const glintWarmth = (params.glintWarmth as number | undefined) ?? 0;
    const glassy = rippleStyle === "glassy";

    const horizonRow = Math.max(1, Math.min(height - 1, Math.round(horizonY * (height - 1))));
    const waterRows = Math.max(1, height - horizonRow);
    const seed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;

    // Sample average RGB directly above horizon for coherent atmospheric water mist.
    let avgR = 0;
    let avgG = 0;
    let avgB = 0;
    let avgCount = 0;
    const sampleRow = horizonRow - 1;
    for (let x = 0; x < width; x++) {
      const so = (sampleRow * width + x) * 4;
      if (src[so + 3]! === 0) continue;
      avgR += src[so]!;
      avgG += src[so + 1]!;
      avgB += src[so + 2]!;
      avgCount++;
    }
    const hazeR = avgCount > 0 ? avgR / avgCount : 120;
    const hazeG = avgCount > 0 ? avgG / avgCount : 160;
    const hazeB = avgCount > 0 ? avgB / avgCount : 160;

    const phase = loop
      ? (ctx.frameIndex / Math.max(1, ctx.frameCount)) * TAU * waveSpeed
      : ctx.frameIndex * 0.45 * waveSpeed;
    const invW = width > 1 ? 1 / (width - 1) : 0;

    for (let y = horizonRow; y < height; y++) {
      const depth = y - horizonRow;
      const depthNorm = depth / Math.max(1, waterRows - 1);
      const srcY = Math.max(
        0,
        Math.min(horizonRow - 1, horizonRow - 1 - Math.floor(depth / squish)),
      );

      const ampHere = waveAmp * (0.12 + 0.88 * Math.pow(depthNorm, 0.82));
      const darkMul = 1 - dampening * Math.pow(depthNorm, 0.72);
      const mistHere =
        haze > 0 ? haze * Math.exp(-depthNorm / Math.max(0.02, hazeHeight)) : 0;

      // In glassy mode, most scanlines are crystal-clear mirror with sparse calm 1-2px row shears
      const rowHash = glassy ? hash2D(0, depth, seed ^ 0x51a7) : 0;
      const glassyRowShear =
        glassy && ampHere > 0 && rowHash > 0.62
          ? ampHere *
            0.34 *
            Math.sin(depth * waveFreq * 0.55 + phase + rowHash * TAU)
          : 0;

      for (let x = 0; x < width; x++) {
        const nx = x * invW;
        let wobble: number;
        if (glassy) {
          wobble =
            ampHere > 0
              ? glassyRowShear +
                ampHere *
                  0.14 *
                  Math.sin(depth * waveFreq * 0.85 - phase + x * 0.045)
              : 0;
        } else {
          wobble =
            ampHere > 0
              ? ampHere *
                (0.65 * Math.sin(depth * waveFreq * 0.35 + phase + x * 0.025) +
                  0.35 * Math.sin(depth * waveFreq * 0.72 - phase * 2 + x * 0.065))
              : 0;
        }
        const srcX = Math.max(0, Math.min(width - 1, Math.round(x + wobble)));
        const so = (srcY * width + srcX) * 4;
        const o = (y * width + x) * 4;

        const sa = src[so + 3]!;
        let r = src[so]! * darkMul;
        let g = src[so + 1]! * darkMul;
        let b = src[so + 2]! * darkMul;

        // Subtle cool water absorption shift in deeper reflections
        r *= 1 - depthNorm * 0.06;
        b = Math.min(255, b * (1 + depthNorm * 0.05));

        if (mistHere > 0) {
          r = r + (hazeR - r) * mistHere;
          g = g + (hazeG - g) * mistHere;
          b = b + (hazeB - b) * mistHere;
        }

        // Crisp 1px horizon glare line
        if (depth === 0 && horizonLine > 0) {
          const sunProx = clamp01(1 - Math.abs(nx - glintX) / Math.max(0.08, glintWidth));
          const lineLift = horizonLine * (0.28 + 0.72 * sunProx);
          r = r + (255 - r) * lineLift;
          g = g + (252 - g) * lineLift;
          b = b + (232 - b) * lineLift;
        }

        // Animated horizontal pixel-art specular sparkles
        if (glintStrength > 0) {
          if (glassy) {
            // 1) Crisp sparse 1px-tall, 2-6px-wide horizontal sky-shimmer dashes across the whole lake
            const dashW = Math.max(2, Math.round(2 + depthNorm * 4));
            const cellX = Math.floor(x / dashW);
            const hCell = hash2D(cellX, depth, seed);
            const hSub = hash2D(cellX + 37, depth, seed ^ 0x9999);
            const hPhase = hash2D(cellX + 131, depth + 59, seed ^ 0x41c64e6d);
            const inDash = (x % dashW) < Math.max(1, Math.round(dashW * (0.45 + hSub * 0.45)));
            if (inDash) {
              const twinkle = 0.5 + 0.5 * Math.sin(phase + hPhase * TAU);
              const xDist = Math.abs(nx - glintX) / Math.max(0.06, glintWidth * (0.55 + 0.65 * depthNorm));
              const inColumn = xDist < 1 ? Math.pow(1 - xDist, 1.5) : 0;
              // Ambient glassy dashes across water + stronger luminous shimmer under sun/moon
              const ambientHit =
                hCell > 0.945 - glintStrength * 0.035 && twinkle > 0.58
                  ? clamp01(0.32 + (twinkle - 0.58) * 1.1) * glintStrength
                  : 0;
              const colHit =
                inColumn > 0.15 && hCell > 0.84 - glintStrength * 0.14 && twinkle > 0.52
                  ? clamp01(inColumn * (0.38 + (twinkle - 0.52) * 1.15) * glintStrength)
                  : 0;
              const hit = Math.max(ambientHit, colHit);
              if (hit > 0.02) {
                let targetR = colHit >= ambientHit ? 255 : Math.min(255, hazeR * 1.18 + 42);
                let targetG = colHit >= ambientHit ? 250 : Math.min(255, hazeG * 1.18 + 42);
                let targetB = colHit >= ambientHit ? 236 : Math.min(255, hazeB * 1.2 + 48);
                if (glintWarmth !== 0) {
                  if (glintWarmth > 0) {
                    targetR = targetR + (255 - targetR) * glintWarmth * 0.7;
                    targetG = targetG + (240 - targetG) * glintWarmth * 0.55;
                    targetB = targetB + (188 - targetB) * glintWarmth * 0.65;
                  } else {
                    const cool = -glintWarmth;
                    targetR = targetR + (208 - targetR) * cool * 0.6;
                    targetG = targetG + (232 - targetG) * cool * 0.5;
                    targetB = targetB + (255 - targetB) * cool * 0.7;
                  }
                }
                r = r + (targetR - r) * hit;
                g = g + (targetG - g) * hit;
                b = b + (targetB - b) * hit;
              }
            }
          } else {
            const spreadHere = glintWidth * (0.45 + 0.85 * depthNorm);
            const xDist = Math.abs(nx - glintX) / Math.max(0.04, spreadHere);
            if (xDist < 1) {
              const env = Math.pow(1 - xDist, 1.7) * (1 - depthNorm * 0.45);
              const dashLen = Math.max(2, Math.round(3 + depthNorm * 5));
              const cellX = Math.floor((x + wobble * 0.5) / dashLen);
              const hCell = hash2D(cellX, depth, seed);
              const twinkle =
                0.5 + 0.5 * Math.sin(phase + hCell * TAU + depth * 0.9);
              const spark = env * twinkle;
              // Blazing unbroken glare directly below the sun near horizon + crisp scattered dashes below
              const nearGlare = depth <= 2 && xDist < 0.45 ? (1 - depth / 3) * (1 - xDist / 0.45) : 0;
              const hit =
                nearGlare > 0.2
                  ? clamp01(nearGlare * glintStrength * 1.15)
                  : spark > 0.62 - glintStrength * 0.22 && hCell > 0.48
                    ? clamp01((spark - 0.35) * glintStrength * 1.5)
                    : 0;
              if (hit > 0) {
                let targetR = 255;
                let targetG = 249;
                let targetB = 226;
                if (glintWarmth > 0) {
                  targetG = 249 - glintWarmth * 16;
                  targetB = 226 - glintWarmth * 46;
                } else if (glintWarmth < 0) {
                  const cool = -glintWarmth;
                  targetR = 255 - cool * 45;
                  targetG = 249 - cool * 14;
                  targetB = 226 + cool * 29;
                }
                r = r + (targetR - r) * hit;
                g = g + (targetG - g) * hit;
                b = b + (targetB - b) * hit;
              }
            }
          }
        }

        // Optional staggered 1px horizontal painterly wavelet texture (dark micro-troughs + subtle light lips)
        if (rippleContrast > 0 && depth > 1) {
          const waveLen = Math.max(4, Math.round(5 + depthNorm * 11));
          const wCell = Math.floor((x + (depth & 1) * Math.floor(waveLen * 0.5)) / waveLen);
          const hW = hash2D(wCell, depth, seed ^ 0x2f6e2b1);
          const localX = ((x + (depth & 1) * Math.floor(waveLen * 0.5)) % waveLen) / waveLen;
          const dashOn = localX > 0.14 && localX < 0.72 + (hW - 0.5) * 0.24;
          if (dashOn) {
            const wavePhase = Math.sin(phase + hW * TAU + depth * 0.6);
            const depthWeight = 0.28 + 0.72 * Math.pow(depthNorm, 0.75);
            if (hW > 0.86 && wavePhase > 0.1) {
              const dark = rippleContrast * depthWeight * 0.24 * (0.5 + 0.5 * wavePhase);
              r *= 1 - dark;
              g *= 1 - dark * 0.94;
              b *= 1 - dark * 0.82;
            } else if (hW < 0.08 && wavePhase < -0.15) {
              const lift = rippleContrast * depthWeight * 0.16 * (0.5 - 0.5 * wavePhase);
              r = r + (242 - r) * lift;
              g = g + (240 - g) * lift;
              b = b + (238 - b) * lift;
            }
          }
        }

        out[o] = Math.max(0, Math.min(255, Math.round(r)));
        out[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
        out[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
        out[o + 3] = sa > 0 ? sa : 255;
      }
    }

    return out;
  },
};

export const bloomNode: NodeSpec = {
  type: "bloom",
  summary:
    "Extract bright highlights above a threshold and apply a fast large-radius separable Gaussian optical bloom with saturation and warmth control.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "threshold",
      type: "number",
      default: 0.68,
      min: 0,
      max: 0.99,
      unit: "factor",
      animatable: true,
      description: "Luminance cutoff above which pixels emit optical bloom.",
    },
    {
      name: "knee",
      type: "number",
      default: 0.15,
      min: 0,
      max: 0.5,
      unit: "factor",
      animatable: false,
      description: "Soft transition width around threshold to avoid harsh bloom clipping.",
    },
    {
      name: "radius",
      type: "integer",
      default: 12,
      min: 1,
      max: 48,
      unit: "px",
      animatable: false,
      description: "Separable Gaussian bloom blur radius in pixels.",
    },
    {
      name: "intensity",
      type: "number",
      default: 0.75,
      min: 0,
      max: 2.5,
      unit: "factor",
      animatable: true,
      description: "Bloom strength multiplier.",
    },
    {
      name: "saturation",
      type: "number",
      default: 1.1,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: false,
      description: "Color saturation multiplier applied to the bloom halo.",
    },
    {
      name: "warmth",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Tint shift on bloom glow (<0 cool cyan, >0 warm golden).",
    },
    {
      name: "blendMode",
      type: "enum",
      default: "screen",
      values: ["screen", "add"],
      unit: "none",
      animatable: false,
      description: "How bloom is composited onto the source image (screen avoids harsh clipping).",
    },
    {
      name: "bloomOnly",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "When true, outputs only the isolated blurred bloom halo.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const threshold = params.threshold as number;
    const knee = params.knee as number;
    const radius = params.radius as number;
    const intensity = params.intensity as number;
    const saturation = params.saturation as number;
    const warmth = params.warmth as number;
    const blendMode = params.blendMode as string;
    const bloomOnly = params.bloomOnly as boolean;

    if (intensity <= 0 && !bloomOnly) {
      return new Uint8Array(src);
    }

    const pixelCount = width * height;
    const bright = new Float32Array(pixelCount * 3);

    // 1. Bright-pass extraction (Pixel Composer style threshold mask with smooth knee)
    for (let i = 0; i < pixelCount; i++) {
      const o = i * 4;
      const a = src[o + 3]! / 255;
      if (a <= 0) continue;
      const r = src[o]! / 255;
      const g = src[o + 1]! / 255;
      const b = src[o + 2]! / 255;
      const lum = luminance(src[o]!, src[o + 1]!, src[o + 2]!);

      let pass = 0;
      if (knee > 0) {
        const lo = Math.max(0, threshold - knee);
        const hi = Math.min(1, threshold + knee);
        pass = smoothstep(clamp01((lum - lo) / Math.max(1e-4, hi - lo)));
      } else {
        pass = lum >= threshold ? 1 : 0;
      }
      if (pass <= 0.001) continue;

      const scale = pass * a;
      const bo = i * 3;
      bright[bo] = r * scale;
      bright[bo + 1] = g * scale;
      bright[bo + 2] = b * scale;
    }

    // 2. Precompute normalized 1D Gaussian kernel
    const sigma = Math.max(0.8, radius * 0.42);
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    const weights = new Float32Array(radius + 1);
    let wSum = 1;
    weights[0] = 1;
    for (let k = 1; k <= radius; k++) {
      const w = Math.exp(-(k * k) * invTwoSigmaSq);
      weights[k] = w;
      wSum += 2 * w;
    }
    const invWSum = 1 / wSum;
    for (let k = 0; k <= radius; k++) {
      weights[k] = weights[k]! * invWSum;
    }

    // 3. Horizontal separable pass
    const horiz = new Float32Array(pixelCount * 3);
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        const cIdx = (rowOff + x) * 3;
        const w0 = weights[0]!;
        sr += bright[cIdx]! * w0;
        sg += bright[cIdx + 1]! * w0;
        sb += bright[cIdx + 2]! * w0;

        for (let k = 1; k <= radius; k++) {
          const wk = weights[k]!;
          const xL = x - k < 0 ? 0 : x - k;
          const xR = x + k >= width ? width - 1 : x + k;
          const iL = (rowOff + xL) * 3;
          const iR = (rowOff + xR) * 3;
          sr += (bright[iL]! + bright[iR]!) * wk;
          sg += (bright[iL + 1]! + bright[iR + 1]!) * wk;
          sb += (bright[iL + 2]! + bright[iR + 2]!) * wk;
        }
        horiz[cIdx] = sr;
        horiz[cIdx + 1] = sg;
        horiz[cIdx + 2] = sb;
      }
    }

    // 4. Vertical separable pass + saturation/warmth + composite
    const out = createEmptyImage(width, height);
    const warmR = 1 + warmth * 0.24;
    const warmG = 1 + warmth * 0.06;
    const warmB = 1 - warmth * 0.24;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        const cIdx = (y * width + x) * 3;
        const w0 = weights[0]!;
        sr += horiz[cIdx]! * w0;
        sg += horiz[cIdx + 1]! * w0;
        sb += horiz[cIdx + 2]! * w0;

        for (let k = 1; k <= radius; k++) {
          const wk = weights[k]!;
          const yU = y - k < 0 ? 0 : y - k;
          const yD = y + k >= height ? height - 1 : y + k;
          const iU = (yU * width + x) * 3;
          const iD = (yD * width + x) * 3;
          sr += (horiz[iU]! + horiz[iD]!) * wk;
          sg += (horiz[iU + 1]! + horiz[iD + 1]!) * wk;
          sb += (horiz[iU + 2]! + horiz[iD + 2]!) * wk;
        }

        // Saturation & warmth tint on glow halo
        const bLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
        const br = clamp01((bLum + (sr - bLum) * saturation) * warmR * intensity);
        const bg = clamp01((bLum + (sg - bLum) * saturation) * warmG * intensity);
        const bb = clamp01((bLum + (sb - bLum) * saturation) * warmB * intensity);

        const o = (y * width + x) * 4;
        if (bloomOnly) {
          const ba = Math.max(br, bg, bb);
          if (ba <= 0.002) continue;
          out[o] = unitToByte(br);
          out[o + 1] = unitToByte(bg);
          out[o + 2] = unitToByte(bb);
          out[o + 3] = unitToByte(ba);
          continue;
        }

        const sa = src[o + 3]! / 255;
        const glowPeak = Math.max(br, bg, bb);
        if (sa <= 0 && glowPeak <= 0.002) continue;

        const r0 = src[o]! / 255;
        const g0 = src[o + 1]! / 255;
        const b0 = src[o + 2]! / 255;

        const outA = clamp01(sa + glowPeak * (1 - sa));
        let outR: number;
        let outG: number;
        let outB: number;

        if (blendMode === "add") {
          outR = clamp01(r0 * sa + br);
          outG = clamp01(g0 * sa + bg);
          outB = clamp01(b0 * sa + bb);
        } else {
          // screen in premultiplied-safe range
          const pR = r0 * sa;
          const pG = g0 * sa;
          const pB = b0 * sa;
          outR = 1 - (1 - pR) * (1 - br);
          outG = 1 - (1 - pG) * (1 - bg);
          outB = 1 - (1 - pB) * (1 - bb);
        }

        out[o] = unitToByte(outA > 1e-4 ? outR / outA : 0);
        out[o + 1] = unitToByte(outA > 1e-4 ? outG / outA : 0);
        out[o + 2] = unitToByte(outA > 1e-4 ? outB / outA : 0);
        out[o + 3] = unitToByte(outA);
      }
    }

    return out;
  },
};

export const chromaticAberrationNode: NodeSpec = {
  type: "chromaticAberration",
  summary:
    "Apply optical lens chromatic aberration by offsetting red and blue channels radially from an optical center or horizontally.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "mode",
      type: "enum",
      default: "radial",
      values: ["radial", "horizontal"],
      unit: "none",
      animatable: false,
      description: "radial increases fringe toward image corners; horizontal shifts R/B uniformly along X.",
    },
    {
      name: "strength",
      type: "number",
      default: 2,
      min: -16,
      max: 16,
      unit: "px",
      animatable: true,
      description: "Maximum channel separation in pixels.",
    },
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Normalized lens center X coordinate for radial mode.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Normalized lens center Y coordinate for radial mode.",
    },
    {
      name: "intensity",
      type: "number",
      default: 0.75,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Blend mix between original image and chromatic aberration output.",
    },
    {
      name: "falloff",
      type: "number",
      default: 1,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: false,
      description: "Radial edge weighting exponent in radial mode (higher keeps center crisp).",
    },
    {
      name: "boundary",
      type: "enum",
      default: "clamp",
      values: ["clamp", "transparent", "wrap"],
      unit: "none",
      animatable: false,
      description: "Out-of-bounds channel sampling mode.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const mode = params.mode as string;
    const strength = params.strength as number;
    const cx = params.cx as number;
    const cy = params.cy as number;
    const intensity = params.intensity as number;
    const falloff = params.falloff as number;
    const boundary = params.boundary as string;

    if (strength === 0 || intensity <= 0) {
      return new Uint8Array(src);
    }

    const out = createEmptyImage(width, height);
    const invW = width > 1 ? 1 / (width - 1) : 0;
    const invH = height > 1 ? 1 / (height - 1) : 0;

    for (let y = 0; y < height; y++) {
      const ny = y * invH;
      const dy = (ny - cy) * 2;
      for (let x = 0; x < width; x++) {
        let ox = strength;
        let oy = 0;
        if (mode === "radial") {
          const nx = x * invW;
          const dx = (nx - cx) * 2;
          const dist = Math.hypot(dx, dy);
          if (dist > 1e-5) {
            const mag = Math.pow(dist, 1 + falloff) * strength * 0.5;
            ox = (dx / dist) * mag;
            oy = (dy / dist) * mag;
          } else {
            ox = 0;
            oy = 0;
          }
        }

        const o = (y * width + x) * 4;
        const r0 = src[o]!;
        const g0 = src[o + 1]!;
        const b0 = src[o + 2]!;
        const a0 = src[o + 3]!;

        const rShift = sampleBilinearChannel(src, width, height, x - ox, y - oy, 0, boundary);
        const bShift = sampleBilinearChannel(src, width, height, x + ox, y + oy, 2, boundary);
        const aR = sampleBilinearChannel(src, width, height, x - ox, y - oy, 3, boundary);
        const aB = sampleBilinearChannel(src, width, height, x + ox, y + oy, 3, boundary);

        const outA = Math.max(a0, Math.round(a0 + (Math.max(aR, aB) - a0) * intensity));
        if (outA <= 0) continue;

        out[o] = Math.max(0, Math.min(255, Math.round(r0 + (rShift - r0) * intensity)));
        out[o + 1] = g0;
        out[o + 2] = Math.max(0, Math.min(255, Math.round(b0 + (bShift - b0) * intensity)));
        out[o + 3] = Math.min(255, outA);
      }
    }

    return out;
  },
};

export const vignetteNode: NodeSpec = {
  type: "vignette",
  summary:
    "Frame a scene with a smooth radial cinematic vignette around an adjustable focal center without hard seams.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "strength",
      type: "number",
      default: 0.45,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Maximum edge darkening opacity.",
    },
    {
      name: "radius",
      type: "number",
      default: 0.65,
      min: 0.1,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Clear inner focal radius before vignette darkening starts.",
    },
    {
      name: "softness",
      type: "number",
      default: 0.45,
      min: 0.05,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Transition smoothness from clear center to darkened edges.",
    },
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Normalized focal X center (shift toward sun corner to keep sun glare bright).",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Normalized focal Y center.",
    },
    {
      name: "warmth",
      type: "number",
      default: -0.15,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Shadow color tint at corners (<0 cool dark teal, 0 black, >0 warm dark umber).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const strength = params.strength as number;
    if (strength <= 0) {
      return new Uint8Array(src);
    }

    const radius = params.radius as number;
    const softness = params.softness as number;
    const cx = params.cx as number;
    const cy = params.cy as number;
    const warmth = params.warmth as number;

    const tintR = warmth > 0 ? warmth * 26 : Math.max(0, 4 + warmth * -2);
    const tintG = warmth < 0 ? -warmth * 22 : warmth * 12;
    const tintB = warmth < 0 ? -warmth * 28 : 4;

    const out = createEmptyImage(width, height);
    const invW = width > 1 ? 1 / (width - 1) : 0;
    const invH = height > 1 ? 1 / (height - 1) : 0;

    for (let y = 0; y < height; y++) {
      const dy = (y * invH - cy) * 2;
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const a = src[o + 3]!;
        if (a === 0) continue;

        const dx = (x * invW - cx) * 2;
        const dist = Math.hypot(dx, dy);
        const vig = smoothstep(clamp01((dist - radius) / Math.max(0.02, softness))) * strength;

        const r = src[o]! * (1 - vig) + tintR * vig;
        const g = src[o + 1]! * (1 - vig) + tintG * vig;
        const b = src[o + 2]! * (1 - vig) + tintB * vig;

        out[o] = Math.max(0, Math.min(255, Math.round(r)));
        out[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
        out[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
        out[o + 3] = a;
      }
    }

    return out;
  },
};

export const colorAdjustNode: NodeSpec = {
  type: "colorAdjust",
  summary:
    "Color-grade an image with exposure, brightness, contrast, HSV hue/saturation, warm/cool temperature, and green/magenta tint.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "brightness",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Additive brightness offset.",
    },
    {
      name: "contrast",
      type: "number",
      default: 1,
      min: 0,
      max: 3,
      unit: "factor",
      animatable: true,
      description: "Contrast multiplier centered at 0.5.",
    },
    {
      name: "exposure",
      type: "number",
      default: 1,
      min: 0,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Exposure multiplier.",
    },
    {
      name: "saturation",
      type: "number",
      default: 1,
      min: 0,
      max: 3,
      unit: "factor",
      animatable: true,
      description: "HSV saturation scale.",
    },
    {
      name: "hue",
      type: "number",
      default: 0,
      min: -180,
      max: 180,
      unit: "deg",
      animatable: true,
      description: "HSV hue rotation in degrees.",
    },
    {
      name: "temperature",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Color temperature shift (<0 cooler cyan-blue, >0 warmer amber-gold).",
    },
    {
      name: "tint",
      type: "number",
      default: 0,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Green/magenta tint shift (<0 emerald green, >0 rose magenta).",
    },
    {
      name: "alpha",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Opacity multiplier applied to image alpha.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const brightness = params.brightness as number;
    const contrast = params.contrast as number;
    const exposure = params.exposure as number;
    const saturation = params.saturation as number;
    const hueShift = (params.hue as number) / 360;
    const temperature = params.temperature as number;
    const tint = params.tint as number;
    const alphaMul = params.alpha as number;

    if (
      brightness === 0 &&
      contrast === 1 &&
      exposure === 1 &&
      saturation === 1 &&
      hueShift === 0 &&
      temperature === 0 &&
      tint === 0 &&
      alphaMul === 1
    ) {
      return new Uint8Array(src);
    }

    const out = createEmptyImage(width, height);
    const needHsv = saturation !== 1 || hueShift !== 0;

    for (let i = 0; i < out.length; i += 4) {
      const aByte = src[i + 3]!;
      if (aByte === 0) continue;
      const outA = unitToByte((aByte / 255) * alphaMul);
      if (outA === 0) continue;

      let r = clamp01(((src[i]! / 255 - 0.5) * contrast + 0.5 + brightness) * exposure);
      let g = clamp01(((src[i + 1]! / 255 - 0.5) * contrast + 0.5 + brightness) * exposure);
      let b = clamp01(((src[i + 2]! / 255 - 0.5) * contrast + 0.5 + brightness) * exposure);

      if (needHsv) {
        const [h, s, v] = rgbToHsv(r, g, b);
        const [nr, ng, nb] = hsvToRgb(h + hueShift, clamp01(s * saturation), v);
        r = nr;
        g = ng;
        b = nb;
      }

      if (temperature !== 0 || tint !== 0) {
        r = clamp01(r + temperature * 0.14 + tint * 0.08);
        g = clamp01(g + temperature * 0.03 - tint * 0.12);
        b = clamp01(b - temperature * 0.14 + tint * 0.08);
      }

      out[i] = unitToByte(r);
      out[i + 1] = unitToByte(g);
      out[i + 2] = unitToByte(b);
      out[i + 3] = outA;
    }

    return out;
  },
};
