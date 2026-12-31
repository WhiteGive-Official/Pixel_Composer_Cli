import fs from "node:fs";
import path from "node:path";
import {
  analyzeRecipe,
  assertFileDoesNotClobberInputs,
  copyPresetToFile,
  describeNodeType,
  disposeSharedGpuSession,
  extractPaletteFromPngFile,
  generateVariantsToDir,
  getBuiltinPalette,
  importPaletteFile,
  listCatalog,
  loadRawRecipeFile,
  previewRecipe,
  renderValidatedToDirAsync,
  rewritePngNodePaths,
  runBatchManifestAsync,
  savePaletteJsonFile,
  searchBuiltinPalettes,
  tuneRecipe,
  validateBackendOption,
  validateRecipeValue,
  validateWorkersOption,
} from "./engine.ts";
import type { RenderBackend, VariantSpec } from "./engine.ts";
import type { EngineExportOptions, EngineTarget } from "./engine-export.ts";
import { searchPresets } from "./presets.ts";
import { getNodePalettes, getRecipeDimensions } from "./recipe.ts";
import { resolveSafeWritePath } from "./security.ts";

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const VALID_COMMANDS = [
  "list",
  "presets",
  "palettes",
  "palette-get",
  "palette-import",
  "palette-extract",
  "describe",
  "validate",
  "render",
  "preset-copy",
  "variants",
  "preview",
  "analyze",
  "tune",
  "batch",
] as const;

function writeJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function parseFlags(
  argv: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { positionals: string[]; values: Map<string, string>; bools: Set<string> } {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const bools = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-o") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new CliUsageError("Missing directory path after -o");
      }
      if (values.has("out")) {
        throw new CliUsageError("Duplicate --out option");
      }
      values.set("out", next);
      i++;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (boolFlags.has(name)) {
        if (eq >= 0) {
          throw new CliUsageError(`Flag --${name} does not take a value`);
        }
        bools.add(name);
        continue;
      }
      if (!valueFlags.has(name)) {
        throw new CliUsageError(`Unknown option "--${name}"`);
      }
      if (values.has(name)) {
        throw new CliUsageError(`Duplicate --${name} option`);
      }
      if (eq >= 0) {
        const val = arg.slice(eq + 1);
        if (!val) throw new CliUsageError(`Missing value after --${name}=`);
        values.set(name, val);
      } else {
        const next = argv[i + 1];
        if (!next || (next.startsWith("-") && !/^-\d/.test(next))) {
          throw new CliUsageError(`Missing value after --${name}`);
        }
        values.set(name, next);
        i++;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}"`);
    }
    positionals.push(arg);
  }

  return { positionals, values, bools };
}

function parseBoolOption(val: string | undefined, name: string): boolean | undefined {
  if (val === undefined) return undefined;
  if (val === "true") return true;
  if (val === "false") return false;
  throw new CliUsageError(`Invalid --${name} value "${val}" (expected true or false)`);
}

