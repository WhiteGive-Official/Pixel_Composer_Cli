import {
  byteToUnit,
  clamp01,
  createEmptyImage,
  getContextDims,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

function remapLevel(
  value: number,
  blackPoint: number,
  whitePoint: number,
  invGamma: number,
  outBlack: number,
  outWhite: number,
): number {
  const span = whitePoint - blackPoint;
  const norm =
    span <= 1e-5
      ? value >= blackPoint
        ? 1
        : 0
      : clamp01((value - blackPoint) / span);
  const curved = Math.pow(norm, invGamma);
  return clamp01(outBlack + curved * (outWhite - outBlack));
}

export const levelsNode: NodeSpec = {
  type: "levels",
  summary:
    "Adjust black point, white point, midtone gamma, and output range while preserving transparency.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "blackPoint",
      type: "number",
      default: 0,
      min: 0,
      max: 0.95,
      unit: "factor",
      animatable: true,
      description: "Input level mapped to output black.",
    },
    {
      name: "whitePoint",
      type: "number",
      default: 1,
      min: 0.05,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Input level mapped to output white.",
    },
    {
      name: "gamma",
      type: "number",
      default: 1,
      min: 0.1,
      max: 5,
      unit: "factor",
      animatable: true,
      description: "Midtone gamma (>1 lifts midtones, <1 deepens midtones).",
    },
    {
      name: "outBlack",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Minimum output value mapped from blackPoint.",
    },
    {
      name: "outWhite",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Maximum output value mapped from whitePoint.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const blackPoint = params.blackPoint as number;
    const whitePoint = params.whitePoint as number;
    const gamma = Math.max(0.1, params.gamma as number);
    const invGamma = 1 / gamma;
    const outBlack = params.outBlack as number;
    const outWhite = params.outWhite as number;

    for (let i = 0; i < out.length; i += 4) {
      const a = src[i + 3]!;
      if (a === 0) continue;

      out[i] = unitToByte(
        remapLevel(byteToUnit(src[i]!), blackPoint, whitePoint, invGamma, outBlack, outWhite),
      );
      out[i + 1] = unitToByte(
        remapLevel(byteToUnit(src[i + 1]!), blackPoint, whitePoint, invGamma, outBlack, outWhite),
      );
      out[i + 2] = unitToByte(
        remapLevel(byteToUnit(src[i + 2]!), blackPoint, whitePoint, invGamma, outBlack, outWhite),
      );
      out[i + 3] = a;
    }
    return out;
  },
};
