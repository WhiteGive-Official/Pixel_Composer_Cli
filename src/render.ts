import { sampleNumberParam } from "./animation.ts";
import { evaluateGraph } from "./graph.ts";
import type { CompiledGraph } from "./graph.ts";
import { PALETTE_NATIVE_NODE_TYPES, applyPaletteMapping, getNodeSpec } from "./nodes/index.ts";
import type { DecodedAsset, PaletteRgb, StaticParamValue } from "./nodes/index.ts";
import {
  getCompiledGraph,
  hasCompiledGraph,
  hexToRgb,
  parseRecipe,
} from "./recipe.ts";
import type {
  GraphRecipe,
  Palette,
  ParsedGraphNode,
  Recipe,
  ShockwaveRecipe,
} from "./recipe.ts";

const TAU = Math.PI * 2;

const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
] as const;

interface ArcSpec {
  readonly centerAngle: number;
  readonly halfSpan: number;
  readonly radialOffset: number;
  readonly driftSpeed: number;
  readonly birth: number;
  readonly life: number;
  readonly peakColor: 1 | 2 | 3;
}

interface SparkSpec {
  readonly angle: number;
  readonly birth: number;
  readonly life: number;
  readonly startRFrac: number;
  readonly endRFrac: number;
  readonly maxStreak: number;
  readonly swirl: number;
  readonly hotTier: 2 | 3;
  readonly phaseOffset: number;
}

interface ShockwaveSpec {
  readonly starAngle: number;
  readonly starRayScales: readonly [number, number, number, number];
  readonly diagRayScales: readonly [number, number, number, number];
  readonly wobblePhases: readonly [number, number, number];
  readonly ringGaps: readonly { readonly angle: number; readonly width: number; readonly startT: number }[];
  readonly innerArcs: readonly ArcSpec[];
  readonly outerArcs: readonly ArcSpec[];
  readonly sparks: readonly SparkSpec[];
}