function parseRenderArgs(argv: readonly string[]): {
  readonly recipePath: string;
  readonly outDir: string;
  readonly workers?: number;
  readonly backend?: RenderBackend;
  readonly engineExport?: EngineExportOptions;
} {
  const { positionals, values } = parseFlags(
    argv,
    new Set(["out", "workers", "backend", "engines", "atlas-cols", "atlas-padding", "pivot", "loop", "anim-name", "ppu"]),
    new Set(),
  );
  if (positionals.length > 1) {
    throw new CliUsageError(`Unexpected positional argument "${positionals[1]}"`);
  }
  const recipePath = positionals[0];
  const outDir = values.get("out");
  if (!recipePath) {
    throw new CliUsageError(
      "Missing recipe file path. Usage: npm run --silent render -- <recipe.json> --out <dir>",
    );
  }
  if (!outDir) {
    throw new CliUsageError(
      "Missing --out <dir> option. Usage: npm run --silent render -- <recipe.json> --out <dir>",
    );
  }

  const workersRaw = parseOptionalIntFlag(values.get("workers"), "workers");
  const workers = workersRaw !== undefined ? validateWorkersOption(workersRaw) : undefined;
  const backendRaw = values.get("backend");
  const backend = backendRaw !== undefined ? validateBackendOption(backendRaw) : undefined;
  const enginesRaw = values.get("engines");
  const hasEngineExtras =
    values.has("atlas-cols") ||
    values.has("atlas-padding") ||
    values.has("pivot") ||
    values.has("loop") ||
    values.has("anim-name") ||
    values.has("ppu");
  if (!enginesRaw && hasEngineExtras) {
    throw new CliUsageError(
      "Atlas/engine flags (--atlas-cols, --atlas-padding, --pivot, --loop, --anim-name, --ppu) require --engines godot4|unity6|godot4,unity6",
    );
  }
  if (!enginesRaw) {
    return {
      recipePath,
      outDir,
      ...(workers !== undefined ? { workers } : {}),
      ...(backend !== undefined ? { backend } : {}),
    };
  }

  const targets = enginesRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as EngineTarget[];
  const colsRaw = values.get("atlas-cols");
  const padRaw = values.get("atlas-padding");
  const pivotRaw = values.get("pivot");
  const loopRaw = parseBoolOption(values.get("loop"), "loop");
  const animName = values.get("anim-name");
  const ppuRaw = values.get("ppu");

  let pivot: { x: number; y: number } | undefined;
  if (pivotRaw !== undefined) {
    const parts = pivotRaw.split(",").map((s) => s.trim());
    if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
      throw new CliUsageError(`Invalid --pivot "${pivotRaw}" (expected "x,y" in 0..1)`);
    }
    pivot = { x: Number(parts[0]), y: Number(parts[1]) };
  }

  return {
    recipePath,
    outDir,
    ...(workers !== undefined ? { workers } : {}),
    ...(backend !== undefined ? { backend } : {}),
    engineExport: {
      targets,
      ...(colsRaw !== undefined ? { columns: Number(colsRaw) } : {}),
      ...(padRaw !== undefined ? { padding: Number(padRaw) } : {}),
      ...(pivot !== undefined ? { pivot } : {}),
      ...(loopRaw !== undefined ? { loop: loopRaw } : {}),
      ...(animName !== undefined ? { animationName: animName } : {}),
      ...(ppuRaw !== undefined ? { pixelsPerUnit: Number(ppuRaw) } : {}),
    },
  };
}

function handleList(argv: readonly string[]): void {
  const { positionals, values } = parseFlags(argv, new Set(["query", "loop"]), new Set());
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected arguments for "list": ${positionals.join(" ")}`);
  }
  const query = values.get("query");
  const loop = parseBoolOption(values.get("loop"), "loop");
  const catalog = listCatalog({
    ...(query !== undefined ? { query } : {}),
    ...(loop !== undefined ? { loop } : {}),
  });
  writeJson({
    ok: true,
    ...catalog,
  });
}

function handlePresets(argv: readonly string[]): void {
  const { positionals, values } = parseFlags(argv, new Set(["query", "loop"]), new Set());
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected arguments for "presets": ${positionals.join(" ")}`);
  }
  const query = values.get("query");
  const loop = parseBoolOption(values.get("loop"), "loop");
  const presets = searchPresets({
    ...(query !== undefined ? { query } : {}),
    ...(loop !== undefined ? { loop } : {}),
  });
  writeJson({
    ok: true,
    count: presets.length,
    presets: presets.map((p) => ({
      name: p.name,
      path: p.path,
      loop: p.loop,
      summary: p.summary,
      tags: [...p.tags],
    })),
  });
}

function parseOptionalIntFlag(val: string | undefined, name: string): number | undefined {
  if (val === undefined) return undefined;
  const num = Number(val);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw new CliUsageError(`Invalid --${name} value "${val}" (expected an integer)`);
  }
  return num;
}

