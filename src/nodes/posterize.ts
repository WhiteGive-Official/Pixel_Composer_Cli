import {
  bayerThreshold,
  byteToUnit,
  clamp01,
  createEmptyImage,
  getContextDims,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

function quantizeChannel(
  value: number,
  steps: number,
  x: number,
  y: number,
  dither: boolean,
): number {
  const scaled = clamp01(value) * steps;
  const lo = Math.floor(scaled);
  if (!dither || lo >= steps) {
    return Math.round(scaled) / steps;
  }
  const frac = scaled - lo;
  return (frac > bayerThreshold(x, y) ? lo + 1 : lo) / steps;
}

export const posterizeNode: NodeSpec = {
  type: "posterize",
  summary:
    "Quantize RGB tones into discrete brightness bands while preserving transparency (optional Bayer 4x4 dithering).",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "levels",
      type: "integer",
      default: 4,
      min: 2,
      max: 16,
      unit: "steps",
      animatable: false,
      description: "Number of discrete output tone levels per channel.",
    },
    {
      name: "gamma",
      type: "number",
      default: 1,
      min: 0.25,
      max: 4,
      unit: "factor",
      animatable: true,
      description: "Exponent applied before quantization to shift band distribution.",
    },
    {
      name: "dither",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Use ordered Bayer 4x4 dithering between adjacent quantized bands.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const levels = params.levels as number;
    const steps = Math.max(1, levels - 1);
    const gamma = params.gamma as number;
    const dither = params.dither as boolean;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const a = src[o + 3]!;
        if (a === 0) continue;

        const r = Math.pow(byteToUnit(src[o]!), gamma);
        const g = Math.pow(byteToUnit(src[o + 1]!), gamma);
        const b = Math.pow(byteToUnit(src[o + 2]!), gamma);

        out[o] = unitToByte(quantizeChannel(r, steps, x, y, dither));
        out[o + 1] = unitToByte(quantizeChannel(g, steps, x, y, dither));
        out[o + 2] = unitToByte(quantizeChannel(b, steps, x, y, dither));
        out[o + 3] = a;
      }
    }
    return out;
  },
};