function createRng(seed: number): () => number {
  let state = (seed ^ 0x9e3779b9) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function angleDiff(a: number, b: number): number {
  let d = (a - b) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

function bayerThreshold(x: number, y: number): number {
  const idx = ((y & 3) << 2) | (x & 3);
  return (BAYER_4X4[idx]! + 0.5) / 16;
}

function createShockwaveSpec(seed: number): ShockwaveSpec {
  const rand = createRng(seed);

  const starAngle = (rand() - 0.5) * 0.28;
  const starRayScales = [
    0.92 + rand() * 0.16,
    0.92 + rand() * 0.16,
    0.92 + rand() * 0.16,
    0.92 + rand() * 0.16,
  ] as const;
  const diagRayScales = [
    0.8 + rand() * 0.3,
    0.8 + rand() * 0.3,
    0.8 + rand() * 0.3,
    0.8 + rand() * 0.3,
  ] as const;

  const wobblePhases = [
    rand() * TAU,
    rand() * TAU,
    rand() * TAU,
  ] as const;

  // 7 gaps that gradually open up along the main ring to form coherent broken arcs.
  const gapCount = 7;
  const baseGapAngle = rand() * TAU;
  const ringGaps: Array<{ angle: number; width: number; startT: number }> = [];
  for (let i = 0; i < gapCount; i++) {
    const slot = baseGapAngle + (i / gapCount) * TAU + (rand() - 0.5) * 0.36;
    ringGaps.push({
      angle: slot,
      width: 0.24 + rand() * 0.28,
      startT: 0.26 + rand() * 0.24,
    });
  }

  // 5 inner echo arcs trailing behind the main wave.
  const innerCount = 5;
  const baseInnerAngle = rand() * TAU;
  const innerArcs: ArcSpec[] = [];
  for (let i = 0; i < innerCount; i++) {
    innerArcs.push({
      centerAngle: baseInnerAngle + (i / innerCount) * TAU + (rand() - 0.5) * 0.35,
      halfSpan: 0.28 + rand() * 0.24,
      radialOffset: -0.04 + rand() * 0.08,
      driftSpeed: (rand() < 0.5 ? -1 : 1) * (0.14 + rand() * 0.22),
      birth: 0.2 + rand() * 0.18,
      life: 0.5 + rand() * 0.26,
      peakColor: rand() < 0.45 ? 2 : 1,
    });
  }

  // 4 thin outer crescent wisps racing slightly ahead of the main wave.
  const outerCount = 4;
  const baseOuterAngle = rand() * TAU;
  const outerArcs: ArcSpec[] = [];
  for (let i = 0; i < outerCount; i++) {
    outerArcs.push({
      centerAngle: baseOuterAngle + (i / outerCount) * TAU + (rand() - 0.5) * 0.45,
      halfSpan: 0.22 + rand() * 0.22,
      radialOffset: 0.06 + rand() * 0.08,
      driftSpeed: (rand() < 0.5 ? -1 : 1) * (0.1 + rand() * 0.2),
      birth: 0.22 + rand() * 0.16,
      life: 0.54 + rand() * 0.26,
      peakColor: rand() < 0.65 ? 2 : 1,
    });
  }

  // 18 radial sparks with staggered lifetimes for energetic burst + lingering dissipation.
  const sparkCount = 18;
  const baseSparkAngle = rand() * TAU;
  const sparks: SparkSpec[] = [];
  for (let i = 0; i < sparkCount; i++) {
    const fastOuter = i % 2 === 0;
    const lateSpark = i % 3 === 0;
    sparks.push({
      angle: baseSparkAngle + (i / sparkCount) * TAU + (rand() - 0.5) * 0.28,
      birth: lateSpark ? 0.14 + rand() * 0.24 : 0.04 + rand() * 0.18,
      life: lateSpark ? 0.58 + rand() * 0.24 : 0.44 + rand() * 0.24,
      startRFrac: fastOuter ? 0.26 + rand() * 0.18 : 0.18 + rand() * 0.18,
      endRFrac: fastOuter ? 0.9 + rand() * 0.1 : 0.72 + rand() * 0.2,
      maxStreak: fastOuter ? 3.2 + rand() * 3.0 : 2.0 + rand() * 2.2,
      swirl: (rand() - 0.5) * 0.18,
      hotTier: fastOuter || rand() < 0.55 ? 3 : 2,
      phaseOffset: rand() * TAU,
    });
  }

  return {
    starAngle,
    starRayScales,
    diagRayScales,
    wobblePhases,
    ringGaps,
    innerArcs,
    outerArcs,
    sparks,
  };
}

class PixelCanvas {
  readonly size: number;
  readonly margin: number;
  readonly indices: Int8Array;

  constructor(size: number, margin: number) {
    this.size = size;
    this.margin = margin;
    this.indices = new Int8Array(size * size);
    this.indices.fill(-1);
  }

  setMax(x: number, y: number, colorIdx: number): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (
      ix < this.margin ||
      ix >= this.size - this.margin ||
      iy < this.margin ||
      iy >= this.size - this.margin
    ) {
      return;
    }
    const pos = iy * this.size + ix;
    if (colorIdx > this.indices[pos]!) {
      this.indices[pos] = colorIdx;
    }
  }

  setMaxDither(x: number, y: number, colorIdx: number, coverage: number): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (
      ix < this.margin ||
      ix >= this.size - this.margin ||
      iy < this.margin ||
      iy >= this.size - this.margin
    ) {
      return;
    }
    if (coverage <= 0) return;
    if (coverage < 1 && coverage <= bayerThreshold(ix, iy)) return;
    const pos = iy * this.size + ix;
    if (colorIdx > this.indices[pos]!) {
      this.indices[pos] = colorIdx;
    }
  }

  toRgba(paletteRgb: PaletteRgb): Uint8Array {
    if (paletteRgb.length < 2) {
      throw new RangeError(
        `Palette must contain at least 2 colors (got ${paletteRgb.length})`,
      );
    }
    const last = paletteRgb.length - 1;
    const mappedPalette = [
      paletteRgb[Math.round((0 * last) / 3)]!,
      paletteRgb[Math.round((1 * last) / 3)]!,
      paletteRgb[Math.round((2 * last) / 3)]!,
      paletteRgb[Math.round((3 * last) / 3)]!,
    ] as const;
    const out = new Uint8Array(this.size * this.size * 4);
    for (let i = 0; i < this.indices.length; i++) {
      const idx = this.indices[i]!;
      if (idx < 0) continue;
      const rgb = mappedPalette[idx]!;
      const o = i * 4;
      out[o] = rgb[0];
      out[o + 1] = rgb[1];
      out[o + 2] = rgb[2];
      out[o + 3] = 255;
    }
    return out;
  }
}

