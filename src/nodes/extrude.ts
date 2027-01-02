import {
  clamp01,
  createEmptyImage,
  getContextDims,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

export const extrude2dNode: NodeSpec = {
  type: "extrude2d",
  summary:
    "Extrude a 2D pixel sprite into faux-3D depth walls with depth shading and a crisp 1px front bevel highlight, or cast a hard pixel drop shadow.",
  inputs: [{ name: "image", description: "Source RGBA8 sprite image." }],
  params: [
    {
      name: "angle",
      type: "number",
      default: 90,
      min: -360,
      max: 360,
      unit: "deg",
      animatable: true,
      description: "Extrusion / drop-shadow direction in degrees (90 = straight down, 45 = down-right, 135 = down-left).",
    },
    {
      name: "depth",
      type: "integer",
      default: 5,
      min: 1,
      max: 32,
      unit: "px",
      animatable: false,
      description: "Extrusion thickness or shadow offset distance in pixels.",
    },
    {
      name: "colorMode",
      type: "enum",
      default: "clone",
      values: ["clone", "grayscale", "shadow"],
      unit: "none",
      animatable: false,
      description:
        "clone shades extruded side walls by darkening the source pixel's RGB; grayscale emits depth luminance for downstream colorize; shadow casts a single offset silhouette shadow.",
    },
    {
      name: "shadeStart",
      type: "number",
      default: 0.74,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Brightness multiplier at the front lip of the extruded wall (depth step 1).",
    },
    {
      name: "shadeEnd",
      type: "number",
      default: 0.34,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Brightness multiplier at the deepest back edge of the extruded wall (or shadow darkness).",
    },
    {
      name: "shadowAlpha",
      type: "number",
      default: 0.65,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Opacity of the cast silhouette when colorMode is shadow.",
    },
    {
      name: "bevelHighlight",
      type: "number",
      default: 0.3,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Crisp 1px highlight lift along the front face edge bordering the extrusion wall.",
    },
    {
      name: "alphaThreshold",
      type: "number",
      default: 0.1,
      min: 0.01,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Alpha threshold distinguishing solid foreground pixels.",
    },
    {
      name: "extrudeOnly",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Output only the extruded side walls / drop shadow without the front face.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const rad = (params.angle as number) * DEG_TO_RAD;
    const stepX = Math.cos(rad);
    const stepY = Math.sin(rad);
    const depth = params.depth as number;
    const colorMode = params.colorMode as string;
    const shadeStart = params.shadeStart as number;
    const shadeEnd = params.shadeEnd as number;
    const shadowAlpha = params.shadowAlpha as number;
    const bevelHighlight = params.bevelHighlight as number;
    const threshByte = Math.max(1, Math.round((params.alphaThreshold as number) * 255));
    const extrudeOnly = params.extrudeOnly === true;

    const pixelCount = width * height;
    // hitStep[idx] = -1 for front face, 0 for empty, 1..depth for extruded wall
    const hitStep = new Int16Array(pixelCount);
    const hitSrcIdx = new Int32Array(pixelCount);

    if (colorMode === "shadow") {
      const dx = Math.round(stepX * depth);
      const dy = Math.round(stepY * depth);
      const sLum = unitToByte(shadeEnd);
      const sAlpha = unitToByte(shadowAlpha);

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = y * width + x;
          const o = idx * 4;
          const frontSolid = src[o + 3]! >= threshByte;
          if (frontSolid && !extrudeOnly) {
            out[o] = src[o]!;
            out[o + 1] = src[o + 1]!;
            out[o + 2] = src[o + 2]!;
            out[o + 3] = src[o + 3]!;
            continue;
          }
          if (frontSolid && extrudeOnly) continue;

          const sx = x - dx;
          const sy = y - dy;
          if (sx < 0 || sx >= width || sy < 0 || sy >= height) continue;
          const so = (sy * width + sx) * 4;
          if (src[so + 3]! >= threshByte && sAlpha > 0) {
            out[o] = sLum;
            out[o + 1] = sLum;
            out[o + 2] = sLum;
            out[o + 3] = sAlpha;
          }
        }
      }
      return out;
    }

    // Pass 1: Backward raymarch along (-stepX, -stepY) up to `depth` pixels (sh_2d_extrude.fsh)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (src[idx * 4 + 3]! >= threshByte) {
          hitStep[idx] = -1;
          hitSrcIdx[idx] = idx;
          continue;
        }
        for (let d = 1; d <= depth; d++) {
          const sx = Math.round(x - stepX * d);
          const sy = Math.round(y - stepY * d);
          if (sx < 0 || sx >= width || sy < 0 || sy >= height) break;
          const sIdx = sy * width + sx;
          if (src[sIdx * 4 + 3]! >= threshByte) {
            hitStep[idx] = d;
            hitSrcIdx[idx] = sIdx;
            break;
          }
        }
      }
    }

    // Pass 2: Shade extruded walls & optional 1px front bevel highlight (sh_2d_extrude_apply.fsh)
    const lipDirX = Math.abs(stepX) > 0.25 ? (stepX > 0 ? 1 : -1) : 0;
    const lipDirY = Math.abs(stepY) > 0.25 ? (stepY > 0 ? 1 : -1) : 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const step = hitStep[idx]!;
        const o = idx * 4;

        if (step === -1) {
          if (extrudeOnly) continue;
          let r = src[o]!;
          let g = src[o + 1]!;
          let b = src[o + 2]!;
          const a = src[o + 3]!;

          if (bevelHighlight > 0 && (lipDirX !== 0 || lipDirY !== 0)) {
            const nx = x + lipDirX;
            const ny = y + lipDirY;
            const touchesWallX =
              lipDirX !== 0 && nx >= 0 && nx < width && hitStep[y * width + nx]! > 0;
            const touchesWallY =
              lipDirY !== 0 && ny >= 0 && ny < height && hitStep[ny * width + x]! > 0;
            if (touchesWallX || touchesWallY) {
              r = Math.round(r + (255 - r) * bevelHighlight);
              g = Math.round(g + (255 - g) * bevelHighlight);
              b = Math.round(b + (255 - b) * bevelHighlight);
            }
          }

          out[o] = r;
          out[o + 1] = g;
          out[o + 2] = b;
          out[o + 3] = a;
          continue;
        }

        if (step <= 0) continue;

        const prog = depth <= 1 ? 0 : (step - 1) / (depth - 1);
        const shade = clamp01(shadeStart + (shadeEnd - shadeStart) * prog);
        const so = hitSrcIdx[idx]! * 4;

        if (colorMode === "grayscale") {
          const lum = unitToByte(shade);
          out[o] = lum;
          out[o + 1] = lum;
          out[o + 2] = lum;
          out[o + 3] = 255;
        } else {
          out[o] = Math.round(src[so]! * shade);
          out[o + 1] = Math.round(src[so + 1]! * shade);
          out[o + 2] = Math.round(src[so + 2]! * shade);
          out[o + 3] = 255;
        }
      }
    }

    return out;
  },
};
