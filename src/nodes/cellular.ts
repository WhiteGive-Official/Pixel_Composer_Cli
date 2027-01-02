import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const TAU = Math.PI * 2;

function wrapMod(value: number, mod: number): number {
  const r = value % mod;
  return r < 0 ? r + mod : r;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

export const cellularNode: NodeSpec = {
  type: "cellular",
  summary:
    "Deterministic Worley/Voronoi cellular noise (F1, F2, or cell edge F2-F1) with optional seamless loop animation.",
  inputs: [],
  params: [
    {
      name: "scale",
      type: "number",
      default: 16,
      min: 4,
      max: 64,
      unit: "px",
      animatable: false,
      description: "Cellular grid spacing in pixels.",
    },
    {
      name: "metric",
      type: "enum",
      default: "f1",
      values: ["f1", "f2", "edge", "border"],
      unit: "none",
      animatable: false,
      description:
        "f1=nearest center distance, f2=second nearest, edge=cell borders (f2-f1), border=exact constant-width Voronoi cell border distance (no vertex pinching).",
    },
    {
      name: "jitter",
      type: "number",
      default: 0.85,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Random offset strength of each cell feature point (0=regular grid).",
    },
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Horizontal offset in pixels.",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -1000,
      max: 1000,
      unit: "px",
      animatable: true,
      description: "Vertical offset in pixels.",
    },
    {
      name: "flowX",
      type: "number",
      default: 0,
      min: -8,
      max: 8,
      unit: "flow",
      animatable: false,
      description: "Horizontal drift (cycles per loop when loop=true, else px/frame).",
    },
    {
      name: "flowY",
      type: "number",
      default: 0,
      min: -8,
      max: 8,
      unit: "flow",
      animatable: false,
      description: "Vertical drift (cycles per loop when loop=true, else px/frame).",
    },
    {
      name: "loop",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Orbit feature points and wrap drift periodically across frameCount.",
    },
    {
      name: "period",
      type: "integer",
      default: 6,
      min: 2,
      max: 32,
      unit: "cells",
      animatable: false,
      description: "Lattice repeat period in cells when loop=true.",
    },
    {
      name: "invert",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Invert cell brightness (useful for glowing bubbles or bright ridges).",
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
      description: "Output amplitude multiplier.",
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
    const metric = params.metric as string;
    const jitter = params.jitter as number;
    const offsetX = params.offsetX as number;
    const offsetY = params.offsetY as number;
    const flowX = params.flowX as number;
    const flowY = params.flowY as number;
    const loop = params.loop as boolean;
    const period = params.period as number;
    const invert = params.invert as boolean;
    const contrast = params.contrast as number;
    const brightness = params.brightness as number;
    const threshold = params.threshold as number;

    const baseSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const seedB = (baseSeed ^ 0x9e3779b1) >>> 0;
    const seedC = (baseSeed ^ 0x85ebca6b) >>> 0;
    const phase = ctx.frameIndex / Math.max(1, ctx.frameCount);
    const loopAngle = phase * TAU;

    const shiftCellsX = loop
      ? Math.round(flowX) * period * phase
      : (flowX * ctx.frameIndex) / scale;
    const shiftCellsY = loop
      ? Math.round(flowY) * period * phase
      : (flowY * ctx.frameIndex) / scale;

    const startSx = offsetX / scale + shiftCellsX;
    const startSy = offsetY / scale + shiftCellsY;
    const endSx = (width - 1 + offsetX) / scale + shiftCellsX;
    const endSy = (height - 1 + offsetY) / scale + shiftCellsY;

    const minCx = Math.floor(startSx) - 1;
    const maxCx = Math.floor(endSx) + 1;
    const minCy = Math.floor(startSy) - 1;
    const maxCy = Math.floor(endSy) + 1;

    // Precompute cell feature point offsets once per frame to avoid redundant hashes & trig per pixel.
    const orbitR = 0.5 * jitter;
    let tableW = 0;
    let tableBaseX = 0;
    let tableBaseY = 0;
    let cellOffX: Float64Array | undefined;
    let cellOffY: Float64Array | undefined;

    if (loop) {
      tableW = period;
      const count = period * period;
      cellOffX = new Float64Array(count);
      cellOffY = new Float64Array(count);
      for (let wy = 0; wy < period; wy++) {
        const rowOff = wy * period;
        for (let wx = 0; wx < period; wx++) {
          const rx = hash2D(wx, wy, baseSeed);
          const ry = hash2D(wx, wy, seedB);
          const angOffset = hash2D(wx, wy, seedC) * TAU;
          const ang = loopAngle + angOffset;
          const idx = rowOff + wx;
          cellOffX[idx] = 0.5 + Math.cos(ang) * orbitR * (0.5 + 0.5 * rx);
          cellOffY[idx] = 0.5 + Math.sin(ang) * orbitR * (0.5 + 0.5 * ry);
        }
      }
    } else {
      const gridW = maxCx - minCx + 1;
      const gridH = maxCy - minCy + 1;
      if (gridW * gridH <= 16_384) {
        tableW = gridW;
        tableBaseX = minCx;
        tableBaseY = minCy;
        cellOffX = new Float64Array(gridW * gridH);
        cellOffY = new Float64Array(gridW * gridH);
        for (let cy = minCy; cy <= maxCy; cy++) {
          const rowOff = (cy - minCy) * gridW;
          for (let cx = minCx; cx <= maxCx; cx++) {
            const rx = hash2D(cx, cy, baseSeed);
            const ry = hash2D(cx, cy, seedB);
            const idx = rowOff + (cx - minCx);
            cellOffX[idx] = 0.5 + (rx - 0.5) * jitter;
            cellOffY[idx] = 0.5 + (ry - 0.5) * jitter;
          }
        }
      }
    }

    for (let y = 0; y < height; y++) {
      const sy = (y + offsetY) / scale + shiftCellsY;
      const iy = Math.floor(sy);
      for (let x = 0; x < width; x++) {
        const sx = (x + offsetX) / scale + shiftCellsX;
        const ix = Math.floor(sx);

        let f1Sq = Number.POSITIVE_INFINITY;
        let f2Sq = Number.POSITIVE_INFINITY;
        let mrX = 0;
        let mrY = 0;

        for (let oy = -1; oy <= 1; oy++) {
          const cy = iy + oy;
          const wy = loop ? wrapMod(cy, period) : cy;
          const dyBase = cy - sy;
          for (let ox = -1; ox <= 1; ox++) {
            const cx = ix + ox;
            const wx = loop ? wrapMod(cx, period) : cx;

            let offX: number;
            let offY: number;
            if (cellOffX && cellOffY) {
              const tIdx = loop
                ? wy * tableW + wx
                : (cy - tableBaseY) * tableW + (cx - tableBaseX);
              offX = cellOffX[tIdx]!;
              offY = cellOffY[tIdx]!;
            } else {
              const rx = hash2D(wx, wy, baseSeed);
              const ry = hash2D(wx, wy, seedB);
              offX = 0.5 + (rx - 0.5) * jitter;
              offY = 0.5 + (ry - 0.5) * jitter;
            }

            const dx = cx + offX - sx;
            const dy = dyBase + offY;
            const dSq = dx * dx + dy * dy;
            if (dSq < f1Sq) {
              f2Sq = f1Sq;
              f1Sq = dSq;
              mrX = dx;
              mrY = dy;
            } else if (dSq < f2Sq) {
              f2Sq = dSq;
            }
          }
        }

        let val: number;
        if (metric === "border") {
          // Exact perpendicular distance to closest Voronoi cell boundary (sh_voronoi_extra.fsh)
          let minBorder = 8;
          for (let oy = -1; oy <= 1; oy++) {
            const cy = iy + oy;
            const wy = loop ? wrapMod(cy, period) : cy;
            const dyBase = cy - sy;
            for (let ox = -1; ox <= 1; ox++) {
              const cx = ix + ox;
              const wx = loop ? wrapMod(cx, period) : cx;

              let offX: number;
              let offY: number;
              if (cellOffX && cellOffY) {
                const tIdx = loop
                  ? wy * tableW + wx
                  : (cy - tableBaseY) * tableW + (cx - tableBaseX);
                offX = cellOffX[tIdx]!;
                offY = cellOffY[tIdx]!;
              } else {
                const rx = hash2D(wx, wy, baseSeed);
                const ry = hash2D(wx, wy, seedB);
                offX = 0.5 + (rx - 0.5) * jitter;
                offY = 0.5 + (ry - 0.5) * jitter;
              }

              const rX = cx + offX - sx;
              const rY = dyBase + offY;
              const diffX = rX - mrX;
              const diffY = rY - mrY;
              const diffSq = diffX * diffX + diffY * diffY;
              if (diffSq > 1e-6) {
                const dLen = Math.sqrt(diffSq);
                const bDist = (0.5 * (mrX + rX) * diffX + 0.5 * (mrY + rY) * diffY) / dLen;
                if (bDist < minBorder) minBorder = bDist;
              }
            }
          }
          val = clamp01(minBorder * 1.65);
        } else if (metric === "f2") {
          val = clamp01(Math.sqrt(f2Sq) / 1.45);
        } else if (metric === "edge") {
          val = clamp01((Math.sqrt(f2Sq) - Math.sqrt(f1Sq)) * 1.4);
        } else {
          val = clamp01(Math.sqrt(f1Sq));
        }
        if (invert) val = 1 - val;

        const shaped = clamp01((val - 0.5) * contrast + 0.5);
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
