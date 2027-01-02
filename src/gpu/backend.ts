import {
  PALETTE_NATIVE_NODE_TYPES,
  applyPaletteMapping,
  getNodeSpec,
} from "../nodes/index.ts";
import { outlineDirectionToCode } from "../nodes/effects.ts";
import { clamp01, unitToByte } from "../nodes/types.ts";
import type { DecodedAsset, PaletteRgb, StaticParamValue } from "../nodes/index.ts";
import { getCompiledGraph, hasCompiledGraph, parseRecipe } from "../recipe.ts";
import type { GraphRecipe, ParsedGraphNode, Recipe } from "../recipe.ts";
import {
  STATIC_CACHE_MAX_BYTES,
  STATIC_CACHE_MAX_ENTRIES,
  assertFrameIndex,
  createRendererWithStats,
  getStaticNodeIds,
  renderGraphNode,
  resolvePaletteRgb,
  sampleNodeParams,
} from "../render.ts";
import {
  acquireSharedGpuSession,
  createTimingAccumulator,
  probeWebGpuCapability,
  snapshotTiming,
} from "./runtime.ts";
import type { DispatchTimerAccumulator, GpuSession } from "./runtime.ts";
import {
  GPU_SUPPORTED_NODE_TYPES,
  VALID_RENDER_BACKENDS,
  type RenderBackend,
  type RenderBackendInfo,
} from "./types.ts";

export function validateBackendOption(backend: string | undefined): RenderBackend {
  if (backend === undefined) return "cpu";
  if (backend === "cpu" || backend === "auto" || backend === "webgpu") {
    return backend;
  }
  throw new RangeError(
    `Invalid backend "${String(backend)}" (expected one of: ${VALID_RENDER_BACKENDS.join(", ")})`,
  );
}

export function listGpuSupportedNodeTypes(): readonly string[] {
  return Array.from(GPU_SUPPORTED_NODE_TYPES);
}

function posMod(value: number, mod: number): number {
  return ((value % mod) + mod) % mod;
}

export function packPaletteRgb(palette: PaletteRgb): Uint32Array {
  const out = new Uint32Array(palette.length);
  for (let i = 0; i < palette.length; i++) {
    const c = palette[i]!;
    out[i] = (c[0] & 255) | ((c[1] & 255) << 8) | ((c[2] & 255) << 16);
  }
  return out;
}

export function classifyRecipeNodes(recipe: Recipe): {
  readonly gpuNodes: readonly string[];
  readonly cpuNodes: readonly string[];
} {
  if (recipe.effect !== "graph") {
    return { gpuNodes: [], cpuNodes: [recipe.effect] };
  }
  const compiled = getCompiledGraph(recipe);
  const gpuNodes: string[] = [];
  const cpuNodes: string[] = [];
  for (const node of compiled.reachableOrder) {
    if (GPU_SUPPORTED_NODE_TYPES.has(node.type)) {
      gpuNodes.push(node.id);
    } else {
      cpuNodes.push(node.id);
    }
  }
  return { gpuNodes, cpuNodes };
}