function drawArc(
  canvas: PixelCanvas,
  cx: number,
  cy: number,
  radius: number,
  thickness: number,
  centerAngle: number,
  halfSpan: number,
  peakColor: 1 | 2 | 3,
  visibility: number,
): void {
  if (visibility <= 0.02 || radius <= 0.5 || halfSpan <= 0.02) return;
  const rMin = Math.max(0, Math.floor(radius - thickness - 1));
  const rMax = Math.ceil(radius + thickness + 1);
  const startX = Math.max(canvas.margin, Math.floor(cx - rMax));
  const endX = Math.min(canvas.size - canvas.margin - 1, Math.ceil(cx + rMax));
  const startY = Math.max(canvas.margin, Math.floor(cy - rMax));
  const endY = Math.min(canvas.size - canvas.margin - 1, Math.ceil(cy + rMax));

  for (let y = startY; y <= endY; y++) {
    for (let x = startX; x <= endX; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist < rMin || dist > rMax) continue;

      const ang = Math.atan2(dy, dx);
      const aNorm = Math.abs(angleDiff(ang, centerAngle)) / halfSpan;
      if (aNorm > 1) continue;

      const taper = Math.sqrt(Math.max(0, 1 - aNorm * aNorm));
      const localHalfThick = (thickness * 0.5) * (0.45 + 0.55 * taper);
      const dr = Math.abs(dist - radius);
      if (dr > localHalfThick + 0.45) continue;

      const coreFrac = 1 - dr / Math.max(0.45, localHalfThick + 0.45);
      const energy = coreFrac * (0.45 + 0.55 * taper) * visibility;

      if (energy >= 0.72) {
        canvas.setMax(x, y, peakColor);
      } else if (energy >= 0.46) {
        canvas.setMax(x, y, Math.max(1, peakColor - 1));
      } else if (energy >= 0.24) {
        canvas.setMaxDither(x, y, Math.max(0, peakColor - 2), energy * 2.4);
      } else if (energy >= 0.1) {
        canvas.setMaxDither(x, y, 0, energy * 3.1);
      }
    }
  }
}

export function assertFrameIndex(index: number, frames: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= frames) {
    throw new RangeError(
      `Frame index (${index}) must be an integer between 0 and ${frames - 1}`,
    );
  }
}

export function resolvePaletteRgb(palette: Palette): PaletteRgb {
  return Object.freeze(palette.map((hex) => Object.freeze(hexToRgb(hex))));
}

export function sampleNodeParams(
  node: ParsedGraphNode,
  frameIndex: number,
): Record<string, StaticParamValue> {
  const staticParams: Record<string, StaticParamValue> = {};
  for (const [key, value] of Object.entries(node.params)) {
    if (typeof value === "object" && value !== null) {
      staticParams[key] = sampleNumberParam(value, frameIndex);
    } else {
      staticParams[key] = value;
    }
  }
  return staticParams;
}

export function renderGraphNode(
  node: ParsedGraphNode,
  inputs: Record<string, Uint8Array>,
  frameIndex: number,
  frameCount: number,
  width: number,
  height: number,
  seed: number,
  palette: PaletteRgb,
  nodePalette: PaletteRgb | undefined,
  assets?: ReadonlyMap<string, DecodedAsset>,
): Uint8Array {
  const spec = getNodeSpec(node.type);
  if (!spec) {
    throw new Error(`Unknown node type "${node.type}" on node "${node.id}"`);
  }
  const staticParams = sampleNodeParams(node, frameIndex);
  const effectivePalette = nodePalette ?? palette;
  const rawOut = spec.run(inputs, staticParams, {
    size: Math.min(width, height),
    width,
    height,
    seed,
    nodeId: node.id,
    palette: effectivePalette,
    frameIndex,
    frameCount,
    ...(assets ? { assets } : {}),
  });
  if (!PALETTE_NATIVE_NODE_TYPES.has(node.type) && nodePalette !== undefined) {
    return applyPaletteMapping(rawOut, width, height, nodePalette, {
      mode: "stepped",
      gamma: 1,
      alphaThreshold: 0,
    });
  }
  return rawOut;
}

export const STATIC_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const STATIC_CACHE_MAX_ENTRIES = 64;

const STATIC_SAFE_NODE_TYPES: ReadonlySet<string> = new Set([
  "circle",
  "ring",
  "noise",
  "outline",
  "glow",
  "blend",
  "colorize",
  "mask",
  "transform",
  "displace",
  "dissolve",
  "stroke",
  "png",
  "posterize",
  "levels",
  "gradient",
  "paletteMap",
  "dither",
  "sky",
  "celestial",
  "godRays",
  "rimLight",
  "bloom",
  "chromaticAberration",
  "vignette",
  "colorAdjust",
  "polar",
  "pixelClean",
  "smear",
  "extrude2d",
  "normalLight",
  "blobify",
  // Conditionally static (checked individually below):
  "fractalNoise",
  "cellular",
  "caustics",
  "cumulus",
  "ridge",
  "treeline",
  "reflect",
  "landmark",
]);

