import {
  bayerThreshold,
  byteToUnit,
  clamp01,
  createEmptyImage,
  getContextDims,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec, PaletteRgb } from "./types.ts";

export const outlineNode: NodeSpec = {
  type: "outline",
  summary: "Draw a crisp pixel outline around the foreground silhouette.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "width",
      type: "integer",
      default: 1,
      min: 1,
      max: 6,
      unit: "px",
      animatable: false,
      description: "Outline thickness in pixels.",
    },
    {
      name: "brightness",
      type: "number",
      default: 0.2,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Outline grayscale luminance (maps cleanly to dark palette stop when colorized).",
    },
    {
      name: "alpha",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Outline opacity.",
    },
    {
      name: "threshold",
      type: "number",
      default: 0.1,
      min: 0.01,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Alpha threshold distinguishing foreground pixels from background.",
    },
    {
      name: "mode",
      type: "enum",
      default: "four",
      values: ["four", "eight"],
      unit: "none",
      animatable: false,
      description: "Neighborhood metric: 4-way (Manhattan) or 8-way (Chebyshev).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const out = new Uint8Array(src);
    const width = params.width as number;
    const lum = unitToByte(params.brightness as number);
    const alphaByte = unitToByte(params.alpha as number);
    const threshByte = Math.max(1, Math.round((params.threshold as number) * 255));
    const useEight = params.mode === "eight";
    const { width: w, height: h } = getContextDims(ctx);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (src[o + 3]! >= threshByte) continue;

        let hit = false;
        for (let dy = -width; dy <= width && !hit; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -width; dx <= width; dx++) {
            if (dx === 0 && dy === 0) continue;
            if (!useEight && Math.abs(dx) + Math.abs(dy) > width) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            if (src[(ny * w + nx) * 4 + 3]! >= threshByte) {
              hit = true;
              break;
            }
          }
        }

        if (hit && alphaByte > 0) {
          out[o] = lum;
          out[o + 1] = lum;
          out[o + 2] = lum;
          out[o + 3] = alphaByte;
        }
      }
    }
    return out;
  },
};

export const glowNode: NodeSpec = {
  type: "glow",
  summary: "Add a radial soft glow halo around visible pixels without modifying input.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "radius",
      type: "integer",
      default: 2,
      min: 1,
      max: 12,
      unit: "px",
      animatable: false,
      description: "Glow kernel radius in pixels.",
    },
    {
      name: "intensity",
      type: "number",
      default: 0.8,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: true,
      description: "Glow strength multiplier.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const radius = params.radius as number;
    const intensity = params.intensity as number;
    if (intensity <= 0) {
      return new Uint8Array(src);
    }

    // Precompute normalized circular kernel weights.
    const kernel: Array<{ dx: number; dy: number; w: number }> = [];
    let weightSum = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const d = Math.hypot(dx, dy);
        if (d > radius + 0.01) continue;
        const w = Math.pow(1 - d / (radius + 0.5), 1.6);
        kernel.push({ dx, dy, w });
        weightSum += w;
      }
    }

    const out = createEmptyImage(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumA = 0;

        for (let k = 0; k < kernel.length; k++) {
          const entry = kernel[k]!;
          const nx = x + entry.dx;
          const ny = y + entry.dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const so = (ny * width + nx) * 4;
          const sa = src[so + 3]! / 255;
          if (sa === 0) continue;
          const wa = entry.w * sa;
          sumR += (src[so]! / 255) * wa;
          sumG += (src[so + 1]! / 255) * wa;
          sumB += (src[so + 2]! / 255) * wa;
          sumA += wa;
        }

        const glowA = clamp01((sumA / weightSum) * intensity * 1.45);
        const o = (y * width + x) * 4;
        const srcA = src[o + 3]! / 255;

        if (glowA <= 0.002 && srcA <= 0) continue;

        const glowR = sumA > 0 ? clamp01(sumR / sumA) : 0;
        const glowG = sumA > 0 ? clamp01(sumG / sumA) : 0;
        const glowB = sumA > 0 ? clamp01(sumB / sumA) : 0;

        const srcR = src[o]! / 255;
        const srcG = src[o + 1]! / 255;
        const srcB = src[o + 2]! / 255;

        // Composite source over glow in premultiplied space, then un-premultiply.
        const outA = clamp01(srcA + glowA * (1 - srcA));
        if (outA <= 0.002) continue;

        const pR = clamp01(srcR * srcA + glowR * glowA * (1 - srcA) * (1 + intensity * 0.25));
        const pG = clamp01(srcG * srcA + glowG * glowA * (1 - srcA) * (1 + intensity * 0.25));
        const pB = clamp01(srcB * srcA + glowB * glowA * (1 - srcA) * (1 + intensity * 0.25));

        out[o] = unitToByte(pR / outA);
        out[o + 1] = unitToByte(pG / outA);
        out[o + 2] = unitToByte(pB / outA);
        out[o + 3] = unitToByte(outA);
      }
    }
    return out;
  },
};