async function runGpuNode(
  session: GpuSession,
  node: ParsedGraphNode,
  inputs: Record<string, Uint8Array>,
  staticParams: Record<string, StaticParamValue>,
  frameIndex: number,
  frameCount: number,
  width: number,
  height: number,
  effectivePalette: PaletteRgb,
  nodePalette: PaletteRgb | undefined,
  palettePackedCache: Map<PaletteRgb, Uint32Array>,
  timer: DispatchTimerAccumulator,
): Promise<Uint8Array> {
  const getPacked = (pal: PaletteRgb): Uint32Array => {
    let packed = palettePackedCache.get(pal);
    if (!packed) {
      packed = packPaletteRgb(pal);
      palettePackedCache.set(pal, packed);
    }
    return packed;
  };

  let rawOut: Uint8Array;
  if (node.type === "paletteMap") {
    if (effectivePalette.length < 2 || effectivePalette.length > 256) {
      throw new RangeError(
        `Palette must contain between 2 and 256 colors (got ${effectivePalette.length})`,
      );
    }
    const metric = staticParams.metric === "redmean" ? 1 : 0;
    rawOut = await session.runPaletteMap(
      inputs.image!,
      width,
      height,
      getPacked(effectivePalette),
      metric,
      timer,
    );
  } else if (node.type === "paletteCycle") {
    if (effectivePalette.length < 2 || effectivePalette.length > 256) {
      throw new RangeError(
        `Palette must contain between 2 and 256 colors (got ${effectivePalette.length})`,
      );
    }
    const rangeStart = staticParams.rangeStart as number;
    const rawEnd = staticParams.rangeEnd as number;
    const effEnd = rawEnd === -1 ? effectivePalette.length - 1 : rawEnd;
    if (
      !Number.isInteger(rangeStart) ||
      !Number.isInteger(rawEnd) ||
      rangeStart < 0 ||
      rangeStart >= effectivePalette.length ||
      effEnd < 0 ||
      effEnd >= effectivePalette.length ||
      rangeStart > effEnd
    ) {
      throw new RangeError(
        `Invalid paletteCycle segment [${rangeStart}, ${rawEnd}] on node "${node.id}" for palette length ${effectivePalette.length} (expected 0 <= rangeStart <= rangeEnd < ${effectivePalette.length}, or rangeEnd = -1)`,
      );
    }
    const direction = staticParams.direction === "reverse" ? "reverse" : "forward";
    const cycles = staticParams.cycles as number;
    const offset = staticParams.offset as number;
    const exactMatch = staticParams.exactMatch === true ? 1 : 0;
    const segLen = effEnd - rangeStart + 1;
    const safeFrameCount = Math.max(1, frameCount);
    const phase = Math.floor((frameIndex * cycles * segLen) / safeFrameCount);
    const signedShift = direction === "reverse" ? -phase : phase;
    const totalShift = offset + signedShift;
    const shiftMod = posMod(totalShift, segLen);

    rawOut = await session.runPaletteCycle(
      inputs.image!,
      width,
      height,
      getPacked(effectivePalette),
      {
        rangeStart,
        rangeEnd: effEnd,
        segLen,
        shiftMod,
        exactMatch,
      },
      timer,
    );
  } else if (node.type === "outline") {
    const radius = staticParams.width as number;
    const offset = (staticParams.offset as number | undefined) ?? 0;
    const inside = staticParams.side === "inside" ? 1 : 0;
    const dirCode = outlineDirectionToCode(staticParams.direction as string | undefined);
    const sel256 = Math.round(clamp01((staticParams.selective as number | undefined) ?? 0) * 256);
    const outlineOnly = staticParams.outlineOnly === true ? 1 : 0;
    const lum = unitToByte(staticParams.brightness as number);
    const alphaByte = unitToByte(staticParams.alpha as number);
    const threshByte = Math.max(1, Math.round((staticParams.threshold as number) * 255));
    const useEight = staticParams.mode === "eight" ? 1 : 0;
    rawOut = await session.runOutline(
      inputs.image!,
      width,
      height,
      {
        radius,
        offset,
        lum,
        alphaByte,
        threshByte,
        useEight,
        inside,
        dirCode,
        sel256,
        outlineOnly,
      },
      timer,
    );
  } else {
    throw new Error(`Node type "${node.type}" is not supported on WebGPU backend`);
  }

  if (!PALETTE_NATIVE_NODE_TYPES.has(node.type) && nodePalette !== undefined) {
    return applyPaletteMapping(rawOut, width, height, nodePalette, {
      mode: "stepped",
      gamma: 1,
      alphaThreshold: 0,
    });
  }
  return rawOut;
}

export interface AsyncGraphRenderOptions {
  readonly session?: GpuSession;
  readonly disableCache?: boolean;
  readonly maxCacheBytes?: number;
  readonly maxCacheEntries?: number;
  readonly timer?: DispatchTimerAccumulator;
}

