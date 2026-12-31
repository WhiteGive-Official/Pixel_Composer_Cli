export type RenderBackend = "cpu" | "auto" | "webgpu";

export type ActualRenderBackend = "cpu" | "webgpu";

export type GpuAdapterKind = "hardware" | "software" | "unknown";

export type GpuNodeType = "paletteMap" | "paletteCycle" | "outline";

export const GPU_SUPPORTED_NODE_TYPES: ReadonlySet<string> = new Set<GpuNodeType>([
  "paletteMap",
  "paletteCycle",
  "outline",
]);

export const VALID_RENDER_BACKENDS: readonly RenderBackend[] = Object.freeze([
  "cpu",
  "auto",
  "webgpu",
]);

export interface GpuAdapterSummary {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter: boolean;
}

export interface WebGpuCapability {
  readonly available: boolean;
  readonly hardwareAccelerated: boolean;
  readonly adapterKind: GpuAdapterKind;
  readonly provider: "navigator.gpu" | "webgpu" | "custom" | "none";
  readonly adapter?: GpuAdapterSummary;
  readonly reason?: string;
}

export interface GpuTimingBreakdown {
  readonly deviceInitMs: number;
  readonly coldCompileMs: number;
  readonly dispatchAndReadbackMs: number;
  readonly uploadBytes: number;
  readonly readbackBytes: number;
  readonly dispatchCount: number;
  readonly pipelineCacheHits: number;
  readonly pipelineCacheMisses: number;
  readonly bufferPoolHits: number;
  readonly bufferPoolMisses: number;
}

export interface RenderBackendInfo {
  readonly requestedBackend: RenderBackend;
  readonly actualBackend: ActualRenderBackend;
  readonly hardwareAccelerated: boolean;
  readonly adapterKind: GpuAdapterKind | "none";
  readonly provider: "navigator.gpu" | "webgpu" | "custom" | "none";
  readonly adapter?: GpuAdapterSummary;
  readonly gpuNodes: readonly string[];
  readonly cpuNodes: readonly string[];
  readonly fallbackReason?: string;
  readonly timing?: GpuTimingBreakdown;
}

// Minimal structural WebGPU interfaces so typechecking succeeds without @webgpu/types
// when optional dependencies are omitted.
export interface MinimalGpuBuffer {
  readonly size: number;
  readonly mapState?: string;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  unmap(): void;
  destroy(): void;
}

export interface MinimalGpuBindGroup {
  readonly label?: string;
}

export interface MinimalGpuCompilationMessage {
  readonly type: "error" | "warning" | "info" | string;
  readonly message: string;
  readonly lineNum?: number;
  readonly linePos?: number;
}

export interface MinimalGpuCompilationInfo {
  readonly messages: readonly MinimalGpuCompilationMessage[];
}

export interface MinimalGpuShaderModule {
  getCompilationInfo?(): Promise<MinimalGpuCompilationInfo>;
}

export interface MinimalGpuComputePipeline {
  getBindGroupLayout(index: number): unknown;
}

export interface MinimalGpuComputePassEncoder {
  setPipeline(pipeline: MinimalGpuComputePipeline): void;
  setBindGroup(index: number, bindGroup: MinimalGpuBindGroup): void;
  dispatchWorkgroups(workgroupCountX: number, workgroupCountY?: number, workgroupCountZ?: number): void;
  end(): void;
}

export interface MinimalGpuCommandEncoder {
  beginComputePass(): MinimalGpuComputePassEncoder;
  copyBufferToBuffer(
    source: MinimalGpuBuffer,
    sourceOffset: number,
    destination: MinimalGpuBuffer,
    destinationOffset: number,
    size: number,
  ): void;
  finish(): unknown;
}

export interface MinimalGpuQueue {
  writeBuffer(
    buffer: MinimalGpuBuffer,
    bufferOffset: number,
    data: ArrayBufferView | ArrayBuffer,
    dataOffset?: number,
    size?: number,
  ): void;
  submit(commandBuffers: readonly unknown[]): void;
  onSubmittedWorkDone?(): Promise<void>;
}

export interface MinimalGpuDeviceLostInfo {
  readonly reason?: string;
  readonly message?: string;
}

export interface MinimalGpuError {
  readonly message?: string;
}

export interface MinimalGpuDevice {
  readonly queue: MinimalGpuQueue;
  readonly lost: Promise<MinimalGpuDeviceLostInfo>;
  readonly limits?: {
    readonly maxStorageBufferBindingSize?: number;
    readonly maxBufferSize?: number;
    readonly maxComputeWorkgroupsPerDimension?: number;
    readonly maxComputeInvocationsPerWorkgroup?: number;
  };
  createBuffer(descriptor: {
    readonly size: number;
    readonly usage: number;
    readonly mappedAtCreation?: boolean;
  }): MinimalGpuBuffer;
  createShaderModule(descriptor: { readonly code: string }): MinimalGpuShaderModule;
  createComputePipeline(descriptor: {
    readonly layout: "auto";
    readonly compute: { readonly module: MinimalGpuShaderModule; readonly entryPoint: string };
  }): MinimalGpuComputePipeline;
  createBindGroup(descriptor: {
    readonly layout: unknown;
    readonly entries: readonly {
      readonly binding: number;
      readonly resource: { readonly buffer: MinimalGpuBuffer };
    }[];
  }): MinimalGpuBindGroup;
  createCommandEncoder(): MinimalGpuCommandEncoder;
  pushErrorScope?(filter: "validation" | "out-of-memory" | "internal"): void;
  popErrorScope?(): Promise<MinimalGpuError | null>;
  destroy(): void;
}

export interface MinimalGpuAdapterInfo {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
  readonly isFallbackAdapter?: boolean;
}

export interface MinimalGpuAdapter {
  readonly info?: MinimalGpuAdapterInfo;
  readonly isFallbackAdapter?: boolean;
  requestDevice(): Promise<MinimalGpuDevice | null>;
}

export interface MinimalGpu {
  requestAdapter(options?: {
    readonly powerPreference?: "low-power" | "high-performance";
    readonly forceFallbackAdapter?: boolean;
  }): Promise<MinimalGpuAdapter | null>;
}

export interface WebGpuConstants {
  readonly bufferUsage: {
    readonly MAP_READ: number;
    readonly MAP_WRITE: number;
    readonly COPY_SRC: number;
    readonly COPY_DST: number;
    readonly UNIFORM: number;
    readonly STORAGE: number;
  };
  readonly mapMode: {
    readonly READ: number;
    readonly WRITE: number;
  };
}

export const DEFAULT_WEBGPU_CONSTANTS: WebGpuConstants = Object.freeze({
  bufferUsage: Object.freeze({
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
  }),
  mapMode: Object.freeze({
    READ: 0x0001,
    WRITE: 0x0002,
  }),
});

export interface LoadedWebGpuRuntime {
  readonly provider: "navigator.gpu" | "webgpu" | "custom";
  readonly gpu: MinimalGpu;
  readonly constants: WebGpuConstants;
}

export type WebGpuRuntimeLoader = () => Promise<LoadedWebGpuRuntime | null>;
