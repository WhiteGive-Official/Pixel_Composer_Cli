import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

function starRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const sparkleNode: NodeSpec = {
  type: "sparkle",
  summary:
    "Procedural twinkling 4-point or 8-point pixel starlight bursts with deterministic placement and seamless looping.",
  inputs: [],
  params: [
    {
      name: "count",
      type: "integer",
      default: 8,
      min: 1,
      max: 64,
      unit: "stars",
      animatable: false,
      description: "Number of starlight burst points.",
    },
    {
      name: "sizeMin",
      type: "number",
      default: 1,
      min: 1,
      max: 12,
      unit: "px",
      animatable: false,
      description: "Minimum star ray length in pixels.",
    },
    {
      name: "sizeMax",
      type: "number",
      default: 4,
      min: 1,
      max: 16,
      unit: "px",
      animatable: false,
      description: "Maximum star ray length in pixels.",
    },
    {
      name: "points",
      type: "enum",
      default: "four",
      values: ["four", "eight"],
      unit: "none",
      animatable: false,
      description: "Cross star shape: 4 cardinal rays or 8 rays including diagonals.",
    },
    {
      name: "style",
      type: "enum",
      default: "solid",
      values: ["solid", "dotted"],
      unit: "none",
      animatable: false,
      description:
        "solid = continuous pixel starlight rays; dotted = crisp 1px-gapped pixel cross stars, hollow diamonds, and pinpoints for starry night skies.",
    },
    {
      name: "margin",
      type: "number",
      default: 0.06,
      min: 0,
      max: 0.4,
      unit: "norm",
      animatable: false,
      description: "Normalized border margin kept free of star centers.",
    },
    {
      name: "duty",
      type: "number",
      default: 0.55,
      min: 0.15,
      max: 1,
      unit: "ratio",
      animatable: false,
      description: "Fraction of each twinkle cycle where a star is visible.",
    },
    {
      name: "twinkleSpeed",
      type: "integer",
      default: 1,
      min: 1,
      max: 4,
      unit: "cycles",
      animatable: false,
      description: "Integer twinkle cycles per frameCount when loop=true.",
    },
    {
      name: "loop",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description: "Wrap twinkle phases seamlessly across frameCount.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Global peak sparkle brightness.",
    },
    {
      name: "softness",
      type: "number",
      default: 0.35,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Falloff along rays (0=crisp flat rays, higher=tapered fade).",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const brightness = params.brightness as number;
    if (brightness <= 0) return out;

    const count = params.count as number;
    const minLen = Math.min(params.sizeMin as number, params.sizeMax as number);
    const maxLen = Math.max(params.sizeMin as number, params.sizeMax as number);
    const eight = params.points === "eight";
    const dotted = params.style === "dotted";
    const margin = params.margin as number;
    const duty = params.duty as number;
    const twinkleSpeed = params.twinkleSpeed as number;
    const loop = params.loop as boolean;
    const softness = params.softness as number;

    const frameCount = Math.max(1, ctx.frameCount);
    const globalPhase = (ctx.frameIndex / frameCount) * twinkleSpeed;
    const rand = starRng((ctx.seed ^ hashString(ctx.nodeId)) >>> 0);

    const minX = Math.floor(width * margin);
    const maxX = Math.max(minX, Math.ceil(width * (1 - margin)) - 1);
    const minY = Math.floor(height * margin);
    const maxY = Math.max(minY, Math.ceil(height * (1 - margin)) - 1);

    const plotMax = (x: number, y: number, val: number) => {
      if (x < 0 || x >= width || y < 0 || y >= height || val <= 0.004) return;
      const b = unitToByte(val);
      const o = (y * width + x) * 4;
      if (b > out[o]!) {
        out[o] = b;
        out[o + 1] = b;
        out[o + 2] = b;
      }
      if (b > out[o + 3]!) {
        out[o + 3] = b;
      }
    };

    for (let i = 0; i < count; i++) {
      const sx = minX + Math.floor(rand() * (maxX - minX + 1));
      const sy = minY + Math.floor(rand() * (maxY - minY + 1));
      const baseLen = minLen + rand() * (maxLen - minLen);
      const phaseOffset = i / count + (rand() - 0.5) * 0.25;
      const power = 0.72 + rand() * 0.28;

      const tRaw = globalPhase + phaseOffset;
      const cycleU = loop ? ((tRaw % 1) + 1) % 1 : tRaw;
      if (cycleU < 0 || cycleU >= duty) continue;

      const pulse = Math.sin((cycleU / duty) * Math.PI);
      const vis = pulse * power * brightness;
      if (vis <= 0.02) continue;

      const len = Math.max(1, Math.round(baseLen * (0.45 + 0.55 * pulse)));

      if (dotted) {
        if (baseLen < 1.55) {
          // Crisp single-pixel pinpoint star
          plotMax(sx, sy, vis);
        } else if (baseLen < 2.65) {
          // Iconic 4-pixel hollow pixel diamond star
          plotMax(sx + 1, sy, vis);
          plotMax(sx - 1, sy, vis);
          plotMax(sx, sy + 1, vis);
          plotMax(sx, sy - 1, vis);
        } else {
          // Crisp 1px-gapped dotted cross hero star (center + d = 2, 4, ...)
          plotMax(sx, sy, vis);
          const maxD = Math.max(2, len % 2 === 0 ? len : len + 1);
          for (let d = 2; d <= maxD; d += 2) {
            const fall =
              softness <= 0 ? 1 : clamp01(1 - (d / (maxD + 2)) * softness * 0.9);
            const rayVal = vis * fall;
            plotMax(sx + d, sy, rayVal);
            plotMax(sx - d, sy, rayVal);
            plotMax(sx, sy + d, rayVal);
            plotMax(sx, sy - d, rayVal);
          }
          if (eight) {
            const diagMax = Math.floor(maxD * 0.65);
            for (let d = 2; d <= diagMax; d += 2) {
              const rayVal = vis * 0.72;
              plotMax(sx + d, sy + d, rayVal);
              plotMax(sx - d, sy + d, rayVal);
              plotMax(sx + d, sy - d, rayVal);
              plotMax(sx - d, sy - d, rayVal);
            }
          }
        }
        continue;
      }

      plotMax(sx, sy, vis);

      for (let d = 1; d <= len; d++) {
        const fall = softness <= 0 ? 1 : clamp01(1 - (d / (len + 0.6)) * softness * 1.15);
        const rayVal = vis * fall;
        plotMax(sx + d, sy, rayVal);
        plotMax(sx - d, sy, rayVal);
        plotMax(sx, sy + d, rayVal);
        plotMax(sx, sy - d, rayVal);
      }

      if (eight) {
        const diagLen = Math.max(1, Math.floor(len * 0.65));
        for (let d = 1; d <= diagLen; d++) {
          const fall = softness <= 0 ? 0.85 : clamp01((1 - d / (diagLen + 0.6)) * 0.9);
          const rayVal = vis * fall;
          plotMax(sx + d, sy + d, rayVal);
          plotMax(sx - d, sy + d, rayVal);
          plotMax(sx + d, sy - d, rayVal);
          plotMax(sx - d, sy - d, rayVal);
        }
      }
    }

    return out;
  },
};
