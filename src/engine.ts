import fs from "node:fs";
import path from "node:path";
import { decodePngFile } from "./assets.ts";
import {
  computeGridAtlasLayout,
  exportEngineArtifacts,
  listEngineExportPaths,
  normalizeEngineExportOptions,
} from "./engine-export.ts";
import type { EngineExportOptions, EngineExportResult, EngineTarget } from "./engine-export.ts";
import {
  VALID_RENDER_BACKENDS,
  disposeSharedGpuSession,
  listGpuSupportedNodeTypes,
  probeWebGpuCapability,
  renderFramesWithBackend,
  validateBackendOption,
} from "./gpu/index.ts";
import type { RenderBackend, RenderBackendInfo } from "./gpu/index.ts";
import {
  EXPORT_SCALE_LIMITS,
  exportArtifacts,
  validateExportScale,
} from "./export.ts";
import type { ExportOptions, ExportResult } from "./export.ts";
import { analyzeFrames, autoTuneRecipe, renderPreview } from "./inspect.ts";
import type { AnalysisReport, PreviewResult, TuneOptions, TuneResult } from "./inspect.ts";
import type { DecodedAsset } from "./nodes/index.ts";
import { describeNode, getNodeSpec, listNodeTypes } from "./nodes/index.ts";
import {
  extractPaletteFromPngFile,
  getBuiltinPalette,
  importPaletteFile,
  searchBuiltinPalettes,
} from "./palettes.ts";
import { getPresetMeta, loadRawPreset, searchPresets } from "./presets.ts";
import { RecipeValidationError, getCompiledGraph, getRecipeDimensions, parseRecipe } from "./recipe.ts";
import type { GraphRecipe, Recipe } from "./recipe.ts";
import { renderFrames } from "./render.ts";
import {
  MAX_WORKERS,
  createWorkerPool,
  renderFramesWithWorkers,
  runChunkInWorker,
  validateWorkersOption,
} from "./worker-pool.ts";
import os from "node:os";
import {
  PathBoundaryError,
  isPathInside,
  resolveSafeReadPath,
  resolveSafeWritePath,
  rewriteRelativePath,
} from "./security.ts";

export interface RootOptions {
  readonly workRoot?: string;
  readonly outRoot?: string;
}

export function assertFileDoesNotClobberInputs(
  targetPath: string,
  protectedFiles: readonly string[],
  displayPath: string = targetPath,
): void {
  const targetNorm = normPath(targetPath);
  for (const inputFile of protectedFiles) {
    if (normPath(inputFile) === targetNorm) {
      throw new Error(
        `Refusing to overwrite input file "${displayPath}"`,
      );
    }
  }
}

