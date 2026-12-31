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

function rippleRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const ripplesNode: NodeSpec = {
  type: "ripples",
  summary:
    "Top-down staggered concentric expanding ripples with fixed-seed placement, thinning fade-out, and seamless looping.",
  inputs: [],
  params: [
    {
      name: "count",
      type: "integer",
      default: 5,
      min: 1,
      max: 16,
      unit: "ripples",
      animatable: false,
      description: "Number of concentric ripple emitters.",
    },
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Distribution center X coordinate.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Distribution center Y coordinate.",
    },
    {
      name: "spread",
      type: "number",
      default: 0.36,
      min: 0,
      max: 0.5,
      unit: "norm",
      animatable: false,
      description: "Normalized scatter range around (cx, cy) along each axis.",
    },
    {
      name: "minRadius",
      type: "number",
      default: 0.03,
      min: 0,
      max: 0.5,
      unit: "norm",
      animatable: false,
      description: "Starting ring radius as fraction of short canvas side.",
    },
    {
      name: "maxRadius",
      type: "number",
      default: 0.28,
      min: 0.05,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Ending ring radius as fraction of short canvas side.",
    },
    {
      name: "width",
      type: "number",
      default: 0.04,
      min: 0.01,
      max: 0.2,
      unit: "norm",
      animatable: false,
      description: "Initial ring thickness as fraction of short canvas side.",
    },
    {
      name: "taper",
      type: "number",
      default: 0.55,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Ring thinning ratio as radius expands outward.",
    },
    {
      name: "stagger",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Phase stagger spread across ripples (1=evenly staggered).",
    },
    {
      name: "speed",
      type: "integer",
      default: 1,
      min: 1,
      max: 4,
      unit: "cycles",
      animatable: false,
      description: "Integer expansion cycles per frameCount when loop=true.",
    },
    {
      name: "loop",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description: "Wrap ripple age periodically across frameCount.",
    },
    {
      name: "centerDot",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description: "Show a subtle bubble pop flash at the emitter center at ripple birth.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Global peak ripple brightness.",
    },
    {
      name: "softness",
      type: "number",
      default: 0.3,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Edge softness inside each ring band.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const brightness = params.brightness as number;
    if (brightness <= 0) return out;

    const count = params.count as number;
    const centerX = params.cx as number;
    const centerY = params.cy as number;
    const spread = params.spread as number;
    const minR = Math.min(params.minRadius as number, params.maxRadius as number) * shortSide;
    const maxR = Math.max(params.minRadius as number, params.maxRadius as number) * shortSide;
    const baseThick = (params.width as number) * shortSide;
    const taper = params.taper as number;
    const stagger = params.stagger as number;
    const speed = params.speed as number;
    const loop = params.loop as boolean;
    const centerDot = params.centerDot as boolean;
    const softness = params.softness as number;

    const frameCount = Math.max(1, ctx.frameCount);
    const rawPhase = (ctx.frameIndex / frameCount) * speed;
    const rand = rippleRng((ctx.seed ^ hashString(ctx.nodeId)) >>> 0);

    for (let i = 0; i < count; i++) {
      const jitterX = (rand() - 0.5) * 2 * spread;
      const jitterY = (rand() - 0.5) * 2 * spread;
      const radiusScale = 0.8 + rand() * 0.35;
      const phaseOffset =
        ((i / count) + (rand() - 0.5) * (0.4 / count)) * stagger;

      const uRaw = rawPhase + phaseOffset;
      const u = loop
        ? ((uRaw % 1) + 1) % 1
        : uRaw;
      if (!loop && (u < 0 || u > 1)) continue;

      const rx = (count === 1 ? centerX : clamp01(centerX + jitterX)) * (width - 1);
      const ry = (count === 1 ? centerY : clamp01(centerY + jitterY)) * (height - 1);

      const easeOut = 1 - Math.pow(1 - u, 1.55);
      const radius = (minR + (maxR - minR) * easeOut) * radiusScale;
      const halfThick = Math.max(0.55, baseThick * (1 - taper * u) * 0.5);
      const fadeIn = u < 0.08 ? u / 0.08 : 1;
      const fadeOut = Math.pow(1 - u, 1.2);
      const vis = fadeIn * fadeOut * brightness;
      if (vis <= 0.01) continue;

      const scan = Math.ceil(radius + halfThick + 1);
      const x0 = Math.max(0, Math.floor(rx - scan));
      const x1 = Math.min(width - 1, Math.ceil(rx + scan));
      const y0 = Math.max(0, Math.floor(ry - scan));
      const y1 = Math.min(height - 1, Math.ceil(ry + scan));

      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const dist = Math.hypot(x - rx, y - ry);
          const dr = Math.abs(dist - radius);
          let val = 0;

          if (dr <= halfThick) {
            const norm = dr / halfThick;
            const falloff =
              softness <= 0
                ? 1
                : norm <= 1 - softness
                  ? 1
                  : smoothstep(clamp01((1 - norm) / softness));
            val = Math.max(val, vis * falloff);
          }

          if (centerDot && u < 0.16 && dist <= Math.max(1.2, baseThick * 0.65)) {
            const popVis = (1 - u / 0.16) * brightness * 0.95;
            val = Math.max(val, popVis);
          }

          if (val <= 0.004) continue;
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
        }
      }
    }

    return out;
  },
};
