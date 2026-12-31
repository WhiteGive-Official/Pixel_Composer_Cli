import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  analyzeRecipe,
  applyRecipeOverrides,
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
  validateRecipeValue,
} from "../../src/engine.ts";
import type { VariantSpec } from "../../src/engine.ts";
import { getNodePalettes, getRecipeDimensions } from "../../src/recipe.ts";
import { resolveSafeReadPath, resolveSafeWritePath } from "../../src/security.ts";

function parseServerRoots(argv: readonly string[]): {
  readonly workRoot: string;
  readonly outRoot: string;
} {
  let workRoot: string | undefined;
  let outRoot: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--work-root" && argv[i + 1]) {
      workRoot = path.resolve(argv[i + 1]!);
      i++;
    } else if (arg.startsWith("--work-root=")) {
      workRoot = path.resolve(arg.slice("--work-root=".length));
    } else if (arg === "--out-root" && argv[i + 1]) {
      outRoot = path.resolve(argv[i + 1]!);
      i++;
    } else if (arg.startsWith("--out-root=")) {
      outRoot = path.resolve(arg.slice("--out-root=".length));
    }
  }

  const finalWorkRoot = workRoot ?? process.cwd();
  const finalOutRoot = outRoot ?? path.join(finalWorkRoot, "output");
  return { workRoot: finalWorkRoot, outRoot: finalOutRoot };
}

