import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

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

export const circleNode: NodeSpec = {
  type: "circle",
  summary: "Generate a centered or positioned filled circle with optional radial softness.",
  inputs: [],
  params: [
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized horizontal center position (0.5 = canvas center).",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical center position (0.5 = canvas center).",
    },
    {
      name: "radius",
      type: "number",
      default: 0.25,
      min: 0,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Circle radius as a fraction of canvas size.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Peak brightness of the generated shape.",
    },
    {
      name: "softness",
      type: "number",
      default: 0.35,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "0 produces a flat hard disc; higher values create radial luminance falloff.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const radiusPx = (params.radius as number) * shortSide;
    if (radiusPx <= 0) return out;

    const cx = (params.cx as number) * (width - 1);
    const cy = (params.cy as number) * (height - 1);
    const brightness = params.brightness as number;
    const softness = params.softness as number;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dist = Math.hypot(x - cx, y - cy);
        if (dist > radiusPx) continue;
        const norm = dist / radiusPx;
        const falloff =
          softness <= 0
            ? 1
            : norm <= 1 - softness
              ? 1
              : smoothstep(clamp01((1 - norm) / softness));
        const val = brightness * falloff;
        if (val <= 0) continue;
        const lum = unitToByte(val);
        const o = (y * width + x) * 4;
        out[o] = lum;
        out[o + 1] = lum;
        out[o + 2] = lum;
        out[o + 3] = softness <= 0 ? unitToByte(1) : unitToByte(clamp01(falloff * 1.15));
      }
    }
    return out;
  },
};

export const ringNode: NodeSpec = {
  type: "ring",
  summary: "Generate a ring with configurable center, radius, width, brightness, and softness.",
  inputs: [],
  params: [
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized horizontal center position.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical center position.",
    },
    {
      name: "radius",
      type: "number",
      default: 0.3,
      min: 0,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Ring centerline radius as a fraction of canvas size.",
    },
    {
      name: "width",
      type: "number",
      default: 0.08,
      min: 0.01,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Ring band thickness as a fraction of canvas size.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Peak brightness of the ring.",
    },
    {
      name: "softness",
      type: "number",
      default: 0.25,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "0 produces a hard ring band; higher values soften band edges.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const radiusPx = (params.radius as number) * shortSide;
    const halfWidth = ((params.width as number) * shortSide) * 0.5;
    if (halfWidth <= 0) return out;

    const cx = (params.cx as number) * (width - 1);
    const cy = (params.cy as number) * (height - 1);
    const brightness = params.brightness as number;
    const softness = params.softness as number;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dr = Math.abs(Math.hypot(x - cx, y - cy) - radiusPx);
        if (dr > halfWidth) continue;
        const norm = dr / halfWidth;
        const falloff =
          softness <= 0
            ? 1
            : norm <= 1 - softness
              ? 1
              : smoothstep(clamp01((1 - norm) / softness));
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

export const noiseNode: NodeSpec = {
  type: "noise",
  summary: "Generate smooth deterministic value noise seeded by recipe seed and node id.",
  inputs: [],
  params: [
    {
      name: "scale",
      type: "number",
      default: 8,
      min: 1,
      max: 64,
      unit: "px",
      animatable: true,
      description: "Noise cell size in pixels.",
    },
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Continuous horizontal offset for scrolling textures.",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Continuous vertical offset for scrolling textures.",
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
      description: "Values below this threshold become fully transparent.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const scale = params.scale as number;
    const offsetX = params.offsetX as number;
    const offsetY = params.offsetY as number;
    const contrast = params.contrast as number;
    const brightness = params.brightness as number;
    const threshold = params.threshold as number;

    const combinedSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;

    for (let y = 0; y < height; y++) {
      const sy = (y + offsetY) / scale;
      const iy = Math.floor(sy);
      const fy = smoothstep(sy - iy);
      for (let x = 0; x < width; x++) {
        const sx = (x + offsetX) / scale;
        const ix = Math.floor(sx);
        const fx = smoothstep(sx - ix);

        const v00 = hash2D(ix, iy, combinedSeed);
        const v10 = hash2D(ix + 1, iy, combinedSeed);
        const v01 = hash2D(ix, iy + 1, combinedSeed);
        const v11 = hash2D(ix + 1, iy + 1, combinedSeed);

        const top = v00 + (v10 - v00) * fx;
        const bot = v01 + (v11 - v01) * fx;
        const raw = top + (bot - top) * fy;

        const shaped = clamp01((raw - 0.5) * contrast + 0.5);
        if (shaped < threshold) continue;
        const normalized =
          threshold > 0
            ? clamp01((shaped - threshold) / (1 - threshold))
            : shaped;
        const lum = unitToByte(normalized * brightness);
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
