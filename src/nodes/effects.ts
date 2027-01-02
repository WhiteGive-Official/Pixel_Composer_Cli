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

const OUTLINE_DIRECTIONS = [
  "all",
  "top",
  "bottom",
  "left",
  "right",
  "noBottom",
  "topLeft",
  "bottomRight",
] as const;

export type OutlineDirection = (typeof OUTLINE_DIRECTIONS)[number];

export function outlineDirectionToCode(dir: string | undefined): number {
  switch (dir) {
    case "top":
      return 1;
    case "bottom":
      return 2;
    case "left":
      return 3;
    case "right":
      return 4;
    case "noBottom":
      return 5;
    case "topLeft":
      return 6;
    case "bottomRight":
      return 7;
    default:
      return 0;
  }
}

function isOutlineDirectionAllowed(
  dx: number,
  dy: number,
  inside: boolean,
  dirCode: number,
): boolean {
  if (dirCode === 0) return true;
  const nx = inside ? dx : -dx;
  const ny = inside ? dy : -dy;
  const absNx = nx < 0 ? -nx : nx;
  const absNy = ny < 0 ? -ny : ny;
  switch (dirCode) {
    case 1: // top
      return ny < 0 && absNy >= absNx;
    case 2: // bottom
      return ny > 0 && absNy >= absNx;
    case 3: // left
      return nx < 0 && absNx >= absNy;
    case 4: // right
      return nx > 0 && absNx >= absNy;
    case 5: // noBottom
      return !(ny > 0 && absNy > absNx);
    case 6: // topLeft
      return nx <= 0 && ny <= 0;
    case 7: // bottomRight
      return nx >= 0 && ny >= 0;
    default:
      return true;
  }
}

