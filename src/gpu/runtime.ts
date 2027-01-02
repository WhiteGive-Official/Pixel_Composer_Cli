import { performance } from "node:perf_hooks";
import {
  OUTLINE_WGSL,
  PALETTE_CYCLE_WGSL,
  PALETTE_MAP_WGSL,
  WORKGROUP_X,
  WORKGROUP_Y,
} from "./shaders.ts";
import {
  DEFAULT_WEBGPU_CONSTANTS,
  type GpuAdapterKind,
  type GpuAdapterSummary,
  type GpuNodeType,
  type GpuTimingBreakdown,
  type LoadedWebGpuRuntime,
  type MinimalGpu,
  type MinimalGpuAdapter,
  type MinimalGpuBuffer,
  type MinimalGpuComputePipeline,
  type MinimalGpuDevice,
  type WebGpuCapability,
  type WebGpuConstants,
  type WebGpuRuntimeLoader,
} from "./types.ts";

export const GPU_BUFFER_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const GPU_BUFFER_CACHE_MAX_ENTRIES = 24;

const SOFTWARE_ADAPTER_RE =
  /\b(swiftshader|llvmpipe|lavapipe|microsoft basic render|warp|software|cpu)\b/i;

function classifyAdapter(adapter: MinimalGpuAdapter): {
  readonly summary: GpuAdapterSummary;
  readonly adapterKind: GpuAdapterKind;
  readonly hardwareAccelerated: boolean;
} {
  const info = adapter.info;
  const vendor = String(info?.vendor ?? "");
  const architecture = String(info?.architecture ?? "");
  const device = String(info?.device ?? "");
  const description = String(info?.description ?? "");
  const explicitFallback =
    info?.isFallbackAdapter === true || adapter.isFallbackAdapter === true;
  const summary: GpuAdapterSummary = {
    vendor,
    architecture,
    device,
    description,
    isFallbackAdapter: explicitFallback,
  };

  if (explicitFallback) {
    return { summary, adapterKind: "software", hardwareAccelerated: false };
  }
  const combined = `${vendor} ${architecture} ${device} ${description}`.trim();
  if (!combined) {
    return { summary, adapterKind: "unknown", hardwareAccelerated: false };
  }
  if (SOFTWARE_ADAPTER_RE.test(combined)) {
    return { summary, adapterKind: "software", hardwareAccelerated: false };
  }
  return { summary, adapterKind: "hardware", hardwareAccelerated: true };
}