export interface RecipeOverrides {
  readonly seed?: number;
  readonly palette?: readonly string[];
  readonly nodePalettes?: Readonly<Record<string, readonly string[]>>;
  readonly fps?: number;
  readonly frames?: number;
  readonly size?: number;
  readonly width?: number;
  readonly height?: number;
  readonly nodeParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface VariantSpec {
  readonly name: string;
  readonly overrides: RecipeOverrides;
}

export interface BatchTaskSpec {
  readonly id: string;
  readonly recipe: string;
  readonly outDir: string;
  readonly overrides?: RecipeOverrides;
  readonly overwrite?: boolean;
  readonly engineExport?: EngineExportOptions;
}

export interface BatchTaskResult {
  readonly id: string;
  readonly status: "ok" | "error";
  readonly outDir: string;
  readonly files?: {
    readonly preview: string;
    readonly spritesheet: string;
    readonly metadata: string;
    readonly frames: readonly string[];
  };
  readonly engineExport?: EngineExportResult;
  readonly backendInfo?: RenderBackendInfo;
  readonly error?: string;
}

export interface BatchReport {
  readonly ok: boolean;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: readonly BatchTaskResult[];
}

export const BATCH_LIMITS = {
  minTasks: 1,
  maxTasks: 32,
} as const;

const ALLOWED_OVERRIDE_KEYS = new Set([
  "seed",
  "palette",
  "nodePalettes",
  "fps",
  "frames",
  "size",
  "width",
  "height",
  "nodeParams",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normPath(p: string): string {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function listCatalog(options?: {
  readonly query?: string;
  readonly loop?: boolean;
}) {
  const nodes = listNodeTypes().map((spec) => ({
    type: spec.type,
    summary: spec.summary,
    inputs: spec.inputs.map((p) => p.name),
    params: spec.params.map((p) => p.name),
  }));
  const presets = searchPresets(options).map((p) => ({
    name: p.name,
    path: p.path,
    loop: p.loop,
    summary: p.summary,
    tags: [...p.tags],
  }));
  return {
    effects: ["shockwave", "graph"] as const,
    backends: {
      default: "cpu" as const,
      supported: [...VALID_RENDER_BACKENDS],
      gpuNodeTypes: [...listGpuSupportedNodeTypes()],
    },
    nodes,
    presets,
  };
}

export function describeNodeType(type: string) {
  const spec = getNodeSpec(type);
  if (!spec) {
    const valid = listNodeTypes()
      .map((n) => n.type)
      .join(", ");
    throw new Error(`Unknown node type "${type}". Available nodes: ${valid}`);
  }
  return describeNode(spec);
}

export function loadRawRecipeFile(
  recipePath: string,
  baseDir: string,
  opts?: RootOptions,
): {
  readonly resolvedPath: string;
  readonly recipeDir: string;
  readonly raw: Record<string, unknown>;
} {
  let resolvedPath: string;
  try {
    resolvedPath = resolveSafeReadPath(recipePath, baseDir, opts?.workRoot);
  } catch (err) {
    const detail = err instanceof PathBoundaryError ? err.message : String(err);
    throw new Error(`Failed to resolve recipe file "${recipePath}": ${detail}`);
  }

  let text: string;
  try {
    text = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read recipe file "${recipePath}": ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse recipe JSON "${recipePath}": ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Recipe "${recipePath}" validation failed: recipe must be a JSON object`);
  }

  return {
    resolvedPath,
    recipeDir: path.dirname(resolvedPath),
    raw: parsed,
  };
}

export function preloadRecipeAssets(
  recipe: Recipe,
  baseDir: string,
  workRoot?: string,
): {
  readonly assets: ReadonlyMap<string, DecodedAsset>;
  readonly assetPaths: readonly string[];
} {
  const assets = new Map<string, DecodedAsset>();
  if (recipe.effect !== "graph") {
    return { assets, assetPaths: [] };
  }

  const compiled = getCompiledGraph(recipe);
  const pathCache = new Map<string, DecodedAsset>();
  const resolvedPaths = new Set<string>();

  for (const node of compiled.reachableOrder) {
    if (node.type !== "png") continue;
    const rawPath = node.params.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new Error(
        `Invalid PNG path on node "${node.id}" at params.path`,
      );
    }
    const location = `node "${node.id}" params.path`;
    const decoded = decodePngFile(
      rawPath,
      baseDir,
      location,
      workRoot,
      pathCache,
    );
    assets.set(node.id, decoded.asset);
    resolvedPaths.add(decoded.resolvedPath);
  }

  return {
    assets,
    assetPaths: Array.from(resolvedPaths),
  };
}

export function validateRecipeValue(
  raw: unknown,
  label: string,
  baseDir: string,
  opts?: RootOptions,
): {
  readonly recipe: Recipe;
  readonly assets: ReadonlyMap<string, DecodedAsset>;
  readonly assetPaths: readonly string[];
  readonly reachableNodeCount?: number;
} {
  let recipe: Recipe;
  try {
    recipe = parseRecipe(raw);
  } catch (err) {
    if (err instanceof RecipeValidationError) {
      throw new Error(`Recipe "${label}" validation failed: ${err.issues.join("; ")}`);
    }
    throw err;
  }

  const { assets, assetPaths } = preloadRecipeAssets(
    recipe,
    baseDir,
    opts?.workRoot,
  );

  if (recipe.effect === "graph") {
    const compiled = getCompiledGraph(recipe as GraphRecipe);
    return {
      recipe,
      assets,
      assetPaths,
      reachableNodeCount: compiled.reachableOrder.length,
    };
  }
  return { recipe, assets, assetPaths };
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isDanglingSymlink(targetPath: string): boolean {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink() && !fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function assertOutputDoesNotClobberInputs(
  candidateFiles: readonly string[],
  protectedFiles: readonly string[],
): void {
  const protectedSet = new Set<string>();
  for (const inputFile of protectedFiles) {
    protectedSet.add(normPath(inputFile));
    protectedSet.add(normPath(safeRealpath(inputFile)));
  }
  for (const file of candidateFiles) {
    if (protectedSet.has(normPath(file))) {
      throw new Error(
        `Refusing to overwrite input file "${file}" with rendered output`,
      );
    }
  }
}

function listCoreArtifactPaths(outDirResolved: string, recipe: Recipe): string[] {
  const candidateFiles = [
    path.join(outDirResolved, "preview.gif"),
    path.join(outDirResolved, "spritesheet.png"),
    path.join(outDirResolved, "metadata.json"),
  ];
  const digits = Math.max(2, String(Math.max(0, recipe.frames - 1)).length);
  for (let i = 0; i < recipe.frames; i++) {
    candidateFiles.push(
      path.join(outDirResolved, "frames", `${String(i).padStart(digits, "0")}.png`),
    );
  }
  return candidateFiles;
}

function assertNoExistingArtifacts(candidateFiles: readonly string[]): void {
  for (const file of candidateFiles) {
    if (fs.existsSync(file)) {
      throw new Error(
        `Refusing to overwrite existing output artifact "${file}" without overwrite=true`,
      );
    }
  }
}

function preflightOutputPaths(
  resolvedOut: string,
  displayOutDir: string,
  recipe: Recipe,
  engineTargets: readonly EngineTarget[] | undefined,
  outRoot?: string,
): string[] {
  const dirs = [resolvedOut, path.join(resolvedOut, "frames")];
  if (engineTargets) {
    dirs.push(path.join(resolvedOut, "engine"));
    if (engineTargets.includes("godot4")) {
      dirs.push(path.join(resolvedOut, "engine", "godot4"));
    }
    if (engineTargets.includes("unity6")) {
      dirs.push(path.join(resolvedOut, "engine", "unity6"));
    }
  }

  for (const dir of dirs) {
    if (isDanglingSymlink(dir)) {
      throw new PathBoundaryError(
        `Output directory path "${dir}" is a broken symbolic link`,
      );
    }
    const realDir = resolveSafeWritePath(dir, resolvedOut, outRoot);
    if (!isPathInside(realDir, resolvedOut)) {
      throw new PathBoundaryError(
        `Output directory path "${dir}" resolves outside output directory`,
      );
    }
    if (fs.existsSync(realDir) && !fs.statSync(realDir).isDirectory()) {
      throw new Error(
        `Failed to write output artifacts to "${displayOutDir}": output directory path "${dir}" is occupied by a non-directory entry`,
      );
    }
  }

  const coreCandidates = listCoreArtifactPaths(resolvedOut, recipe);
  const engineCandidates = engineTargets
    ? listEngineExportPaths(resolvedOut, engineTargets)
    : [];
  const resolvedCandidates: string[] = [];

  for (const file of [...coreCandidates, ...engineCandidates]) {
    if (isDanglingSymlink(file)) {
      throw new PathBoundaryError(
        `Output file path "${file}" is a broken symbolic link`,
      );
    }
    const realFile = resolveSafeWritePath(file, resolvedOut, outRoot);
    if (!isPathInside(realFile, resolvedOut)) {
      throw new PathBoundaryError(
        `Output file path "${file}" resolves outside output directory`,
      );
    }
    if (fs.existsSync(realFile) && fs.statSync(realFile).isDirectory()) {
      throw new Error(
        `Failed to write output artifacts to "${displayOutDir}": output file path "${file}" is occupied by a directory`,
      );
    }
    resolvedCandidates.push(realFile);
  }

  return resolvedCandidates;
}

export function renderValidatedToDir(
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset>,
  outDir: string,
  baseDir: string,
  options?: {
    readonly outRoot?: string;
    readonly protectedFiles?: readonly string[];
    readonly allowOverwrite?: boolean;
    readonly engineExport?: EngineExportOptions;
    readonly exportOptions?: ExportOptions;
  },
): ExportResult & { readonly engineExport?: EngineExportResult } {
  const resolvedOut = resolveSafeWritePath(outDir, baseDir, options?.outRoot);
  const expScale = validateExportScale(options?.exportOptions?.scale);
  if (expScale > 1 && options?.exportOptions?.trim !== true) {
    const { width: fW, height: fH } = getRecipeDimensions(recipe);
    const dstW = fW * expScale;
    const dstH = fH * expScale;
    if (
      dstW > EXPORT_SCALE_LIMITS.maxSide ||
      dstH > EXPORT_SCALE_LIMITS.maxSide ||
      dstW * dstH * recipe.frames > EXPORT_SCALE_LIMITS.maxTotalPixels
    ) {
      throw new RangeError(
        `Scaled export ${dstW}x${dstH}x${recipe.frames} exceeds export limit (${EXPORT_SCALE_LIMITS.maxSide}px/side, ${EXPORT_SCALE_LIMITS.maxTotalPixels} total pixels)`,
      );
    }
  }
  const hasEngineExport =
    options !== undefined &&
    Object.hasOwn(options, "engineExport") &&
    options.engineExport !== undefined;
  const normEngine = hasEngineExport
    ? normalizeEngineExportOptions(options.engineExport!, recipe.frames)
    : undefined;
  if (normEngine) {
    const { width: frameW, height: frameH } = getRecipeDimensions(recipe);
    computeGridAtlasLayout(recipe.frames, frameW, frameH, {
      ...(normEngine.columns !== undefined ? { columns: normEngine.columns } : {}),
      padding: normEngine.padding,
    });
  }

  const resolvedCandidates = preflightOutputPaths(
    resolvedOut,
    outDir,
    recipe,
    normEngine?.targets,
    options?.outRoot,
  );

  if (options?.protectedFiles && options.protectedFiles.length > 0) {
    assertOutputDoesNotClobberInputs(
      resolvedCandidates,
      options.protectedFiles,
    );
  }
  if (options?.allowOverwrite === false) {
    assertNoExistingArtifacts(resolvedCandidates);
  }

  const frameBuffers = renderFrames(recipe, assets);
  return writeRenderedArtifacts(
    recipe,
    frameBuffers,
    resolvedOut,
    outDir,
    hasEngineExport ? options.engineExport! : undefined,
    options?.exportOptions,
  );
}

function writeRenderedArtifacts(
  recipe: Recipe,
  frameBuffers: readonly Uint8Array[],
  resolvedOut: string,
  outDir: string,
  engineExport?: EngineExportOptions,
  exportOptions?: ExportOptions,
): ExportResult & { readonly engineExport?: EngineExportResult } {
  try {
    const exported = exportArtifacts(recipe, frameBuffers, resolvedOut, exportOptions);
    const displayDir = outDir.replace(/\\/g, "/");
    const engineResult =
      engineExport !== undefined
        ? exportEngineArtifacts(
            recipe,
            frameBuffers,
            resolvedOut,
            displayDir,
            engineExport,
          )
        : undefined;
    return {
      outDir: displayDir,
      preview: path.posix.join(displayDir, "preview.gif"),
      spritesheet: path.posix.join(displayDir, "spritesheet.png"),
      metadata: path.posix.join(displayDir, "metadata.json"),
      frames: exported.frames.map((f) =>
        path.posix.join(displayDir, "frames", path.basename(f)),
      ),
      ...(engineResult ? { engineExport: engineResult } : {}),
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to write output artifacts to "${outDir}": ${detail}`);
  }
}

export async function renderValidatedToDirAsync(
  rawRecipe: Record<string, unknown>,
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset>,
  outDir: string,
  baseDir: string,
  options?: {
    readonly outRoot?: string;
    readonly protectedFiles?: readonly string[];
    readonly allowOverwrite?: boolean;
    readonly engineExport?: EngineExportOptions;
    readonly exportOptions?: ExportOptions;
    readonly workers?: number;
    readonly backend?: RenderBackend;
  },
): Promise<
  ExportResult & {
    readonly engineExport?: EngineExportResult;
    readonly workersUsed: number;
    readonly backendInfo?: RenderBackendInfo;
  }
> {
  const workers = validateWorkersOption(options?.workers);
  const backend = options?.backend !== undefined ? validateBackendOption(options.backend) : undefined;
  const resolvedOut = resolveSafeWritePath(outDir, baseDir, options?.outRoot);
  const expScale = validateExportScale(options?.exportOptions?.scale);
  if (expScale > 1 && options?.exportOptions?.trim !== true) {
    const { width: fW, height: fH } = getRecipeDimensions(recipe);
    const dstW = fW * expScale;
    const dstH = fH * expScale;
    if (
      dstW > EXPORT_SCALE_LIMITS.maxSide ||
      dstH > EXPORT_SCALE_LIMITS.maxSide ||
      dstW * dstH * recipe.frames > EXPORT_SCALE_LIMITS.maxTotalPixels
    ) {
      throw new RangeError(
        `Scaled export ${dstW}x${dstH}x${recipe.frames} exceeds export limit (${EXPORT_SCALE_LIMITS.maxSide}px/side, ${EXPORT_SCALE_LIMITS.maxTotalPixels} total pixels)`,
      );
    }
  }
  const hasEngineExport =
    options !== undefined &&
    Object.hasOwn(options, "engineExport") &&
    options.engineExport !== undefined;
  const normEngine = hasEngineExport
    ? normalizeEngineExportOptions(options.engineExport!, recipe.frames)
    : undefined;
  if (normEngine) {
    const { width: frameW, height: frameH } = getRecipeDimensions(recipe);
    computeGridAtlasLayout(recipe.frames, frameW, frameH, {
      ...(normEngine.columns !== undefined ? { columns: normEngine.columns } : {}),
      padding: normEngine.padding,
    });
  }

  const resolvedCandidates = preflightOutputPaths(
    resolvedOut,
    outDir,
    recipe,
    normEngine?.targets,
    options?.outRoot,
  );

  if (options?.protectedFiles && options.protectedFiles.length > 0) {
    assertOutputDoesNotClobberInputs(
      resolvedCandidates,
      options.protectedFiles,
    );
  }
  if (options?.allowOverwrite === false) {
    assertNoExistingArtifacts(resolvedCandidates);
  }

  let frameBuffers: Uint8Array[];
  let workersUsed = 1;
  let backendInfo: RenderBackendInfo | undefined;

  if (backend !== undefined && backend !== "cpu") {
    const gpuAttempt = await renderFramesWithBackend(recipe, assets, {
      backend,
      ...(workers > 1
        ? {
            cpuFallback: () =>
              renderFramesWithWorkers(rawRecipe, recipe, assets, workers),
          }
        : {}),
    });
    backendInfo = gpuAttempt.backendInfo;
    frameBuffers = gpuAttempt.frames;
    workersUsed = gpuAttempt.workersUsed;
  } else {
    const wRes = await renderFramesWithWorkers(rawRecipe, recipe, assets, workers);
    frameBuffers = wRes.frames;
    workersUsed = wRes.workersUsed;
    if (backend === "cpu") {
      const cpuNodes =
        recipe.effect === "graph"
          ? getCompiledGraph(recipe).reachableOrder.map((n) => n.id)
          : [recipe.effect];
      backendInfo = {
        requestedBackend: "cpu",
        actualBackend: "cpu",
        hardwareAccelerated: false,
        adapterKind: "none",
        provider: "none",
        gpuNodes: [],
        cpuNodes,
      };
    }
  }

  const written = writeRenderedArtifacts(
    recipe,
    frameBuffers,
    resolvedOut,
    outDir,
    hasEngineExport ? options.engineExport! : undefined,
    options?.exportOptions,
  );
  return {
    ...written,
    workersUsed,
    ...(backendInfo ? { backendInfo } : {}),
  };
}

export function rewritePngNodePaths(
  rawRecipe: Record<string, unknown>,
  fromDir: string,
  toDir: string,
): Record<string, unknown> {
  const cloned = structuredClone(rawRecipe) as Record<string, unknown>;
  if (cloned.effect !== "graph" || !Array.isArray(cloned.nodes)) {
    return cloned;
  }
  for (const node of cloned.nodes as Array<Record<string, unknown>>) {
    if (node.type !== "png" || !isPlainObject(node.params)) continue;
    if (typeof node.params.path === "string" && node.params.path.trim() !== "") {
      node.params.path = rewriteRelativePath(node.params.path, fromDir, toDir);
    }
  }
  return cloned;
}

export function applyRecipeOverrides(
  rawRecipe: Record<string, unknown>,
  overrides: RecipeOverrides,
  options?: {
    readonly sourceDir?: string;
    readonly targetDir?: string;
  },
): Record<string, unknown> {
  if (!isPlainObject(overrides)) {
    throw new Error("overrides must be an object");
  }
  for (const key of Object.keys(overrides)) {
    if (!ALLOWED_OVERRIDE_KEYS.has(key)) {
      throw new Error(`Unknown override field "${key}"`);
    }
  }

  const cloned = structuredClone(rawRecipe) as Record<string, unknown>;

  if (overrides.seed !== undefined) cloned.seed = overrides.seed;
  if (overrides.palette !== undefined) {
    cloned.palette = Array.isArray(overrides.palette)
      ? [...overrides.palette]
      : overrides.palette;
  }
  if (overrides.fps !== undefined) cloned.fps = overrides.fps;
  if (overrides.frames !== undefined) cloned.frames = overrides.frames;

  const hasOvrSize = overrides.size !== undefined;
  const hasOvrWidth = overrides.width !== undefined;
  const hasOvrHeight = overrides.height !== undefined;
  if (hasOvrSize && (hasOvrWidth || hasOvrHeight)) {
    throw new Error(
      'cannot mix "size" with "width"/"height" in overrides; specify either "size" or paired "width" and "height"',
    );
  }
  if (hasOvrWidth !== hasOvrHeight) {
    throw new Error(
      'Overrides "width" and "height" must be provided together as a pair',
    );
  }
  if (hasOvrSize) {
    delete cloned.width;
    delete cloned.height;
    cloned.size = overrides.size;
  } else if (hasOvrWidth && hasOvrHeight) {
    delete cloned.size;
    cloned.width = overrides.width;
    cloned.height = overrides.height;
  }

  if (overrides.nodeParams !== undefined || overrides.nodePalettes !== undefined) {
    if (cloned.effect !== "graph" || !Array.isArray(cloned.nodes)) {
      const field = overrides.nodePalettes !== undefined ? "nodePalettes" : "nodeParams";
      throw new Error(`${field} override is only supported on graph recipes`);
    }
    const nodeMap = new Map<string, Record<string, unknown>>();
    for (const node of cloned.nodes as Array<Record<string, unknown>>) {
      if (typeof node.id === "string") {
        nodeMap.set(node.id, node);
      }
    }

    if (overrides.nodeParams !== undefined) {
      if (!isPlainObject(overrides.nodeParams)) {
        throw new Error("overrides.nodeParams must be an object mapping nodeId -> params");
      }
      for (const [nodeId, paramPatch] of Object.entries(overrides.nodeParams)) {
        const target = nodeMap.get(nodeId);
        if (!target) {
          throw new Error(`Override targets unknown node id "${nodeId}"`);
        }
        if (!isPlainObject(paramPatch)) {
          throw new Error(`overrides.nodeParams.${nodeId} must be an object`);
        }
        const existing = isPlainObject(target.params) ? target.params : {};
        target.params = { ...existing, ...structuredClone(paramPatch) };
      }
    }

    if (overrides.nodePalettes !== undefined) {
      if (!isPlainObject(overrides.nodePalettes)) {
        throw new Error("overrides.nodePalettes must be an object mapping nodeId -> palette array");
      }
      for (const [nodeId, rawPalette] of Object.entries(overrides.nodePalettes)) {
        const target = nodeMap.get(nodeId);
        if (!target) {
          throw new Error(`Override nodePalettes targets unknown node id "${nodeId}"`);
        }
        if (!Array.isArray(rawPalette)) {
          throw new Error(`overrides.nodePalettes.${nodeId} must be an array of #RRGGBB color strings`);
        }
        target.palette = [...rawPalette];
      }
    }
  }

  // Validate before returning (and rewrite relative PNG paths if destination directory differs).
  parseRecipe(cloned);
  if (
    options?.sourceDir &&
    options?.targetDir &&
    normPath(options.sourceDir) !== normPath(options.targetDir)
  ) {
    return rewritePngNodePaths(cloned, options.sourceDir, options.targetDir);
  }
  return cloned;
}

export function copyPresetToFile(
  name: string,
  destPath: string,
  baseDir: string,
  options?: {
    readonly outRoot?: string;
    readonly overwrite?: boolean;
  },
): { readonly name: string; readonly path: string; readonly loop: boolean } {
  const { meta, raw } = loadRawPreset(name);
  parseRecipe(raw);

  const resolvedDest = resolveSafeWritePath(destPath, baseDir, options?.outRoot);
  if (fs.existsSync(resolvedDest) && !options?.overwrite) {
    throw new Error(
      `Refusing to overwrite existing file "${destPath}" without overwrite=true`,
    );
  }
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  fs.writeFileSync(resolvedDest, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  return {
    name: meta.name,
    path: resolvedDest,
    loop: meta.loop,
  };
}

export function generateVariantsToDir(
  sourceRaw: Record<string, unknown>,
  specs: readonly VariantSpec[],
  sourceDir: string,
  outDir: string,
  baseDir: string,
  options?: {
    readonly workRoot?: string;
    readonly outRoot?: string;
    readonly overwrite?: boolean;
    readonly protectedFiles?: readonly string[];
  },
): readonly { readonly name: string; readonly path: string; readonly seed: unknown; readonly palette: unknown }[] {
  if (!Array.isArray(specs) || specs.length === 0 || specs.length > 32) {
    throw new Error("variants list must contain between 1 and 32 entries");
  }

  const resolvedDir = resolveSafeWritePath(outDir, baseDir, options?.outRoot);
  const seenNames = new Set<string>();
  const prepared: Array<{
    name: string;
    dest: string;
    raw: Record<string, unknown>;
  }> = [];

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    if (
      !isPlainObject(spec) ||
      typeof spec.name !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(spec.name)
    ) {
      throw new Error(
        `variants[${i}].name must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/`,
      );
    }
    if (seenNames.has(spec.name)) {
      throw new Error(`Duplicate variant name "${spec.name}"`);
    }
    seenNames.add(spec.name);

    const dest = resolveSafeWritePath(
      path.join(resolvedDir, `${spec.name}.json`),
      resolvedDir,
      options?.outRoot,
    );
    const derived = applyRecipeOverrides(sourceRaw, spec.overrides ?? {}, {
      sourceDir,
      targetDir: resolvedDir,
    });
    // Validate PNG assets resolve cleanly from the destination directory too.
    const validatedVariant = validateRecipeValue(derived, spec.name, resolvedDir, {
      ...(options?.workRoot !== undefined ? { workRoot: options.workRoot } : {}),
    });
    const protectedList = [
      ...(options?.protectedFiles ?? []),
      ...validatedVariant.assetPaths,
    ];
    assertFileDoesNotClobberInputs(dest, protectedList, dest);
    if (fs.existsSync(dest) && !options?.overwrite) {
      throw new Error(
        `Refusing to overwrite existing variant file "${dest}" without overwrite=true`,
      );
    }

    prepared.push({ name: spec.name, dest, raw: derived });
  }

  fs.mkdirSync(resolvedDir, { recursive: true });
  const results = [];
  for (const item of prepared) {
    fs.writeFileSync(item.dest, `${JSON.stringify(item.raw, null, 2)}\n`, "utf8");
    results.push({
      name: item.name,
      path: item.dest,
      seed: item.raw.seed,
      palette: item.raw.palette,
    });
  }
  return results;
}

function runBatchManifestInternal(
  manifestRaw: unknown,
  manifestDir: string,
  opts: (RootOptions & {
    readonly outBaseDir?: string;
    readonly protectedFiles?: readonly string[];
  }) | undefined,
  includeCpuBackendInfo: boolean,
): BatchReport {
  if (!isPlainObject(manifestRaw) || !Array.isArray(manifestRaw.tasks)) {
    throw new Error('Batch manifest must be an object with a "tasks" array');
  }
  const tasks = manifestRaw.tasks as unknown[];
  if (tasks.length < BATCH_LIMITS.minTasks || tasks.length > BATCH_LIMITS.maxTasks) {
    throw new Error(
      `Batch manifest tasks count (${tasks.length}) must be between ${BATCH_LIMITS.minTasks} and ${BATCH_LIMITS.maxTasks}`,
    );
  }

  const outBaseDir = opts?.outBaseDir ?? manifestDir;

  // Preflight check: unique ids, unique non-nested resolved outDirs, valid types.
  const seenIds = new Set<string>();
  const seenOutDirs: Array<{ readonly id: string; readonly outDir: string; readonly resolved: string }> = [];
  const parsedTasks: BatchTaskSpec[] = [];

  for (let i = 0; i < tasks.length; i++) {
    const rawTask = tasks[i];
    if (!isPlainObject(rawTask)) {
      throw new Error(`tasks[${i}] must be an object`);
    }
    const id = rawTask.id;
    const recipe = rawTask.recipe;
    const outDir = rawTask.outDir;
    if (typeof id !== "string" || !id.trim()) {
      throw new Error(`tasks[${i}].id must be a non-empty string`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate batch task id "${id}"`);
    }
    seenIds.add(id);

    if (typeof recipe !== "string" || !recipe.trim()) {
      throw new Error(`tasks[${i}].recipe (id "${id}") must be a non-empty string`);
    }
    if (typeof outDir !== "string" || !outDir.trim()) {
      throw new Error(`tasks[${i}].outDir (id "${id}") must be a non-empty string`);
    }
    for (const key of Object.keys(rawTask)) {
      if (!["id", "recipe", "outDir", "overrides", "overwrite", "engineExport"].includes(key)) {
        throw new Error(`Unknown field tasks[${i}].${key} (id "${id}")`);
      }
    }

    const resolvedOut = resolveSafeWritePath(outDir, outBaseDir, opts?.outRoot);
    for (const prev of seenOutDirs) {
      if (normPath(resolvedOut) === normPath(prev.resolved)) {
        throw new Error(
          `Duplicate batch output directory "${outDir}" on task "${id}" (conflicts with "${prev.id}")`,
        );
      }
      if (
        isPathInside(resolvedOut, prev.resolved) ||
        isPathInside(prev.resolved, resolvedOut)
      ) {
        throw new Error(
          `Nested batch output directory "${outDir}" on task "${id}" overlaps with "${prev.outDir}" on task "${prev.id}"`,
        );
      }
    }
    seenOutDirs.push({ id, outDir, resolved: resolvedOut });

    parsedTasks.push({
      id,
      recipe,
      outDir,
      ...(rawTask.overrides !== undefined
        ? { overrides: rawTask.overrides as RecipeOverrides }
        : {}),
      ...(rawTask.overwrite === true ? { overwrite: true } : {}),
      ...(Object.hasOwn(rawTask, "engineExport") && rawTask.engineExport !== undefined
        ? { engineExport: rawTask.engineExport as EngineExportOptions }
        : {}),
    });
  }

  // Preflight all tasks first so cross-task input files (recipes + PNG assets) are protected globally
  // while still allowing partial failure when an individual task has a bad/missing recipe.
  const allProtectedFiles = new Set<string>(opts?.protectedFiles ?? []);
  const preparedTasks: Array<{
    readonly task: BatchTaskSpec;
    readonly loaded?: ReturnType<typeof loadRawRecipeFile>;
    readonly validated?: ReturnType<typeof validateRecipeValue>;
    readonly error?: string;
  }> = [];

  for (const task of parsedTasks) {
    try {
      const candidateRecipePath = resolveSafeReadPath(
        task.recipe,
        manifestDir,
        opts?.workRoot,
      );
      allProtectedFiles.add(candidateRecipePath);
      const loaded = loadRawRecipeFile(task.recipe, manifestDir, opts);
      allProtectedFiles.add(loaded.resolvedPath);
      const effectiveRaw = task.overrides
        ? applyRecipeOverrides(loaded.raw, task.overrides)
        : loaded.raw;
      const validated = validateRecipeValue(
        effectiveRaw,
        task.recipe,
        loaded.recipeDir,
        opts,
      );
      for (const assetPath of validated.assetPaths) {
        allProtectedFiles.add(assetPath);
      }
      preparedTasks.push({ task, loaded, validated });
    } catch (err) {
      preparedTasks.push({
        task,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const protectedList = Array.from(allProtectedFiles);
  const results: BatchTaskResult[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const entry of preparedTasks) {
    const { task } = entry;
    if (entry.error !== undefined || !entry.loaded || !entry.validated) {
      failed++;
      results.push({
        id: task.id,
        status: "error",
        outDir: task.outDir,
        error: entry.error ?? "Unknown batch preparation error",
      });
      continue;
    }
    try {
      const exported = renderValidatedToDir(
        entry.validated.recipe,
        entry.validated.assets,
        task.outDir,
        outBaseDir,
        {
          ...(opts?.outRoot !== undefined ? { outRoot: opts.outRoot } : {}),
          protectedFiles: protectedList,
          allowOverwrite: task.overwrite === true,
          ...(Object.hasOwn(task, "engineExport") && task.engineExport !== undefined
            ? { engineExport: task.engineExport }
            : {}),
        },
      );
      succeeded++;
      results.push({
        id: task.id,
        status: "ok",
        outDir: exported.outDir,
        files: {
          preview: exported.preview,
          spritesheet: exported.spritesheet,
          metadata: exported.metadata,
          frames: exported.frames,
        },
        ...(exported.engineExport ? { engineExport: exported.engineExport } : {}),
        ...(includeCpuBackendInfo
          ? {
              backendInfo: {
                requestedBackend: "cpu" as const,
                actualBackend: "cpu" as const,
                hardwareAccelerated: false,
                adapterKind: "none" as const,
                provider: "none" as const,
                gpuNodes: [],
                cpuNodes:
                  entry.validated.recipe.effect === "graph"
                    ? getCompiledGraph(entry.validated.recipe).reachableOrder.map((n) => n.id)
                    : [entry.validated.recipe.effect],
              },
            }
          : {}),
      });
    } catch (err) {
      failed++;
      results.push({
        id: task.id,
        status: "error",
        outDir: task.outDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    ok: failed === 0,
    total: parsedTasks.length,
    succeeded,
    failed,
    results,
  };
}

export function runBatchManifest(
  manifestRaw: unknown,
  manifestDir: string,
  opts?: RootOptions & {
    readonly outBaseDir?: string;
    readonly protectedFiles?: readonly string[];
  },
): BatchReport {
  return runBatchManifestInternal(manifestRaw, manifestDir, opts, false);
}

export function previewRecipe(
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset>,
  options?: {
    readonly frames?: string | readonly number[];
    readonly scale?: number;
    readonly layout?: "sheet" | "single";
    readonly background?: "dark" | "transparent";
  },
): PreviewResult {
  return renderPreview(recipe, assets, options);
}

export function analyzeRecipe(
  recipe: Recipe,
  assets: ReadonlyMap<string, DecodedAsset>,
  frameSpec?: string | readonly number[],
): AnalysisReport {
  return analyzeFrames(recipe, assets, frameSpec);
}

export function tuneRecipe(
  rawRecipe: Record<string, unknown>,
  assets: ReadonlyMap<string, DecodedAsset>,
  options: TuneOptions,
): TuneResult {
  return autoTuneRecipe(rawRecipe, assets, options);
}

export function savePaletteJsonFile(
  payload: Readonly<{
    readonly source?: string;
    readonly format?: string;
    readonly name?: string;
    readonly colorCount: number;
    readonly colors: readonly string[];
    readonly sourceColorCount?: number;
    readonly truncated?: boolean;
    readonly ignoredTransparentPixels?: number;
  }>,
  destPath: string,
  baseDir: string,
  options?: {
    readonly outRoot?: string;
    readonly overwrite?: boolean;
    readonly protectedFiles?: readonly string[];
  },
): string {
  const resolvedDest = resolveSafeWritePath(destPath, baseDir, options?.outRoot);
  if (options?.protectedFiles && options.protectedFiles.length > 0) {
    assertFileDoesNotClobberInputs(resolvedDest, options.protectedFiles, destPath);
  }
  if (fs.existsSync(resolvedDest) && !options?.overwrite) {
    throw new Error(
      `Refusing to overwrite existing file "${destPath}" without overwrite=true`,
    );
  }
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  fs.writeFileSync(resolvedDest, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return resolvedDest;
}

function preflightBatchTaskOutput(
  task: BatchTaskSpec,
  recipe: Recipe,
  outBaseDir: string,
  protectedList: readonly string[],
  outRoot?: string,
): { readonly resolvedOut: string; readonly hasEngineExport: boolean } {
  const resolvedOut = resolveSafeWritePath(task.outDir, outBaseDir, outRoot);
  const hasEngineExport =
    Object.hasOwn(task, "engineExport") && task.engineExport !== undefined;
  const normEngine = hasEngineExport
    ? normalizeEngineExportOptions(task.engineExport!, recipe.frames)
    : undefined;
  if (normEngine) {
    const { width: frameW, height: frameH } = getRecipeDimensions(recipe);
    computeGridAtlasLayout(recipe.frames, frameW, frameH, {
      ...(normEngine.columns !== undefined ? { columns: normEngine.columns } : {}),
      padding: normEngine.padding,
    });
  }
  const resolvedCandidates = preflightOutputPaths(
    resolvedOut,
    task.outDir,
    recipe,
    normEngine?.targets,
    outRoot,
  );
  if (protectedList.length > 0) {
    assertOutputDoesNotClobberInputs(resolvedCandidates, protectedList);
  }
  if (task.overwrite !== true) {
    assertNoExistingArtifacts(resolvedCandidates);
  }
  return { resolvedOut, hasEngineExport };
}

export async function runBatchManifestAsync(
  manifestRaw: unknown,
  manifestDir: string,
  opts?: RootOptions & {
    readonly outBaseDir?: string;
    readonly protectedFiles?: readonly string[];
    readonly workers?: number;
    readonly backend?: RenderBackend;
  },
): Promise<BatchReport & { readonly workersUsed: number }> {
  const workers = validateWorkersOption(opts?.workers);
  const backend = opts?.backend !== undefined ? validateBackendOption(opts.backend) : undefined;
  if (workers <= 1 && (backend === undefined || backend === "cpu")) {
    const rep = runBatchManifestInternal(manifestRaw, manifestDir, opts, backend === "cpu");
    return {
      ...rep,
      workersUsed: 1,
    };
  }

  if (!isPlainObject(manifestRaw) || !Array.isArray(manifestRaw.tasks)) {
    throw new Error('Batch manifest must be an object with a "tasks" array');
  }
  const tasks = manifestRaw.tasks as unknown[];
  if (tasks.length < BATCH_LIMITS.minTasks || tasks.length > BATCH_LIMITS.maxTasks) {
    throw new Error(
      `Batch manifest tasks count (${tasks.length}) must be between ${BATCH_LIMITS.minTasks} and ${BATCH_LIMITS.maxTasks}`,
    );
  }

  const outBaseDir = opts?.outBaseDir ?? manifestDir;
  const seenIds = new Set<string>();
  const seenOutDirs: Array<{ readonly id: string; readonly outDir: string; readonly resolved: string }> = [];
  const parsedTasks: BatchTaskSpec[] = [];

  for (let i = 0; i < tasks.length; i++) {
    const rawTask = tasks[i];
    if (!isPlainObject(rawTask)) {
      throw new Error(`tasks[${i}] must be an object`);
    }
    const id = rawTask.id;
    const recipe = rawTask.recipe;
    const outDir = rawTask.outDir;
    if (typeof id !== "string" || !id.trim()) {
      throw new Error(`tasks[${i}].id must be a non-empty string`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate batch task id "${id}"`);
    }
    seenIds.add(id);

    if (typeof recipe !== "string" || !recipe.trim()) {
      throw new Error(`tasks[${i}].recipe (id "${id}") must be a non-empty string`);
    }
    if (typeof outDir !== "string" || !outDir.trim()) {
      throw new Error(`tasks[${i}].outDir (id "${id}") must be a non-empty string`);
    }
    for (const key of Object.keys(rawTask)) {
      if (!["id", "recipe", "outDir", "overrides", "overwrite", "engineExport"].includes(key)) {
        throw new Error(`Unknown field tasks[${i}].${key} (id "${id}")`);
      }
    }

    const resolvedOut = resolveSafeWritePath(outDir, outBaseDir, opts?.outRoot);
    for (const prev of seenOutDirs) {
      if (normPath(resolvedOut) === normPath(prev.resolved)) {
        throw new Error(
          `Duplicate batch output directory "${outDir}" on task "${id}" (conflicts with "${prev.id}")`,
        );
      }
      if (
        isPathInside(resolvedOut, prev.resolved) ||
        isPathInside(prev.resolved, resolvedOut)
      ) {
        throw new Error(
          `Nested batch output directory "${outDir}" on task "${id}" overlaps with "${prev.outDir}" on task "${prev.id}"`,
        );
      }
    }
    seenOutDirs.push({ id, outDir, resolved: resolvedOut });

    parsedTasks.push({
      id,
      recipe,
      outDir,
      ...(rawTask.overrides !== undefined
        ? { overrides: rawTask.overrides as RecipeOverrides }
        : {}),
      ...(rawTask.overwrite === true ? { overwrite: true } : {}),
      ...(Object.hasOwn(rawTask, "engineExport") && rawTask.engineExport !== undefined
        ? { engineExport: rawTask.engineExport as EngineExportOptions }
        : {}),
    });
  }

  const allProtectedFiles = new Set<string>(opts?.protectedFiles ?? []);
  const preparedTasks: Array<{
    readonly task: BatchTaskSpec;
    readonly effectiveRaw?: Record<string, unknown>;
    readonly validated?: ReturnType<typeof validateRecipeValue>;
    readonly error?: string;
  }> = [];

  for (const task of parsedTasks) {
    try {
      const candidateRecipePath = resolveSafeReadPath(
        task.recipe,
        manifestDir,
        opts?.workRoot,
      );
      allProtectedFiles.add(candidateRecipePath);
      const loaded = loadRawRecipeFile(task.recipe, manifestDir, opts);
      allProtectedFiles.add(loaded.resolvedPath);
      const effectiveRaw = task.overrides
        ? applyRecipeOverrides(loaded.raw, task.overrides)
        : loaded.raw;
      const validated = validateRecipeValue(
        effectiveRaw,
        task.recipe,
        loaded.recipeDir,
        opts,
      );
      for (const assetPath of validated.assetPaths) {
        allProtectedFiles.add(assetPath);
      }
      preparedTasks.push({ task, effectiveRaw, validated });
    } catch (err) {
      preparedTasks.push({
        task,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const protectedList = Array.from(allProtectedFiles);
  const validEntries = preparedTasks.filter(
    (e): e is typeof e & { effectiveRaw: Record<string, unknown>; validated: ReturnType<typeof validateRecipeValue> } =>
      e.error === undefined && e.effectiveRaw !== undefined && e.validated !== undefined,
  );

  let workersUsed = 1;
  const resultsById = new Map<string, BatchTaskResult>();

  const makeCpuBackendInfo = (recipe: Recipe): RenderBackendInfo => ({
    requestedBackend: "cpu",
    actualBackend: "cpu",
    hardwareAccelerated: false,
    adapterKind: "none",
    provider: "none",
    gpuNodes: [],
    cpuNodes:
      recipe.effect === "graph"
        ? getCompiledGraph(recipe).reachableOrder.map((n) => n.id)
        : [recipe.effect],
  });

  // Immediately preflight, write artifacts, and release frame buffers per task so
  // large-canvas multi-task batches never accumulate all tasks' RGBA data in RAM.
  const writeAndRecordTask = (
    entry: (typeof validEntries)[number],
    frames: Uint8Array[],
    bInfo: RenderBackendInfo | undefined,
  ): void => {
    const { task } = entry;
    const { resolvedOut, hasEngineExport } = preflightBatchTaskOutput(
      task,
      entry.validated.recipe,
      outBaseDir,
      protectedList,
      opts?.outRoot,
    );
    const exported = writeRenderedArtifacts(
      entry.validated.recipe,
      frames,
      resolvedOut,
      task.outDir,
      hasEngineExport ? task.engineExport! : undefined,
    );
    const finalBInfo = bInfo ?? (backend === "cpu" ? makeCpuBackendInfo(entry.validated.recipe) : undefined);
    resultsById.set(task.id, {
      id: task.id,
      status: "ok",
      outDir: exported.outDir,
      files: {
        preview: exported.preview,
        spritesheet: exported.spritesheet,
        metadata: exported.metadata,
        frames: exported.frames,
      },
      ...(exported.engineExport ? { engineExport: exported.engineExport } : {}),
      ...(finalBInfo ? { backendInfo: finalBInfo } : {}),
    });
  };

  if (backend !== undefined && backend !== "cpu") {
    // Run GPU-assisted batch tasks sequentially sharing one GpuSession to avoid
    // spawning worker threads that duplicate devices or contend on the GPU queue.
    for (const entry of validEntries) {
      try {
        preflightBatchTaskOutput(
          entry.task,
          entry.validated.recipe,
          outBaseDir,
          protectedList,
          opts?.outRoot,
        );
        const gpuAttempt = await renderFramesWithBackend(
          entry.validated.recipe,
          entry.validated.assets,
          {
            backend,
            ...(workers > 1
              ? {
                  cpuFallback: () =>
                    renderFramesWithWorkers(
                      entry.effectiveRaw,
                      entry.validated.recipe,
                      entry.validated.assets,
                      workers,
                    ),
                }
              : {}),
          },
        );
        workersUsed = Math.max(workersUsed, gpuAttempt.workersUsed);
        writeAndRecordTask(entry, gpuAttempt.frames, gpuAttempt.backendInfo);
      } catch (err) {
        resultsById.set(entry.task.id, {
          id: entry.task.id,
          status: "error",
          outDir: entry.task.outDir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } else if (validEntries.length === 1) {
    const only = validEntries[0]!;
    try {
      preflightBatchTaskOutput(
        only.task,
        only.validated.recipe,
        outBaseDir,
        protectedList,
        opts?.outRoot,
      );
      const res = await renderFramesWithWorkers(
        only.effectiveRaw,
        only.validated.recipe,
        only.validated.assets,
        workers,
      );
      workersUsed = res.workersUsed;
      writeAndRecordTask(only, res.frames, undefined);
    } catch (err) {
      resultsById.set(only.task.id, {
        id: only.task.id,
        status: "error",
        outDir: only.task.outDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (validEntries.length >= 2) {
    const concurrency = Math.min(workers, Math.max(1, os.availableParallelism()), validEntries.length);
    workersUsed = concurrency;
    let nextIdx = 0;
    const pool = createWorkerPool(concurrency);

    const runWorkerLoop = async (): Promise<void> => {
      while (true) {
        const myIdx = nextIdx++;
        if (myIdx >= validEntries.length) break;
        const entry = validEntries[myIdx]!;
        try {
          // Preflight output paths and atlas budget on main thread before spending worker CPU.
          preflightBatchTaskOutput(
            entry.task,
            entry.validated.recipe,
            outBaseDir,
            protectedList,
            opts?.outRoot,
          );

          const frameIndices = Array.from({ length: entry.validated.recipe.frames }, (_, i) => i);
          const items = await pool.renderChunk(
            entry.effectiveRaw,
            entry.validated.assets,
            frameIndices,
          );
          const ordered = new Array<Uint8Array>(entry.validated.recipe.frames);
          for (const item of items) {
            ordered[item.index] = item.data;
          }
          for (let f = 0; f < entry.validated.recipe.frames; f++) {
            if (!ordered[f]) {
              throw new Error(`Worker render missing output frame ${f}`);
            }
          }
          // Main thread writes artifacts immediately and releases RGBA buffers before next task.
          writeAndRecordTask(entry, ordered, undefined);
        } catch (err) {
          resultsById.set(entry.task.id, {
            id: entry.task.id,
            status: "error",
            outDir: entry.task.outDir,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => runWorkerLoop()));
    } finally {
      await pool.close();
    }
  }

  // Assemble report in original manifest order.
  const results: BatchTaskResult[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const entry of preparedTasks) {
    const { task } = entry;
    if (entry.error !== undefined || !entry.validated) {
      failed++;
      results.push({
        id: task.id,
        status: "error",
        outDir: task.outDir,
        error: entry.error ?? "Unknown batch preparation error",
      });
      continue;
    }
    const recorded = resultsById.get(task.id);
    if (!recorded) {
      failed++;
      results.push({
        id: task.id,
        status: "error",
        outDir: task.outDir,
        error: "Batch worker did not return rendered frames",
      });
      continue;
    }
    if (recorded.status === "ok") {
      succeeded++;
    } else {
      failed++;
    }
    results.push(recorded);
  }

  return {
    ok: failed === 0,
    total: parsedTasks.length,
    succeeded,
    failed,
    results,
    workersUsed,
  };
}

export {
  MAX_WORKERS,
  disposeSharedGpuSession,
  extractPaletteFromPngFile,
  getBuiltinPalette,
  getPresetMeta,
  importPaletteFile,
  listGpuSupportedNodeTypes,
  probeWebGpuCapability,
  searchBuiltinPalettes,
  validateBackendOption,
  validateWorkersOption,
};
export type { RenderBackend, RenderBackendInfo };