export async function renderGraphFramesWithGpuSession(
  recipe: GraphRecipe,
  assets: ReadonlyMap<string, DecodedAsset> | undefined,
  session: GpuSession,
  options?: AsyncGraphRenderOptions,
): Promise<{
  readonly frames: Uint8Array[];
  readonly gpuNodes: readonly string[];
  readonly cpuNodes: readonly string[];
  readonly timer: DispatchTimerAccumulator;
}> {
  const compiled = getCompiledGraph(recipe);
  const globalPaletteRgb = resolvePaletteRgb(recipe.palette);
  const nodePaletteMap = new Map<string, PaletteRgb>();
  const palettePackedCache = new Map<PaletteRgb, Uint32Array>();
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
  let cachedBytes = 0;

  const timer = options?.timer ?? createTimingAccumulator();
  const gpuNodeSet = new Set<string>();
  const cpuNodeSet = new Set<string>();
  const frames: Uint8Array[] = [];

  for (let frameIndex = 0; frameIndex < recipe.frames; frameIndex++) {
    assertFrameIndex(frameIndex, recipe.frames);
    const frameValues = new Map<string, Uint8Array>();

    for (const node of compiled.reachableOrder) {
      const nodePalette = nodePaletteMap.get(node.id);
      const isGpu = GPU_SUPPORTED_NODE_TYPES.has(node.type);

      if (useCache && staticIds.has(node.id)) {
        const hit = staticCache.get(node.id);
        if (hit !== undefined) {
          frameValues.set(node.id, hit);
          continue;
        }
      }

      const resolvedInputs: Record<string, Uint8Array> = {};
      for (const [port, upstreamId] of Object.entries(node.inputs)) {
        resolvedInputs[port] = frameValues.get(upstreamId)!;
      }

      let computed: Uint8Array;
      if (isGpu) {
        const spec = getNodeSpec(node.type);
        if (!spec) {
          throw new Error(`Unknown node type "${node.type}" on node "${node.id}"`);
        }
        const staticParams = sampleNodeParams(node, frameIndex);
        const effectivePalette = nodePalette ?? globalPaletteRgb;
        computed = await runGpuNode(
          session,
          node,
          resolvedInputs,
          staticParams,
          frameIndex,
          recipe.frames,
          recipe.width,
          recipe.height,
          effectivePalette,
          nodePalette,
          palettePackedCache,
          timer,
        );
        gpuNodeSet.add(node.id);
      } else {
        computed = renderGraphNode(
          node,
          resolvedInputs,
          frameIndex,
          recipe.frames,
          recipe.width,
          recipe.height,
          recipe.seed,
          globalPaletteRgb,
          nodePalette,
          assets,
        );
        cpuNodeSet.add(node.id);
      }

      if (
        useCache &&
        staticIds.has(node.id) &&
        staticCache.size < maxCacheEntries &&
        cachedBytes + computed.byteLength <= maxCacheBytes
      ) {
        staticCache.set(node.id, computed);
        cachedBytes += computed.byteLength;
      }
      frameValues.set(node.id, computed);
    }

    const out = frameValues.get(compiled.output)!;
    // Copy output so static-cached buffers or shared branches are never mutated by callers.
    frames.push(new Uint8Array(out));
  }

  return {
    frames,
    gpuNodes: Array.from(gpuNodeSet),
    cpuNodes: Array.from(cpuNodeSet),
    timer,
  };
}