export const blendNode: NodeSpec = {
  type: "blend",
  summary: "Composite a layer image onto a base image in non-premultiplied RGBA8.",
  inputs: [
    { name: "base", description: "Bottom RGBA8 image." },
    { name: "layer", description: "Top RGBA8 image." },
  ],
  params: [
    {
      name: "mode",
      type: "enum",
      default: "normal",
      values: [
        "normal",
        "add",
        "multiply",
        "screen",
        "overlay",
        "softLight",
        "hardLight",
        "darken",
        "lighten",
        "subtract",
        "colorDodge",
      ],
      unit: "none",
      animatable: false,
      description: "Blend mode used to composite layer over base.",
    },
    {
      name: "opacity",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Opacity multiplier applied to the layer image.",
    },
  ],
  run(inputs, params, ctx) {
    const base = inputs.base!;
    const layer = inputs.layer!;
    const mode = params.mode as string;
    const opacity = params.opacity as number;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    for (let i = 0; i < out.length; i += 4) {
      const ba = base[i + 3]! / 255;
      const la = (layer[i + 3]! / 255) * opacity;

      if (ba === 0 && la === 0) continue;

      const br = base[i]! / 255;
      const bg = base[i + 1]! / 255;
      const bb = base[i + 2]! / 255;

      const lr = layer[i]! / 255;
      const lg = layer[i + 1]! / 255;
      const lb = layer[i + 2]! / 255;

      let outA = 0;
      let pR = 0;
      let pG = 0;
      let pB = 0;

      if (mode === "add") {
        outA = clamp01(ba + la);
        pR = clamp01(br * ba + lr * la);
        pG = clamp01(bg * ba + lg * la);
        pB = clamp01(bb * ba + lb * la);
      } else if (mode === "multiply") {
        outA = clamp01(la + ba * (1 - la));
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + lr * br * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + lg * bg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + lb * bb * la * ba;
      } else if (mode === "screen") {
        outA = clamp01(la + ba * (1 - la));
        const sr = 1 - (1 - br) * (1 - lr);
        const sg = 1 - (1 - bg) * (1 - lg);
        const sb = 1 - (1 - bb) * (1 - lb);
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + sr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + sg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + sb * la * ba;
      } else if (mode === "overlay") {
        outA = clamp01(la + ba * (1 - la));
        const cr = br < 0.5 ? 2 * br * lr : 1 - 2 * (1 - br) * (1 - lr);
        const cg = bg < 0.5 ? 2 * bg * lg : 1 - 2 * (1 - bg) * (1 - lg);
        const cb = bb < 0.5 ? 2 * bb * lb : 1 - 2 * (1 - bb) * (1 - lb);
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + cr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + cg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + cb * la * ba;
      } else if (mode === "softLight") {
        outA = clamp01(la + ba * (1 - la));
        const soft = (b: number, l: number) =>
          (1 - 2 * l) * b * b + 2 * l * b;
        const cr = clamp01(soft(br, lr));
        const cg = clamp01(soft(bg, lg));
        const cb = clamp01(soft(bb, lb));
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + cr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + cg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + cb * la * ba;
      } else if (mode === "hardLight") {
        outA = clamp01(la + ba * (1 - la));
        const cr = lr < 0.5 ? 2 * br * lr : 1 - 2 * (1 - br) * (1 - lr);
        const cg = lg < 0.5 ? 2 * bg * lg : 1 - 2 * (1 - bg) * (1 - lg);
        const cb = lb < 0.5 ? 2 * bb * lb : 1 - 2 * (1 - bb) * (1 - lb);
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + cr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + cg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + cb * la * ba;
      } else if (mode === "darken") {
        outA = clamp01(la + ba * (1 - la));
        const cr = Math.min(br, lr);
        const cg = Math.min(bg, lg);
        const cb = Math.min(bb, lb);
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + cr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + cg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + cb * la * ba;
      } else if (mode === "lighten") {
        outA = clamp01(la + ba * (1 - la));
        const cr = Math.max(br, lr);
        const cg = Math.max(bg, lg);
        const cb = Math.max(bb, lb);
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + cr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + cg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + cb * la * ba;
      } else if (mode === "subtract") {
        outA = clamp01(la + ba * (1 - la));
        const cr = clamp01(br - lr);
        const cg = clamp01(bg - lg);
        const cb = clamp01(bb - lb);
        pR = br * ba * (1 - la) + cr * la * ba;
        pG = bg * ba * (1 - la) + cg * la * ba;
        pB = bb * ba * (1 - la) + cb * la * ba;
      } else if (mode === "colorDodge") {
        outA = clamp01(la + ba * (1 - la));
        const dodge = (b: number, l: number) =>
          b <= 0 ? 0 : l >= 0.999 ? 1 : clamp01(b / (1 - l));
        const cr = dodge(br, lr);
        const cg = dodge(bg, lg);
        const cb = dodge(bb, lb);
        pR = lr * la * (1 - ba) + br * ba * (1 - la) + cr * la * ba;
        pG = lg * la * (1 - ba) + bg * ba * (1 - la) + cg * la * ba;
        pB = lb * la * (1 - ba) + bb * ba * (1 - la) + cb * la * ba;
      } else {
        // normal (source-over)
        outA = clamp01(la + ba * (1 - la));
        pR = lr * la + br * ba * (1 - la);
        pG = lg * la + bg * ba * (1 - la);
        pB = lb * la + bb * ba * (1 - la);
      }

      if (outA <= 0) continue;
      out[i] = unitToByte(pR / outA);
      out[i + 1] = unitToByte(pG / outA);
      out[i + 2] = unitToByte(pB / outA);
      out[i + 3] = unitToByte(outA);
    }

    return out;
  },
};