function isNodeParamAnimated(node: ParsedGraphNode): boolean {
  for (const val of Object.values(node.params)) {
    if (typeof val === "object" && val !== null && val.kind === "animated") {
      return true;
    }
  }
  return false;
}

function getStaticParamNumber(node: ParsedGraphNode, key: string): number {
  const val = node.params[key];
  if (typeof val === "number") return val;
  if (typeof val === "object" && val !== null && val.kind === "static") {
    return val.value;
  }
  return 0;
}

function isNodeSelfStatic(node: ParsedGraphNode): boolean {
  if (!STATIC_SAFE_NODE_TYPES.has(node.type)) {
    return false;
  }
  if (isNodeParamAnimated(node)) {
    return false;
  }
  if (node.type === "cellular") {
    const loop = node.params.loop === true;
    const flowX = getStaticParamNumber(node, "flowX");
    const flowY = getStaticParamNumber(node, "flowY");
    // cellular orbits feature points whenever loop === true, even if flowX/flowY are 0.
    if (loop || flowX !== 0 || flowY !== 0) {
      return false;
    }
  } else if (node.type === "fractalNoise" || node.type === "cumulus") {
    const flowX = getStaticParamNumber(node, "flowX");
    const flowY = getStaticParamNumber(node, "flowY");
    if (flowX !== 0 || flowY !== 0) {
      return false;
    }
  } else if (node.type === "caustics") {
    const speed = getStaticParamNumber(node, "speed");
    const flowX = getStaticParamNumber(node, "flowX");
    const flowY = getStaticParamNumber(node, "flowY");
    if (speed !== 0 || flowX !== 0 || flowY !== 0) {
      return false;
    }
  } else if (node.type === "ridge" || node.type === "treeline") {
    const flowX = getStaticParamNumber(node, "flowX");
    if (flowX !== 0) {
      return false;
    }
  } else if (node.type === "reflect") {
    const waveSpeed = getStaticParamNumber(node, "waveSpeed");
    const waveAmp = getStaticParamNumber(node, "waveAmp");
    const glintStrength = getStaticParamNumber(node, "glintStrength");
    const rippleContrast = getStaticParamNumber(node, "rippleContrast");
    if (waveSpeed !== 0 && (waveAmp > 0 || glintStrength > 0 || rippleContrast > 0)) {
      return false;
    }
  } else if (node.type === "landmark") {
    const kind = typeof node.params.kind === "string" ? node.params.kind : "lighthouse";
    const driftX = getStaticParamNumber(node, "driftX");
    const bobAmp = getStaticParamNumber(node, "bobAmp");
    const glow = getStaticParamNumber(node, "glow");
    const wake = getStaticParamNumber(node, "wake");
    const reflect = node.params.reflect === true;
    if (driftX !== 0 || kind === "birds") {
      return false;
    }
    if (kind === "lighthouse" && glow > 0) {
      return false;
    }
    if ((kind === "boat" || kind === "sailboat") && (bobAmp > 0 || wake > 0 || reflect)) {
      return false;
    }
  }
  return true;
}

export function getStaticNodeIds(compiled: CompiledGraph<ParsedGraphNode>): ReadonlySet<string> {
  const staticIds = new Set<string>();
  for (const node of compiled.reachableOrder) {
    if (!isNodeSelfStatic(node)) continue;
    let allUpstreamStatic = true;
    for (const upstreamId of Object.values(node.inputs)) {
      if (!staticIds.has(upstreamId)) {
        allUpstreamStatic = false;
        break;
      }
    }
    if (allUpstreamStatic) {
      staticIds.add(node.id);
    }
  }
  return staticIds;
}

export interface RendererOptions {
  readonly disableCache?: boolean;
  readonly maxCacheBytes?: number;
  readonly maxCacheEntries?: number;
}

export interface RendererStats {
  readonly staticNodeIds: readonly string[];
  readonly nodeEvalCounts: Record<string, number>;
  cacheHits: number;
  cacheMisses: number;
  cachedBytes: number;
  cachedEntries: number;
}

