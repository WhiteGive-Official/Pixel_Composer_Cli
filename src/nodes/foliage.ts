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

function wrapMod(value: number, mod: number): number {
  const r = value % mod;
  return r < 0 ? r + mod : r;
}

function hash1D(ix: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

function valueNoise1D(x: number, seed: number, period: number): number {
  const ix = Math.floor(x);
  const fx = smoothstep(x - ix);
  const x0 = period > 0 ? wrapMod(ix, period) : ix;
  const x1 = period > 0 ? wrapMod(ix + 1, period) : ix + 1;
  const v0 = hash1D(x0, seed);
  const v1 = hash1D(x1, seed);
  return v0 + (v1 - v0) * fx;
}

function plotOpaque(
  out: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  lum: number,
): void {
  if (x < 0 || x >= width || y < 0 || y >= height) return;
  const b = unitToByte(lum);
  const o = (y * width + x) * 4;
  out[o] = b;
  out[o + 1] = b;
  out[o + 2] = b;
  out[o + 3] = 255;
}

function drawConifer(
  out: Uint8Array,
  width: number,
  height: number,
  bottomRow: number,
  cx: number,
  groundY: number,
  treeH: number,
  lightSide: number,
  seed: number,
): void {
  const tipY = Math.floor(groundY - treeH);
  const baseY = Math.min(bottomRow, Math.ceil(groundY + 2));
  const maxHalfW = Math.max(2, treeH * (0.21 + hash1D(seed, 17) * 0.08));
  const tiers = Math.max(3, Math.round(treeH / 6.5));
  const trunkH = Math.max(1, Math.round(treeH * 0.1));

  for (let y = Math.max(0, tipY); y <= baseY; y++) {
    const dy = y - tipY;
    const t = clamp01(dy / Math.max(1, treeH));

    // Short narrow dark trunk at the very bottom of taller conifers
    if (y > groundY - trunkH && treeH >= 14) {
      const trunkHalf = Math.max(0, Math.floor(maxHalfW * 0.14));
      for (let dx = -trunkHalf; dx <= trunkHalf; dx++) {
        plotOpaque(out, width, height, Math.round(cx) + dx, y, 0.12);
      }
      continue;
    }

    // Tiered drooping pine boughs with crisp pixel needle notches
    const tierPhase = (t * tiers) % 1;
    const tierSaw = 0.56 + 0.44 * Math.pow(tierPhase, 0.8);
    const envelope = Math.pow(t, 0.86) * maxHalfW * tierSaw;
    const leftNotch = (hash2D(seed, y * 2, 101) - 0.5) * Math.min(2.6, envelope * 0.45);
    const rightNotch = (hash2D(seed, y * 2 + 1, 211) - 0.5) * Math.min(2.6, envelope * 0.45);

    const xMin = Math.round(cx - Math.max(0, envelope + leftNotch));
    const xMax = Math.round(cx + Math.max(0, envelope + rightNotch));

    for (let x = xMin; x <= xMax; x++) {
      const span = Math.max(1, xMax - xMin);
      const uRel = ((x - xMin) / span) * 2 - 1; // -1 left edge .. +1 right edge
      const sideLit = clamp01(0.5 + uRel * lightSide * 0.62);
      const topLit = 1 - t * 0.42;
      const tierShade = 0.72 + 0.28 * (1 - tierPhase * 0.6);
      const needleTex = (hash2D(x + seed, y, 307) - 0.5) * 0.16;
      const lum = clamp01(
        0.12 + sideLit * 0.58 * topLit * tierShade + (1 - t) * 0.24 + needleTex,
      );
      plotOpaque(out, width, height, x, y, lum);
    }
  }
}

function drawDeciduous(
  out: Uint8Array,
  width: number,
  height: number,
  bottomRow: number,
  cx: number,
  groundY: number,
  treeH: number,
  lightSide: number,
  seed: number,
): void {
  const crownR = Math.max(2.5, treeH * 0.36);
  const trunkTop = Math.round(groundY - treeH * 0.35);
  const trunkBot = Math.min(bottomRow, Math.ceil(groundY + 1));

  // Subtle shaded trunk underneath foliage
  if (treeH >= 12) {
    const tHalf = Math.max(0, Math.floor(crownR * 0.18));
    for (let y = Math.max(0, trunkTop); y <= trunkBot; y++) {
      for (let dx = -tHalf; dx <= tHalf; dx++) {
        plotOpaque(out, width, height, Math.round(cx) + dx, y, 0.14);
      }
    }
  }

  // 4-6 overlapping painterly foliage canopy puffs
  const puffCount = 4 + (seed % 3);
  const puffs: Array<{ px: number; py: number; rx: number; ry: number }> = [
    {
      px: cx,
      py: groundY - treeH * 0.68,
      rx: crownR * 0.85,
      ry: crownR * 0.78,
    },
  ];
  for (let i = 0; i < puffCount; i++) {
    const a = (i / puffCount) * Math.PI * 2 + hash1D(seed + i, 53) * 0.9;
    const dist = crownR * (0.32 + hash1D(seed + i, 89) * 0.42);
    const pr = crownR * (0.48 + hash1D(seed + i, 131) * 0.38);
    puffs.push({
      px: cx + Math.cos(a) * dist * 1.15,
      py: groundY - treeH * 0.56 + Math.sin(a) * dist * 0.72,
      rx: pr * 1.08,
      ry: pr * 0.9,
    });
  }

  const yMin = Math.max(0, Math.floor(groundY - treeH - crownR * 0.3));
  const yMax = Math.min(bottomRow, Math.ceil(groundY + 1));
  const xMin = Math.max(0, Math.floor(cx - crownR * 1.8));
  const xMax = Math.min(width - 1, Math.ceil(cx + crownR * 1.8));

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      let bestNorm = 2;
      let hitPuff: { px: number; py: number; rx: number; ry: number } | undefined;
      for (let i = 0; i < puffs.length; i++) {
        const p = puffs[i]!;
        const nx = (x - p.px) / p.rx;
        const ny = (y - p.py) / p.ry;
        const d = nx * nx + ny * ny;
        if (d < bestNorm) {
          bestNorm = d;
          hitPuff = p;
        }
      }
      if (!hitPuff || bestNorm > 1) continue;

      const lx = (x - hitPuff.px) / Math.max(1, hitPuff.rx);
      const ly = (y - hitPuff.py) / Math.max(1, hitPuff.ry);
      // Light from upper lightSide illuminates upper-facing crown clusters cleanly
      const crownLit = clamp01(0.52 + lx * lightSide * 0.55 - ly * 0.45);
      const overallTop = clamp01((groundY - y) / Math.max(1, treeH));
      const leafClump = (hash2D(Math.floor(x / 2) + seed, Math.floor(y / 2), 419) - 0.5) * 0.14;
      const lum = clamp01(0.14 + crownLit * 0.56 + overallTop * 0.28 + leafClump);
      plotOpaque(out, width, height, x, y, lum);
    }
  }
}

