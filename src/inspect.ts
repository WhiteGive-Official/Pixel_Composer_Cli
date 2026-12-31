import { isTrackObject } from "./animation.ts";
import { encodePng } from "./export.ts";
import { getNodeSpec } from "./nodes/index.ts";
import type { DecodedAsset } from "./nodes/index.ts";
import { parseRecipe } from "./recipe.ts";
import type { Recipe } from "./recipe.ts";
import { createRenderer } from "./render.ts";

export interface FrameRectInfo {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PreviewResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly layout: "sheet" | "single";
  readonly background: "dark" | "transparent";
  readonly frames: readonly FrameRectInfo[];
}

export interface FrameMetrics {
  readonly index: number;
  readonly opaquePixels: number;
  readonly totalPixels: number;
  readonly coverage: number;
  readonly empty: boolean;
  readonly bbox: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
  readonly margins: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  } | null;
  readonly touchesEdge: boolean;
}

export interface AnalysisSummary {
  readonly frameCount: number;
  readonly sampledCount: number;
  readonly emptyFrames: readonly number[];
  readonly edgeTouchingFrames: readonly number[];
  readonly minMargin: number | null;
  readonly avgCoverage: number;
  readonly maxCoverage: number;
}

export interface AnalysisReport {
  readonly size: number;
  readonly frames: readonly FrameMetrics[];
  readonly summary: AnalysisSummary;
}

export interface TuneOptions {
  readonly nodeId: string;
  readonly param: string;
  readonly targetCoverage: number;
  readonly frames?: string | readonly number[];
  readonly steps?: number;
}

export interface TuneCandidate {
  readonly value: number;
  readonly avgCoverage: number;
  readonly loss: number;
  readonly edgeTouchingCount: number;
}

export interface TuneResult {
  readonly improved: boolean;
  readonly reason: string;
  readonly nodeId: string;
  readonly param: string;
  readonly targetCoverage: number;
  readonly originalValue: number;
  readonly selectedValue: number;
  readonly before: {
    readonly avgCoverage: number;
    readonly loss: number;
    readonly edgeTouchingFrames: readonly number[];
  };
  readonly after: {
    readonly avgCoverage: number;
    readonly loss: number;
    readonly edgeTouchingFrames: readonly number[];
  };
  readonly sampledFrames: readonly number[];
  readonly evaluations: number;
  readonly candidates: readonly TuneCandidate[];
  readonly patch: {
    readonly nodeParams: Readonly<Record<string, Readonly<Record<string, number>>>>;
  };
  readonly recipe: Record<string, unknown>;
}

export function parseFrameSelection(
  spec: string | readonly number[] | undefined,
  frameCount: number,
  defaultMode: "key" | "all" = "key",
): number[] {
  if (frameCount <= 0) {
    throw new RangeError(`frameCount must be positive (got ${frameCount})`);
  }

  const dedupe = (list: number[]) => {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const n of list) {
      if (!Number.isInteger(n) || n < 0 || n >= frameCount) {
        throw new RangeError(
          `Frame index (${n}) must be an integer between 0 and ${frameCount - 1}`,
        );
      }
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    if (out.length === 0) {
      throw new RangeError("Frame selection must contain at least 1 frame");
    }
    return out;
  };

  if (spec === undefined) {
    if (defaultMode === "all") {
      return Array.from({ length: frameCount }, (_, i) => i);
    }
    const mid = Math.floor((frameCount - 1) / 2);
    return dedupe([0, mid, frameCount - 1]);
  }

  if (Array.isArray(spec)) {
    return dedupe([...spec]);
  }

  const trimmed = String(spec).trim().toLowerCase();
  if (trimmed === "key") {
    const mid = Math.floor((frameCount - 1) / 2);
    return dedupe([0, mid, frameCount - 1]);
  }
  if (trimmed === "all") {
    return Array.from({ length: frameCount }, (_, i) => i);
  }

  const parts = trimmed.split(",").map((s) => s.trim());
  const parsed: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new RangeError(
        `Invalid frame selector "${part}". Use "key", "all", or comma-separated integers.`,
      );
    }
    parsed.push(Number.parseInt(part, 10));
  }
  return dedupe(parsed);
}

