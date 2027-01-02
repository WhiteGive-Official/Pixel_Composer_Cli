import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;
const TAU = Math.PI * 2;
const MAX_PARTICLE_RADIUS = 6;

function particleRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function particleSeed(
  recipeSeed: number,
  nodeId: string,
  index: number,
  cycle: number,
): number {
  let h = (recipeSeed ^ hashString(nodeId)) >>> 0;
  h ^= Math.imul(index + 1, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h ^= Math.imul(cycle + 1, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 13), 0x27d4eb2f) >>> 0;
  return h >>> 0;
}

export const particlesNode: NodeSpec = {
  type: "particles",
  summary:
    "Deterministic particle emitter supporting burst and multi-cycle seamless looping stream modes with parabolic gravity, harmonic wiggle, and size curves.",
  inputs: [],
  params: [
    {
      name: "mode",
      type: "enum",
      default: "burst",
      values: ["burst", "stream"],
      unit: "none",
      animatable: false,
      description:
        "burst spawns particles once at startFrame; stream distributes births across frameCount with stateless multi-cycle prewarm for seamless looping even when life > frameCount.",
    },
    {
      name: "x",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: false,
      description: "Emitter horizontal center (normalized canvas position).",
    },
    {
      name: "y",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: false,
      description: "Emitter vertical center (normalized canvas position).",
    },
    {
      name: "emitRadius",
      type: "number",
      default: 0.04,
      min: 0,
      max: 0.5,
      unit: "norm",
      animatable: false,
      description: "Random spawn radius around emitter center.",
    },
    {
      name: "count",
      type: "integer",
      default: 24,
      min: 1,
      max: 128,
      unit: "particles",
      animatable: false,
      description: "Total particle count per burst or stream cycle.",
    },
    {
      name: "direction",
      type: "number",
      default: -90,
      min: -360,
      max: 360,
      unit: "deg",
      animatable: false,
      description: "Launch direction angle (0=right, -90=up, 90=down).",
    },
    {
      name: "spread",
      type: "number",
      default: 60,
      min: 0,
      max: 360,
      unit: "deg",
      animatable: false,
      description: "Full angular cone spread centered around direction.",
    },
    {
      name: "speedMin",
      type: "number",
      default: 1.2,
      min: 0,
      max: 20,
      unit: "px/frame",
      animatable: false,
      description: "Minimum initial launch speed at particle birth.",
    },
    {
      name: "speedMax",
      type: "number",
      default: 3.2,
      min: 0,
      max: 20,
      unit: "px/frame",
      animatable: false,
      description: "Maximum initial launch speed at particle birth.",
    },
    {
      name: "gravity",
      type: "number",
      default: 0.25,
      min: -4,
      max: 4,
      unit: "px/frame^2",
      animatable: false,
      description: "Vertical acceleration (+ pulls down, - lifts up).",
    },
    {
      name: "drag",
      type: "number",
      default: 0.04,
      min: 0,
      max: 0.4,
      unit: "ratio/frame",
      animatable: false,
      description: "Analytical velocity damping applied over particle age.",
    },
    {
      name: "lifeMin",
      type: "integer",
      default: 5,
      min: 1,
      max: 256,
      unit: "frames",
      animatable: false,
      description: "Minimum particle lifetime in frames.",
    },
    {
      name: "lifeMax",
      type: "integer",
      default: 10,
      min: 1,
      max: 256,
      unit: "frames",
      animatable: false,
      description: "Maximum particle lifetime in frames.",
    },
    {
      name: "sizeMin",
      type: "number",
      default: 1,
      min: 0.5,
      max: 6,
      unit: "px",
      animatable: false,
      description: "Minimum initial particle radius in pixels.",
    },
    {
      name: "sizeMax",
      type: "number",
      default: 2.2,
      min: 0.5,
      max: 6,
      unit: "px",
      animatable: false,
      description: "Maximum initial particle radius in pixels.",
    },
    {
      name: "sizeCurve",
      type: "enum",
      default: "shrink",
      values: ["shrink", "grow", "bell"],
      unit: "none",
      animatable: false,
      description:
        "Radius envelope over lifetime: shrink (sparks/embers), grow (expanding smoke puffs), or bell (grow-then-fade magic motes).",
    },
    {
      name: "wiggleAmp",
      type: "number",
      default: 0,
      min: 0,
      max: 12,
      unit: "px",
      animatable: true,
      description: "Perpendicular sinusoidal oscillation amplitude along trajectory (0 = pure ballistic path).",
    },
    {
      name: "wiggleFreq",
      type: "number",
      default: 1.5,
      min: 0.25,
      max: 8,
      unit: "cycles",
      animatable: false,
      description: "Number of sinusoidal wiggle cycles across each particle's lifetime.",
    },
    {
      name: "startFrame",
      type: "integer",
      default: 0,
      min: 0,
      max: 255,
      unit: "frame",
      animatable: false,
      description: "Birth frame index used in burst mode.",
    },
    {
      name: "spawnWindow",
      type: "integer",
      default: 0,
      min: 0,
      max: 255,
      unit: "frames",
      animatable: false,
      description: "Optional stagger window for burst births starting at startFrame.",
    },
    {
      name: "brightness",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Global visibility multiplier applied at the current frame only.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const brightness = params.brightness as number;
    if (brightness <= 0) return out;

    const mode = params.mode as string;
    const frameCount = Math.max(1, ctx.frameCount);
    const frameIndex = ctx.frameIndex;

    const emitX = (params.x as number) * (width - 1);
    const emitY = (params.y as number) * (height - 1);
    const emitRadiusPx = (params.emitRadius as number) * shortSide;
    const count = params.count as number;
    const dirRad = (params.direction as number) * DEG_TO_RAD;
    const spreadRad = (params.spread as number) * DEG_TO_RAD;

    const sMin = Math.min(params.speedMin as number, params.speedMax as number);
    const sMax = Math.max(params.speedMin as number, params.speedMax as number);
    const gravity = params.gravity as number;
    const drag = params.drag as number;

    const lMin = Math.min(params.lifeMin as number, params.lifeMax as number);
    const lMax = Math.max(params.lifeMin as number, params.lifeMax as number);
    const szMin = Math.min(params.sizeMin as number, params.sizeMax as number);
    const szMax = Math.max(params.sizeMin as number, params.sizeMax as number);
    const sizeCurve = (params.sizeCurve as string | undefined) ?? "shrink";
    const wiggleAmp = (params.wiggleAmp as number | undefined) ?? 0;
    const wiggleFreq = (params.wiggleFreq as number | undefined) ?? 1.5;

    const startFrame = params.startFrame as number;
    const spawnWindow = params.spawnWindow as number;

    for (let i = 0; i < count; i++) {
      const rand = particleRng(particleSeed(ctx.seed, ctx.nodeId, i, 0));

      const spawnAngle = rand() * TAU;
      const spawnDist = Math.sqrt(rand()) * emitRadiusPx;
      const x0 = emitX + Math.cos(spawnAngle) * spawnDist;
      const y0 = emitY + Math.sin(spawnAngle) * spawnDist;

      const angle = dirRad + (rand() - 0.5) * spreadRad;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const speed = sMin + rand() * (sMax - sMin);
      const vx = cosA * speed;
      const vy = sinA * speed;

      const life = lMin + Math.floor(rand() * (lMax - lMin + 1));
      const baseSize = szMin + rand() * (szMax - szMin);
      const baseIntensity = 0.72 + rand() * 0.28;
      const birthOffset = rand();

      // Secondary PRNG stream for wiggle so primary PRNG sequence stays 100% identical to v0.1 baseline.
      let wigglePhase = 0;
      let wiggleScale = 1;
      if (wiggleAmp > 0) {
        const wRand = particleRng(particleSeed(ctx.seed, ctx.nodeId, i, 1));
        wigglePhase = wRand() * TAU;
        wiggleScale = 0.65 + wRand() * 0.7;
      }

      let baseAge: number;
      let maxCycles = 1;
      if (mode === "stream") {
        const birth = ((i + birthOffset * 0.85) / count) * frameCount;
        baseAge = (frameIndex - birth) % frameCount;
        if (baseAge < 0) baseAge += frameCount;
        // Stateless multi-cycle prewarm: overlap prior birth cycles when life > frameCount!
        maxCycles = Math.floor(life / frameCount) + 1;
      } else {
        const birth = startFrame + Math.floor(birthOffset * (spawnWindow + 1));
        baseAge = frameIndex - birth;
      }

      for (let c = 0; c < maxCycles; c++) {
        const age = baseAge + c * frameCount;
        if (age < 0 || age >= life) continue;

        const effAge =
          drag > 0 ? (1 - Math.pow(1 - drag, age)) / drag : age;
        const u = clamp01(age / life);

        let px = x0 + vx * effAge;
        let py = y0 + vy * effAge + 0.5 * gravity * age * age;

        if (wiggleAmp > 0) {
          // Envelope ramps in smoothly from birth so emitter origin stays anchored.
          const wEnv = Math.min(1, u * 3);
          const wDisp =
            Math.sin(u * wiggleFreq * TAU + wigglePhase) *
            wiggleAmp *
            wiggleScale *
            wEnv;
          px += -sinA * wDisp;
          py += cosA * wDisp;
        }

        let sizeFactor: number;
        if (sizeCurve === "grow") {
          sizeFactor = 0.4 + u * 0.85;
        } else if (sizeCurve === "bell") {
          sizeFactor = 0.25 + 0.9 * Math.sin(u * Math.PI);
        } else {
          sizeFactor = 1 - u * 0.55;
        }

        const radius = Math.min(
          MAX_PARTICLE_RADIUS,
          Math.max(0.5, baseSize * sizeFactor),
        );
        const fade =
          sizeCurve === "bell"
            ? Math.sin(u * Math.PI)
            : Math.pow(1 - u, 1.15);
        const pAlpha = clamp01(fade * brightness);
        const pLum = clamp01(baseIntensity * (1 - u * 0.65) * brightness);
        if (pAlpha <= 0.01 || pLum <= 0.01) continue;

        const rCeil = Math.ceil(radius);
        const minX = Math.max(0, Math.floor(px - rCeil));
        const maxX = Math.min(width - 1, Math.ceil(px + rCeil));
        const minY = Math.max(0, Math.floor(py - rCeil));
        const maxY = Math.min(height - 1, Math.ceil(py + rCeil));

        const lumByte = unitToByte(pLum);
        const alphaByte = unitToByte(pAlpha);

        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            const dist = Math.hypot(x - px, y - py);
            if (radius <= 0.85) {
              if (x !== Math.round(px) || y !== Math.round(py)) continue;
            } else if (dist > radius) {
              continue;
            }
            const o = (y * width + x) * 4;
            if (lumByte > out[o]!) {
              out[o] = lumByte;
              out[o + 1] = lumByte;
              out[o + 2] = lumByte;
            }
            if (alphaByte > out[o + 3]!) {
              out[o + 3] = alphaByte;
            }
          }
        }
      }
    }

    return out;
  },
};