export type PaletteMapMode = "stepped" | "smooth" | "dither";

export interface PaletteMapOptions {
  readonly mode?: PaletteMapMode;
  readonly gamma?: number;
  readonly alphaThreshold?: number;
}

export function applyPaletteMapping(
  src: Uint8Array,
  width: number,
  height: number,
  palette: PaletteRgb,
  options?: PaletteMapOptions,
): Uint8Array {
  if (palette.length < 2 || palette.length > 256) {
    throw new RangeError(
      `Palette must contain between 2 and 256 colors (got ${palette.length})`,
    );
  }
  const mode = options?.mode ?? "stepped";
  const gamma = options?.gamma ?? 1;
  const alphaThreshold = options?.alphaThreshold ?? 0;
  const last = palette.length - 1;
  const out = createEmptyImage(width, height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const aByte = src[o + 3]!;
      if (aByte === 0) continue;
      const a = byteToUnit(aByte);
      if (alphaThreshold > 0 && a < alphaThreshold) continue;

      const lumRaw = luminance(src[o]!, src[o + 1]!, src[o + 2]!);
      const lum = clamp01(Math.pow(lumRaw, gamma));

      if (mode === "smooth") {
        const scaled = lum * last;
        const idx0 = Math.min(last - 1, Math.floor(scaled));
        const frac = scaled - idx0;
        const c0 = palette[idx0]!;
        const c1 = palette[idx0 + 1]!;
        out[o] = Math.round(c0[0] + (c1[0] - c0[0]) * frac);
        out[o + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * frac);
        out[o + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * frac);
      } else if (mode === "dither") {
        const scaled = lum * last;
        const idx0 = Math.min(last, Math.floor(scaled));
        const frac = scaled - idx0;
        const idx = idx0 < last && frac > bayerThreshold(x, y) ? idx0 + 1 : idx0;
        const c = palette[idx]!;
        out[o] = c[0];
        out[o + 1] = c[1];
        out[o + 2] = c[2];
      } else {
        // stepped
        const idx = Math.min(last, Math.floor(lum * palette.length));
        const c = palette[idx]!;
        out[o] = c[0];
        out[o + 1] = c[1];
        out[o + 2] = c[2];
      }

      // When alphaThreshold cuts faint fringes, snap remaining pixels to crisp alpha.
      out[o + 3] = alphaThreshold > 0 ? 255 : aByte;
    }
  }

  return out;
}