function createGraphFrameRendererWithStats(
  recipe: GraphRecipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
  options?: RendererOptions,
): { readonly render: (index: number) => Uint8Array; readonly stats: RendererStats } {
  const compiled = getCompiledGraph(recipe);
  const globalPaletteRgb = resolvePaletteRgb(recipe.palette);
  const nodePaletteMap = new Map<string, PaletteRgb>();
  for (const node of compiled.reachableOrder) {
    if (node.palette !== undefined) {
      nodePaletteMap.set(node.id, resolvePaletteRgb(node.palette));
    }
  }

  const useCache = options?.disableCache !== true;
  const maxCacheBytes = options?.maxCacheBytes ?? STATIC_CACHE_MAX_BYTES;
  const maxCacheEntries = options?.maxCacheEntries ?? STATIC_CACHE_MAX_ENTRIES;
  const staticIds = useCache ? getStaticNodeIds(compiled) : new Set<string>();
  const staticCache = new Map<string, Uint8Array>();

  const stats: RendererStats = {
    staticNodeIds: Array.from(staticIds).sort(),
    nodeEvalCounts: {},
    cacheHits: 0,
    cacheMisses: 0,
    cachedBytes: 0,
    cachedEntries: 0,
  };

  const render = (index: number): Uint8Array => {
    assertFrameIndex(index, recipe.frames);
    const out = evaluateGraph<ParsedGraphNode, Uint8Array>(compiled, (node, inputs) => {
      if (useCache && staticIds.has(node.id)) {
        const hit = staticCache.get(node.id);
        if (hit !== undefined) {
          stats.cacheHits++;
          return hit;
        }
        stats.cacheMisses++;
        const computed = renderGraphNode(
          node,
          inputs,
          index,
          recipe.frames,
          recipe.width,
          recipe.height,
          recipe.seed,
          globalPaletteRgb,
          nodePaletteMap.get(node.id),
          assets,
        );
        stats.nodeEvalCounts[node.id] = (stats.nodeEvalCounts[node.id] ?? 0) + 1;
        if (
          staticCache.size < maxCacheEntries &&
          stats.cachedBytes + computed.byteLength <= maxCacheBytes
        ) {
          staticCache.set(node.id, computed);
          stats.cachedBytes += computed.byteLength;
          stats.cachedEntries = staticCache.size;
        }
        return computed;
      }
      stats.nodeEvalCounts[node.id] = (stats.nodeEvalCounts[node.id] ?? 0) + 1;
      return renderGraphNode(
        node,
        inputs,
        index,
        recipe.frames,
        recipe.width,
        recipe.height,
        recipe.seed,
        globalPaletteRgb,
        nodePaletteMap.get(node.id),
        assets,
      );
    });
    return new Uint8Array(out);
  };

  return { render, stats };
}

function createGraphFrameRenderer(
  recipe: GraphRecipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
): (index: number) => Uint8Array {
  return createGraphFrameRendererWithStats(recipe, assets).render;
}

