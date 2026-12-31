import {
  clamp01,
  createEmptyImage,
  getContextDims,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

function applyRepeat(t: number, mode: string): number {
  if (mode === "wrap") {
    const m = t % 1;
    return m < 0 ? m + 1 : m;
  }
  if (mode === "mirror") {
    const m = ((t % 2) + 2) % 2;
    return m <= 1 ? m : 2 - m;
  }
  return clamp01(t);
}

export const gradientNode: NodeSpec = {
  type: "gradient",
  summary:
    "Generate a linear or circular radial grayscale gradient with clamp, mirror, or wrap repeat modes.",
  inputs: [],
  params: [
    {
      name: "mode",
      type: "enum",
      default: "linear",
      values: ["linear", "radial"],
      unit: "none",
      animatable: false,
      description: "Gradient geometry: directional linear or aspect-safe radial.",
    },
    {
      name: "angle",
      type: "number",
      default: 90,
      min: -360,
      max: 360,
      unit: "deg",
      animatable: true,
      description: "Linear gradient direction (0=left->right, 90=top->bottom).",
    },
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Radial center X coordinate (normalized canvas width).",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Radial center Y coordinate (normalized canvas height).",
    },
    {
      name: "radius",
      type: "number",
      default: 0.5,
      min: 0.05,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Radial gradient radius as a fraction of the short canvas side.",
    },
    {
      name: "startValue",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Luminance at gradient start (t=0).",
    },
    {
      name: "endValue",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Luminance at gradient end (t=1).",
    },
    {
      name: "repeat",
      type: "enum",
      default: "clamp",
      values: ["clamp", "mirror", "wrap"],
      unit: "none",
      animatable: false,
      description: "Behavior outside [0, 1].",
    },
    {
      name: "alpha",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Uniform output opacity.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const alphaByte = unitToByte(params.alpha as number);
    if (alphaByte === 0) return out;

    const mode = params.mode as string;
    const repeat = params.repeat as string;
    const startVal = params.startValue as number;
    const endVal = params.endValue as number;

    const rad = (params.angle as number) * DEG_TO_RAD;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);
    const spanInv = 1 / Math.max(1e-5, Math.abs(dx) + Math.abs(dy));

    const cx = (params.cx as number) * (width - 1);
    const cy = (params.cy as number) * (height - 1);
    const radiusPx = Math.max(1e-4, (params.radius as number) * shortSide);

    for (let y = 0; y < height; y++) {
      const ny = height > 1 ? y / (height - 1) - 0.5 : 0;
      for (let x = 0; x < width; x++) {
        let rawT: number;
        if (mode === "radial") {
          rawT = Math.hypot(x - cx, y - cy) / radiusPx;
        } else {
          const nx = width > 1 ? x / (width - 1) - 0.5 : 0;
          rawT = (nx * dx + ny * dy) * spanInv + 0.5;
        }

        const t = applyRepeat(rawT, repeat);
        const lum = unitToByte(startVal + (endVal - startVal) * t);
        const o = (y * width + x) * 4;
        out[o] = lum;
        out[o + 1] = lum;
        out[o + 2] = lum;
        out[o + 3] = alphaByte;
      }
    }
    return out;
  },
};
