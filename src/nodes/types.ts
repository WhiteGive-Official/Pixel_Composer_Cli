export type Rgb = readonly [number, number, number];

export type PaletteRgb = readonly [Rgb, Rgb, Rgb, Rgb];

export interface DecodedAsset {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface NodeEvalContext {
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
  readonly seed: number;
  readonly nodeId: string;
  readonly palette: PaletteRgb;
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly assets?: ReadonlyMap<string, DecodedAsset>;
}

export interface PortSpec {
  readonly name: string;
  readonly description: string;
}

export interface NumberParamSpec {
  readonly name: string;
  readonly type: "number";
  readonly default: number;
  readonly min: number;
  readonly max: number;
  readonly unit: string;
  readonly animatable: boolean;
  readonly description: string;
}

export interface IntegerParamSpec {
  readonly name: string;
  readonly type: "integer";
  readonly default: number;
  readonly min: number;
  readonly max: number;
  readonly unit: string;
  readonly animatable: false;
  readonly description: string;
}

export interface EnumParamSpec {
  readonly name: string;
  readonly type: "enum";
  readonly default: string;
  readonly values: readonly string[];
  readonly unit: "none";
  readonly animatable: false;
  readonly description: string;
}

export interface BooleanParamSpec {
  readonly name: string;
  readonly type: "boolean";
  readonly default: boolean;
  readonly unit: "none";
  readonly animatable: false;
  readonly description: string;
}

export interface StringParamSpec {
  readonly name: string;
  readonly type: "string";
  readonly default: string;
  readonly required?: boolean;
  readonly unit: "path" | "text" | "none";
  readonly animatable: false;
  readonly description: string;
}

export type ParamSpec =
  | NumberParamSpec
  | IntegerParamSpec
  | EnumParamSpec
  | BooleanParamSpec
  | StringParamSpec;

export type StaticParamValue = number | string | boolean;

export interface NodeSpec {
  readonly type: string;
  readonly summary: string;
  readonly inputs: readonly PortSpec[];
  readonly params: readonly ParamSpec[];
  readonly run: (
    inputs: Readonly<Record<string, Uint8Array>>,
    params: Readonly<Record<string, StaticParamValue>>,
    ctx: NodeEvalContext,
  ) => Uint8Array;
}

export const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
] as const;

export function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function byteToUnit(value: number): number {
  return value / 255;
}

export function unitToByte(value: number): number {
  const c = clamp01(value);
  return Math.round(c * 255);
}

export function luminance(r: number, g: number, b: number): number {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

export function bayerThreshold(x: number, y: number): number {
  return (BAYER_4X4[((y & 3) << 2) | (x & 3)]! + 0.5) / 16;
}

export function hashString(text: string): number {
  let h = 2_166_136_261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16_777_619) >>> 0;
  }
  return h >>> 0;
}

export function getContextDims(ctx: NodeEvalContext): {
  readonly width: number;
  readonly height: number;
  readonly shortSide: number;
} {
  const width = ctx.width ?? ctx.size;
  const height = ctx.height ?? ctx.size;
  return {
    width,
    height,
    shortSide: Math.min(width, height),
  };
}

export function createEmptyImage(width: number, height: number = width): Uint8Array {
  return new Uint8Array(width * height * 4);
}
