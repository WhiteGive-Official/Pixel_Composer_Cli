// Keep the CLI and MCP wire formats in sync. Compact mode only changes replies.
import type {
  describeNodeType,
  generateVariantsToDir,
  listCatalog,
  renderValidatedToDirAsync,
  RenderBackend,
  RenderBackendInfo,
  runBatchManifestAsync,
  validateRecipeValue,
} from "./engine.ts";
import type { AnalysisReport, PreviewResult, TuneResult } from "./inspect.ts";
import type { BuiltinPaletteEntry, ExtractedPaletteResult, ImportedPaletteResult } from "./palettes.ts";
import type { PresetMeta } from "./presets.ts";
import { getNodePalettes, getRecipeDimensions, type Recipe } from "./recipe.ts";

export function presetIndex(presets: readonly PresetMeta[]) {
  return presets.map(({ name, loop }) => ({ name, loop }));
}

export function catalogResponse(catalog: ReturnType<typeof listCatalog>, compact: boolean) {
  if (!compact) return { ok: true, ...catalog };
  return {
    ok: true,
    effects: catalog.effects,
    nodes: catalog.nodes.map(n => n.type),
    presets: presetIndex(catalog.presets),
  };
}

export function nodeResponse(node: ReturnType<typeof describeNodeType>, compact: boolean) {
  if (!compact) return { ok: true, node };
  return {
    ok: true,
    node: {
      type: node.type,
      inputs: node.inputs.map(p => p.name),
      params: node.params.map(({ description, unit, animatable, ...param }) => ({
        ...param,
        ...(unit !== "none" ? { unit } : {}),
        ...(animatable ? { animatable } : {}),
      })),
    },
  };
}

export function palettesResponse(palettes: readonly BuiltinPaletteEntry[], compact: boolean) {
  return {
    ok: true,
    count: palettes.length,
    palettes: palettes.map(({ id, name, colors, summary, tags }) => ({
      id, name, colorCount: colors.length,
      ...(!compact ? { summary, tags, colors } : {}),
    })),
  };
}

export function paletteResponse(p: BuiltinPaletteEntry, compact: boolean) {
  const { id, name, colors, summary, tags } = p;
  return {
    ok: true,
    palette: compact ? { id, colors } : { id, name, colorCount: colors.length, summary, tags, colors },
  };
}

export function paletteFileResponse(
  result: ImportedPaletteResult | ExtractedPaletteResult,
  file: string | undefined,
  compact: boolean,
) {
  // Without a saved file the colors themselves are the requested result.
  if (compact && file) {
    const { colors, ...info } = result;
    return { ok: true, ...info, file };
  }
  return { ok: true, ...result, ...(file ? { file } : {}) };
}

function recipeInfo(recipe: Recipe, compact: boolean) {
  const { width, height } = getRecipeDimensions(recipe);
  const nodePalettes = !compact && getNodePalettes(recipe);
  return {
    effect: recipe.effect,
    ...(!compact && width === height ? { size: width } : {}),
    width, height, frames: recipe.frames, fps: recipe.fps, seed: recipe.seed,
    ...(!compact ? { palette: recipe.palette } : {}),
    ...(nodePalettes ? { nodePalettes } : {}),
  };
}

export function validationResponse(
  validated: ReturnType<typeof validateRecipeValue>,
  raw: Record<string, unknown>,
  compact: boolean,
  nodeIds?: readonly string[],
) {
  const { recipe } = validated;
  const info = { ok: true, valid: true, ...recipeInfo(recipe, compact) };
  if (recipe.effect !== "graph") {
    if (nodeIds) throw new Error("Node selection requires a graph recipe");
    return info;
  }
  const graphInfo = {
    ...info,
    nodeCount: recipe.nodes.length,
    reachableNodeCount: validated.reachableNodeCount,
    output: recipe.output,
    assets: validated.assetPaths.length,
  };
  if (!nodeIds) return graphInfo;
  if (nodeIds.length === 1 && nodeIds[0] === "*") {
    return { ...graphInfo, nodeTypes: Object.fromEntries(recipe.nodes.map(n => [n.id, n.type])) };
  }
  // Use validated source JSON, not internal number/track wrappers or expanded defaults.
  const nodes = [...new Set(nodeIds)].map(id => {
    const index = recipe.nodes.findIndex(n => n.id === id);
    if (index < 0) throw new Error(`Unknown node id "${id}"`);
    return (raw.nodes as unknown[])[index];
  });
  return { ...graphInfo, nodes };
}

export function previewResponse(preview: PreviewResult, file: string | undefined, compact: boolean) {
  const { width, height, scale, layout, background, frames } = preview;
  return {
    ok: true, ...(file ? { file } : {}), width, height, scale, layout, background,
    frames: compact ? frames.map(f => f.index) : frames,
  };
}

export function analysisResponse(report: AnalysisReport, compact: boolean) {
  if (!compact) return { ok: true, ...report };
  const { width, height, summary, loopSeam } = report;
  const { emptyFrames, edgeTouchingFrames, ...stats } = summary;
  const { status, reason, warnings } = loopSeam;
  return {
    ok: true, width, height,
    summary: {
      ...stats,
      emptyCount: emptyFrames.length,
      edgeTouchingCount: edgeTouchingFrames.length,
    },
    loopSeam: { status, reason, warnings },
  };
}

export function tuneResponse(result: TuneResult, file: string | undefined, compact: boolean) {
  const { improved, reason, targetCoverage, originalValue, selectedValue, before, after, patch } = result;
  return {
    ok: true,
    ...(compact ? {
      improved, reason, targetCoverage, originalValue, selectedValue, patch,
      beforeCoverage: before.avgCoverage, afterCoverage: after.avgCoverage,
    } : result),
    ...(file ? { file } : {}),
  };
}

export function variantsResponse(variants: ReturnType<typeof generateVariantsToDir>, compact: boolean) {
  return {
    ok: true,
    count: variants.length,
    variants: compact ? variants.map(({ name, path }) => ({ name, path })) : variants,
  };
}

function backendSummary(info: RenderBackendInfo) {
  const { actualBackend, hardwareAccelerated, fallbackReason } = info;
  return { actualBackend, hardwareAccelerated, fallbackReason };
}

export function renderResponse(
  recipe: Recipe,
  exported: Awaited<ReturnType<typeof renderValidatedToDirAsync>>,
  workers: number | undefined,
  compact: boolean,
) {
  const { outDir, preview, spritesheet, metadata, frames, workersUsed, backendInfo, engineExport } = exported;
  return {
    ok: true,
    ...recipeInfo(recipe, compact),
    ...(workers !== undefined ? { workersUsed } : {}),
    ...(backendInfo ? { backend: compact ? backendSummary(backendInfo) : backendInfo } : {}),
    outDir,
    files: { preview, spritesheet, metadata, ...(!compact ? { frames } : {}) },
    ...(engineExport ? { engineExport } : {}),
  };
}

export function batchResponse(
  report: Awaited<ReturnType<typeof runBatchManifestAsync>>,
  workers: number | undefined,
  backend: RenderBackend | undefined,
  compact: boolean,
) {
  const { ok, total, succeeded, failed, results, workersUsed } = report;
  return {
    ok, total, succeeded, failed,
    results: compact ? results.map(({ id, status, outDir, error, backendInfo }) => ({
      id, status, outDir, error,
      ...(backendInfo ? { backendInfo: backendSummary(backendInfo) } : {}),
    })) : results,
    ...(workers !== undefined || backend !== undefined ? { workersUsed } : {}),
    ...(backend !== undefined ? { requestedBackend: backend } : {}),
  };
}