export const colorizeNode: NodeSpec = {
  type: "colorize",
  summary:
    "Map pixel luminance to the node's optional palette (2-256 colors) or inherit the recipe palette while preserving transparency.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "mode",
      type: "enum",
      default: "stepped",
      values: ["stepped", "smooth", "dither"],
      unit: "none",
      animatable: false,
      description:
        "Mapping style: stepped (hard stops across palette length), dither (Bayer 4x4), or smooth.",
    },
    {
      name: "gamma",
      type: "number",
      default: 1,
      min: 0.25,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Exponent shaping luminance before palette mapping.",
    },
    {
      name: "alphaThreshold",
      type: "number",
      default: 0,
      min: 0,
      max: 0.95,
      unit: "factor",
      animatable: true,
      description: "Cuts pixels with alpha below this value to fully transparent.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    return applyPaletteMapping(src, width, height, ctx.palette, {
      mode: params.mode as PaletteMapMode,
      gamma: params.gamma as number,
      alphaThreshold: params.alphaThreshold as number,
    });
  },
};

export const maskNode: NodeSpec = {
  type: "mask",
  summary: "Restrict image alpha using the mask's luminance and alpha.",
  inputs: [
    { name: "image", description: "Source RGBA8 image to mask." },
    { name: "mask", description: "Mask RGBA8 image (uses luminance * alpha)." },
  ],
  params: [
    {
      name: "invert",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Invert mask visibility factor.",
    },
    {
      name: "strength",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "How strongly the mask modulates image alpha.",
    },
    {
      name: "threshold",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Optional hard cutoff (0 = smooth multiply, >0 = binary mask).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const mask = inputs.mask!;
    const invert = params.invert as boolean;
    const strength = params.strength as number;
    const threshold = params.threshold as number;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    for (let i = 0; i < out.length; i += 4) {
      const sa = src[i + 3]!;
      if (sa === 0) continue;

      const ma = mask[i + 3]! / 255;
      const mLum = luminance(mask[i]!, mask[i + 1]!, mask[i + 2]!);
      let mVal = clamp01(ma * mLum);
      if (invert) mVal = 1 - mVal;
      if (threshold > 0) {
        mVal = mVal >= threshold ? 1 : 0;
      }

      const factor = 1 + (mVal - 1) * strength;
      const newA = unitToByte((sa / 255) * factor);
      if (newA === 0) continue;

      out[i] = src[i]!;
      out[i + 1] = src[i + 1]!;
      out[i + 2] = src[i + 2]!;
      out[i + 3] = newA;
    }

    return out;
  },
};
