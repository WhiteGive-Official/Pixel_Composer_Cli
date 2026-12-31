import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  listCatalog,
  loadRawRecipeFile,
  runBatchManifestAsync,
  validateRecipeValue,
} from "../src/engine.ts";
import {
  acquireSharedGpuSession,
  createGpuSession,
  disposeSharedGpuSession,
  listGpuSupportedNodeTypes,
  packPaletteRgb,
  probeWebGpuCapability,
  renderFramesWithBackend,
  setWebGpuRuntimeLoaderForTests,
  validateBackendOption,
} from "../src/gpu/index.ts";
import type {
  LoadedWebGpuRuntime,
  MinimalGpuAdapter,
  MinimalGpuDevice,
} from "../src/gpu/index.ts";
import { describeNode, getNodeSpec } from "../src/nodes/index.ts";
import { paletteCycleNode, paletteMapNode } from "../src/nodes/palette.ts";
import { outlineNode } from "../src/nodes/effects.ts";
import type { PaletteRgb } from "../src/nodes/types.ts";
import { parseRecipe } from "../src/recipe.ts";

const CLI_PATH = path.resolve("src/cli.ts");

function makeGradientPaletteHex(count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = Math.floor((i * 255) / Math.max(1, count - 1));
    const g = (i * 73 + 17) & 255;
    const b = (255 - r + (i * 19)) & 255;
    out.push(
      `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase(),
    );
  }
  return out;
}

function makePaletteRgbFromHex(hexList: readonly string[]): PaletteRgb {
  return hexList.map((h) => [
    Number.parseInt(h.slice(1, 3), 16),
    Number.parseInt(h.slice(3, 5), 16),
    Number.parseInt(h.slice(5, 7), 16),
  ] as const);
}

function makeTestRgba(width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const idx = y * width + x;
      if (idx % 7 === 0) {
        // Fully transparent with non-zero RGB garbage (must clear to 0,0,0,0 on paletteMap/paletteCycle, preserve on outline miss)
        out[i] = (x * 41) & 255;
        out[i + 1] = (y * 59) & 255;
        out[i + 2] = 200;
        out[i + 3] = 0;
      } else if (idx % 5 === 0) {
        // Semi-transparent edge pixels
        out[i] = (x * 29 + 13) & 255;
        out[i + 1] = (y * 37 + 71) & 255;
        out[i + 2] = ((x + y) * 19) & 255;
        out[i + 3] = ((idx * 31) % 253) + 1;
      } else {
        out[i] = (x * 17 + y * 5) & 255;
        out[i + 1] = (x * 3 + y * 23) & 255;
        out[i + 2] = ((x * y) * 7 + 91) & 255;
        out[i + 3] = 255;
      }
    }
  }
  return out;
}

function assertBytesEqual(actual: Uint8Array, expected: Uint8Array, label: string): void {
  assert.equal(actual.byteLength, expected.byteLength, `${label}: byteLength mismatch`);
  for (let i = 0; i < actual.byteLength; i++) {
    if (actual[i] !== expected[i]) {
      const px = Math.floor(i / 4);
      const ch = i % 4;
      assert.fail(
        `${label}: first mismatch at pixel ${px} channel ${ch} (byte ${i}): got ${actual[i]}, expected ${expected[i]}`,
      );
    }
  }
}

function makeFakeDevice(opts?: {
  readonly failMapAsync?: boolean;
  readonly validationError?: string;
  readonly compileError?: string;
}): {
  readonly device: MinimalGpuDevice;
  readonly triggerLost: (msg: string) => void;
  readonly getDestroyedCount: () => number;
  readonly getCreatedBufferCount: () => number;
  readonly getLiveBufferCount: () => number;
} {
  let resolveLost: (info: { reason: string; message: string }) => void = () => {};
  const lostPromise = new Promise<{ reason: string; message: string }>((res) => {
    resolveLost = res;
  });
  let destroyedCount = 0;
  let createdBuffers = 0;
  const liveBuffers = new Set<object>();
  const destroyedBuffers = new Set<object>();
  let pendingScopeError: string | null = null;
  let scopeStack: string[] = [];

  const assertNotDestroyed = (buf: object, op: string): void => {
    if (destroyedBuffers.has(buf)) {
      throw new Error(`GPU validation error: destroyed buffer used in ${op}`);
    }
  };

  const device: MinimalGpuDevice = {
    queue: {
      writeBuffer(buf) {
        assertNotDestroyed(buf, "queue.writeBuffer");
      },
      submit() {},
    },
    lost: lostPromise,
    createBuffer({ size }) {
      createdBuffers++;
      const backing = new ArrayBuffer(size);
      const bufObj = {
        size,
        getMappedRange: () => {
          assertNotDestroyed(bufObj, "buffer.getMappedRange");
          return backing;
        },
        mapAsync: async () => {
          assertNotDestroyed(bufObj, "buffer.mapAsync");
          if (opts?.failMapAsync) {
            throw new Error("Simulated mapAsync failure");
          }
        },
        unmap() {},
        destroy() {
          if (!destroyedBuffers.has(bufObj)) {
            destroyedBuffers.add(bufObj);
            liveBuffers.delete(bufObj);
            destroyedCount++;
          }
        },
      };
      liveBuffers.add(bufObj);
      return bufObj;
    },
    createShaderModule() {
      return {
        async getCompilationInfo() {
          if (opts?.compileError) {
            return { messages: [{ type: "error", message: opts.compileError, lineNum: 3 }] };
          }
          return { messages: [] };
        },
      };
    },
    createComputePipeline() {
      return {
        getBindGroupLayout: () => ({}),
      };
    },
    createBindGroup({ entries }) {
      for (const entry of entries) {
        assertNotDestroyed(entry.resource.buffer, `createBindGroup(binding=${entry.binding})`);
      }
      return {};
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      }),
      copyBufferToBuffer(src, _so, dst) {
        assertNotDestroyed(src, "copyBufferToBuffer.src");
        assertNotDestroyed(dst, "copyBufferToBuffer.dst");
      },
      finish: () => ({}),
    }),
    pushErrorScope(filter) {
      scopeStack.push(filter);
      if (filter === "validation" && opts?.validationError) {
        pendingScopeError = opts.validationError;
      }
    },
    async popErrorScope() {
      const f = scopeStack.pop();
      if (f === "validation" && pendingScopeError) {
        const msg = pendingScopeError;
        pendingScopeError = null;
        return { message: msg };
      }
      return null;
    },
    destroy() {
      destroyedCount++;
    },
  };

  return {
    device,
    triggerLost: (message: string) => resolveLost({ reason: "destroyed", message }),
    getDestroyedCount: () => destroyedCount,
    getCreatedBufferCount: () => createdBuffers,
    getLiveBufferCount: () => liveBuffers.size,
  };
}

function makeFakeRuntime(
  adapter: MinimalGpuAdapter | null,
  provider: "webgpu" | "custom" = "custom",
): LoadedWebGpuRuntime {
  return {
    provider,
    gpu: {
      async requestAdapter() {
        return adapter;
      },
    },
    constants: {
      bufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 },
      mapMode: { READ: 1, WRITE: 2 },
    },
  };
}

test("backend option validation, catalog discovery, and describeNode GPU flags", () => {
  assert.equal(validateBackendOption(undefined), "cpu");
  assert.equal(validateBackendOption("cpu"), "cpu");
  assert.equal(validateBackendOption("auto"), "auto");
  assert.equal(validateBackendOption("webgpu"), "webgpu");
  assert.throws(() => validateBackendOption("vulkan"), /Invalid backend/);
  assert.throws(() => validateBackendOption(""), /Invalid backend/);

  assert.deepEqual([...listGpuSupportedNodeTypes()].sort(), [
    "outline",
    "paletteCycle",
    "paletteMap",
  ]);

  const cat = listCatalog();
  assert.equal(cat.backends.default, "cpu");
  assert.deepEqual(cat.backends.supported, ["cpu", "auto", "webgpu"]);
  assert.deepEqual([...cat.backends.gpuNodeTypes].sort(), [
    "outline",
    "paletteCycle",
    "paletteMap",
  ]);

  assert.equal(describeNode(getNodeSpec("paletteMap")!).gpu.supported, true);
  assert.equal(describeNode(getNodeSpec("paletteCycle")!).gpu.supported, true);
  assert.equal(describeNode(getNodeSpec("outline")!).gpu.supported, true);
  assert.equal(describeNode(getNodeSpec("glow")!).gpu.supported, false);
  assert.equal(describeNode(getNodeSpec("colorize")!).gpu.supported, false);
});

test("capability probe never marks missing, software, or unknown adapters as hardware accelerated", async () => {
  // Missing runtime
  const missing = await probeWebGpuCapability(async () => null);
  assert.equal(missing.available, false);
  assert.equal(missing.hardwareAccelerated, false);
  assert.match(missing.reason ?? "", /No WebGPU runtime available/);

  // Loader throws
  const boom = await probeWebGpuCapability(async () => {
    throw new Error("native addon failed");
  });
  assert.equal(boom.available, false);
  assert.equal(boom.hardwareAccelerated, false);
  assert.match(boom.reason ?? "", /native addon failed/);

  // Null adapter
  const noAdapter = await probeWebGpuCapability(async () => makeFakeRuntime(null));
  assert.equal(noAdapter.available, false);
  assert.equal(noAdapter.hardwareAccelerated, false);

  // Explicit fallback flag
  const fallbackFlag = await probeWebGpuCapability(async () =>
    makeFakeRuntime({
      info: { vendor: "google", device: "angle", description: "D3D12", isFallbackAdapter: true },
      requestDevice: async () => makeFakeDevice().device,
    }),
  );
  assert.equal(fallbackFlag.available, true);
  assert.equal(fallbackFlag.adapterKind, "software");
  assert.equal(fallbackFlag.hardwareAccelerated, false);

  // Known software names (even if isFallbackAdapter is false/omitted)
  for (const desc of [
    "SwiftShader Device",
    "llvmpipe (LLVM 18.0)",
    "Microsoft Basic Render Driver",
  ]) {
    const sw = await probeWebGpuCapability(async () =>
      makeFakeRuntime({
        info: { vendor: "generic", description: desc, isFallbackAdapter: false },
        requestDevice: async () => makeFakeDevice().device,
      }),
    );
    assert.equal(sw.adapterKind, "software", desc);
    assert.equal(sw.hardwareAccelerated, false, desc);
  }

  // Empty adapter info -> unknown, NOT hardwareAccelerated
  const unknown = await probeWebGpuCapability(async () =>
    makeFakeRuntime({
      info: {},
      requestDevice: async () => makeFakeDevice().device,
    }),
  );
  assert.equal(unknown.adapterKind, "unknown");
  assert.equal(unknown.hardwareAccelerated, false);
});

test("auto falls back safely and webgpu fails clearly on missing runtime, unsupported recipes, and GPU faults", async () => {
  const shock = parseRecipe({
    effect: "shockwave",
    size: 32,
    frames: 3,
    fps: 12,
    seed: 1,
    palette: ["#112233", "#445566", "#8899AA", "#FFFFFF"],
  });

  const outlineRecipe = parseRecipe({
    effect: "graph",
    width: 32,
    height: 24,
    frames: 3,
    fps: 12,
    seed: 2,
    palette: ["#000000", "#FFFFFF"],
    nodes: [
      { id: "c", type: "circle", inputs: {}, params: { radius: 0.3, cx: 0.5, cy: 0.5 } },
      { id: "o", type: "outline", inputs: { image: "c" }, params: { width: 1, mode: "four" } },
    ],
    output: "o",
  });

  const cpuExpected = await renderFramesWithBackend(outlineRecipe, new Map(), { backend: "cpu" });

  try {
    // 1. No runtime available
    setWebGpuRuntimeLoaderForTests(async () => null);
    const autoNoRt = await renderFramesWithBackend(outlineRecipe, new Map(), { backend: "auto" });
    assert.equal(autoNoRt.backendInfo.actualBackend, "cpu");
    assert.equal(autoNoRt.backendInfo.hardwareAccelerated, false);
    assert.match(autoNoRt.backendInfo.fallbackReason ?? "", /No WebGPU runtime available/);
    for (let i = 0; i < cpuExpected.frames.length; i++) {
      assertBytesEqual(autoNoRt.frames[i]!, cpuExpected.frames[i]!, `auto no-rt frame ${i}`);
    }
    await assert.rejects(
      () => renderFramesWithBackend(outlineRecipe, new Map(), { backend: "webgpu" }),
      /WebGPU backend unavailable/,
    );

    // 2. Unsupported recipe (no GPU nodes)
    const autoShock = await renderFramesWithBackend(shock, new Map(), { backend: "auto" });
    assert.equal(autoShock.backendInfo.actualBackend, "cpu");
    assert.match(autoShock.backendInfo.fallbackReason ?? "", /no WebGPU-supported nodes/);
    await assert.rejects(
      () => renderFramesWithBackend(shock, new Map(), { backend: "webgpu" }),
      /no WebGPU-supported nodes/,
    );

    // 3. GPU runtime failure mid-render (mapAsync failure)
    const badMapDev = makeFakeDevice({ failMapAsync: true });
    setWebGpuRuntimeLoaderForTests(async () =>
      makeFakeRuntime({
        info: { vendor: "nvidia", description: "Fake RTX", isFallbackAdapter: false },
        requestDevice: async () => badMapDev.device,
      }),
    );
    disposeSharedGpuSession();
    const autoFault = await renderFramesWithBackend(outlineRecipe, new Map(), { backend: "auto" });
    assert.equal(autoFault.backendInfo.actualBackend, "cpu");
    assert.match(autoFault.backendInfo.fallbackReason ?? "", /Simulated mapAsync failure/);
    for (let i = 0; i < cpuExpected.frames.length; i++) {
      assertBytesEqual(autoFault.frames[i]!, cpuExpected.frames[i]!, `auto fault frame ${i}`);
    }
    disposeSharedGpuSession();
    await assert.rejects(
      () => renderFramesWithBackend(outlineRecipe, new Map(), { backend: "webgpu" }),
      /Simulated mapAsync failure/,
    );

    // 4. Batch GPU failure leaves zero residual files on disk
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p54-batch-fail-"));
    try {
      const recPath = path.join(tmpDir, "outline.json");
      fs.writeFileSync(
        recPath,
        JSON.stringify({
          effect: "graph",
          width: 32,
          height: 24,
          frames: 3,
          fps: 12,
          seed: 2,
          palette: ["#000000", "#FFFFFF"],
          nodes: [
            { id: "c", type: "circle", inputs: {}, params: { radius: 0.3, cx: 0.5, cy: 0.5 } },
            { id: "o", type: "outline", inputs: { image: "c" }, params: { width: 1, mode: "four" } },
          ],
          output: "o",
        }),
      );
      const outGood = path.join(tmpDir, "should_not_exist");
      const rep = await runBatchManifestAsync(
        { tasks: [{ id: "t1", recipe: recPath, outDir: "should_not_exist" }] },
        tmpDir,
        { outBaseDir: tmpDir, backend: "webgpu" },
      );
      assert.equal(rep.ok, false);
      assert.equal(rep.failed, 1);
      assert.equal(fs.existsSync(outGood), false, "GPU failure must leave zero residual artifacts");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    disposeSharedGpuSession();
    setWebGpuRuntimeLoaderForTests(null);
  }
});

test("session enforces bounded buffer pool, rejects validation/compile errors, and recovers from device loss", async () => {
  // Compile error
  const compFake = makeFakeDevice({ compileError: "syntax error" });
  const comp = await createGpuSession(async () =>
    makeFakeRuntime({
      info: { vendor: "test", description: "test", isFallbackAdapter: false },
      requestDevice: async () => compFake.device,
    }),
  );
  await assert.rejects(
    () =>
      comp.session.runOutline(new Uint8Array(4 * 4 * 4), 4, 4, {
        radius: 1,
        lum: 50,
        alphaByte: 255,
        threshByte: 26,
        useEight: 0,
      }),
    /WGSL compilation failed/,
  );
  comp.session.dispose();

  // Validation error scope
  const valFake = makeFakeDevice({ validationError: "bad binding" });
  const val = await createGpuSession(async () =>
    makeFakeRuntime({
      info: { vendor: "test", description: "test", isFallbackAdapter: false },
      requestDevice: async () => valFake.device,
    }),
  );
  await assert.rejects(
    () =>
      val.session.runOutline(new Uint8Array(4 * 4 * 4), 4, 4, {
        radius: 1,
        lum: 50,
        alphaByte: 255,
        threshByte: 26,
        useEight: 0,
      }),
    /GPU validation error: bad binding/,
  );
  val.session.dispose();

  // Bounded buffer eviction: never destroy pinned in-flight buffers, destroy ephemeral buffers after dispatch.
  const poolFake = makeFakeDevice();
  const pool = await createGpuSession(
    async () =>
      makeFakeRuntime({
        info: { vendor: "test", description: "test", isFallbackAdapter: false },
        requestDevice: async () => poolFake.device,
      }),
    { maxPoolEntries: 2, maxPoolBytes: 2048 },
  );
  await pool.session.runOutline(new Uint8Array(8 * 8 * 4), 8, 8, {
    radius: 1,
    lum: 100,
    alphaByte: 255,
    threshByte: 26,
    useEight: 0,
  });
  const stats = pool.session.getPoolStats();
  assert.ok(stats.entries <= 2, `expected <= 2 pooled buffers, got ${stats.entries}`);
  assert.ok(stats.bytes <= 2048, `expected <= 2048 pooled bytes, got ${stats.bytes}`);
  // outline creates 4 buffers (uniform, src, dst, readback); at most 2 stay pooled, ephemeral 2 MUST be destroyed!
  assert.equal(poolFake.getCreatedBufferCount(), 4);
  assert.equal(poolFake.getLiveBufferCount(), stats.entries, "ephemeral buffers must be destroyed immediately after dispatch");

  // Oversized single buffer (> maxPoolBytes) also destroys ephemeral buffers cleanly
  await pool.session.runOutline(new Uint8Array(32 * 32 * 4), 32, 32, {
    radius: 1,
    lum: 100,
    alphaByte: 255,
    threshByte: 26,
    useEight: 0,
  });
  const statsAfterLarge = pool.session.getPoolStats();
  assert.ok(statsAfterLarge.entries <= 2);
  assert.ok(statsAfterLarge.bytes <= 2048);
  assert.equal(poolFake.getLiveBufferCount(), statsAfterLarge.entries, "oversized ephemeral buffers must not leak");

  pool.session.dispose();
  assert.equal(poolFake.getLiveBufferCount(), 0, "dispose must destroy all remaining pooled buffers");
  assert.equal(pool.session.isLost(), true);
  await assert.rejects(
    () =>
      pool.session.runOutline(new Uint8Array(4 * 4 * 4), 4, 4, {
        radius: 1,
        lum: 100,
        alphaByte: 255,
        threshByte: 26,
        useEight: 0,
      }),
    /disposed/,
  );

  // Oversized ephemeral buffer destroyed even when mapAsync fails
  const failPoolFake = makeFakeDevice({ failMapAsync: true });
  const failPool = await createGpuSession(
    async () =>
      makeFakeRuntime({
        info: { vendor: "test", description: "test", isFallbackAdapter: false },
        requestDevice: async () => failPoolFake.device,
      }),
    { maxPoolEntries: 1, maxPoolBytes: 512 },
  );
  await assert.rejects(
    () =>
      failPool.session.runOutline(new Uint8Array(16 * 16 * 4), 16, 16, {
        radius: 1,
        lum: 100,
        alphaByte: 255,
        threshByte: 26,
        useEight: 0,
      }),
    /Simulated mapAsync failure/,
  );
  assert.equal(
    failPoolFake.getLiveBufferCount(),
    failPool.session.getPoolStats().entries,
    "ephemeral buffers must be destroyed even when mapAsync fails",
  );
  failPool.session.dispose();
  assert.equal(failPoolFake.getLiveBufferCount(), 0);

  // Device loss recovery in shared session manager
  let calls = 0;
  const firstFake = makeFakeDevice();
  const secondFake = makeFakeDevice();
  try {
    setWebGpuRuntimeLoaderForTests(async () =>
      makeFakeRuntime({
        info: { vendor: "test", description: "test", isFallbackAdapter: false },
        requestDevice: async () => (++calls === 1 ? firstFake.device : secondFake.device),
      }),
    );
    disposeSharedGpuSession();
    const s1 = await acquireSharedGpuSession();
    assert.equal(s1.reused, false);
    const s1b = await acquireSharedGpuSession();
    assert.equal(s1b.reused, true);
    firstFake.triggerLost("driver reset");
    await new Promise((r) => setImmediate(r));
    assert.equal(s1.session.isLost(), true);
    const s2 = await acquireSharedGpuSession();
    assert.equal(s2.reused, false);
    assert.equal(s2.session.isLost(), false);
    assert.notEqual(s2.session, s1.session);
  } finally {
    disposeSharedGpuSession();
    setWebGpuRuntimeLoaderForTests(null);
  }
});

test("auto fallback delegates to cpuFallback exactly once (no double render) and preserves static cache parity", async () => {
  const outlineRecipe = parseRecipe({
    effect: "graph",
    width: 32,
    height: 24,
    frames: 4,
    fps: 12,
    seed: 9,
    palette: ["#000000", "#FFFFFF"],
    nodes: [
      { id: "c", type: "circle", inputs: {}, params: { radius: 0.3, cx: 0.5, cy: 0.5 } },
      { id: "o", type: "outline", inputs: { image: "c" }, params: { width: 1, mode: "four" } },
    ],
    output: "o",
  });
  const shock = parseRecipe({
    effect: "shockwave",
    size: 32,
    frames: 3,
    fps: 12,
    seed: 1,
    palette: ["#112233", "#445566", "#8899AA", "#FFFFFF"],
  });

  const expected = await renderFramesWithBackend(outlineRecipe, new Map(), { backend: "cpu" });
  try {
    // 1. Missing runtime -> cpuFallback invoked exactly once
    setWebGpuRuntimeLoaderForTests(async () => null);
    let calls = 0;
    const r1 = await renderFramesWithBackend(outlineRecipe, new Map(), {
      backend: "auto",
      cpuFallback: async () => {
        calls++;
        return { frames: expected.frames.map((f) => new Uint8Array(f)), workersUsed: 3 };
      },
    });
    assert.equal(calls, 1);
    assert.equal(r1.workersUsed, 3);
    assert.equal(r1.backendInfo.actualBackend, "cpu");

    // 2. Unsupported recipe -> cpuFallback invoked exactly once
    calls = 0;
    const r2 = await renderFramesWithBackend(shock, new Map(), {
      backend: "auto",
      cpuFallback: async () => {
        calls++;
        return { frames: [new Uint8Array(32 * 32 * 4)], workersUsed: 2 };
      },
    });
    assert.equal(calls, 1);
    assert.equal(r2.workersUsed, 2);
    assert.equal(r2.backendInfo.actualBackend, "cpu");

    // 3. GPU fault mid-render -> cpuFallback invoked exactly once
    const badDev = makeFakeDevice({ failMapAsync: true });
    setWebGpuRuntimeLoaderForTests(async () =>
      makeFakeRuntime({
        info: { vendor: "nvidia", description: "Fake RTX", isFallbackAdapter: false },
        requestDevice: async () => badDev.device,
      }),
    );
    disposeSharedGpuSession();
    calls = 0;
    const r3 = await renderFramesWithBackend(outlineRecipe, new Map(), {
      backend: "auto",
      cpuFallback: async () => {
        calls++;
        return { frames: expected.frames.map((f) => new Uint8Array(f)), workersUsed: 4 };
      },
    });
    assert.equal(calls, 1);
    assert.equal(r3.workersUsed, 4);
    assert.equal(r3.backendInfo.actualBackend, "cpu");

    // 4. Static cache parity on CPU fallback path (lava_cycle without cpuFallback)
    const lavaLoaded = loadRawRecipeFile("examples/lava_cycle.json", process.cwd());
    const lavaVal = validateRecipeValue(lavaLoaded.raw, "examples/lava_cycle.json", lavaLoaded.recipeDir);
    const lavaCached = await renderFramesWithBackend(lavaVal.recipe, lavaVal.assets, {
      backend: "cpu",
      disableCache: false,
    });
    const lavaUncached = await renderFramesWithBackend(lavaVal.recipe, lavaVal.assets, {
      backend: "cpu",
      disableCache: true,
    });
    for (let f = 0; f < lavaCached.frames.length; f++) {
      assertBytesEqual(lavaCached.frames[f]!, lavaUncached.frames[f]!, `lava static cache f=${f}`);
    }

    // 5. runBatchManifestAsync with workers=1 and backend="cpu" populates cpuNodes accurately
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p54-cpunodes-"));
    try {
      const rep = await runBatchManifestAsync(
        { tasks: [{ id: "lava", recipe: path.resolve("examples/lava_cycle.json"), outDir: "out_lava" }] },
        tmpDir,
        { outBaseDir: tmpDir, backend: "cpu", workers: 1 },
      );
      assert.equal(rep.ok, true);
      assert.deepEqual([...(rep.results[0]?.backendInfo?.cpuNodes ?? [])].sort(), [
        "lava_color",
        "lava_field",
        "lava_flow",
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    disposeSharedGpuSession();
    setWebGpuRuntimeLoaderForTests(null);
  }
});

// --- Real WebGPU Hardware Pixel Parity Tests ---
const initialCap = await probeWebGpuCapability();
const skipRealGpu = initialCap.available ? false : `No WebGPU adapter: ${initialCap.reason}`;

test("real WebGPU paletteMap matches CPU byte-for-byte across 2..256 colors, rgb/redmean, ties, duplicates, and non-square sizes", { skip: skipRealGpu }, async () => {
  const { session } = await acquireSharedGpuSession();
  try {
    const dims = [
      [1, 1],
      [19, 37],
      [65, 13],
    ] as const;
    const colorCounts = [2, 3, 4, 8, 16, 256] as const;

    for (const [w, h] of dims) {
      const src = makeTestRgba(w, h);
      for (const n of colorCounts) {
        const palRgb = makePaletteRgbFromHex(makeGradientPaletteHex(n));
        const packed = packPaletteRgb(palRgb);
        for (const metric of ["rgb", "redmean"] as const) {
          const cpuOut = paletteMapNode.run(
            { image: src },
            { metric },
            { size: Math.min(w, h), width: w, height: h, seed: 1, nodeId: "pm", palette: palRgb, frameIndex: 0, frameCount: 1 },
          );
          const gpuOut = await session.runPaletteMap(src, w, h, packed, metric === "redmean" ? 1 : 0);
          assertBytesEqual(gpuOut, cpuOut, `paletteMap ${w}x${h} n=${n} metric=${metric}`);
        }
      }
    }

    // Explicit equidistant ties & duplicate colors (smallest index wins)
    const tiePal: PaletteRgb = [
      [10, 0, 0],
      [30, 0, 0],
      [10, 0, 0], // duplicate of index 0
    ];
    const tieSrc = new Uint8Array([
      20, 0, 0, 255, // equidistant to idx 0 (10) and idx 1 (30) -> must pick idx 0
      20, 0, 0, 128, // semi-transparent tie
      10, 0, 0, 255, // duplicate exact match -> idx 0
      255, 123, 7, 0, // transparent -> must output 0,0,0,0
    ]);
    const tieCpu = paletteMapNode.run(
      { image: tieSrc },
      { metric: "rgb" },
      { size: 2, width: 2, height: 2, seed: 1, nodeId: "pm", palette: tiePal, frameIndex: 0, frameCount: 1 },
    );
    const tieGpu = await session.runPaletteMap(tieSrc, 2, 2, packPaletteRgb(tiePal), 0);
    assertBytesEqual(tieGpu, tieCpu, "paletteMap ties/duplicates");
  } finally {
    disposeSharedGpuSession();
  }
});

test("real WebGPU paletteCycle matches CPU byte-for-byte across direction, cycles, offset, segments, duplicates, and exactMatch", { skip: skipRealGpu }, async () => {
  const { session } = await acquireSharedGpuSession();
  try {
    const w = 19;
    const h = 23;
    const src = makeTestRgba(w, h);
    const basePal = makePaletteRgbFromHex(makeGradientPaletteHex(16));
    // Inject duplicate entry + some pixels from exact palette
    const dupPal: PaletteRgb = [
      basePal[0]!,
      basePal[1]!,
      basePal[2]!,
      basePal[1]!, // duplicate of index 1
      ...basePal.slice(4),
    ];
    for (let p = 0; p < w * h; p++) {
      if (p % 3 === 0) {
        const c = dupPal[p % dupPal.length]!;
        src[p * 4] = c[0];
        src[p * 4 + 1] = c[1];
        src[p * 4 + 2] = c[2];
        src[p * 4 + 3] = p % 9 === 0 ? 180 : 255;
      }
    }

    const cases = [
      { direction: "forward", cycles: 1, offset: 0, rangeStart: 0, rangeEnd: -1, exactMatch: true, frames: 7 },
      { direction: "reverse", cycles: 2, offset: -5, rangeStart: 1, rangeEnd: 10, exactMatch: true, frames: 7 },
      { direction: "forward", cycles: 3, offset: 17, rangeStart: 0, rangeEnd: 4, exactMatch: false, frames: 5 },
    ] as const;

    for (const c of cases) {
      const effEnd = c.rangeEnd === -1 ? dupPal.length - 1 : c.rangeEnd;
      const segLen = effEnd - c.rangeStart + 1;
      for (let f = 0; f < c.frames; f++) {
        const cpuOut = paletteCycleNode.run(
          { image: src },
          {
            direction: c.direction,
            cycles: c.cycles,
            offset: c.offset,
            rangeStart: c.rangeStart,
            rangeEnd: c.rangeEnd,
            exactMatch: c.exactMatch,
          },
          {
            size: Math.min(w, h),
            width: w,
            height: h,
            seed: 1,
            nodeId: "pc",
            palette: dupPal,
            frameIndex: f,
            frameCount: c.frames,
          },
        );
        const phase = Math.floor((f * c.cycles * segLen) / c.frames);
        const shift = c.offset + (c.direction === "reverse" ? -phase : phase);
        const shiftMod = ((shift % segLen) + segLen) % segLen;
        const gpuOut = await session.runPaletteCycle(
          src,
          w,
          h,
          packPaletteRgb(dupPal),
          {
            rangeStart: c.rangeStart,
            rangeEnd: effEnd,
            segLen,
            shiftMod,
            exactMatch: c.exactMatch ? 1 : 0,
          },
        );
        assertBytesEqual(gpuOut, cpuOut, `paletteCycle ${c.direction} exact=${c.exactMatch} f=${f}`);
      }
    }

    // 256-color paletteCycle
    const pal256 = makePaletteRgbFromHex(makeGradientPaletteHex(256));
    const src256 = makeTestRgba(17, 13);
    const cpu256 = paletteCycleNode.run(
      { image: src256 },
      { direction: "reverse", cycles: 2, offset: -3, rangeStart: 10, rangeEnd: 240, exactMatch: false },
      { size: 13, width: 17, height: 13, seed: 1, nodeId: "pc256", palette: pal256, frameIndex: 3, frameCount: 11 },
    );
    const segLen256 = 240 - 10 + 1;
    const phase256 = Math.floor((3 * 2 * segLen256) / 11);
    const shift256 = -3 - phase256;
    const gpu256 = await session.runPaletteCycle(
      src256,
      17,
      13,
      packPaletteRgb(pal256),
      {
        rangeStart: 10,
        rangeEnd: 240,
        segLen: segLen256,
        shiftMod: ((shift256 % segLen256) + segLen256) % segLen256,
        exactMatch: 0,
      },
    );
    assertBytesEqual(gpu256, cpu256, "paletteCycle 256 colors");
  } finally {
    disposeSharedGpuSession();
  }
});

test("real WebGPU outline matches CPU byte-for-byte across radii, 4/8 neighborhood, alpha=0, threshold, and non-square sizes", { skip: skipRealGpu }, async () => {
  const { session } = await acquireSharedGpuSession();
  try {
    const w = 17;
    const h = 29;
    const src = makeTestRgba(w, h);
    const pal: PaletteRgb = [[0, 0, 0], [255, 255, 255]];

    for (const width of [1, 2, 4, 6]) {
      for (const mode of ["four", "eight"] as const) {
        for (const alpha of [0, 0.5, 1]) {
          const cpuOut = outlineNode.run(
            { image: src },
            { width, brightness: 0.35, alpha, threshold: 0.4, mode },
            { size: w, width: w, height: h, seed: 1, nodeId: "ol", palette: pal, frameIndex: 0, frameCount: 1 },
          );
          const gpuOut = await session.runOutline(src, w, h, {
            radius: width,
            lum: Math.round(0.35 * 255),
            alphaByte: Math.round(alpha * 255),
            threshByte: Math.max(1, Math.round(0.4 * 255)),
            useEight: mode === "eight" ? 1 : 0,
          });
          assertBytesEqual(gpuOut, cpuOut, `outline w=${width} mode=${mode} alpha=${alpha}`);
        }
      }
    }
  } finally {
    disposeSharedGpuSession();
  }
});

test("real WebGPU small buffer pool and oversized 1025x1025 dispatch succeed with zero validation errors", { skip: skipRealGpu }, async () => {
  // 1. Small pool (maxPoolEntries=2, maxPoolBytes=2048) on 8x8 outline
  const small = await createGpuSession(undefined, {
    maxPoolEntries: 2,
    maxPoolBytes: 2048,
  });
  try {
    const src8 = makeTestRgba(8, 8);
    const pal: PaletteRgb = [[0, 0, 0], [255, 255, 255]];
    const cpu8 = outlineNode.run(
      { image: src8 },
      { width: 1, brightness: 0.25, alpha: 1, threshold: 0.2, mode: "four" },
      { size: 8, width: 8, height: 8, seed: 1, nodeId: "ol8", palette: pal, frameIndex: 0, frameCount: 1 },
    );
    const gpu8 = await small.session.runOutline(src8, 8, 8, {
      radius: 1,
      lum: Math.round(0.25 * 255),
      alphaByte: 255,
      threshByte: Math.max(1, Math.round(0.2 * 255)),
      useEight: 0,
    });
    assertBytesEqual(gpu8, cpu8, "real GPU small pool 8x8 outline");
    const smallStats = small.session.getPoolStats();
    assert.ok(smallStats.entries <= 2, `small pool entries=${smallStats.entries}`);
    assert.ok(smallStats.bytes <= 2048, `small pool bytes=${smallStats.bytes}`);
  } finally {
    small.session.dispose();
  }

  // 2. Default 16 MiB pool on 1025x1025 outline (src+dst+readback = 24 MiB > 16 MiB)
  const { session } = await acquireSharedGpuSession();
  try {
    const w = 1025;
    const h = 1025;
    const src = new Uint8Array(w * h * 4);
    // Sparse bright cross near center and corners so we verify edges & interior cleanly.
    const setPx = (x: number, y: number, r: number, g: number, b: number, a: number) => {
      const o = (y * w + x) * 4;
      src[o] = r;
      src[o + 1] = g;
      src[o + 2] = b;
      src[o + 3] = a;
    };
    setPx(0, 0, 200, 100, 50, 255);
    setPx(w - 1, h - 1, 50, 200, 150, 255);
    setPx(512, 512, 255, 255, 255, 255);

    const pal: PaletteRgb = [[0, 0, 0], [255, 255, 255]];
    const cpuBig = outlineNode.run(
      { image: src },
      { width: 1, brightness: 0.3, alpha: 1, threshold: 0.1, mode: "eight" },
      { size: w, width: w, height: h, seed: 1, nodeId: "ol_big", palette: pal, frameIndex: 0, frameCount: 1 },
    );
    const gpuBig = await session.runOutline(src, w, h, {
      radius: 1,
      lum: Math.round(0.3 * 255),
      alphaByte: 255,
      threshByte: Math.max(1, Math.round(0.1 * 255)),
      useEight: 1,
    });
    assertBytesEqual(gpuBig, cpuBig, "real GPU 1025x1025 oversized outline");
    const bigStats = session.getPoolStats();
    assert.ok(bigStats.bytes <= 16 * 1024 * 1024, `pool exceeded 16 MiB: ${bigStats.bytes}`);
  } finally {
    disposeSharedGpuSession();
  }
});

test("real WebGPU matches CPU byte-for-byte on applicable recipes, mixed graph with local palettes, and CLI/batch/engine export", { skip: skipRealGpu }, async () => {
  try {
    const recipePaths = [
      "examples/lava_cycle.json",
      "examples/sword_palette_map.json",
      "examples/comet.json",
      "examples/orb.json",
      "presets/fire.json",
      "presets/explosion.json",
      "presets/portal.json",
      "presets/smoke.json",
    ];
    for (const rp of recipePaths) {
      const loaded = loadRawRecipeFile(rp, process.cwd());
      const val = validateRecipeValue(loaded.raw, rp, loaded.recipeDir);
      const cpu = await renderFramesWithBackend(val.recipe, val.assets, { backend: "cpu" });
      const gpu = await renderFramesWithBackend(val.recipe, val.assets, { backend: "webgpu" });
      assert.equal(gpu.backendInfo.actualBackend, "webgpu", rp);
      assert.ok(gpu.backendInfo.gpuNodes.length >= 1, rp);
      assert.equal(gpu.frames.length, cpu.frames.length, rp);
      for (let f = 0; f < cpu.frames.length; f++) {
        assertBytesEqual(gpu.frames[f]!, cpu.frames[f]!, `${rp} frame ${f}`);
      }
    }

    // Mixed graph with shared branch, local palette on outline (non-native), paletteMap + paletteCycle, animated outline params
    const mixed = parseRecipe({
      effect: "graph",
      width: 47,
      height: 31,
      frames: 6,
      fps: 12,
      seed: 77,
      palette: makeGradientPaletteHex(12),
      nodes: [
        { id: "c", type: "circle", inputs: {}, params: { radius: 0.25, cx: 0.5, cy: 0.5 } },
        {
          id: "ol",
          type: "outline",
          inputs: { image: "c" },
          palette: ["#102030", "#4080C0", "#E0F8FF"],
          params: {
            width: 2,
            mode: "eight",
            brightness: {
              keyframes: [
                { frame: 0, value: 0.1 },
                { frame: 5, value: 0.9 },
              ],
            },
            alpha: {
              keyframes: [
                { frame: 0, value: 0.4 },
                { frame: 5, value: 1.0 },
              ],
            },
          },
        },
        { id: "pm", type: "paletteMap", inputs: { image: "c" }, params: { metric: "redmean" } },
        {
          id: "pc",
          type: "paletteCycle",
          inputs: { image: "pm" },
          params: { direction: "reverse", cycles: 1, offset: 2, rangeStart: 1, rangeEnd: 10, exactMatch: false },
        },
        { id: "mix", type: "blend", inputs: { base: "ol", layer: "pc" }, params: { mode: "normal", opacity: 0.8 } },
      ],
      output: "mix",
    });
    for (const disableCache of [false, true]) {
      const cpu = await renderFramesWithBackend(mixed, new Map(), { backend: "cpu", disableCache });
      const gpu = await renderFramesWithBackend(mixed, new Map(), { backend: "webgpu", disableCache });
      assert.deepEqual([...gpu.backendInfo.gpuNodes].sort(), ["ol", "pc", "pm"]);
      assert.deepEqual([...gpu.backendInfo.cpuNodes].sort(), ["c", "mix"]);
      for (let f = 0; f < cpu.frames.length; f++) {
        assertBytesEqual(gpu.frames[f]!, cpu.frames[f]!, `mixed cacheOff=${disableCache} f=${f}`);
      }
    }

    // Real CLI render + engine export + batch parity
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p54-cli-"));
    try {
      const cpuDir = path.join(tmpDir, "cpu_eng");
      const gpuDir = path.join(tmpDir, "gpu_eng");
      const c1 = spawnSync(
        process.execPath,
        [CLI_PATH, "render", "examples/lava_cycle.json", "--out", cpuDir, "--engines", "godot4,unity6", "--backend", "cpu"],
        { encoding: "utf8" },
      );
      const c2 = spawnSync(
        process.execPath,
        [CLI_PATH, "render", "examples/lava_cycle.json", "--out", gpuDir, "--engines", "godot4,unity6", "--backend", "webgpu"],
        { encoding: "utf8" },
      );
      assert.equal(c1.status, 0, c1.stderr);
      assert.equal(c2.status, 0, c2.stderr);
      const j2 = JSON.parse(c2.stdout.trim()) as { ok: boolean; backend: { actualBackend: string; hardwareAccelerated: boolean } };
      assert.equal(j2.ok, true);
      assert.equal(j2.backend.actualBackend, "webgpu");
      assert.equal(j2.backend.hardwareAccelerated, initialCap.hardwareAccelerated);
      assert.equal(
        fs.readFileSync(path.join(cpuDir, "spritesheet.png")).equals(fs.readFileSync(path.join(gpuDir, "spritesheet.png"))),
        true,
      );
      assert.equal(
        fs.readFileSync(path.join(cpuDir, "engine/atlas.png")).equals(fs.readFileSync(path.join(gpuDir, "engine/atlas.png"))),
        true,
      );
      assert.equal(
        fs.readFileSync(path.join(cpuDir, "engine/atlas.json"), "utf8"),
        fs.readFileSync(path.join(gpuDir, "engine/atlas.json"), "utf8"),
      );

      // CLI batch --backend webgpu --workers 4 (shares single session safely)
      const manifestPath = path.join(tmpDir, "manifest.json");
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          tasks: [
            { id: "lava", recipe: path.resolve("examples/lava_cycle.json"), outDir: "b_lava" },
            { id: "orb", recipe: path.resolve("examples/orb.json"), outDir: "b_orb" },
          ],
        }),
      );
      const cb = spawnSync(
        process.execPath,
        [CLI_PATH, "batch", manifestPath, "--backend", "webgpu", "--workers", "4"],
        { encoding: "utf8" },
      );
      assert.equal(cb.status, 0, cb.stderr);
      const jb = JSON.parse(cb.stdout.trim()) as {
        ok: boolean;
        workersUsed: number;
        results: Array<{ id: string; backendInfo?: { actualBackend: string } }>;
      };
      assert.equal(jb.ok, true);
      assert.equal(jb.workersUsed, 1);
      assert.equal(jb.results[0]?.backendInfo?.actualBackend, "webgpu");
      assert.equal(jb.results[1]?.backendInfo?.actualBackend, "webgpu");

      // CLI render --backend webgpu on unsupported recipe fails cleanly without creating outDir
      const badDir = path.join(tmpDir, "bad_shock");
      const bad = spawnSync(
        process.execPath,
        [CLI_PATH, "render", "examples/shockwave.json", "--out", badDir, "--backend", "webgpu"],
        { encoding: "utf8" },
      );
      assert.notEqual(bad.status, 0);
      assert.equal(bad.stdout, "");
      assert.match(bad.stderr, /no WebGPU-supported nodes/);
      assert.equal(fs.existsSync(badDir), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    disposeSharedGpuSession();
  }
});