function drawBoulder(
  out: Uint8Array,
  width: number,
  height: number,
  bottomRow: number,
  cx: number,
  groundY: number,
  rockH: number,
  lightSide: number,
  seed: number,
): void {
  const rx = Math.max(3, rockH * (1.15 + hash1D(seed, 31) * 0.65));
  const ry = Math.max(2, rockH * 0.65);
  const cy = groundY - ry * 0.35;
  const xMin = Math.max(0, Math.floor(cx - rx - 2));
  const xMax = Math.min(width - 1, Math.ceil(cx + rx + 2));
  const yMin = Math.max(0, Math.floor(cy - ry - 2));
  const yMax = Math.min(bottomRow, Math.ceil(groundY + 2));

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const nx = (x - cx) / rx;
      const ny = (y - cy) / ry;
      const jag = (hash2D(Math.floor(x / 3) + seed, Math.floor(y / 3), 509) - 0.5) * 0.22;
      if (nx * nx + ny * ny + jag > 1) continue;
      const lit = clamp01(0.42 + nx * lightSide * 0.65 - ny * 0.42);
      const strata = (hash2D(Math.floor(x / 2), Math.floor(y / 2) + seed, 613) - 0.5) * 0.12;
      const lum = clamp01(0.1 + lit * 0.78 + strata);
      plotOpaque(out, width, height, x, y, lum);
    }
  }
}