function okJson(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

function errText(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

const roots = parseServerRoots(process.argv.slice(2));
const rootOpts = { workRoot: roots.workRoot, outRoot: roots.outRoot };

function loadRecipeInput(input: {
  recipePath?: string | undefined;
  recipe?: Record<string, unknown> | undefined;
}): {
  readonly label: string;
  readonly raw: Record<string, unknown>;
  readonly baseDir: string;
  readonly protectedFiles: readonly string[];
} {
  const hasPath = input.recipePath !== undefined;
  const hasInline = input.recipe !== undefined;
  if (hasPath === hasInline) {
    throw new Error('Provide exactly one of "recipePath" or "recipe"');
  }
  if (hasPath) {
    const loaded = loadRawRecipeFile(input.recipePath!, roots.workRoot, rootOpts);
    return {
      label: input.recipePath!,
      raw: loaded.raw,
      baseDir: loaded.recipeDir,
      protectedFiles: [loaded.resolvedPath],
    };
  }
  return {
    label: "inline-recipe",
    raw: input.recipe!,
    baseDir: roots.workRoot,
    protectedFiles: [],
  };
}

const server = new McpServer({
  name: "pixelfx-mcp",
  version: "0.1.0",
});

server.tool(
  "pixelfx_list",
  "List available effects, node types, and built-in presets with optional search/loop filters.",
  {
    query: z.string().optional(),
    loop: z.boolean().optional(),
  },
  async ({ query, loop }) => {
    try {
      const catalog = listCatalog({
        ...(query !== undefined ? { query } : {}),
        ...(loop !== undefined ? { loop } : {}),
      });
      return okJson({ ok: true, ...catalog });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palettes",
  "List and search built-in pixel-art palettes (English/Chinese tags and color-count filters).",
  {
    query: z.string().optional(),
    minColors: z.number().int().min(2).max(256).optional(),
    maxColors: z.number().int().min(2).max(256).optional(),
  },
  async ({ query, minColors, maxColors }) => {
    try {
      const palettes = searchBuiltinPalettes({
        ...(query !== undefined ? { query } : {}),
        ...(minColors !== undefined ? { minColors } : {}),
        ...(maxColors !== undefined ? { maxColors } : {}),
      });
      return okJson({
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
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palette_get",
  "Get a built-in palette by stable ID with normalized #RRGGBB colors ready for recipe palette arrays.",
  {
    id: z.string().min(1),
  },
  async ({ id }) => {
    try {
      const p = getBuiltinPalette(id);
      return okJson({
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
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palette_import",
  "Import a local .hex or .gpl palette file inside workRoot (no network reads), preserving order and duplicates, optionally saving JSON inside outRoot.",
  {
    filePath: z.string().min(1),
    format: z.enum(["hex", "gpl"]).optional(),
    maxColors: z.number().int().min(2).max(256).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ filePath, format, maxColors, outPath, overwrite }) => {
    try {
      const result = importPaletteFile(filePath, roots.workRoot, {
        workRoot: roots.workRoot,
        ...(format !== undefined ? { format } : {}),
        ...(maxColors !== undefined ? { maxColors } : {}),
      });
      let savedFile: string | undefined;
      if (outPath) {
        const resolvedSrc = resolveSafeReadPath(filePath, roots.workRoot, roots.workRoot);
        savedFile = savePaletteJsonFile(result, outPath, roots.outRoot, {
          outRoot: roots.outRoot,
          overwrite: overwrite === true,
          protectedFiles: [resolvedSrc],
        });
      }
      return okJson({
        ok: true,
        ...result,
        ...(savedFile ? { file: savedFile } : {}),
      });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palette_extract",
  "Extract a deterministic 2-256 color palette from a local transparent PNG inside workRoot (ignoring alpha=0 pixels), optionally saving JSON inside outRoot.",
  {
    filePath: z.string().min(1),
    maxColors: z.number().int().min(2).max(256).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ filePath, maxColors, outPath, overwrite }) => {
    try {
      const result = extractPaletteFromPngFile(filePath, roots.workRoot, {
        workRoot: roots.workRoot,
        ...(maxColors !== undefined ? { maxColors } : {}),
      });
      let savedFile: string | undefined;
      if (outPath) {
        const resolvedSrc = resolveSafeReadPath(filePath, roots.workRoot, roots.workRoot);
        savedFile = savePaletteJsonFile(result, outPath, roots.outRoot, {
          outRoot: roots.outRoot,
          overwrite: overwrite === true,
          protectedFiles: [resolvedSrc],
        });
      }
      return okJson({
        ok: true,
        ...result,
        ...(savedFile ? { file: savedFile } : {}),
      });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_describe_node",
  "Return live port, parameter type, range, default, unit, animatability, palette, and GPU backend support schema for a node type.",
  {
    type: z.string().min(1),
  },
  async ({ type }) => {
    try {
      return okJson({ ok: true, node: describeNodeType(type) });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_copy_preset",
  "Copy a built-in preset JSON into the allowed output root as an editable recipe.",
  {
    name: z.string().min(1),
    outPath: z.string().min(1),
    overwrite: z.boolean().optional(),
  },
  async ({ name, outPath, overwrite }) => {
    try {
      const res = copyPresetToFile(name, outPath, roots.outRoot, {
        outRoot: roots.outRoot,
        overwrite: overwrite === true,
      });
      return okJson({ ok: true, ...res });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_validate",
  "Validate a workspace recipe file or inline recipe object (including PNG assets) without writing files.",
  {
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
  },
  async ({ recipePath, recipe }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const r = validated.recipe;
      const { width, height } = getRecipeDimensions(r);
      const nodePalettes = getNodePalettes(r);
      return okJson({
        ok: true,
        valid: true,
        effect: r.effect,
        ...(width === height ? { size: width } : {}),
        width,
        height,
        frames: r.frames,
        fps: r.fps,
        seed: r.seed,
        palette: r.palette,
        ...(nodePalettes ? { nodePalettes } : {}),
        ...(r.effect === "graph"
          ? {
              nodeCount: r.nodes.length,
              reachableNodeCount: validated.reachableNodeCount,
              output: r.output,
              assets: validated.assetPaths.length,
            }
          : {}),
      });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_preview",
  "Render requested frames (defaults to key frames: first, middle, last) and return a PNG image content block plus frame map.",
  {
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    frames: z.union([z.string(), z.array(z.number().int().min(0))]).optional(),
    scale: z.number().int().min(1).max(8).optional(),
    layout: z.enum(["sheet", "single"]).optional(),
    background: z.enum(["dark", "transparent"]).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ recipePath, recipe, frames, scale, layout, background, outPath, overwrite }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const preview = previewRecipe(validated.recipe, validated.assets, {
        ...(frames !== undefined ? { frames } : {}),
        scale: scale ?? 3,
        ...(layout !== undefined ? { layout } : {}),
        ...(background !== undefined ? { background } : {}),
      });

      let savedFile: string | undefined;
      if (outPath) {
        const resolvedOut = resolveSafeWritePath(outPath, roots.outRoot, roots.outRoot);
        assertFileDoesNotClobberInputs(
          resolvedOut,
          [...input.protectedFiles, ...validated.assetPaths],
          outPath,
        );
        if (fs.existsSync(resolvedOut) && overwrite !== true) {
          throw new Error(`Refusing to overwrite existing file "${outPath}" without overwrite=true`);
        }
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, preview.png);
        savedFile = resolvedOut;
      }

      return {
        content: [
          {
            type: "image" as const,
            data: preview.png.toString("base64"),
            mimeType: "image/png",
          },
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              width: preview.width,
              height: preview.height,
              scale: preview.scale,
              layout: preview.layout,
              background: preview.background,
              frames: preview.frames,
              ...(savedFile ? { file: savedFile } : {}),
            }),
          },
        ],
      };
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_analyze",
  "Inspect per-frame opacity, coverage, bounding box, margins, edge clipping, empty frames, and full-sequence loop seam diagnostics.",
  {
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    frames: z.union([z.string(), z.array(z.number().int().min(0))]).optional(),
  },
  async ({ recipePath, recipe, frames }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const report = analyzeRecipe(validated.recipe, validated.assets, frames);
      return okJson({ ok: true, ...report });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_tune",
  "Deterministically tune one static numeric parameter toward targetCoverage without overwriting animated keyframes.",
  {
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    nodeId: z.string().min(1),
    param: z.string().min(1),
    targetCoverage: z.number().min(0).max(1),
    frames: z.union([z.string(), z.array(z.number().int().min(0))]).optional(),
    steps: z.number().int().min(1).max(15).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ recipePath, recipe, nodeId, param, targetCoverage, frames, steps, outPath, overwrite }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const res = tuneRecipe(input.raw, validated.assets, {
        nodeId,
        param,
        targetCoverage,
        ...(frames !== undefined ? { frames } : {}),
        ...(steps !== undefined ? { steps } : {}),
      });

      let savedFile: string | undefined;
      if (outPath) {
        const resolvedOut = resolveSafeWritePath(outPath, roots.outRoot, roots.outRoot);
        assertFileDoesNotClobberInputs(
          resolvedOut,
          [...input.protectedFiles, ...validated.assetPaths],
          outPath,
        );
        if (fs.existsSync(resolvedOut) && overwrite !== true) {
          throw new Error(`Refusing to overwrite existing file "${outPath}" without overwrite=true`);
        }
        const rewritten = rewritePngNodePaths(
          res.recipe,
          input.baseDir,
          path.dirname(resolvedOut),
        );
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, `${JSON.stringify(rewritten, null, 2)}\n`, "utf8");
        savedFile = resolvedOut;
      }

      return okJson({
        ok: true,
        ...res,
        ...(savedFile ? { file: savedFile } : {}),
      });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_variants",
  "Generate reproducible variant recipe JSON files inside outRoot without mutating the source recipe.",
  {
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    variants: z
      .array(
        z.object({
          name: z.string().min(1),
          overrides: z.record(z.unknown()),
        }),
      )
      .min(1)
      .max(32),
    outDir: z.string().min(1),
    overwrite: z.boolean().optional(),
  },
  async ({ recipePath, recipe, variants, outDir, overwrite }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const results = generateVariantsToDir(
        input.raw,
        variants as VariantSpec[],
        input.baseDir,
        outDir,
        roots.outRoot,
        {
          workRoot: roots.workRoot,
          outRoot: roots.outRoot,
          overwrite: overwrite === true,
          protectedFiles: [...input.protectedFiles, ...validated.assetPaths],
        },
      );
      return okJson({ ok: true, count: results.length, variants: results });
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_render",
  "Render a recipe (16..1024 px per side, 1..256 frames, max 8,388,608 total pixels; or with optional overrides) to PNG frames, spritesheet (auto multi-row grid above 4096 px wide), GIF preview, metadata, and optional Godot 4 / Unity 6 engine atlas exports (4096 px / 4,194,304 px budget) inside outRoot. Supports optional backend ('cpu' default, 'auto' with safe fallback, or 'webgpu' for paletteMap/paletteCycle/outline WGSL compute shaders).",
  {
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    overrides: z.record(z.unknown()).optional(),
    outDir: z.string().min(1),
    overwrite: z.boolean().optional(),
    workers: z.number().int().min(1).max(32).optional(),
    backend: z.enum(["cpu", "auto", "webgpu"]).optional(),
    engines: z.array(z.enum(["godot4", "unity6"])).min(1).optional(),
    atlasColumns: z.number().int().min(1).max(64).optional(),
    atlasPadding: z.number().int().min(0).max(16).optional(),
    pivot: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
      })
      .optional(),
    loop: z.boolean().optional(),
    animationName: z.string().min(1).max(48).optional(),
    pixelsPerUnit: z.number().positive().max(1024).optional(),
  },
  async ({
    recipePath,
    recipe,
    overrides,
    outDir,
    overwrite,
    workers,
    backend,
    engines,
    atlasColumns,
    atlasPadding,
    pivot,
    loop,
    animationName,
    pixelsPerUnit,
  }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const effectiveRaw = overrides
        ? applyRecipeOverrides(input.raw, overrides)
        : input.raw;
      const validated = validateRecipeValue(
        effectiveRaw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const hasEngineExtras =
        atlasColumns !== undefined ||
        atlasPadding !== undefined ||
        pivot !== undefined ||
        loop !== undefined ||
        animationName !== undefined ||
        pixelsPerUnit !== undefined;
      if (!engines && hasEngineExtras) {
        throw new Error(
          'Engine/atlas options (atlasColumns, atlasPadding, pivot, loop, animationName, pixelsPerUnit) require "engines" (godot4 and/or unity6)',
        );
      }
      const engineExport = engines
        ? {
            targets: engines,
            ...(atlasColumns !== undefined ? { columns: atlasColumns } : {}),
            ...(atlasPadding !== undefined ? { padding: atlasPadding } : {}),
            ...(pivot !== undefined ? { pivot } : {}),
            ...(loop !== undefined ? { loop } : {}),
            ...(animationName !== undefined ? { animationName } : {}),
            ...(pixelsPerUnit !== undefined ? { pixelsPerUnit } : {}),
          }
        : undefined;
      const exported = await renderValidatedToDirAsync(
        effectiveRaw,
        validated.recipe,
        validated.assets,
        outDir,
        roots.outRoot,
        {
          outRoot: roots.outRoot,
          protectedFiles: [...input.protectedFiles, ...validated.assetPaths],
          allowOverwrite: overwrite === true,
          ...(workers !== undefined ? { workers } : {}),
          ...(backend !== undefined ? { backend } : {}),
          ...(engineExport ? { engineExport } : {}),
        },
      );
      const { width, height } = getRecipeDimensions(validated.recipe);
      const nodePalettes = getNodePalettes(validated.recipe);
      return okJson({
        ok: true,
        effect: validated.recipe.effect,
        ...(width === height ? { size: width } : {}),
        width,
        height,
        frames: validated.recipe.frames,
        fps: validated.recipe.fps,
        seed: validated.recipe.seed,
        palette: validated.recipe.palette,
        ...(nodePalettes ? { nodePalettes } : {}),
        ...(workers !== undefined ? { workersUsed: exported.workersUsed } : {}),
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
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_batch",
  "Execute a batch manifest JSON inside locked workRoot/outRoot with bounded per-task write-and-release memory usage and return per-task results. Supports optional backend ('cpu' default, 'auto' with safe fallback, or 'webgpu' sharing a single GPU session across tasks).",
  {
    manifestPath: z.string().min(1).optional(),
    manifest: z.record(z.unknown()).optional(),
    workers: z.number().int().min(1).max(32).optional(),
    backend: z.enum(["cpu", "auto", "webgpu"]).optional(),
  },
  async ({ manifestPath, manifest, workers, backend }) => {
    try {
      const hasPath = manifestPath !== undefined;
      const hasInline = manifest !== undefined;
      if (hasPath === hasInline) {
        throw new Error('Provide exactly one of "manifestPath" or "manifest"');
      }
      let manifestRaw: unknown;
      let baseDir = roots.workRoot;
      let outBaseDir = roots.outRoot;
      const protectedFiles: string[] = [];
      if (hasPath) {
        const resolved = resolveSafeReadPath(
          manifestPath!,
          roots.workRoot,
          roots.workRoot,
        );
        manifestRaw = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
        baseDir = path.dirname(resolved);
        outBaseDir = path.dirname(resolved);
        protectedFiles.push(resolved);
      } else {
        manifestRaw = manifest;
      }
      const report = await runBatchManifestAsync(manifestRaw, baseDir, {
        ...rootOpts,
        outBaseDir,
        protectedFiles,
        ...(workers !== undefined ? { workers } : {}),
        ...(backend !== undefined ? { backend } : {}),
      });
      const payload =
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
      return {
        isError: !report.ok,
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      };
    } catch (err) {
      return errText(err);
    }
  },
);

process.once("exit", () => {
  disposeSharedGpuSession();
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    disposeSharedGpuSession();
    process.exit(0);
  });
}

const transport = new StdioServerTransport();
await server.connect(transport);
