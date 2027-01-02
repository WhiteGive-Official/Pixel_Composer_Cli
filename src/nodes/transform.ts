import { createEmptyImage, getContextDims, luminance } from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;
const BOUNDARY_MODES = ["transparent", "clamp", "wrap"] as const;
export type BoundaryMode = (typeof BOUNDARY_MODES)[number];

function sampleCoord(coord: number, limit: number, boundary: BoundaryMode): number {
  if (coord >= 0 && coord < limit) return coord;
  if (boundary === "clamp") {
    return coord < 0 ? 0 : limit - 1;
  }
  if (boundary === "wrap") {
    const mod = coord % limit;
    return mod < 0 ? mod + limit : mod === 0 ? 0 : mod;
  }
  return -1;
}

export const transformNode: NodeSpec = {
  type: "transform",
  summary:
    "Apply inverse-mapped nearest-neighbor translation, clockwise rotation, and per-axis scaling around an anchor.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -2,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Horizontal translation as fraction of canvas size (+ moves right).",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -2,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Vertical translation as fraction of canvas size (+ moves down).",
    },
    {
      name: "angle",
      type: "number",
      default: 0,
      min: -720,
      max: 720,
      unit: "deg",
      animatable: true,
      description: "Clockwise rotation angle in degrees around anchor (+Y points down).",
    },
    {
      name: "scaleX",
      type: "number",
      default: 1,
      min: 0.05,
      max: 8,
      unit: "factor",
      animatable: true,
      description: "Horizontal scale factor (strictly positive).",
    },
    {
      name: "scaleY",
      type: "number",
      default: 1,
      min: 0.05,
      max: 8,
      unit: "factor",
      animatable: true,
      description: "Vertical scale factor (strictly positive).",
    },
    {
      name: "anchorX",
      type: "number",
      default: 0.5,
      min: -1,
      max: 2,
      unit: "norm",
      animatable: false,
      description: "Normalized pivot X coordinate (0.5 = center).",
    },
    {
      name: "anchorY",
      type: "number",
      default: 0.5,
      min: -1,
      max: 2,
      unit: "norm",
      animatable: false,
      description: "Normalized pivot Y coordinate (0.5 = center).",
    },
    {
      name: "flipX",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Mirror horizontally around anchorX before rotation.",
    },
    {
      name: "flipY",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Mirror vertically around anchorY before rotation.",
    },
    {
      name: "boundary",
      type: "enum",
      default: "transparent",
      values: [...BOUNDARY_MODES],
      unit: "none",
      animatable: false,
      description:
        "Out-of-bounds sampling mode: transparent (default), clamp (repeat edge pixel), or wrap (periodic modulo; does not by itself guarantee seamless spatial tiling).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const offsetX = params.offsetX as number;
    const offsetY = params.offsetY as number;
    const angleDeg = params.angle as number;
    const scaleX = params.scaleX as number;
    const scaleY = params.scaleY as number;
    const flipX = params.flipX === true;
    const flipY = params.flipY === true;
    const boundary = (params.boundary as BoundaryMode | undefined) ?? "transparent";

    if (
      offsetX === 0 &&
      offsetY === 0 &&
      angleDeg === 0 &&
      scaleX === 1 &&
      scaleY === 1 &&
      !flipX &&
      !flipY
    ) {
      return new Uint8Array(src);
    }

    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const ax = (params.anchorX as number) * (width - 1);
    const ay = (params.anchorY as number) * (height - 1);
    const tx = offsetX * width;
    const ty = offsetY * height;
    const rad = angleDeg * DEG_TO_RAD;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    const signedScaleX = flipX ? -scaleX : scaleX;
    const signedScaleY = flipY ? -scaleY : scaleY;

    for (let y = 0; y < height; y++) {
      const ry = y - ay - ty;
      for (let x = 0; x < width; x++) {
        const rx = x - ax - tx;
        // Inverse of CW rotation: [cos, sin; -sin, cos]
        const dx = rx * cosA + ry * sinA;
        const dy = -rx * sinA + ry * cosA;
        const rawX = Math.round(dx / signedScaleX + ax);
        const rawY = Math.round(dy / signedScaleY + ay);
        const sx = sampleCoord(rawX, width, boundary);
        const sy = sampleCoord(rawY, height, boundary);
        if (sx < 0 || sy < 0) continue;
        const so = (sy * width + sx) * 4;
        if (src[so + 3] === 0) continue;
        const o = (y * width + x) * 4;
        out[o] = src[so]!;
        out[o + 1] = src[so + 1]!;
        out[o + 2] = src[so + 2]!;
        out[o + 3] = src[so + 3]!;
      }
    }
    return out;
  },
};

export const displaceNode: NodeSpec = {
  type: "displace",
  summary:
    "Warp an image using nearest-neighbor inverse lookup driven by a displacement map (luminance 0.5 = neutral).",
  inputs: [
    { name: "image", description: "Source RGBA8 image to warp." },
    {
      name: "map",
      description:
        "Displacement map RGBA8 image (luminance 0.5 is neutral; transparent pixels cause zero shift).",
    },
  ],
  params: [
    {
      name: "strengthX",
      type: "number",
      default: 4,
      min: -32,
      max: 32,
      unit: "px",
      animatable: true,
      description: "Maximum horizontal pixel displacement at map luminance 0 or 1.",
    },
    {
      name: "strengthY",
      type: "number",
      default: 4,
      min: -32,
      max: 32,
      unit: "px",
      animatable: true,
      description: "Maximum vertical pixel displacement at map luminance 0 or 1.",
    },
    {
      name: "boundary",
      type: "enum",
      default: "transparent",
      values: [...BOUNDARY_MODES],
      unit: "none",
      animatable: false,
      description:
        "Out-of-bounds sampling mode: transparent (default), clamp (repeat edge pixel), or wrap (periodic modulo; does not by itself guarantee seamless spatial tiling).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const map = inputs.map!;
    const strengthX = params.strengthX as number;
    const strengthY = params.strengthY as number;
    const boundary = (params.boundary as BoundaryMode | undefined) ?? "transparent";
    if (strengthX === 0 && strengthY === 0) {
      return new Uint8Array(src);
    }

    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const ma = map[o + 3]! / 255;
        let rawX = x;
        let rawY = y;
        if (ma > 0) {
          const delta = (luminance(map[o]!, map[o + 1]!, map[o + 2]!) - 0.5) * 2 * ma;
          rawX = Math.round(x - delta * strengthX);
          rawY = Math.round(y - delta * strengthY);
        }
        const sx = sampleCoord(rawX, width, boundary);
        const sy = sampleCoord(rawY, height, boundary);
        if (sx < 0 || sy < 0) continue;
        const so = (sy * width + sx) * 4;
        if (src[so + 3] === 0) continue;
        out[o] = src[so]!;
        out[o + 1] = src[so + 1]!;
        out[o + 2] = src[so + 2]!;
        out[o + 3] = src[so + 3]!;
      }
    }
    return out;
  },
};