function alignUp(value: number, alignment: number): number {
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

function bucketBufferSize(byteLength: number): number {
  const aligned = Math.max(256, alignUp(byteLength, 256));
  // Round up to next power of two for bounded pool reuse across minor size variations.
  let p = 256;
  while (p < aligned && p < 64 * 1024 * 1024) {
    p *= 2;
  }
  return p >= aligned ? p : aligned;
}

function extractConstants(raw: unknown): WebGpuConstants {
  if (typeof raw !== "object" || raw === null) {
    return DEFAULT_WEBGPU_CONSTANTS;
  }
  const obj = raw as Record<string, unknown>;
  const bu = obj.GPUBufferUsage as Record<string, number> | undefined;
  const mm = obj.GPUMapMode as Record<string, number> | undefined;
  if (!bu || !mm) {
    return DEFAULT_WEBGPU_CONSTANTS;
  }
  return {
    bufferUsage: {
      MAP_READ: bu.MAP_READ ?? DEFAULT_WEBGPU_CONSTANTS.bufferUsage.MAP_READ,
      MAP_WRITE: bu.MAP_WRITE ?? DEFAULT_WEBGPU_CONSTANTS.bufferUsage.MAP_WRITE,
      COPY_SRC: bu.COPY_SRC ?? DEFAULT_WEBGPU_CONSTANTS.bufferUsage.COPY_SRC,
      COPY_DST: bu.COPY_DST ?? DEFAULT_WEBGPU_CONSTANTS.bufferUsage.COPY_DST,
      UNIFORM: bu.UNIFORM ?? DEFAULT_WEBGPU_CONSTANTS.bufferUsage.UNIFORM,
      STORAGE: bu.STORAGE ?? DEFAULT_WEBGPU_CONSTANTS.bufferUsage.STORAGE,
    },
    mapMode: {
      READ: mm.READ ?? DEFAULT_WEBGPU_CONSTANTS.mapMode.READ,
      WRITE: mm.WRITE ?? DEFAULT_WEBGPU_CONSTANTS.mapMode.WRITE,
    },
  };
}

let cachedRuntime: LoadedWebGpuRuntime | null = null;
let testLoaderOverride: WebGpuRuntimeLoader | null = null;

export function setWebGpuRuntimeLoaderForTests(
  loader: WebGpuRuntimeLoader | null,
): void {
  testLoaderOverride = loader;
}

export async function defaultLoadWebGpuRuntime(): Promise<LoadedWebGpuRuntime | null> {
  if (testLoaderOverride !== null) {
    return testLoaderOverride();
  }
  if (cachedRuntime !== null) {
    return cachedRuntime;
  }

  // 1. Prefer standard navigator.gpu when the host runtime provides it.
  const maybeNav = (globalThis as { navigator?: { gpu?: MinimalGpu } }).navigator;
  if (maybeNav?.gpu && typeof maybeNav.gpu.requestAdapter === "function") {
    cachedRuntime = {
      provider: "navigator.gpu",
      gpu: maybeNav.gpu,
      constants: extractConstants(globalThis),
    };
    return cachedRuntime;
  }

  // 2. Otherwise lazily load optional `webgpu` (node-webgpu / Dawn) package.
  let mod: unknown;
  try {
    mod = await import("webgpu" as string);
  } catch {
    return null;
  }
  if (typeof mod !== "object" || mod === null) {
    return null;
  }
  const wg = mod as {
    create?: (flags: string[]) => MinimalGpu;
    globals?: unknown;
  };
  if (typeof wg.create !== "function") {
    return null;
  }
  const gpu = wg.create([]);
  if (!gpu || typeof gpu.requestAdapter !== "function") {
    return null;
  }
  cachedRuntime = {
    provider: "webgpu",
    gpu,
    constants: extractConstants(wg.globals),
  };
  return cachedRuntime;
}

export async function probeWebGpuCapability(
  loader: WebGpuRuntimeLoader = defaultLoadWebGpuRuntime,
): Promise<WebGpuCapability> {
  let runtime: LoadedWebGpuRuntime | null;
  try {
    runtime = await loader();
  } catch (err) {
    return {
      available: false,
      hardwareAccelerated: false,
      adapterKind: "unknown",
      provider: "none",
      reason: `Failed to load WebGPU runtime: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!runtime) {
    return {
      available: false,
      hardwareAccelerated: false,
      adapterKind: "unknown",
      provider: "none",
      reason:
        "No WebGPU runtime available (navigator.gpu is undefined and optional package \"webgpu\" is not installed)",
    };
  }

  let adapter: MinimalGpuAdapter | null;
  try {
    adapter = await runtime.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
  } catch (err) {
    return {
      available: false,
      hardwareAccelerated: false,
      adapterKind: "unknown",
      provider: runtime.provider,
      reason: `WebGPU requestAdapter failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!adapter) {
    return {
      available: false,
      hardwareAccelerated: false,
      adapterKind: "unknown",
      provider: runtime.provider,
      reason: "WebGPU runtime loaded, but no compatible GPU adapter was found",
    };
  }

  const classified = classifyAdapter(adapter);
  return {
    available: true,
    hardwareAccelerated: classified.hardwareAccelerated,
    adapterKind: classified.adapterKind,
    provider: runtime.provider,
    adapter: classified.summary,
  };
}

interface PooledBuffer {
  readonly key: string;
  readonly usage: number;
  readonly size: number;
  readonly buffer: MinimalGpuBuffer;
}

export interface DispatchTimerAccumulator {
  deviceInitMs: number;
  coldCompileMs: number;
  dispatchAndReadbackMs: number;
  uploadBytes: number;
  readbackBytes: number;
  dispatchCount: number;
  pipelineCacheHits: number;
  pipelineCacheMisses: number;
  bufferPoolHits: number;
  bufferPoolMisses: number;
}

export function createTimingAccumulator(): DispatchTimerAccumulator {
  return {
    deviceInitMs: 0,
    coldCompileMs: 0,
    dispatchAndReadbackMs: 0,
    uploadBytes: 0,
    readbackBytes: 0,
    dispatchCount: 0,
    pipelineCacheHits: 0,
    pipelineCacheMisses: 0,
    bufferPoolHits: 0,
    bufferPoolMisses: 0,
  };
}

export function snapshotTiming(acc: DispatchTimerAccumulator): GpuTimingBreakdown {
  return {
    deviceInitMs: Number(acc.deviceInitMs.toFixed(3)),
    coldCompileMs: Number(acc.coldCompileMs.toFixed(3)),
    dispatchAndReadbackMs: Number(acc.dispatchAndReadbackMs.toFixed(3)),
    uploadBytes: acc.uploadBytes,
    readbackBytes: acc.readbackBytes,
    dispatchCount: acc.dispatchCount,
    pipelineCacheHits: acc.pipelineCacheHits,
    pipelineCacheMisses: acc.pipelineCacheMisses,
    bufferPoolHits: acc.bufferPoolHits,
    bufferPoolMisses: acc.bufferPoolMisses,
  };
}

const SHADER_SOURCES: Readonly<Record<GpuNodeType, string>> = Object.freeze({
  paletteMap: PALETTE_MAP_WGSL,
  paletteCycle: PALETTE_CYCLE_WGSL,
  outline: OUTLINE_WGSL,
});

export interface GpuSession {
  readonly provider: "navigator.gpu" | "webgpu" | "custom";
  readonly adapter: GpuAdapterSummary;
  readonly adapterKind: GpuAdapterKind;
  readonly hardwareAccelerated: boolean;
  readonly device: MinimalGpuDevice;
  readonly constants: WebGpuConstants;
  readonly isLost: () => boolean;
  readonly getLostReason: () => string | undefined;
  readonly runPaletteMap: (
    srcRgba: Uint8Array,
    width: number,
    height: number,
    palettePacked: Uint32Array,
    metric: 0 | 1,
    timer?: DispatchTimerAccumulator,
  ) => Promise<Uint8Array>;
  readonly runPaletteCycle: (
    srcRgba: Uint8Array,
    width: number,
    height: number,
    palettePacked: Uint32Array,
    params: {
      readonly rangeStart: number;
      readonly rangeEnd: number;
      readonly segLen: number;
      readonly shiftMod: number;
      readonly exactMatch: 0 | 1;
    },
    timer?: DispatchTimerAccumulator,
  ) => Promise<Uint8Array>;
  readonly runOutline: (
    srcRgba: Uint8Array,
    width: number,
    height: number,
    params: {
      readonly radius: number;
      readonly offset?: number;
      readonly lum: number;
      readonly alphaByte: number;
      readonly threshByte: number;
      readonly useEight: 0 | 1;
      readonly inside?: 0 | 1;
      readonly dirCode?: number;
      readonly sel256?: number;
      readonly outlineOnly?: 0 | 1;
    },
    timer?: DispatchTimerAccumulator,
  ) => Promise<Uint8Array>;
  readonly getPoolStats: () => { readonly entries: number; readonly bytes: number; readonly pipelines: number };
  readonly dispose: () => void;
}

export async function createGpuSession(
  loader: WebGpuRuntimeLoader = defaultLoadWebGpuRuntime,
  options?: {
    readonly maxPoolBytes?: number;
    readonly maxPoolEntries?: number;
  },
): Promise<{ readonly session: GpuSession; readonly initMs: number }> {
  const t0 = performance.now();
  const runtime = await loader();
  if (!runtime) {
    throw new Error(
      "WebGPU backend unavailable: navigator.gpu is undefined and optional package \"webgpu\" is not installed",
    );
  }
  const adapter = await runtime.gpu.requestAdapter({
    powerPreference: "high-performance",
  });
  if (!adapter) {
    throw new Error(
      "WebGPU backend unavailable: no compatible GPU adapter was found",
    );
  }
  const classified = classifyAdapter(adapter);
  const rawDevice = await adapter.requestDevice();
  if (!rawDevice) {
    throw new Error("WebGPU backend unavailable: adapter.requestDevice() returned null");
  }
  const device: MinimalGpuDevice = rawDevice;
  // Retain strong references to runtime and adapter for the session lifetime:
  // node-webgpu (Dawn) requires live GPU/adapter handles to pump async events.
  let retainedRuntime: LoadedWebGpuRuntime | null = runtime;
  let retainedAdapter: MinimalGpuAdapter | null = adapter;
  const initMs = performance.now() - t0;

  const maxPoolBytes = options?.maxPoolBytes ?? GPU_BUFFER_CACHE_MAX_BYTES;
  const maxPoolEntries = options?.maxPoolEntries ?? GPU_BUFFER_CACHE_MAX_ENTRIES;
  const constants = runtime.constants;

  let disposed = false;
  let lost = false;
  let lostReason: string | undefined;
  let poolBytes = 0;

  const pipelines = new Map<GpuNodeType, MinimalGpuComputePipeline>();
  const buffers = new Map<string, PooledBuffer>();

  // Serialize GPU queue dispatches on this device so concurrent callers never clobber shared buffers.
  let queueTail: Promise<void> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queueTail.then(fn, fn);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  if (device.lost && typeof device.lost.then === "function") {
    void device.lost.then((info) => {
      lost = true;
      lostReason = info?.message || info?.reason || "GPU device lost";
      destroyAllBuffers();
      pipelines.clear();
    });
  }

  function destroyAllBuffers(): void {
    for (const entry of buffers.values()) {
      try {
        entry.buffer.destroy();
      } catch {
        // Ignore teardown errors on already-lost devices.
      }
    }
    buffers.clear();
    poolBytes = 0;
  }

  function assertAlive(): void {
    if (disposed) {
      throw new Error("WebGPU session has been disposed");
    }
    if (lost) {
      throw new Error(`WebGPU device lost: ${lostReason ?? "unknown reason"}`);
    }
  }

  function acquireBuffer(
    slot: string,
    byteLength: number,
    usage: number,
    timer: DispatchTimerAccumulator | undefined,
    pinnedSlots: ReadonlySet<string>,
    ephemeralBuffers: MinimalGpuBuffer[],
  ): MinimalGpuBuffer {
    const needed = bucketBufferSize(byteLength);
    const maxAllowed = device.limits?.maxBufferSize;
    if (typeof maxAllowed === "number" && maxAllowed > 0 && needed > maxAllowed) {
      throw new RangeError(
        `GPU buffer request (${needed} bytes) exceeds device maxBufferSize (${maxAllowed})`,
      );
    }
    const existing = buffers.get(slot);
    if (existing && existing.usage === usage && existing.size >= needed) {
      if (timer) timer.bufferPoolHits++;
      return existing.buffer;
    }

    if (existing) {
      poolBytes -= existing.size;
      try {
        existing.buffer.destroy();
      } catch {
        // Ignore destroy error.
      }
      buffers.delete(slot);
    }

    // Evict oldest NON-PINNED entries if pool limit would be exceeded.
    // Never destroy buffers currently referenced by the in-flight dispatch.
    if (buffers.size >= maxPoolEntries || poolBytes + needed > maxPoolBytes) {
      for (const [key, entry] of Array.from(buffers.entries())) {
        if (buffers.size < maxPoolEntries && poolBytes + needed <= maxPoolBytes) {
          break;
        }
        if (pinnedSlots.has(key)) continue;
        poolBytes -= entry.size;
        try {
          entry.buffer.destroy();
        } catch {
          // Ignore destroy error.
        }
        buffers.delete(key);
      }
    }

    const buf = device.createBuffer({ size: needed, usage });
    if (timer) timer.bufferPoolMisses++;
    if (
      needed <= maxPoolBytes &&
      buffers.size < maxPoolEntries &&
      poolBytes + needed <= maxPoolBytes
    ) {
      buffers.set(slot, { key: slot, usage, size: needed, buffer: buf });
      poolBytes += needed;
    } else {
      // Transient buffer cannot fit alongside pinned/pooled entries: destroy after dispatch.
      ephemeralBuffers.push(buf);
    }
    return buf;
  }

  async function getPipeline(
    nodeType: GpuNodeType,
    timer?: DispatchTimerAccumulator,
  ): Promise<MinimalGpuComputePipeline> {
    const cached = pipelines.get(nodeType);
    if (cached) {
      if (timer) timer.pipelineCacheHits++;
      return cached;
    }
    if (timer) timer.pipelineCacheMisses++;
    const tCompile = performance.now();
    const shaderModule = device.createShaderModule({ code: SHADER_SOURCES[nodeType] });
    if (typeof shaderModule.getCompilationInfo === "function") {
      const info = await shaderModule.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === "error");
      if (errors.length > 0) {
        const detail = errors
          .map((e) => (e.lineNum ? `L${e.lineNum}: ${e.message}` : e.message))
          .join("; ");
        throw new Error(`WGSL compilation failed for ${nodeType}: ${detail}`);
      }
    }
    const pipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: shaderModule, entryPoint: "main" },
    });
    if (timer) {
      timer.coldCompileMs += performance.now() - tCompile;
    }
    pipelines.set(nodeType, pipeline);
    return pipeline;
  }

  async function dispatchAndReadback(
    nodeType: GpuNodeType,
    width: number,
    height: number,
    srcRgba: Uint8Array,
    uniformWords: Uint32Array,
    palettePacked: Uint32Array | null,
    timer?: DispatchTimerAccumulator,
  ): Promise<Uint8Array> {
    return enqueue(async () => {
      assertAlive();

      const expectedBytes = width * height * 4;
      if (srcRgba.byteLength !== expectedBytes) {
        throw new RangeError(
          `Expected RGBA8 input of ${expectedBytes} bytes for ${width}x${height}, got ${srcRgba.byteLength}`,
        );
      }
      if (width <= 0 || height <= 0) {
        throw new RangeError(`Invalid GPU image dimensions ${width}x${height}`);
      }

      const workgroupsX = Math.ceil(width / WORKGROUP_X);
      const workgroupsY = Math.ceil(height / WORKGROUP_Y);
      const maxWg = device.limits?.maxComputeWorkgroupsPerDimension;
      if (typeof maxWg === "number" && maxWg > 0 && (workgroupsX > maxWg || workgroupsY > maxWg)) {
        throw new RangeError(
          `Dispatch workgroups (${workgroupsX}x${workgroupsY}) exceed device limit (${maxWg})`,
        );
      }

      const pipeline = await getPipeline(nodeType, timer);
      assertAlive();

      const tDispatch = performance.now();
      const hasErrorScope =
        typeof device.pushErrorScope === "function" &&
        typeof device.popErrorScope === "function";

      const BU = constants.bufferUsage;
      const pinnedSlots = new Set<string>();
      const ephemeralBuffers: MinimalGpuBuffer[] = [];

      const pinAcquire = (slot: string, byteLength: number, usage: number): MinimalGpuBuffer => {
        const buf = acquireBuffer(slot, byteLength, usage, timer, pinnedSlots, ephemeralBuffers);
        pinnedSlots.add(slot);
        return buf;
      };

      try {
        const uniformBuf = pinAcquire(
          `uniform:${nodeType}`,
          uniformWords.byteLength,
          BU.UNIFORM | BU.COPY_DST,
        );
        const srcBuf = pinAcquire(
          "src",
          expectedBytes,
          BU.STORAGE | BU.COPY_DST,
        );
        const dstBuf = pinAcquire(
          "dst",
          expectedBytes,
          BU.STORAGE | BU.COPY_SRC,
        );
        const readBuf = pinAcquire(
          "readback",
          expectedBytes,
          BU.MAP_READ | BU.COPY_DST,
        );
        const palBuf =
          palettePacked !== null
            ? pinAcquire("palette", palettePacked.byteLength, BU.STORAGE | BU.COPY_DST)
            : null;

        let scopeError: string | undefined;
        let uploaded = 0;
        if (hasErrorScope) {
          device.pushErrorScope!("validation");
          device.pushErrorScope!("out-of-memory");
        }
        try {
          device.queue.writeBuffer(uniformBuf, 0, uniformWords);
          device.queue.writeBuffer(srcBuf, 0, srcRgba);
          uploaded = uniformWords.byteLength + srcRgba.byteLength;
          if (palBuf && palettePacked) {
            device.queue.writeBuffer(palBuf, 0, palettePacked);
            uploaded += palettePacked.byteLength;
          }

          const entries =
            palBuf !== null
              ? [
                  { binding: 0, resource: { buffer: uniformBuf } },
                  { binding: 1, resource: { buffer: srcBuf } },
                  { binding: 2, resource: { buffer: palBuf } },
                  { binding: 3, resource: { buffer: dstBuf } },
                ]
              : [
                  { binding: 0, resource: { buffer: uniformBuf } },
                  { binding: 1, resource: { buffer: srcBuf } },
                  { binding: 2, resource: { buffer: dstBuf } },
                ];

          const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries,
          });

          const encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
          pass.end();
          encoder.copyBufferToBuffer(dstBuf, 0, readBuf, 0, expectedBytes);
          device.queue.submit([encoder.finish()]);
        } finally {
          if (hasErrorScope) {
            const oomErr = await device.popErrorScope!();
            const valErr = await device.popErrorScope!();
            if (oomErr) {
              scopeError = `GPU out-of-memory error: ${oomErr.message ?? "unknown"}`;
            } else if (valErr) {
              scopeError = `GPU validation error: ${valErr.message ?? "unknown"}`;
            }
          }
        }
        if (scopeError) {
          throw new Error(scopeError);
        }

        assertAlive();
        await readBuf.mapAsync(constants.mapMode.READ, 0, expectedBytes);
        let copy: Uint8Array;
        try {
          const mapped = readBuf.getMappedRange(0, expectedBytes);
          if (mapped.byteLength !== expectedBytes) {
            throw new Error(
              `GPU readback size mismatch: expected ${expectedBytes}, got ${mapped.byteLength}`,
            );
          }
          copy = new Uint8Array(new Uint8Array(mapped));
        } finally {
          try {
            readBuf.unmap();
          } catch {
            // Ignore unmap error if device died mid-readback.
          }
        }

        if (timer) {
          timer.dispatchAndReadbackMs += performance.now() - tDispatch;
          timer.uploadBytes += uploaded;
          timer.readbackBytes += expectedBytes;
          timer.dispatchCount++;
        }

        return copy;
      } finally {
        for (const buf of ephemeralBuffers) {
          try {
            buf.destroy();
          } catch {
            // Ignore teardown errors on already-lost devices.
          }
        }
      }
    });
  }

  const session: GpuSession = {
    provider: runtime.provider,
    adapter: classified.summary,
    adapterKind: classified.adapterKind,
    hardwareAccelerated: classified.hardwareAccelerated,
    device,
    constants,
    isLost: () => lost || disposed,
    getLostReason: () => lostReason,
    runPaletteMap: (srcRgba, width, height, palettePacked, metric, timer) => {
      const uniforms = new Uint32Array([width, height, palettePacked.length, metric]);
      return dispatchAndReadback("paletteMap", width, height, srcRgba, uniforms, palettePacked, timer);
    },
    runPaletteCycle: (srcRgba, width, height, palettePacked, params, timer) => {
      const uniforms = new Uint32Array([
        width,
        height,
        palettePacked.length,
        params.rangeStart,
        params.rangeEnd,
        params.segLen,
        params.shiftMod,
        params.exactMatch,
      ]);
      return dispatchAndReadback("paletteCycle", width, height, srcRgba, uniforms, palettePacked, timer);
    },
    runOutline: (srcRgba, width, height, params, timer) => {
      const uniforms = new Uint32Array([
        width,
        height,
        params.radius,
        params.offset ?? 0,
        params.lum,
        params.alphaByte,
        params.threshByte,
        params.useEight,
        params.inside ?? 0,
        params.dirCode ?? 0,
        params.sel256 ?? 0,
        params.outlineOnly ?? 0,
      ]);
      return dispatchAndReadback("outline", width, height, srcRgba, uniforms, null, timer);
    },
    getPoolStats: () => ({
      entries: buffers.size,
      bytes: poolBytes,
      pipelines: pipelines.size,
    }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      destroyAllBuffers();
      pipelines.clear();
      try {
        device.destroy();
      } catch {
        // Ignore teardown errors.
      }
      retainedAdapter = null;
      retainedRuntime = null;
      void retainedAdapter;
      void retainedRuntime;
    },
  };

  return { session, initMs };
}

let sharedSession: GpuSession | null = null;
let sharedSessionPromise: Promise<{ readonly session: GpuSession; readonly initMs: number }> | null =
  null;

export async function acquireSharedGpuSession(): Promise<{
  readonly session: GpuSession;
  readonly initMs: number;
  readonly reused: boolean;
}> {
  if (sharedSession && !sharedSession.isLost()) {
    return { session: sharedSession, initMs: 0, reused: true };
  }
  if (sharedSession) {
    sharedSession.dispose();
    sharedSession = null;
  }
  if (sharedSessionPromise) {
    const res = await sharedSessionPromise;
    if (!res.session.isLost()) {
      return { session: res.session, initMs: 0, reused: true };
    }
  }
  sharedSessionPromise = createGpuSession(defaultLoadWebGpuRuntime);
  try {
    const res = await sharedSessionPromise;
    sharedSession = res.session;
    return { session: res.session, initMs: res.initMs, reused: false };
  } finally {
    sharedSessionPromise = null;
  }
}

export function disposeSharedGpuSession(): void {
  if (sharedSession) {
    sharedSession.dispose();
    sharedSession = null;
  }
  sharedSessionPromise = null;
}
