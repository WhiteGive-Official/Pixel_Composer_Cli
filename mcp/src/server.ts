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
import {
  analysisResponse,
  batchResponse,
  catalogResponse,
  nodeResponse,
  paletteFileResponse,
  paletteResponse,
  palettesResponse,
  previewResponse,
  renderResponse,
  tuneResponse,
  validationResponse,
  variantsResponse,
} from "../../src/responses.ts";
import { resolveSafeReadPath, resolveSafeWritePath } from "../../src/security.ts";

function parseServerRoots(argv: readonly string[]): {
  readonly workRoot: string;
  readonly outRoot: string;
  readonly compact: boolean;
} {
  let workRoot: string | undefined;
  let outRoot: string | undefined;
  let compact = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--compact") {
      compact = true;
    } else if (arg === "--work-root" && argv[i + 1]) {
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
  return { workRoot: finalWorkRoot, outRoot: finalOutRoot, compact };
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
  version: "0.2.0",
});

server.tool(
  "pixelfx_list",
  "List effects, nodes and presets. Filter presets by query/loop. Use compact for names only.",
  {
    compact: z.boolean().optional(),
    query: z.string().optional(),
    loop: z.boolean().optional(),
  },
  async ({ compact = roots.compact, query, loop }) => {
    try {
      const catalog = listCatalog({
        ...(query !== undefined ? { query } : {}),
        ...(loop !== undefined ? { loop } : {}),
      });
      return okJson(catalogResponse(catalog, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palettes",
  "Search palettes by English/Chinese tags and color count. Compact omits colors.",
  {
    compact: z.boolean().optional(),
    query: z.string().optional(),
    minColors: z.number().int().min(2).max(256).optional(),
    maxColors: z.number().int().min(2).max(256).optional(),
  },
  async ({ compact = roots.compact, query, minColors, maxColors }) => {
    try {
      const palettes = searchBuiltinPalettes({
        ...(query !== undefined ? { query } : {}),
        ...(minColors !== undefined ? { minColors } : {}),
        ...(maxColors !== undefined ? { maxColors } : {}),
      });
      return okJson(palettesResponse(palettes, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palette_get",
  "Get #RRGGBB colors by built-in palette ID.",
  {
    compact: z.boolean().optional(),
    id: z.string().min(1),
  },
  async ({ compact = roots.compact, id }) => {
    try {
      return okJson(paletteResponse(getBuiltinPalette(id), compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palette_import",
  "Import local .hex/.gpl/.pal/.json palette preserving order and duplicates. Optionally save JSON.",
  {
    compact: z.boolean().optional(),
    filePath: z.string().min(1),
    format: z.enum(["hex", "gpl", "pal", "json"]).optional(),
    maxColors: z.number().int().min(2).max(256).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ compact = roots.compact, filePath, format, maxColors, outPath, overwrite }) => {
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
      return okJson(paletteFileResponse(result, savedFile, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_palette_extract",
  "Extract a palette from a local PNG, ignoring transparent pixels. Optionally save JSON.",
  {
    compact: z.boolean().optional(),
    filePath: z.string().min(1),
    maxColors: z.number().int().min(2).max(256).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ compact = roots.compact, filePath, maxColors, outPath, overwrite }) => {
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
      return okJson(paletteFileResponse(result, savedFile, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_describe_node",
  "Get input ports and parameter bounds. Full mode adds descriptions, palette and GPU support.",
  {
    compact: z.boolean().optional(),
    type: z.string().min(1),
  },
  async ({ compact = roots.compact, type }) => {
    try {
      return okJson(nodeResponse(describeNodeType(type), compact));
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
  "Validate recipe and assets. Use nodeIds for specific nodes or ['*'] for the ID/type index.",
  {
    compact: z.boolean().optional(),
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    nodeIds: z.array(z.string().min(1)).min(1).optional(),
  },
  async ({ compact = roots.compact, recipePath, recipe, nodeIds }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      return okJson(validationResponse(validated, input.raw, compact, nodeIds));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_preview",
  "Preview key or selected frames as PNG. Set includeImage=false with outPath to save only.",
  {
    compact: z.boolean().optional(),
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    frames: z.union([z.string(), z.array(z.number().int().min(0))]).optional(),
    scale: z.number().int().min(1).max(8).optional(),
    includeImage: z.boolean().optional(),
    layout: z.enum(["sheet", "single"]).optional(),
    background: z.enum(["dark", "transparent"]).optional(),
    outPath: z.string().min(1).optional(),
    overwrite: z.boolean().optional(),
  },
  async ({ compact = roots.compact, recipePath, recipe, frames, scale, layout, background, outPath, includeImage, overwrite }) => {
    try {
      if (includeImage === false && !outPath) {
        throw new Error("includeImage=false requires outPath");
      }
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

      const response = okJson(previewResponse(preview, savedFile, compact));
      if (includeImage === false) return response;
      return {
        content: [
          { type: "image" as const, data: preview.png.toString("base64"), mimeType: "image/png" },
          ...response.content,
        ],
      };
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_analyze",
  "Check coverage, clipping and loop seam (all frames). Compact omits per-frame data.",
  {
    compact: z.boolean().optional(),
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    frames: z.union([z.string(), z.array(z.number().int().min(0))]).optional(),
  },
  async ({ compact = roots.compact, recipePath, recipe, frames }) => {
    try {
      const input = loadRecipeInput({ recipePath, recipe });
      const validated = validateRecipeValue(
        input.raw,
        input.label,
        input.baseDir,
        rootOpts,
      );
      const report = analyzeRecipe(validated.recipe, validated.assets, frames);
      return okJson(analysisResponse(report, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_tune",
  "Tune a static parameter for targetCoverage. Compact returns the patch and metrics.",
  {
    compact: z.boolean().optional(),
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
  async ({ compact = roots.compact, recipePath, recipe, nodeId, param, targetCoverage, frames, steps, outPath, overwrite }) => {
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

      return okJson(tuneResponse(res, savedFile, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_variants",
  "Generate reproducible variant recipe JSON files inside outRoot without mutating the source recipe.",
  {
    compact: z.boolean().optional(),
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
  async ({ compact = roots.compact, recipePath, recipe, variants, outDir, overwrite }) => {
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
      return okJson(variantsResponse(results, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_render",
  "Validate and export PNG frames, sheet, GIF, metadata and optional engine atlas. Use recipePath + overrides.nodeParams for edits. Compact omits frame paths and palettes.",
  {
    compact: z.boolean().optional(),
    recipePath: z.string().min(1).optional(),
    recipe: z.record(z.unknown()).optional(),
    overrides: z.record(z.unknown()).optional(),
    outDir: z.string().min(1),
    overwrite: z.boolean().optional(),
    workers: z.number().int().min(1).max(32).optional(),
    backend: z.enum(["cpu", "auto", "webgpu"]).optional(),
    scale: z.number().int().min(1).max(8).optional(),
    trim: z.boolean().optional(),
    engines: z.array(z.enum(["godot4", "unity6"])).min(1).optional(),
    atlasColumns: z.number().int().min(1).max(64).optional(),
    atlasPadding: z.number().int().min(0).max(16).optional(),
    atlasExtrude: z.boolean().optional(),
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
    compact = roots.compact,
    recipePath,
    recipe,
    overrides,
    outDir,
    overwrite,
    workers,
    backend,
    scale,
    trim,
    engines,
    atlasColumns,
    atlasPadding,
    atlasExtrude,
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
        atlasExtrude !== undefined ||
        pivot !== undefined ||
        loop !== undefined ||
        animationName !== undefined ||
        pixelsPerUnit !== undefined;
      if (!engines && hasEngineExtras) {
        throw new Error(
          'Engine/atlas options (atlasColumns, atlasPadding, atlasExtrude, pivot, loop, animationName, pixelsPerUnit) require "engines" (godot4 and/or unity6)',
        );
      }
      const engineExport = engines
        ? {
            targets: engines,
            ...(atlasColumns !== undefined ? { columns: atlasColumns } : {}),
            ...(atlasPadding !== undefined ? { padding: atlasPadding } : {}),
            ...(atlasExtrude !== undefined ? { extrude: atlasExtrude } : {}),
            ...(pivot !== undefined ? { pivot } : {}),
            ...(loop !== undefined ? { loop } : {}),
            ...(animationName !== undefined ? { animationName } : {}),
            ...(pixelsPerUnit !== undefined ? { pixelsPerUnit } : {}),
          }
        : undefined;
      const exportOptions =
        scale !== undefined || trim !== undefined
          ? {
              ...(scale !== undefined ? { scale } : {}),
              ...(trim !== undefined ? { trim } : {}),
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
          ...(exportOptions ? { exportOptions } : {}),
          ...(engineExport ? { engineExport } : {}),
        },
      );
      return okJson(renderResponse(validated.recipe, exported, workers, compact));
    } catch (err) {
      return errText(err);
    }
  },
);

server.tool(
  "pixelfx_batch",
  "Run a batch manifest. Compact returns status, output directory and errors per task.",
  {
    compact: z.boolean().optional(),
    manifestPath: z.string().min(1).optional(),
    manifest: z.record(z.unknown()).optional(),
    workers: z.number().int().min(1).max(32).optional(),
    backend: z.enum(["cpu", "auto", "webgpu"]).optional(),
  },
  async ({ compact = roots.compact, manifestPath, manifest, workers, backend }) => {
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
      const payload = batchResponse(report, workers, backend, compact);
      return { isError: !report.ok, ...okJson(payload) };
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