function renderShockwaveFrame(recipe: ShockwaveRecipe, index: number): Uint8Array {
  assertFrameIndex(index, recipe.frames);

  const size = recipe.size;
  const scale = size / 64;
  const margin = Math.max(2, Math.round(size * 0.05));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const maxR = size / 2 - margin - 1.25;

  const t = recipe.frames === 1 ? 0.35 : index / (recipe.frames - 1);
  const easeOut = 1 - Math.pow(1 - t, 2.35);

  const spec = createShockwaveSpec(recipe.seed);
  const canvas = new PixelCanvas(size, margin);

  // 1) Primary shockwave ring: fast-out expansion, bright leading edge, coherent breakup into arcs.
  const ringRadius = lerp(3.4 * scale, maxR * 0.91, easeOut);
  const ringFade =
    t < 0.58 ? 1 : 1 - smoothstep(0.58, 1.0, t) * 0.88;
  const ringThickness = lerp(5.4 * scale, 2.0 * scale, Math.pow(t, 0.72));
  const wobbleAmp = lerp(0.5 * scale, 1.45 * scale, t);

  if (ringFade > 0.06) {
    const outerScan = Math.ceil(ringRadius + ringThickness + wobbleAmp + 2);
    const x0 = Math.max(margin, Math.floor(cx - outerScan));
    const x1 = Math.min(size - margin - 1, Math.ceil(cx + outerScan));
    const y0 = Math.max(margin, Math.floor(cy - outerScan));
    const y1 = Math.min(size - margin - 1, Math.ceil(cy + outerScan));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        if (dist < 0.5) continue;

        const ang = Math.atan2(dy, dx);
        const wobble =
          wobbleAmp *
          (0.55 * Math.sin(ang * 3 + spec.wobblePhases[0] + t * 2.2) +
            0.3 * Math.cos(ang * 5 + spec.wobblePhases[1] - t * 1.7) +
            0.15 * Math.sin(ang * 7 + spec.wobblePhases[2] + t * 3.1));

        // Compute coherent breakup mask from seed-derived ring gaps.
        let gapPenalty = 0;
        for (let g = 0; g < spec.ringGaps.length; g++) {
          const gap = spec.ringGaps[g]!;
          if (t < gap.startT) continue;
          const growth = smoothstep(gap.startT, Math.min(1, gap.startT + 0.52), t);
          const halfW = gap.width * (0.28 + 1.05 * growth);
          const dAng = Math.abs(angleDiff(ang, gap.angle + t * 0.16));
          if (dAng < halfW) {
            const p = Math.cos((dAng / halfW) * (Math.PI / 2));
            gapPenalty = Math.max(gapPenalty, p * growth);
          }
        }

        const localMask = ringFade * (1 - gapPenalty * 1.25);
        if (localMask <= 0.1) continue;

        const rLocal = ringRadius + wobble;
        // Asymmetric ring profile: sharp bright front edge, richer purple trailing tail.
        const signed = dist - rLocal;
        const frontWidth = Math.max(0.9 * scale, ringThickness * 0.42);
        const backWidth = Math.max(1.4 * scale, ringThickness * 0.85);

        let radialStrength = 0;
        let isLeadingEdge = false;
        if (signed >= 0 && signed <= frontWidth + 0.65) {
          radialStrength = 1 - signed / (frontWidth + 0.65);
          isLeadingEdge = signed <= Math.max(1.15 * scale, frontWidth * 0.72);
        } else if (signed < 0 && -signed <= backWidth + 0.65) {
          radialStrength = 1 - -signed / (backWidth + 0.65);
        }

        if (radialStrength <= 0) continue;

        const intensity = radialStrength * localMask;
        // Color ramp: hot white/cyan front -> violet body -> dark purple trailing edge.
        if (isLeadingEdge && intensity >= 0.48 && t < 0.84) {
          const whiteCutoff = lerp(0.56, 0.82, t);
          if (intensity >= whiteCutoff && t < 0.72) {
            canvas.setMax(x, y, 3);
          } else {
            canvas.setMax(x, y, 2);
          }
        } else if (intensity >= 0.64 && t < 0.86) {
          canvas.setMax(x, y, isLeadingEdge || t < 0.44 ? 2 : 1);
        } else if (intensity >= 0.4) {
          canvas.setMaxDither(x, y, 1, Math.min(1, intensity * 1.5));
        } else if (intensity >= 0.15) {
          canvas.setMaxDither(x, y, 0, Math.min(1, intensity * 2.1));
        }
      }
    }
  }

  // 2) Secondary inner echo arcs for layered RPG shockwave depth.
  for (const arc of spec.innerArcs) {
    if (t < arc.birth || t > arc.birth + arc.life) continue;
    const u = (t - arc.birth) / arc.life;
    const vis = Math.sin(u * Math.PI) * 0.92;
    const rad = Math.min(maxR * 0.85, ringRadius * (0.64 + arc.radialOffset) + u * 2.5 * scale);
    const thick = lerp(2.2 * scale, 1.0 * scale, u);
    drawArc(
      canvas,
      cx,
      cy,
      rad,
      thick,
      arc.centerAngle + u * arc.driftSpeed,
      arc.halfSpan * lerp(1.05, 0.58, u),
      arc.peakColor,
      vis,
    );
  }

  // 3) Outer thin crescent wisps racing just ahead of the primary wave.
  for (const arc of spec.outerArcs) {
    if (t < arc.birth || t > arc.birth + arc.life) continue;
    const u = (t - arc.birth) / arc.life;
    const vis = Math.sin(u * Math.PI) * 0.86;
    const rad = Math.min(maxR * 0.98, ringRadius * (1.06 + arc.radialOffset) + u * 1.8 * scale);
    const thick = lerp(1.5 * scale, 0.9 * scale, u);
    drawArc(
      canvas,
      cx,
      cy,
      rad,
      thick,
      arc.centerAngle + u * arc.driftSpeed,
      arc.halfSpan * lerp(0.95, 0.52, u),
      arc.peakColor,
      vis,
    );
  }

  // 4) Center ignition flash and crisp 4-point pixel star burst.
  if (t < 0.42) {
    const flashLife = t / 0.42;
    // Punchy explosive surge peaking at frame 0, then rapid collapse as ring breaks free.
    const burstEnvelope =
      t < 0.08
        ? lerp(1.0, 0.96, t / 0.08)
        : Math.pow(1 - (t - 0.08) / 0.34, 1.55);

    const coreR = lerp(6.6 * scale, 0.8 * scale, Math.pow(flashLife, 0.78));
    const haloR = coreR * 1.82;
    const mainRayLen =
      (t < 0.1 ? lerp(15.5, 13.5, t / 0.1) : lerp(13.5, 2.5, (t - 0.1) / 0.32)) *
      scale;
    const diagRayLen = mainRayLen * 0.62;

    const scan = Math.ceil(Math.max(haloR, mainRayLen * 1.15) + 2);
    const x0 = Math.max(margin, Math.floor(cx - scan));
    const x1 = Math.min(size - margin - 1, Math.ceil(cx + scan));
    const y0 = Math.max(margin, Math.floor(cy - scan));
    const y1 = Math.min(size - margin - 1, Math.ceil(cy + scan));

    // Rotating local frame for star spikes.
    const cosA = Math.cos(spec.starAngle);
    const sinA = Math.sin(spec.starAngle);

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);

        // Diamond-blended central orb for authentic pixel flare silhouette.
        const manhattan = Math.abs(dx) + Math.abs(dy);
        const coreMetric = lerp(dist, manhattan * 0.78, 0.32);

        if (coreMetric <= haloR && burstEnvelope > 0.18) {
          const coreFrac = 1 - coreMetric / haloR;
          const val = coreFrac * burstEnvelope;
          if (val >= 0.62 && t < 0.32) {
            canvas.setMax(x, y, 3);
          } else if (val >= 0.4) {
            canvas.setMax(x, y, t < 0.4 ? 2 : 1);
          } else if (val >= 0.22) {
            canvas.setMaxDither(x, y, 1, val * 2.2);
          } else if (val >= 0.1) {
            canvas.setMaxDither(x, y, 0, val * 2.6);
          }
        }

        // Crisp 4-point primary rays + shorter 45° secondary rays.
        const lx = dx * cosA + dy * sinA;
        const ly = -dx * sinA + dy * cosA;
        const rayIdxMain =
          Math.abs(lx) >= Math.abs(ly)
            ? lx >= 0
              ? 0
              : 2
            : ly >= 0
              ? 1
              : 3;
        const alongMain = Math.max(Math.abs(lx), Math.abs(ly));
        const perpMain = Math.min(Math.abs(lx), Math.abs(ly));
        const lenMain = mainRayLen * spec.starRayScales[rayIdxMain]!;
        if (alongMain <= lenMain && burstEnvelope > 0.14) {
          const f = 1 - alongMain / lenMain;
          const maxPerp = Math.max(0.55, lerp(2.1 * scale, 0.35, 1 - f) * burstEnvelope);
          if (perpMain <= maxPerp) {
            const rayPower = f * burstEnvelope;
            if (rayPower >= 0.56 && perpMain <= 0.75 * scale) {
              canvas.setMax(x, y, 3);
            } else if (rayPower >= 0.34) {
              canvas.setMax(x, y, 2);
            } else if (rayPower >= 0.18) {
              canvas.setMaxDither(x, y, 1, rayPower * 2.8);
            } else {
              canvas.setMaxDither(x, y, 0, rayPower * 3.5);
            }
          }
        }

        const rx = (lx + ly) * Math.SQRT1_2;
        const ry = (ly - lx) * Math.SQRT1_2;
        const rayIdxDiag =
          Math.abs(rx) >= Math.abs(ry)
            ? rx >= 0
              ? 0
              : 2
            : ry >= 0
              ? 1
              : 3;
        const alongDiag = Math.max(Math.abs(rx), Math.abs(ry));
        const perpDiag = Math.min(Math.abs(rx), Math.abs(ry));
        const lenDiag = diagRayLen * spec.diagRayScales[rayIdxDiag]!;
        if (alongDiag <= lenDiag && t < 0.3 && burstEnvelope > 0.2) {
          const f = 1 - alongDiag / lenDiag;
          if (perpDiag <= Math.max(0.5, 1.05 * scale * f)) {
            const p = f * burstEnvelope;
            if (p >= 0.55) {
              canvas.setMax(x, y, 2);
            } else if (p >= 0.28) {
              canvas.setMaxDither(x, y, 1, p * 2.3);
            } else {
              canvas.setMaxDither(x, y, 0, p * 2.8);
            }
          }
        }
      }
    }
  }

  // 5) Coherent radial sparks flying outward (streaks while fast, dots while fading).
  for (const sp of spec.sparks) {
    if (t < sp.birth || t > sp.birth + sp.life) continue;
    const u = (t - sp.birth) / sp.life;
    const spEase = 1 - Math.pow(1 - u, 2.0);
    const angle = sp.angle + sp.swirl * spEase;
    const headR = lerp(sp.startRFrac * maxR, sp.endRFrac * maxR, spEase);
    const streakLen = Math.max(
      0,
      sp.maxStreak * scale * (1 - Math.pow(u, 0.85)) * (u < 0.12 ? u / 0.12 : 1),
    );
    const steps = Math.max(1, Math.ceil(streakLen * 1.4) + 1);
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);
    const twinkle = 0.78 + 0.22 * Math.sin(t * 19 + sp.phaseOffset);

    for (let s = 0; s < steps; s++) {
      const frac = steps === 1 ? 0 : s / (steps - 1);
      const r = headR - frac * streakLen;
      if (r < 0.5) continue;
      const px = cx + dirX * r;
      const py = cy + dirY * r;

      let colorIdx: number;
      if (s === 0) {
        if (u < 0.35) colorIdx = sp.hotTier;
        else if (u < 0.65) colorIdx = Math.max(1, sp.hotTier - 1);
        else if (u < 0.86) colorIdx = 1;
        else colorIdx = 0;
      } else if (frac < 0.55) {
        colorIdx = u < 0.45 ? 1 : 0;
      } else {
        colorIdx = 0;
      }

      const cov = (1 - u * 0.65) * (1 - frac * 0.38) * twinkle;
      if (s === 0 && u < 0.78) {
        canvas.setMax(px, py, colorIdx);
        // Subtle 1px highlight halo on very young bright sparks.
        if (sp.hotTier === 3 && u < 0.34 && size >= 48) {
          canvas.setMax(px + 1, py, 1);
          canvas.setMax(px - 1, py, 1);
          canvas.setMax(px, py + 1, 1);
          canvas.setMax(px, py - 1, 1);
        }
      } else if (s === 1 && u < 0.48) {
        canvas.setMax(px, py, colorIdx);
      } else {
        canvas.setMaxDither(px, py, colorIdx, cov * 1.45);
      }
    }
  }

  // 6) Tiny trailing ember specks on the final dissipation frame so it reads cleanly as fading out.
  if (t >= 0.96) {
    for (let i = 0; i < 6; i++) {
      const sp = spec.sparks[(i * 3) % spec.sparks.length]!;
      const r = lerp(0.76, 0.92, (i % 3) * 0.5) * maxR;
      const px = cx + Math.cos(sp.angle + sp.swirl) * r;
      const py = cy + Math.sin(sp.angle + sp.swirl) * r;
      canvas.setMax(px, py, i % 3 === 0 ? 1 : 0);
    }
  }

  const paletteRgb = resolvePaletteRgb(recipe.palette);
  return canvas.toRgba(paletteRgb);
}