export function renderPreview(
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset> | undefined,
  options?: {
    readonly frames?: string | readonly number[];
    readonly scale?: number;
    readonly layout?: "sheet" | "single";
    readonly background?: "dark" | "transparent";
  },
): PreviewResult {
  const scale = options?.scale ?? 3;
  if (!Number.isInteger(scale) || scale < 1 || scale > 8) {
    throw new RangeError(`Preview scale (${scale}) must be an integer between 1 and 8`);
  }

  const frameIndices = parseFrameSelection(options?.frames, recipe.frames, "key");
  const layout: "sheet" | "single" =
    options?.layout ?? (frameIndices.length === 1 ? "single" : "sheet");
  if (layout === "single" && frameIndices.length !== 1) {
    throw new RangeError(
      `layout "single" requires exactly 1 frame (got ${frameIndices.length})`,
    );
  }

  const background: "dark" | "transparent" = options?.background ?? "dark";
  const draw = createRenderer(recipe, assets);
  const cell = recipe.size * scale;
  const pad = layout === "sheet" && background === "dark" && scale > 1 ? 4 : 0;
  const width =
    layout === "single"
      ? cell
      : frameIndices.length * cell + (frameIndices.length + 1) * pad;
  const height = layout === "single" ? cell : cell + pad * 2;
  const out = new Uint8Array(width * height * 4);

  if (background === "dark") {
    for (let p = 0; p < width * height; p++) {
      const o = p * 4;
      out[o] = 0x10;
      out[o + 1] = 0x0e;
      out[o + 2] = 0x1a;
      out[o + 3] = 255;
    }
  }

  const rects: FrameRectInfo[] = [];
  for (let i = 0; i < frameIndices.length; i++) {
    const idx = frameIndices[i]!;
    const rgba = draw(idx);
    const ox = layout === "single" ? 0 : pad + i * (cell + pad);
    const oy = layout === "single" ? 0 : pad;

    if (background === "dark" && pad > 0) {
      for (let y = 0; y < cell; y++) {
        for (let x = 0; x < cell; x++) {
          const o = ((oy + y) * width + (ox + x)) * 4;
          out[o] = 0x1b;
          out[o + 1] = 0x18;
          out[o + 2] = 0x2a;
          out[o + 3] = 255;
        }
      }
    }

    for (let y = 0; y < recipe.size; y++) {
      for (let x = 0; x < recipe.size; x++) {
        const so = (y * recipe.size + x) * 4;
        const sa = rgba[so + 3]!;
        if (sa === 0) continue;
        const sr = rgba[so]!;
        const sg = rgba[so + 1]!;
        const sb = rgba[so + 2]!;
        const alphaF = sa / 255;

        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const doff = ((oy + y * scale + sy) * width + (ox + x * scale + sx)) * 4;
            if (background === "dark") {
              out[doff] = Math.round(sr * alphaF + out[doff]! * (1 - alphaF));
              out[doff + 1] = Math.round(sg * alphaF + out[doff + 1]! * (1 - alphaF));
              out[doff + 2] = Math.round(sb * alphaF + out[doff + 2]! * (1 - alphaF));
              out[doff + 3] = 255;
            } else {
              out[doff] = sr;
              out[doff + 1] = sg;
              out[doff + 2] = sb;
              out[doff + 3] = sa;
            }
          }
        }
      }
    }

    rects.push({ index: idx, x: ox, y: oy, width: cell, height: cell });
  }

  return {
    png: encodePng(out, width, height),
    width,
    height,
    scale,
    layout,
    background,
    frames: rects,
  };
}