export const outlineNode: NodeSpec = {
  type: "outline",
  summary:
    "Draw a crisp exterior or interior pixel outline with optional selective neighbor tinting (sel-out), directional compass filtering, and offset ring gap.",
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
      name: "offset",
      type: "integer",
      default: 0,
      min: 0,
      max: 6,
      unit: "px",
      animatable: false,
      description: "Gap distance in pixels before the outline band begins (0 = flush against silhouette).",
    },
    {
      name: "side",
      type: "enum",
      default: "outside",
      values: ["outside", "inside"],
      unit: "none",
      animatable: false,
      description: "Draw outline outside the silhouette or inset inside foreground pixels.",
    },
    {
      name: "direction",
      type: "enum",
      default: "all",
      values: [...OUTLINE_DIRECTIONS],
      unit: "none",
      animatable: false,
      description:
        "Directional compass filter (e.g. noBottom for grounded sprites, top/topLeft for inner pixel rim highlights, bottomRight for drop-outlines).",
    },
    {
      name: "selective",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description:
        "Selective outlining (sel-out) mix: 0 uses uniform brightness; >0 tints outline toward the nearest foreground pixel's RGB.",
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
    {
      name: "outlineOnly",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "When true, outputs only the generated outline pixels on a transparent canvas.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width: w, height: h } = getContextDims(ctx);
    const radius = params.width as number;
    const offset = (params.offset as number | undefined) ?? 0;
    const inside = params.side === "inside";
    const dirCode = outlineDirectionToCode(params.direction as string | undefined);
    const sel256 = Math.round(clamp01((params.selective as number | undefined) ?? 0) * 256);
    const lum = unitToByte(params.brightness as number);
    const alphaByte = unitToByte(params.alpha as number);
    const threshByte = Math.max(1, Math.round((params.threshold as number) * 255));
    const useEight = params.mode === "eight";
    const outlineOnly = params.outlineOnly === true;

    const out = outlineOnly ? createEmptyImage(w, h) : new Uint8Array(src);
    if (alphaByte === 0) {
      return out;
    }

    const maxR = offset + radius;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const a0 = src[o + 3]!;
        if (!inside && a0 >= threshByte) continue;
        if (inside && a0 < threshByte) continue;

        let bestMetric = 999999;
        let bestEuclid = 999999;
        let nearR = src[o]!;
        let nearG = src[o + 1]!;
        let nearB = src[o + 2]!;

        for (let dy = -maxR; dy <= maxR; dy++) {
          const absDy = dy < 0 ? -dy : dy;
          const ny = y + dy;
          for (let dx = -maxR; dx <= maxR; dx++) {
            if (dx === 0 && dy === 0) continue;
            const absDx = dx < 0 ? -dx : dx;
            const metric = useEight ? (absDx > absDy ? absDx : absDy) : absDx + absDy;
            if (metric > maxR) continue;
            if (!isOutlineDirectionAllowed(dx, dy, inside, dirCode)) continue;

            const nx = x + dx;
            if (!inside) {
              if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
              const no = (ny * w + nx) * 4;
              if (src[no + 3]! < threshByte) continue;
              const euclid = dx * dx + dy * dy;
              if (metric < bestMetric || (metric === bestMetric && euclid < bestEuclid)) {
                bestMetric = metric;
                bestEuclid = euclid;
                nearR = src[no]!;
                nearG = src[no + 1]!;
                nearB = src[no + 2]!;
              }
            } else {
              const isBg =
                nx < 0 || nx >= w || ny < 0 || ny >= h
                  ? true
                  : src[(ny * w + nx) * 4 + 3]! < threshByte;
              if (!isBg) continue;
              const euclid = dx * dx + dy * dy;
              if (metric < bestMetric || (metric === bestMetric && euclid < bestEuclid)) {
                bestMetric = metric;
                bestEuclid = euclid;
              }
            }
          }
        }

        if (bestMetric > offset && bestMetric <= maxR) {
          const outR = (nearR * sel256 + lum * (256 - sel256) + 128) >> 8;
          const outG = (nearG * sel256 + lum * (256 - sel256) + 128) >> 8;
          const outB = (nearB * sel256 + lum * (256 - sel256) + 128) >> 8;

          if (inside && !outlineOnly) {
            out[o] = ((outR * alphaByte + src[o]! * (255 - alphaByte) + 127) / 255) | 0;
            out[o + 1] = ((outG * alphaByte + src[o + 1]! * (255 - alphaByte) + 127) / 255) | 0;
            out[o + 2] = ((outB * alphaByte + src[o + 2]! * (255 - alphaByte) + 127) / 255) | 0;
            out[o + 3] = a0;
          } else if (inside && outlineOnly) {
            out[o] = outR;
            out[o + 1] = outG;
            out[o + 2] = outB;
            out[o + 3] = ((a0 * alphaByte + 127) / 255) | 0;
          } else {
            out[o] = outR;
            out[o + 1] = outG;
            out[o + 2] = outB;
            out[o + 3] = alphaByte;
          }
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

export const blobifyNode: NodeSpec = {
  type: "blobify",
  summary:
    "Coalesce scattered particles, droplets, or noisy shapes into organic pixel-art liquid/slime/flame metaball silhouettes using separable smoothing and alpha thresholding.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "radius",
      type: "integer",
      default: 3,
      min: 1,
      max: 16,
      unit: "px",
      animatable: false,
      description: "Metaball fusion kernel radius in pixels.",
    },
    {
      name: "threshold",
      type: "number",
      default: 0.35,
      min: 0.05,
      max: 0.95,
      unit: "factor",
      animatable: true,
      description: "Smoothed alpha cutoff determining where nearby shapes fuse into one blob.",
    },
    {
      name: "feather",
      type: "number",
      default: 0,
      min: 0,
      max: 0.5,
      unit: "factor",
      animatable: true,
      description: "0 produces a crisp 1-bit pixel metaball silhouette; >0 softens the fused edge.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const radius = params.radius as number;
    const threshold = params.threshold as number;
    const feather = params.feather as number;

    const pixelCount = width * height;
    const weights = new Float32Array(radius + 1);
    let wSum = 1;
    weights[0] = 1;
    const sigma = Math.max(0.75, radius * 0.52);
    const inv2SigSq = 1 / (2 * sigma * sigma);
    for (let k = 1; k <= radius; k++) {
      const w = Math.exp(-(k * k) * inv2SigSq);
      weights[k] = w;
      wSum += 2 * w;
    }
    for (let k = 0; k <= radius; k++) {
      weights[k] = weights[k]! / wSum;
    }

    // Separable horizontal pass in premultiplied RGBA
    const horiz = new Float32Array(pixelCount * 4);
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        let pr = 0;
        let pg = 0;
        let pb = 0;
        let pa = 0;
        for (let k = -radius; k <= radius; k++) {
          const wk = weights[k < 0 ? -k : k]!;
          const sx = x + k;
          if (sx < 0 || sx >= width) continue;
          const so = (rowOff + sx) * 4;
          const a = src[so + 3]! / 255;
          if (a === 0) continue;
          pr += (src[so]! / 255) * a * wk;
          pg += (src[so + 1]! / 255) * a * wk;
          pb += (src[so + 2]! / 255) * a * wk;
          pa += a * wk;
        }
        const ho = (rowOff + x) * 4;
        horiz[ho] = pr;
        horiz[ho + 1] = pg;
        horiz[ho + 2] = pb;
        horiz[ho + 3] = pa;
      }
    }

    // Separable vertical pass + metaball threshold
    const out = createEmptyImage(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let pr = 0;
        let pg = 0;
        let pb = 0;
        let pa = 0;
        for (let k = -radius; k <= radius; k++) {
          const wk = weights[k < 0 ? -k : k]!;
          const sy = y + k;
          if (sy < 0 || sy >= height) continue;
          const ho = (sy * width + x) * 4;
          pa += horiz[ho + 3]! * wk;
          pr += horiz[ho]! * wk;
          pg += horiz[ho + 1]! * wk;
          pb += horiz[ho + 2]! * wk;
        }

        if (pa <= 1e-4) continue;
        let outA = 0;
        if (feather <= 0) {
          if (pa < threshold) continue;
          outA = 1;
        } else {
          const lo = Math.max(0.001, threshold - feather * 0.5);
          const hi = Math.min(1, threshold + feather * 0.5);
          if (pa < lo) continue;
          const t = clamp01((pa - lo) / Math.max(1e-4, hi - lo));
          outA = t * t * (3 - 2 * t);
        }
        if (outA <= 0.004) continue;

        const o = (y * width + x) * 4;
        out[o] = unitToByte(clamp01(pr / pa));
        out[o + 1] = unitToByte(clamp01(pg / pa));
        out[o + 2] = unitToByte(clamp01(pb / pa));
        out[o + 3] = unitToByte(outA);
      }
    }

    return out;
  },
};