export function createRendererWithStats(
  recipeInput: Recipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
  options?: RendererOptions,
): { readonly render: (index: number) => Uint8Array; readonly stats: RendererStats } {
  const recipe =
    recipeInput.effect === "graph" && hasCompiledGraph(recipeInput)
      ? recipeInput
      : parseRecipe(recipeInput);
  if (recipe.effect === "graph") {
    return createGraphFrameRendererWithStats(recipe, assets, options);
  }
  const stats: RendererStats = {
    staticNodeIds: [],
    nodeEvalCounts: {},
    cacheHits: 0,
    cacheMisses: 0,
    cachedBytes: 0,
    cachedEntries: 0,
  };
  return {
    render: (index: number) => renderShockwaveFrame(recipe, index),
    stats,
  };
}

export function createRenderer(
  recipeInput: Recipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
): (index: number) => Uint8Array {
  if (recipeInput.effect === "graph" && hasCompiledGraph(recipeInput)) {
    return createGraphFrameRenderer(recipeInput, assets);
  }
  const recipe = parseRecipe(recipeInput);
  if (recipe.effect === "graph") {
    return createGraphFrameRenderer(recipe, assets);
  }
  return (index: number) => renderShockwaveFrame(recipe, index);
}

export function renderFrame(
  recipeInput: Recipe,
  index: number,
  assets?: ReadonlyMap<string, DecodedAsset>,
): Uint8Array {
  return createRenderer(recipeInput, assets)(index);
}

export function renderFrames(
  recipeInput: Recipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
): Uint8Array[] {
  const recipe =
    recipeInput.effect === "graph" && hasCompiledGraph(recipeInput)
      ? recipeInput
      : parseRecipe(recipeInput);
  const draw =
    recipe.effect === "graph"
      ? createGraphFrameRenderer(recipe, assets)
      : (index: number) => renderShockwaveFrame(recipe, index);
  const out: Uint8Array[] = [];
  for (let i = 0; i < recipe.frames; i++) {
    out.push(draw(i));
  }
  return out;
}
