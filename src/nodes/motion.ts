import {
  clamp01,
  createEmptyImage,
  getContextDims,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

export const smearNode: NodeSpec = {
  type: "smear",
  summary:
    "Cast palette-safe pixel-art motion smear streaks along a direction (with optional angular fan spread and brightness-proportional extrusion) without muddy RGB blur averaging.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "angle",
      type: "number",
      default: 180,
      min: -360,
      max: 360,
      unit: "deg",
      animatable: true,
      description:
        "Trail direction in degrees (0 = trails extend right, 180 = trails extend left behind rightward motion, -90 = up, 90 = down).",
    },
    {
      name: "length",
      type: "number",
      default: 10,
      min: 0,
      max: 64,
      unit: "px",
      animatable: true,
      description: "Maximum motion smear streak length in pixels.",
    },
    {
      name: "spread",
      type: "number",
      default: 0,
      min: 0,
      max: 45,
      unit: "deg",
      animatable: true,
      description: "Half-angle fan spread in degrees around angle (0 = single crisp directional vector).",
    },
    {
      name: "steps",
      type: "integer",
      default: 12,
      min: 2,
      max: 32,
      unit: "steps",
      animatable: false,
      description: "Raymarch sample count along the smear vector.",
    },
    {
      name: "decay",
      type: "number",
      default: 1,
      min: 0,
      max: 3,
      unit: "factor",
      animatable: true,
      description: "Falloff exponent along the streak (0 = solid flat extrusion, 1 = linear taper, >1 = snappy tip fade).",
    },
    {
      name: "decayMode",
      type: "enum",
      default: "alpha",
      values: ["alpha", "luminance"],
      unit: "none",
      animatable: false,
      description:
        "alpha preserves exact source RGB palette colors while tapering trail alpha; luminance tapers RGB brightness for downstream colorize.",
    },
    {
      name: "brightProportional",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description:
        "When true (Pixel Composer inv smear), brighter source pixels extrude proportionally longer streaks than darker pixels.",
    },
    {
      name: "trailOnly",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Output only the trailing smear behind non-opaque pixels.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const length = params.length as number;
    const trailOnly = params.trailOnly === true;

    if (length <= 0) {
      return trailOnly ? createEmptyImage(width, height) : new Uint8Array(src);
    }

    const angleDeg = params.angle as number;
    const spreadDeg = params.spread as number;
    const steps = params.steps as number;
    const decay = params.decay as number;
    const decayMode = params.decayMode as string;
    const brightProportional = params.brightProportional === true;

    const fanTaps = spreadDeg <= 0.1 ? 1 : Math.min(7, Math.max(3, Math.round(spreadDeg / 6) * 2 + 1));
    const dirs: Array<{ dx: number; dy: number }> = [];
    for (let t = 0; t < fanTaps; t++) {
      const frac = fanTaps === 1 ? 0 : (t / (fanTaps - 1)) * 2 - 1;
      const rad = (angleDeg + frac * spreadDeg) * DEG_TO_RAD;
      // Trail extends in (cos, sin), so backward lookup marches along (-cos, -sin).
      dirs.push({ dx: -Math.cos(rad) * length, dy: -Math.sin(rad) * length });
    }

    const out = createEmptyImage(width, height);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const baseA = src[o + 3]!;
        if (trailOnly && baseA > 0) {
          continue;
        }

        let bestScore =
          !trailOnly && baseA > 0
            ? Math.max(0.001, luminance(src[o]!, src[o + 1]!, src[o + 2]!)) * (baseA / 255)
            : 0;
        let bestR = !trailOnly ? src[o]! : 0;
        let bestG = !trailOnly ? src[o + 1]! : 0;
        let bestB = !trailOnly ? src[o + 2]! : 0;
        let bestA = !trailOnly ? baseA : 0;

        for (let dIdx = 0; dIdx < dirs.length; dIdx++) {
          const dir = dirs[dIdx]!;
          for (let s = 1; s <= steps; s++) {
            const u = s / steps; // 0 = current pixel, 1 = far end of streak lookup
            const sx = Math.round(x + dir.dx * u);
            const sy = Math.round(y + dir.dy * u);
            if (sx < 0 || sx >= width || sy < 0 || sy >= height) break;

            const so = (sy * width + sx) * 4;
            const sa = src[so + 3]!;
            if (sa === 0) continue;

            const sLum = Math.max(0.02, luminance(src[so]!, src[so + 1]!, src[so + 2]!));
            if (brightProportional && u > sLum * (sa / 255)) {
              continue;
            }

            const maxReach = brightProportional ? Math.max(1e-4, sLum * (sa / 255)) : 1;
            const localU = clamp01(u / maxReach);
            const atten = decay <= 0 ? 1 : Math.pow(1 - localU, decay);
            if (atten <= 0.004) continue;

            const score = sLum * (sa / 255) * atten;
            if (score > bestScore) {
              bestScore = score;
              if (decayMode === "luminance") {
                bestR = Math.round(src[so]! * atten);
                bestG = Math.round(src[so + 1]! * atten);
                bestB = Math.round(src[so + 2]! * atten);
                bestA = sa;
              } else {
                // Exact RGB palette preservation!
                bestR = src[so]!;
                bestG = src[so + 1]!;
                bestB = src[so + 2]!;
                bestA = unitToByte((sa / 255) * atten);
              }
            }
          }
        }

        // Keep opaque foreground crisp over semitransparent smear tails
        if (!trailOnly && baseA === 255) {
          out[o] = src[o]!;
          out[o + 1] = src[o + 1]!;
          out[o + 2] = src[o + 2]!;
          out[o + 3] = 255;
        } else if (bestA > 0) {
          if (!trailOnly && baseA > 0) {
            const fa = baseA / 255;
            const ba = bestA / 255;
            const oa = clamp01(fa + ba * (1 - fa));
            out[o] = unitToByte(( (src[o]! / 255) * fa + (bestR / 255) * ba * (1 - fa) ) / oa);
            out[o + 1] = unitToByte(( (src[o + 1]! / 255) * fa + (bestG / 255) * ba * (1 - fa) ) / oa);
            out[o + 2] = unitToByte(( (src[o + 2]! / 255) * fa + (bestB / 255) * ba * (1 - fa) ) / oa);
            out[o + 3] = unitToByte(oa);
          } else {
            out[o] = bestR;
            out[o + 1] = bestG;
            out[o + 2] = bestB;
            out[o + 3] = bestA;
          }
        }
      }
    }

    return out;
  },
};