function handlePalettes(argv: readonly string[]): void {
  const { positionals, values } = parseFlags(
    argv,
    new Set(["query", "min-colors", "max-colors"]),
    new Set(),
  );
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected arguments for "palettes": ${positionals.join(" ")}`);
  }
  const query = values.get("query");
  const minColors = parseOptionalIntFlag(values.get("min-colors"), "min-colors");
  const maxColors = parseOptionalIntFlag(values.get("max-colors"), "max-colors");
  const palettes = searchBuiltinPalettes({
    ...(query !== undefined ? { query } : {}),
    ...(minColors !== undefined ? { minColors } : {}),
    ...(maxColors !== undefined ? { maxColors } : {}),
  });
  writeJson({
    ok: true,
    count: palettes.length,
    palettes: palettes.map((p) => ({
      id: p.id,
      name: p.name,
      colorCount: p.colors.length,
      summary: p.summary,
      tags: [...p.tags],
      colors: [...p.colors],
    })),
  });
}

function handlePaletteGet(argv: readonly string[]): void {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) {
    throw new CliUsageError("Usage: node src/cli.ts palette-get <id>");
  }
  const p = getBuiltinPalette(argv[0]);
  writeJson({
    ok: true,
    palette: {
      id: p.id,
      name: p.name,
      colorCount: p.colors.length,
      summary: p.summary,
      tags: [...p.tags],
      colors: [...p.colors],
    },
  });
}

function realpathFallback(filePath: string): string {
  const abs = path.resolve(filePath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function handlePaletteImport(argv: readonly string[]): void {
  const { positionals, values, bools } = parseFlags(
    argv,
    new Set(["format", "max-colors", "out"]),
    new Set(["overwrite"]),
  );
  const filePath = positionals[0];
  if (!filePath || positionals.length !== 1) {
    throw new CliUsageError(
      "Usage: node src/cli.ts palette-import <file.hex|file.gpl> [--format hex|gpl] [--max-colors 2..256] [--out <palette.json>] [--overwrite]",
    );
  }
  const rawFmt = values.get("format");
  if (rawFmt !== undefined && rawFmt !== "hex" && rawFmt !== "gpl") {
    throw new CliUsageError(`Invalid --format "${rawFmt}" (expected hex or gpl)`);
  }
  const maxColors = parseOptionalIntFlag(values.get("max-colors"), "max-colors");
  const result = importPaletteFile(filePath, process.cwd(), {
    ...(rawFmt !== undefined ? { format: rawFmt } : {}),
    ...(maxColors !== undefined ? { maxColors } : {}),
  });
  const outPath = values.get("out");
  let savedFile: string | undefined;
  if (outPath) {
    savePaletteJsonFile(result, outPath, process.cwd(), {
      overwrite: bools.has("overwrite"),
      protectedFiles: [path.resolve(filePath), realpathFallback(filePath)],
    });
    savedFile = outPath.replace(/\\/g, "/");
  }
  writeJson({
    ok: true,
    ...result,
    ...(savedFile ? { file: savedFile } : {}),
  });
}

function handlePaletteExtract(argv: readonly string[]): void {
  const { positionals, values, bools } = parseFlags(
    argv,
    new Set(["max-colors", "out"]),
    new Set(["overwrite"]),
  );
  const filePath = positionals[0];
  if (!filePath || positionals.length !== 1) {
    throw new CliUsageError(
      "Usage: node src/cli.ts palette-extract <file.png> [--max-colors 2..256] [--out <palette.json>] [--overwrite]",
    );
  }
  const maxColors = parseOptionalIntFlag(values.get("max-colors"), "max-colors");
  const result = extractPaletteFromPngFile(filePath, process.cwd(), {
    ...(maxColors !== undefined ? { maxColors } : {}),
  });
  const outPath = values.get("out");
  let savedFile: string | undefined;
  if (outPath) {
    savePaletteJsonFile(result, outPath, process.cwd(), {
      overwrite: bools.has("overwrite"),
      protectedFiles: [path.resolve(filePath), realpathFallback(filePath)],
    });
    savedFile = outPath.replace(/\\/g, "/");
  }
  writeJson({
    ok: true,
    ...result,
    ...(savedFile ? { file: savedFile } : {}),
  });
}

function handleDescribe(argv: readonly string[]): void {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) {
    throw new CliUsageError("Usage: node src/cli.ts describe <node-type>");
  }
  const node = describeNodeType(argv[0]);
  writeJson({
    ok: true,
    node,
  });
}

function handleValidate(argv: readonly string[]): void {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) {
    throw new CliUsageError("Usage: node src/cli.ts validate <recipe.json>");
  }
  const loaded = loadRawRecipeFile(argv[0], process.cwd());
  const validated = validateRecipeValue(loaded.raw, argv[0], loaded.recipeDir);
  const { recipe } = validated;

  if (recipe.effect === "graph") {
    const nodePalettes = getNodePalettes(recipe);
    writeJson({
      ok: true,
      valid: true,
      effect: recipe.effect,
      ...(recipe.width === recipe.height ? { size: recipe.width } : {}),
      width: recipe.width,
      height: recipe.height,
      frames: recipe.frames,
      fps: recipe.fps,
      seed: recipe.seed,
      palette: recipe.palette,
      ...(nodePalettes ? { nodePalettes } : {}),
      nodeCount: recipe.nodes.length,
      reachableNodeCount: validated.reachableNodeCount,
      output: recipe.output,
      assets: validated.assetPaths.length,
    });
    return;
  }
  writeJson({
    ok: true,
    valid: true,
    effect: recipe.effect,
    size: recipe.size,
    width: recipe.size,
    height: recipe.size,
    frames: recipe.frames,
    fps: recipe.fps,
    seed: recipe.seed,
    palette: recipe.palette,
  });
}

async function handleRender(argv: readonly string[]): Promise<void> {
  const args = parseRenderArgs(argv);
  const loaded = loadRawRecipeFile(args.recipePath, process.cwd());
  const validated = validateRecipeValue(loaded.raw, args.recipePath, loaded.recipeDir);
  try {
    const exported = await renderValidatedToDirAsync(
      loaded.raw,
      validated.recipe,
      validated.assets,
      args.outDir,
      process.cwd(),
      {
        protectedFiles: [loaded.resolvedPath, ...validated.assetPaths],
        allowOverwrite: true,
        ...(args.workers !== undefined ? { workers: args.workers } : {}),
        ...(args.backend !== undefined ? { backend: args.backend } : {}),
        ...(args.engineExport ? { engineExport: args.engineExport } : {}),
      },
    );
    const { recipe } = validated;
    const { width, height } = getRecipeDimensions(recipe);
    const nodePalettes = getNodePalettes(recipe);
    writeJson({
      ok: true,
      effect: recipe.effect,
      ...(width === height ? { size: width } : {}),
      width,
      height,
      frames: recipe.frames,
      fps: recipe.fps,
      seed: recipe.seed,
      palette: recipe.palette,
      ...(nodePalettes ? { nodePalettes } : {}),
      ...(args.workers !== undefined ? { workersUsed: exported.workersUsed } : {}),
      ...(exported.backendInfo ? { backend: exported.backendInfo } : {}),
      outDir: exported.outDir,
      files: {
        preview: exported.preview,
        spritesheet: exported.spritesheet,
        metadata: exported.metadata,
        frames: exported.frames,
      },
      ...(exported.engineExport ? { engineExport: exported.engineExport } : {}),
    });
  } finally {
    if (args.backend !== undefined && args.backend !== "cpu") {
      disposeSharedGpuSession();
    }
  }
}

function handlePresetCopy(argv: readonly string[]): void {
  const { positionals, values, bools } = parseFlags(
    argv,
    new Set(["out"]),
    new Set(["overwrite"]),
  );
  const name = positionals[0];
  const outPath = values.get("out");
  if (!name || !outPath || positionals.length !== 1) {
    throw new CliUsageError(
      "Usage: node src/cli.ts preset-copy <name> --out <recipe.json> [--overwrite]",
    );
  }
  const res = copyPresetToFile(name, outPath, process.cwd(), {
    overwrite: bools.has("overwrite"),
  });
  writeJson({ ok: true, ...res });
}

function handleVariants(argv: readonly string[]): void {
  const { positionals, values, bools } = parseFlags(
    argv,
    new Set(["spec", "out"]),
    new Set(["overwrite"]),
  );
  const recipePath = positionals[0];
  const specPath = values.get("spec");
  const outDir = values.get("out");
  if (!recipePath || !specPath || !outDir || positionals.length !== 1) {
    throw new CliUsageError(
      "Usage: node src/cli.ts variants <recipe.json> --spec <variants.json> --out <dir> [--overwrite]",
    );
  }
  const loaded = loadRawRecipeFile(recipePath, process.cwd());
  const resolvedSpecPath = path.resolve(specPath);
  const specText = fs.readFileSync(resolvedSpecPath, "utf8");
  const specJson = JSON.parse(specText) as unknown;
  const list = Array.isArray(specJson)
    ? (specJson as VariantSpec[])
    : typeof specJson === "object" &&
        specJson !== null &&
        Array.isArray((specJson as Record<string, unknown>).variants)
      ? ((specJson as Record<string, unknown>).variants as VariantSpec[])
      : undefined;
  if (!list) {
    throw new Error('Variants spec JSON must be an array or an object with a "variants" array');
  }
  const validated = validateRecipeValue(loaded.raw, recipePath, loaded.recipeDir);
  const realSpecPath = fs.existsSync(resolvedSpecPath)
    ? fs.realpathSync(resolvedSpecPath)
    : resolvedSpecPath;
  const variants = generateVariantsToDir(
    loaded.raw,
    list,
    loaded.recipeDir,
    outDir,
    process.cwd(),
    {
      overwrite: bools.has("overwrite"),
      protectedFiles: [loaded.resolvedPath, realSpecPath, ...validated.assetPaths],
    },
  );
  writeJson({
    ok: true,
    count: variants.length,
    variants,
  });
}

function handlePreview(argv: readonly string[]): void {
  const { positionals, values, bools } = parseFlags(
    argv,
    new Set(["out", "frames", "scale", "layout", "bg"]),
    new Set(["overwrite"]),
  );
  const recipePath = positionals[0];
  const outPath = values.get("out");
  if (!recipePath || !outPath || positionals.length !== 1) {
    throw new CliUsageError(
      "Usage: node src/cli.ts preview <recipe.json> --out <preview.png> [--frames key|0,3,6] [--scale 1..8] [--layout sheet|single] [--bg dark|transparent] [--overwrite]",
    );
  }
  const loaded = loadRawRecipeFile(recipePath, process.cwd());
  const validated = validateRecipeValue(loaded.raw, recipePath, loaded.recipeDir);
  const scaleRaw = values.get("scale");
  const scale = scaleRaw !== undefined ? Number(scaleRaw) : 3;
  const layout = values.get("layout") as "sheet" | "single" | undefined;
  if (layout !== undefined && layout !== "sheet" && layout !== "single") {
    throw new CliUsageError(`Invalid --layout "${layout}" (expected sheet or single)`);
  }
  const bg = values.get("bg") as "dark" | "transparent" | undefined;
  if (bg !== undefined && bg !== "dark" && bg !== "transparent") {
    throw new CliUsageError(`Invalid --bg "${bg}" (expected dark or transparent)`);
  }

  const framesOpt = values.get("frames");
  const preview = previewRecipe(validated.recipe, validated.assets, {
    ...(framesOpt !== undefined ? { frames: framesOpt } : {}),
    scale,
    ...(layout !== undefined ? { layout } : {}),
    ...(bg !== undefined ? { background: bg } : {}),
  });

  const resolvedOut = resolveSafeWritePath(outPath, process.cwd());
  assertFileDoesNotClobberInputs(
    resolvedOut,
    [loaded.resolvedPath, ...validated.assetPaths],
    outPath,
  );
  if (fs.existsSync(resolvedOut) && !bools.has("overwrite")) {
    throw new Error(`Refusing to overwrite existing file "${outPath}" without --overwrite`);
  }
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, preview.png);

  writeJson({
    ok: true,
    file: outPath.replace(/\\/g, "/"),
    width: preview.width,
    height: preview.height,
    scale: preview.scale,
    layout: preview.layout,
    background: preview.background,
    frames: preview.frames,
  });
}

function handleAnalyze(argv: readonly string[]): void {
  const { positionals, values } = parseFlags(argv, new Set(["frames"]), new Set());
  const recipePath = positionals[0];
  if (!recipePath || positionals.length !== 1) {
    throw new CliUsageError("Usage: node src/cli.ts analyze <recipe.json> [--frames all|key|0,3,6]");
  }
  const loaded = loadRawRecipeFile(recipePath, process.cwd());
  const validated = validateRecipeValue(loaded.raw, recipePath, loaded.recipeDir);
  const report = analyzeRecipe(validated.recipe, validated.assets, values.get("frames"));
  writeJson({ ok: true, ...report });
}

function handleTune(argv: readonly string[]): void {
  const { positionals, values, bools } = parseFlags(
    argv,
    new Set(["node", "param", "target", "frames", "steps", "out"]),
    new Set(["overwrite"]),
  );
  const recipePath = positionals[0];
  const nodeId = values.get("node");
  const param = values.get("param");
  const targetRaw = values.get("target");
  if (!recipePath || !nodeId || !param || !targetRaw || positionals.length !== 1) {
    throw new CliUsageError(
      "Usage: node src/cli.ts tune <recipe.json> --node <id> --param <name> --target <coverage> [--frames key|0,3,6] [--steps 7] [--out <tuned.json>] [--overwrite]",
    );
  }
  const targetCoverage = Number(targetRaw);
  const stepsRaw = values.get("steps");
  const steps = stepsRaw !== undefined ? Number(stepsRaw) : undefined;
  const loaded = loadRawRecipeFile(recipePath, process.cwd());
  const validated = validateRecipeValue(loaded.raw, recipePath, loaded.recipeDir);
  const framesOpt = values.get("frames");
  const result = tuneRecipe(loaded.raw, validated.assets, {
    nodeId,
    param,
    targetCoverage,
    ...(framesOpt !== undefined ? { frames: framesOpt } : {}),
    ...(steps !== undefined ? { steps } : {}),
  });

  let savedFile: string | undefined;
  const outPath = values.get("out");
  if (outPath) {
    const resolvedOut = resolveSafeWritePath(outPath, process.cwd());
    assertFileDoesNotClobberInputs(
      resolvedOut,
      [loaded.resolvedPath, ...validated.assetPaths],
      outPath,
    );
    if (fs.existsSync(resolvedOut) && !bools.has("overwrite")) {
      throw new Error(`Refusing to overwrite existing file "${outPath}" without --overwrite`);
    }
    const outputRecipe = rewritePngNodePaths(
      result.recipe,
      loaded.recipeDir,
      path.dirname(resolvedOut),
    );
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, `${JSON.stringify(outputRecipe, null, 2)}\n`, "utf8");
    savedFile = outPath.replace(/\\/g, "/");
  }

  writeJson({
    ok: true,
    ...result,
    ...(savedFile ? { file: savedFile } : {}),
  });
}

async function handleBatch(argv: readonly string[]): Promise<void> {
  const { positionals, values } = parseFlags(argv, new Set(["workers", "backend"]), new Set());
  const manifestArg = positionals[0];
  if (positionals.length !== 1 || !manifestArg) {
    throw new CliUsageError(
      "Usage: node src/cli.ts batch <manifest.json> [--workers 1..32] [--backend cpu|auto|webgpu]",
    );
  }
  const workersRaw = parseOptionalIntFlag(values.get("workers"), "workers");
  const workers = workersRaw !== undefined ? validateWorkersOption(workersRaw) : undefined;
  const backendRaw = values.get("backend");
  const backend = backendRaw !== undefined ? validateBackendOption(backendRaw) : undefined;
  const resolvedManifestPath = path.resolve(manifestArg);
  const realManifestPath = fs.existsSync(resolvedManifestPath)
    ? fs.realpathSync(resolvedManifestPath)
    : resolvedManifestPath;
  const text = fs.readFileSync(realManifestPath, "utf8");
  const raw = JSON.parse(text) as unknown;
  try {
    const report = await runBatchManifestAsync(raw, path.dirname(realManifestPath), {
      protectedFiles: [realManifestPath],
      ...(workers !== undefined ? { workers } : {}),
      ...(backend !== undefined ? { backend } : {}),
    });
    const output =
      workers !== undefined || backend !== undefined
        ? {
            ...report,
            ...(backend !== undefined ? { requestedBackend: backend } : {}),
          }
        : {
            ok: report.ok,
            total: report.total,
            succeeded: report.succeeded,
            failed: report.failed,
            results: report.results,
          };
    writeJson(output);
    if (!report.ok) {
      process.stderr.write(
        `Batch finished with ${report.failed} failed task(s) out of ${report.total}\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    if (backend !== undefined && backend !== "cpu") {
      disposeSharedGpuSession();
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    throw new CliUsageError(
      `Missing command or recipe file path. Valid commands: ${VALID_COMMANDS.join(", ")}. Usage: npm run --silent render -- <recipe.json> --out <dir>`,
    );
  }

  const first = argv[0]!;
  switch (first) {
    case "list":
      handleList(argv.slice(1));
      return;
    case "presets":
      handlePresets(argv.slice(1));
      return;
    case "palettes":
      handlePalettes(argv.slice(1));
      return;
    case "palette-get":
      handlePaletteGet(argv.slice(1));
      return;
    case "palette-import":
      handlePaletteImport(argv.slice(1));
      return;
    case "palette-extract":
      handlePaletteExtract(argv.slice(1));
      return;
    case "describe":
      handleDescribe(argv.slice(1));
      return;
    case "validate":
      handleValidate(argv.slice(1));
      return;
    case "render":
      await handleRender(argv.slice(1));
      return;
    case "preset-copy":
      handlePresetCopy(argv.slice(1));
      return;
    case "variants":
      handleVariants(argv.slice(1));
      return;
    case "preview":
      handlePreview(argv.slice(1));
      return;
    case "analyze":
      handleAnalyze(argv.slice(1));
      return;
    case "tune":
      handleTune(argv.slice(1));
      return;
    case "batch":
      await handleBatch(argv.slice(1));
      return;
    default:
      break;
  }

  // Legacy compatibility: `node src/cli.ts <recipe.json> --out <dir>`.
  const hasOutFlag = argv.some(
    (arg) => arg === "--out" || arg === "-o" || arg.startsWith("--out="),
  );
  if (hasOutFlag || first.endsWith(".json") || first.startsWith("-")) {
    await handleRender(argv);
    return;
  }

  throw new CliUsageError(
    `Unknown command "${first}". Valid commands: ${VALID_COMMANDS.join(", ")}`,
  );
}

try {
  await main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