export async function renderFramesWithBackend(
  recipeInput: Recipe,
  assets?: ReadonlyMap<string, DecodedAsset>,
  options?: {
    readonly backend?: RenderBackend;
    readonly session?: GpuSession;
    readonly disableCache?: boolean;
    readonly cpuFallback?: () => Promise<{
      readonly frames: Uint8Array[];
      readonly workersUsed?: number;
    }>;
  },
): Promise<{
  readonly frames: Uint8Array[];
  readonly backendInfo: RenderBackendInfo;
  readonly workersUsed: number;
}> {
  const requested = validateBackendOption(options?.backend);
  const recipe =
    recipeInput.effect === "graph" && hasCompiledGraph(recipeInput)
      ? recipeInput
      : parseRecipe(recipeInput);
  const classified = classifyRecipeNodes(recipe);

  const runCpu = async (fallbackReason?: string) => {
    let frames: Uint8Array[];
    let workersUsed = 1;
    if (options?.cpuFallback) {
      const delegated = await options.cpuFallback();
      frames = delegated.frames;
      workersUsed = delegated.workersUsed ?? 1;
    } else {
      const { render } = createRendererWithStats(recipe, assets, {
        ...(options?.disableCache !== undefined ? { disableCache: options.disableCache } : {}),
      });
      frames = [];
      for (let i = 0; i < recipe.frames; i++) {
        frames.push(render(i));
      }
    }
    const backendInfo: RenderBackendInfo = {
      requestedBackend: requested,
      actualBackend: "cpu",
      hardwareAccelerated: false,
      adapterKind: "none",
      provider: "none",
      gpuNodes: [],
      cpuNodes: [...classified.gpuNodes, ...classified.cpuNodes],
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    };
    return { frames, backendInfo, workersUsed };
  };

  if (requested === "cpu") {
    return runCpu();
  }

  if (recipe.effect !== "graph" || classified.gpuNodes.length === 0) {
    const msg =
      `Recipe uses no WebGPU-supported nodes (supported: ${listGpuSupportedNodeTypes().join(", ")})`;
    if (requested === "webgpu") {
      throw new Error(`WebGPU backend requested, but ${msg}`);
    }
    return runCpu(msg);
  }

  if (options?.session) {
    const timer = createTimingAccumulator();
    try {
      const gpuRes = await renderGraphFramesWithGpuSession(recipe, assets, options.session, {
        ...(options.disableCache !== undefined ? { disableCache: options.disableCache } : {}),
        timer,
      });
      return {
        frames: gpuRes.frames,
        workersUsed: 1,
        backendInfo: {
          requestedBackend: requested,
          actualBackend: "webgpu",
          hardwareAccelerated: options.session.hardwareAccelerated,
          adapterKind: options.session.adapterKind,
          provider: options.session.provider,
          adapter: options.session.adapter,
          gpuNodes: gpuRes.gpuNodes,
          cpuNodes: gpuRes.cpuNodes,
          timing: snapshotTiming(timer),
        },
      };
    } catch (err) {
      if (requested === "webgpu") throw err;
      return runCpu(`WebGPU execution failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const cap = await probeWebGpuCapability();
  if (!cap.available) {
    const reason = cap.reason ?? "WebGPU backend unavailable";
    if (requested === "webgpu") {
      throw new Error(`WebGPU backend unavailable: ${reason}`);
    }
    return runCpu(reason);
  }

  const timer = createTimingAccumulator();
  try {
    const acquired = await acquireSharedGpuSession();
    timer.deviceInitMs += acquired.initMs;
    const gpuRes = await renderGraphFramesWithGpuSession(recipe, assets, acquired.session, {
      ...(options?.disableCache !== undefined ? { disableCache: options.disableCache } : {}),
      timer,
    });
    return {
      frames: gpuRes.frames,
      workersUsed: 1,
      backendInfo: {
        requestedBackend: requested,
        actualBackend: "webgpu",
        hardwareAccelerated: acquired.session.hardwareAccelerated,
        adapterKind: acquired.session.adapterKind,
        provider: acquired.session.provider,
        adapter: acquired.session.adapter,
        gpuNodes: gpuRes.gpuNodes,
        cpuNodes: gpuRes.cpuNodes,
        timing: snapshotTiming(timer),
      },
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (requested === "webgpu") {
      throw new Error(`WebGPU render failed: ${detail}`);
    }
    return runCpu(`WebGPU execution failed: ${detail}`);
  }
}