export function analyzeFrames(
  recipe: Recipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
  frameSpec?: string | readonly number[],
): AnalysisReport {
  const indices = parseFrameSelection(frameSpec, recipe.frames, "all");
  const draw = createRenderer(recipe, assets);
  const size = recipe.size;
  const totalPixels = size * size;
  const frameMetrics: FrameMetrics[] = [];
  const emptyFrames: number[] = [];
  const edgeTouchingFrames: number[] = [];
  let minMargin = Number.POSITIVE_INFINITY;
  let coverageSum = 0;
  let maxCoverage = 0;

  for (const idx of indices) {
    const rgba = draw(idx);
    let opaque = 0;
    let minX = size;
    let minY = size;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (rgba[(y * size + x) * 4 + 3]! === 0) continue;
        opaque++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    const coverage = opaque / totalPixels;
    coverageSum += coverage;
    if (coverage > maxCoverage) maxCoverage = coverage;

    if (opaque === 0) {
      emptyFrames.push(idx);
      frameMetrics.push({
        index: idx,
        opaquePixels: 0,
        totalPixels,
        coverage: 0,
        empty: true,
        bbox: null,
        margins: null,
        touchesEdge: false,
      });
      continue;
    }

    const margins = {
      left: minX,
      top: minY,
      right: size - 1 - maxX,
      bottom: size - 1 - maxY,
    };
    const frameMinMargin = Math.min(
      margins.left,
      margins.top,
      margins.right,
      margins.bottom,
    );
    if (frameMinMargin < minMargin) minMargin = frameMinMargin;
    const touchesEdge = frameMinMargin === 0;
    if (touchesEdge) edgeTouchingFrames.push(idx);

    frameMetrics.push({
      index: idx,
      opaquePixels: opaque,
      totalPixels,
      coverage: Number(coverage.toFixed(6)),
      empty: false,
      bbox: {
        x: minX,
        y: minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
      },
      margins,
      touchesEdge,
    });
  }

  return {
    size,
    frames: frameMetrics,
    summary: {
      frameCount: recipe.frames,
      sampledCount: indices.length,
      emptyFrames,
      edgeTouchingFrames,
      minMargin: Number.isFinite(minMargin) ? minMargin : null,
      avgCoverage: Number((coverageSum / indices.length).toFixed(6)),
      maxCoverage: Number(maxCoverage.toFixed(6)),
    },
  };
}

function roundParam(value: number): number {
  return Number(value.toFixed(4));
}