export const treelineNode: NodeSpec = {
  type: "treeline",
  summary:
    "Generate painterly pixel-art conifer pines, autumn deciduous foliage crowns, mixed alpine forests, or rocky shoreline mounds with directional crown lighting and seamless scrolling.",
  inputs: [],
  params: [
    {
      name: "baseY",
      type: "number",
      default: 0.76,
      min: 0.1,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical shoreline/hill baseline.",
    },
    {
      name: "bottomY",
      type: "number",
      default: 0.76,
      min: 0.1,
      max: 1,
      unit: "norm",
      animatable: false,
      description: "Lower clipping boundary (set equal to water horizonY for clean reflections).",
    },
    {
      name: "density",
      type: "number",
      default: 0.68,
      min: 0.05,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Tree/boulder coverage density along the contour.",
    },
    {
      name: "treeHeight",
      type: "number",
      default: 28,
      min: 6,
      max: 120,
      unit: "px",
      animatable: false,
      description: "Average height of trees or boulders in pixels.",
    },
    {
      name: "heightVar",
      type: "number",
      default: 0.55,
      min: 0,
      max: 0.9,
      unit: "factor",
      animatable: false,
      description: "Random height variation across individual trees.",
    },
    {
      name: "hillAmp",
      type: "number",
      default: 0.08,
      min: 0,
      max: 0.35,
      unit: "norm",
      animatable: false,
      description: "Gentle underlying hillside or island mound contour height.",
    },
    {
      name: "gapCenter",
      type: "number",
      default: 0.5,
      min: 0,
      max: 1,
      unit: "norm",
      animatable: true,
      description: "Normalized X center of an optional open vista gap in the treeline.",
    },
    {
      name: "gapWidth",
      type: "number",
      default: 0,
      min: 0,
      max: 0.95,
      unit: "norm",
      animatable: true,
      description: "Normalized width of open lake/valley vista gap (0 = continuous treeline).",
    },
    {
      name: "style",
      type: "enum",
      default: "mixed",
      values: ["conifer", "deciduous", "mixed", "rocks"],
      unit: "none",
      animatable: false,
      description:
        "conifer = tiered pine/spruce spires; deciduous = fluffy clustered broadleaf/autumn crowns; mixed = pines + broadleaf trees; rocks = coastal shoreline boulders.",
    },
    {
      name: "lightSide",
      type: "number",
      default: -0.7,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Horizontal light direction (-1 = lit from left, +1 = lit from right).",
    },
    {
      name: "fogBottom",
      type: "number",
      default: 0.22,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Atmospheric ground mist lift along the shoreline base.",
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
      name: "flowX",
      type: "number",
      default: 0,
      min: -16,
      max: 16,
      unit: "flow",
      animatable: false,
      description: "Horizontal parallax drift (cycles per loop when loop=true, else px/frame).",
    },
    {
      name: "loop",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Wrap treeline slots periodically across frames for seamless parallax looping.",
    },
    {
      name: "period",
      type: "integer",
      default: 8,
      min: 2,
      max: 32,
      unit: "cells",
      animatable: false,
      description: "Horizontal cell repeat period when loop=true.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const baseY = params.baseY as number;
    const bottomY = params.bottomY as number;
    const density = params.density as number;
    const treeHeight = params.treeHeight as number;
    const heightVar = params.heightVar as number;
    const hillAmp = params.hillAmp as number;
    const gapCenter = params.gapCenter as number;
    const gapWidth = params.gapWidth as number;
    const style = params.style as string;
    const lightSide = params.lightSide as number;
    const fogBottom = params.fogBottom as number;
    const offsetX = params.offsetX as number;
    const flowX = params.flowX as number;
    const loop = params.loop as boolean;
    const period = params.period as number;

    const baseSeed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const hillSeed = (baseSeed ^ 0x5bd1e995) >>> 0;
    const bottomRow = Math.min(height - 1, Math.round(bottomY * (height - 1)));
    const basePx = baseY * (height - 1);

    const cellPx = Math.max(12, treeHeight * 1.45);
    const phase = ctx.frameIndex / Math.max(1, ctx.frameCount);
    const shiftCells = loop
      ? Math.round(flowX) * period * phase
      : (flowX * ctx.frameIndex) / cellPx;
    const pCells = loop ? period : 0;

    // 1. Compute gentle underlying hillside/island ground profile and fill base mound
    const hillY = new Float32Array(width);
    const invW = width > 1 ? 1 / (width - 1) : 0;
    const halfGap = gapWidth * 0.5;

    for (let x = 0; x < width; x++) {
      const nx = x * invW;
      const uCell = (x + offsetX) / cellPx + shiftCells;
      const h1 = valueNoise1D(uCell, hillSeed, pCells);
      const h2 = valueNoise1D(uCell * 2, (hillSeed ^ 0x3c6ef372) >>> 0, pCells > 0 ? pCells * 2 : 0);
      let mound = (h1 * 0.7 + h2 * 0.3) * hillAmp * height;

      if (halfGap > 0) {
        const gDist = Math.abs(nx - gapCenter);
        if (gDist < halfGap) {
          mound = -16; // Drops shoreline cleanly below bottomY inside the open lake vista
        } else if (gDist < halfGap + 0.08) {
          const edgeFade = smoothstep((gDist - halfGap) / 0.08);
          mound = -8 * (1 - edgeFade) + mound * edgeFade;
        }
      }

      hillY[x] = basePx - mound;

      // Fill underlying hillside/shore bank down to bottomRow
      if (hillAmp > 0 && hillY[x]! <= bottomRow) {
        const y0 = Math.max(0, Math.ceil(hillY[x]!));
        const span = Math.max(1, bottomRow - y0);
        for (let y = y0; y <= bottomRow; y++) {
          const depth = (y - y0) / span;
          const lum = clamp01(0.24 - depth * 0.1 + (h2 - 0.5) * 0.08);
          plotOpaque(out, width, height, x, y, lum);
        }
      }
    }

    // 2. Place deterministic trees/boulders in 2 depth passes (back taller muted -> front crisp)
    const slotsPerCell = Math.max(2, Math.round(3 + density * 5));
    const slotPx = cellPx / slotsPerCell;
    const totalShiftPx = offsetX + shiftCells * cellPx;
    const marginPx = treeHeight * 1.4;
    const firstSlot = Math.floor((totalShiftPx - marginPx) / slotPx);
    const lastSlot = Math.ceil((totalShiftPx + width + marginPx) / slotPx);
    const periodSlots = pCells > 0 ? pCells * slotsPerCell : 0;

    for (let pass = 0; pass < 2; pass++) {
      for (let s = firstSlot; s <= lastSlot; s++) {
        const ws = periodSlots > 0 ? wrapMod(s, periodSlots) : s;
        const slotSeed = (baseSeed ^ Math.imul(ws + 17, 2_654_435_761) ^ (pass * 0x9e3779b9)) >>> 0;

        if (hash1D(ws, slotSeed) > density * (pass === 0 ? 0.78 : 0.92)) {
          continue;
        }

        const jitter = (hash1D(ws + 3, slotSeed ^ 0x1234) - 0.5) * slotPx * 0.85;
        const screenX = s * slotPx + jitter - totalShiftPx;
        if (screenX < -treeHeight || screenX >= width + treeHeight) continue;

        const nx = clamp01(screenX * invW);
        if (halfGap > 0 && Math.abs(nx - gapCenter) < halfGap) continue;

        const colIdx = Math.max(0, Math.min(width - 1, Math.round(screenX)));
        const groundY = hillY[colIdx]!;
        if (groundY > bottomRow + 4) continue;

        const hRand = hash1D(ws + 11, slotSeed ^ 0xabcd);
        const passScale = pass === 0 ? 1.05 : 0.86;
        const thisH = Math.max(
          5,
          treeHeight * passScale * (1 - heightVar * 0.5 + hRand * heightVar),
        );

        let kind = style;
        if (style === "mixed") {
          kind = hash1D(ws + 19, slotSeed ^ 0x7777) < 0.52 ? "conifer" : "deciduous";
        }

        if (kind === "rocks") {
          drawBoulder(out, width, height, bottomRow, screenX, groundY, thisH * 0.55, lightSide, slotSeed);
        } else if (kind === "deciduous") {
          drawDeciduous(out, width, height, bottomRow, screenX, groundY, thisH, lightSide, slotSeed);
        } else {
          drawConifer(out, width, height, bottomRow, screenX, groundY, thisH, lightSide, slotSeed);
        }
      }
    }

    // 3. Optional atmospheric ground mist lift near bottomRow
    if (fogBottom > 0) {
      const fogBandPx = Math.max(4, Math.min(height * 0.25, treeHeight * 0.85));
      for (let y = Math.max(0, bottomRow - Math.ceil(fogBandPx)); y <= bottomRow; y++) {
        const tFog = clamp01(1 - (bottomRow - y) / fogBandPx);
        const lift = tFog * tFog * fogBottom * 0.45;
        for (let x = 0; x < width; x++) {
          const o = (y * width + x) * 4;
          if (out[o + 3]! === 0) continue;
          const lum = clamp01(out[o]! / 255 + lift * (0.72 - out[o]! / 255));
          const b = unitToByte(lum);
          out[o] = b;
          out[o + 1] = b;
          out[o + 2] = b;
        }
      }
    }

    return out;
  },
};