export function autoTuneRecipe(
  rawRecipe: Record<string, unknown>,
  assets: ReadonlyMap<string, DecodedAsset> | undefined,
  options: TuneOptions,
): TuneResult {
  if (rawRecipe.effect !== "graph") {
    throw new Error('Auto-tune only supports "graph" recipes with tunable node parameters');
  }
  if (
    typeof options.targetCoverage !== "number" ||
    !Number.isFinite(options.targetCoverage) ||
    options.targetCoverage < 0 ||
    options.targetCoverage > 1
  ) {
    throw new RangeError(
      `targetCoverage (${options.targetCoverage}) must be a number between 0 and 1`,
    );
  }

  const steps = Math.max(1, Math.min(15, Math.round(options.steps ?? 7)));
  const cloned = structuredClone(rawRecipe) as Record<string, unknown>;
  const nodes = cloned.nodes as Array<Record<string, unknown>>;
  const targetNode = nodes.find((n) => n.id === options.nodeId);
  if (!targetNode) {
    throw new Error(`Node "${options.nodeId}" not found in recipe`);
  }

  const spec = getNodeSpec(String(targetNode.type));
  if (!spec) {
    throw new Error(`Unknown node type "${String(targetNode.type)}" on node "${options.nodeId}"`);
  }

  const paramSpec = spec.params.find((p) => p.name === options.param);
  if (!paramSpec) {
    throw new Error(
      `Parameter "${options.param}" does not exist on node "${options.nodeId}" (${spec.type})`,
    );
  }
  if (paramSpec.type !== "number") {
    throw new Error(
      `Parameter "${options.nodeId}.${options.param}" has type "${paramSpec.type}"; auto-tune only supports static "number" parameters`,
    );
  }

  const paramsObj = (targetNode.params ?? {}) as Record<string, unknown>;
  targetNode.params = paramsObj;
  const currentRaw = Object.hasOwn(paramsObj, options.param)
    ? paramsObj[options.param]
    : paramSpec.default;

  if (isTrackObject(currentRaw)) {
    throw new Error(
      `Parameter "${options.nodeId}.${options.param}" uses animated keyframes and will not be overwritten by auto-tune`,
    );
  }
  if (typeof currentRaw !== "number" || !Number.isFinite(currentRaw)) {
    throw new Error(
      `Parameter "${options.nodeId}.${options.param}" is not a static finite number`,
    );
  }

  const originalValue = currentRaw;
  const baseRecipe = parseRecipe(rawRecipe);
  const sampledFrames = parseFrameSelection(options.frames, baseRecipe.frames, "key");

  const evaluateValue = (candidateValue: number): {
    avgCoverage: number;
    loss: number;
    edgeTouchingFrames: readonly number[];
  } => {
    const trial = structuredClone(rawRecipe) as Record<string, unknown>;
    const tNodes = trial.nodes as Array<Record<string, unknown>>;
    const tNode = tNodes.find((n) => n.id === options.nodeId)!;
    const tParams = (tNode.params ?? {}) as Record<string, unknown>;
    tNode.params = tParams;
    tParams[options.param] = candidateValue;

    const parsed = parseRecipe(trial);
    const report = analyzeFrames(parsed, assets, sampledFrames);
    const avg = report.summary.avgCoverage;
    const loss = Math.abs(avg - options.targetCoverage);
    return {
      avgCoverage: avg,
      loss: Number(loss.toFixed(6)),
      edgeTouchingFrames: report.summary.edgeTouchingFrames,
    };
  };

  const tested = new Map<number, TuneCandidate>();
  const record = (rawVal: number) => {
    const val = roundParam(
      Math.max(paramSpec.min, Math.min(paramSpec.max, rawVal)),
    );
    if (tested.has(val)) return tested.get(val)!;
    const stats = evaluateValue(val);
    const cand: TuneCandidate = {
      value: val,
      avgCoverage: stats.avgCoverage,
      loss: stats.loss,
      edgeTouchingCount: stats.edgeTouchingFrames.length,
    };
    tested.set(val, cand);
    return cand;
  };

  const beforeEval = evaluateValue(originalValue);
  const origCand: TuneCandidate = {
    value: originalValue,
    avgCoverage: beforeEval.avgCoverage,
    loss: beforeEval.loss,
    edgeTouchingCount: beforeEval.edgeTouchingFrames.length,
  };
  tested.set(originalValue, origCand);

  const coarseCount = Math.max(2, Math.min(steps, 7));
  for (let i = 0; i < coarseCount; i++) {
    const frac = coarseCount === 1 ? 0.5 : i / (coarseCount - 1);
    record(paramSpec.min + (paramSpec.max - paramSpec.min) * frac);
  }

  let best = origCand;
  const pickBetter = (a: TuneCandidate, b: TuneCandidate): TuneCandidate => {
    if (b.loss < a.loss - 1e-6) return b;
    if (Math.abs(b.loss - a.loss) <= 1e-6) {
      if (b.edgeTouchingCount < a.edgeTouchingCount) return b;
      if (b.edgeTouchingCount === a.edgeTouchingCount && b.value === originalValue) {
        return b;
      }
    }
    return a;
  };

  for (const c of tested.values()) {
    best = pickBetter(best, c);
  }

  // Deterministic local refinement around best coarse candidate.
  const remaining = Math.max(0, steps - coarseCount);
  let span = (paramSpec.max - paramSpec.min) / Math.max(2, coarseCount - 1);
  for (let r = 0; r < remaining; r++) {
    const lo = record(best.value - span * 0.5);
    const hi = record(best.value + span * 0.5);
    best = pickBetter(best, lo);
    best = pickBetter(best, hi);
    span *= 0.5;
  }

  const improved =
    best.value !== originalValue &&
    (best.loss < origCand.loss - 1e-6 ||
      (Math.abs(best.loss - origCand.loss) <= 1e-6 &&
        best.edgeTouchingCount < origCand.edgeTouchingCount));

  const selectedValue = improved ? best.value : originalValue;
  const afterEval = improved ? evaluateValue(selectedValue) : beforeEval;
  paramsObj[options.param] = selectedValue;

  const reason = improved
    ? `Adjusted ${options.nodeId}.${options.param} from ${originalValue} to ${selectedValue} (coverage ${beforeEval.avgCoverage} -> ${afterEval.avgCoverage}, target ${options.targetCoverage}, loss ${beforeEval.loss} -> ${afterEval.loss}).`
    : `No candidate improved over original ${options.nodeId}.${options.param}=${originalValue} (coverage ${beforeEval.avgCoverage}, target ${options.targetCoverage}, loss ${beforeEval.loss}). Kept original value.`;

  return {
    improved,
    reason,
    nodeId: options.nodeId,
    param: options.param,
    targetCoverage: options.targetCoverage,
    originalValue,
    selectedValue,
    before: beforeEval,
    after: afterEval,
    sampledFrames,
    evaluations: tested.size,
    candidates: Array.from(tested.values()).sort((a, b) => a.value - b.value),
    patch: {
      nodeParams: {
        [options.nodeId]: { [options.param]: selectedValue },
      },
    },
    recipe: cloned,
  };
}
