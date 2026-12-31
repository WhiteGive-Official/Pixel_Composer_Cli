import {
  AnimationValidationError,
  isTrackObject,
  parseAnimatableNumber,
} from "./animation.ts";
import type { NumberParam } from "./animation.ts";
import {
  GRAPH_LIMITS,
  GraphValidationError,
  NODE_ID_RE,
  validateAndSortGraph,
} from "./graph.ts";
import type { CompiledGraph } from "./graph.ts";
import { getNodeSpec, listNodeTypes } from "./nodes/index.ts";
import type { ParamSpec, StaticParamValue } from "./nodes/index.ts";

export type EffectType = "shockwave" | "graph";

export type Palette = readonly string[];

export type ResolvedNodeParam = NumberParam | StaticParamValue;

export interface ParsedGraphNode {
  readonly id: string;
  readonly type: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly params: Readonly<Record<string, ResolvedNodeParam>>;
  readonly palette?: Palette;
}

export interface ShockwaveRecipe {
  readonly effect: "shockwave";
  readonly size: number;
  readonly frames: number;
  readonly fps: number;
  readonly seed: number;
  readonly palette: Palette;
}

export interface GraphRecipe {
  readonly effect: "graph";
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
  readonly fps: number;
  readonly seed: number;
  readonly palette: Palette;
  readonly nodes: readonly ParsedGraphNode[];
  readonly output: string;
}

export type Recipe = ShockwaveRecipe | GraphRecipe;

export const RECIPE_LIMITS = {
  size: { min: 16, max: 1024 },
  frames: { min: 1, max: 256 },
  fps: { min: 1, max: 60 },
  seed: { min: 0, max: 2_147_483_647 },
  palette: { min: 2, max: 256 },
  maxTotalPixels: 8_388_608,
} as const;

const COMMON_KEYS = new Set([
  "effect",
  "size",
  "frames",
  "fps",
  "seed",
  "palette",
]);

const GRAPH_KEYS = new Set([...COMMON_KEYS, "width", "height", "nodes", "output"]);
const NODE_KEYS = new Set(["id", "type", "inputs", "params", "palette"]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const compiledGraphCache = new WeakMap<
  GraphRecipe,
  CompiledGraph<ParsedGraphNode>
>();

export class RecipeValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid recipe: ${issues.join("; ")}`);
    this.name = "RecipeValidationError";
    this.issues = [...issues];
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateIntegerField(
  obj: Record<string, unknown>,
  key: "size" | "width" | "height" | "frames" | "fps" | "seed",
  issues: string[],
): number | undefined {
  if (!Object.hasOwn(obj, key)) {
    issues.push(`missing required field "${key}"`);
    return undefined;
  }
  const raw = obj[key];
  const limits =
    key === "width" || key === "height"
      ? RECIPE_LIMITS.size
      : RECIPE_LIMITS[key];
  const { min, max } = limits;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    issues.push(`field "${key}" must be an integer between ${min} and ${max}`);
    return undefined;
  }
  if (raw < min || raw > max) {
    issues.push(`field "${key}" (${raw}) must be between ${min} and ${max}`);
    return undefined;
  }
  return raw;
}

function validatePalette(
  obj: Record<string, unknown>,
  fieldPath: string,
  issues: string[],
  options?: { readonly required?: boolean; readonly labelSuffix?: string },
): Palette | undefined {
  const suffix = options?.labelSuffix ?? "";
  if (!Object.hasOwn(obj, "palette")) {
    if (options?.required !== false) {
      issues.push(`missing required field "${fieldPath}"${suffix}`);
    }
    return undefined;
  }
  const raw = obj.palette;
  const { min, max } = RECIPE_LIMITS.palette;
  if (!Array.isArray(raw)) {
    issues.push(
      `field "${fieldPath}"${suffix} must be an array of ${min} to ${max} #RRGGBB color strings`,
    );
    return undefined;
  }
  if (raw.length < min || raw.length > max) {
    issues.push(
      `field "${fieldPath}"${suffix} must contain between ${min} and ${max} colors (got ${raw.length})`,
    );
    return undefined;
  }
  const normalized: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry !== "string" || !HEX_COLOR_RE.test(entry)) {
      issues.push(
        `field "${fieldPath}[${i}]"${suffix} must be a valid #RRGGBB hex color string (got ${JSON.stringify(entry)})`,
      );
      continue;
    }
    normalized.push(entry.toUpperCase());
  }
  if (normalized.length !== raw.length) {
    return undefined;
  }
  return Object.freeze(normalized);
}

function validateParamValue(
  paramSpec: ParamSpec,
  raw: unknown,
  frames: number,
  paramPath: string,
  issues: string[],
): ResolvedNodeParam | undefined {
  if (paramSpec.type === "number") {
    if (!paramSpec.animatable && isTrackObject(raw)) {
      issues.push(`${paramPath} is not animatable and cannot use keyframes`);
      return undefined;
    }
    try {
      return parseAnimatableNumber(raw, {
        frames,
        min: paramSpec.min,
        max: paramSpec.max,
        path: paramPath,
      });
    } catch (err) {
      if (err instanceof AnimationValidationError) {
        issues.push(...err.issues);
        return undefined;
      }
      throw err;
    }
  }

  if (isTrackObject(raw)) {
    issues.push(
      `${paramPath} is a discrete "${paramSpec.type}" parameter and cannot be animated`,
    );
    return undefined;
  }

  if (paramSpec.type === "integer") {
    if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      issues.push(
        `${paramPath} must be an integer between ${paramSpec.min} and ${paramSpec.max}`,
      );
      return undefined;
    }
    if (raw < paramSpec.min || raw > paramSpec.max) {
      issues.push(
        `${paramPath} (${raw}) must be between ${paramSpec.min} and ${paramSpec.max}`,
      );
      return undefined;
    }
    return raw;
  }

  if (paramSpec.type === "enum") {
    if (typeof raw !== "string" || !paramSpec.values.includes(raw)) {
      issues.push(
        `${paramPath} must be one of ${paramSpec.values.join(", ")} (got ${JSON.stringify(raw)})`,
      );
      return undefined;
    }
    return raw;
  }

  if (paramSpec.type === "boolean") {
    if (typeof raw !== "boolean") {
      issues.push(`${paramPath} must be a boolean (got ${JSON.stringify(raw)})`);
      return undefined;
    }
    return raw;
  }

  // string
  if (typeof raw !== "string") {
    issues.push(`${paramPath} must be a string (got ${JSON.stringify(raw)})`);
    return undefined;
  }
  if (paramSpec.required && raw.trim() === "") {
    issues.push(`${paramPath} must be a non-empty string`);
    return undefined;
  }
  return raw;
}

function defaultParamValue(paramSpec: ParamSpec): ResolvedNodeParam {
  if (paramSpec.type === "number") {
    return Object.freeze({ kind: "static", value: paramSpec.default });
  }
  return paramSpec.default;
}

function parseGraphSection(
  obj: Record<string, unknown>,
  frames: number,
  globalPaletteLength: number | undefined,
  issues: string[],
): { nodes: readonly ParsedGraphNode[]; output: string; compiled: CompiledGraph<ParsedGraphNode> } | undefined {
  let hasOutputField = true;
  if (!Object.hasOwn(obj, "output")) {
    issues.push('missing required field "output"');
    hasOutputField = false;
  } else if (typeof obj.output !== "string" || !NODE_ID_RE.test(obj.output)) {
    issues.push(
      `field "output" (${JSON.stringify(obj.output)}) must be a valid node id`,
    );
    hasOutputField = false;
  }

  if (!Object.hasOwn(obj, "nodes")) {
    issues.push('missing required field "nodes"');
    return undefined;
  }
  if (!Array.isArray(obj.nodes)) {
    issues.push('field "nodes" must be an array');
    return undefined;
  }
  if (
    obj.nodes.length < GRAPH_LIMITS.minNodes ||
    obj.nodes.length > GRAPH_LIMITS.maxNodes
  ) {
    issues.push(
      `field "nodes" count (${obj.nodes.length}) must be between ${GRAPH_LIMITS.minNodes} and ${GRAPH_LIMITS.maxNodes}`,
    );
    return undefined;
  }

  const parsedNodes: ParsedGraphNode[] = [];
  const validNodeTypes = listNodeTypes()
    .map((n) => n.type)
    .join(", ");

  for (let i = 0; i < obj.nodes.length; i++) {
    const rawNode = obj.nodes[i];
    const nodePath = `nodes[${i}]`;
    if (!isPlainObject(rawNode)) {
      issues.push(`${nodePath} must be an object`);
      continue;
    }

    for (const key of Object.keys(rawNode)) {
      if (!NODE_KEYS.has(key)) {
        issues.push(`unknown field "${nodePath}.${key}"`);
      }
    }

    let id: string | undefined;
    if (!Object.hasOwn(rawNode, "id")) {
      issues.push(`missing required field "${nodePath}.id"`);
    } else if (typeof rawNode.id !== "string" || !NODE_ID_RE.test(rawNode.id)) {
      issues.push(
        `field "${nodePath}.id" (${JSON.stringify(rawNode.id)}) must match /^[A-Za-z][A-Za-z0-9_-]{0,47}$/`,
      );
    } else {
      id = rawNode.id;
    }

    const idLabel = id ? ` (node "${id}")` : "";

    let spec = undefined;
    if (!Object.hasOwn(rawNode, "type")) {
      issues.push(`missing required field "${nodePath}.type"${idLabel}`);
    } else if (typeof rawNode.type !== "string") {
      issues.push(`field "${nodePath}.type"${idLabel} must be a string`);
    } else {
      spec = getNodeSpec(rawNode.type);
      if (!spec) {
        issues.push(
          `unknown node type "${rawNode.type}" at ${nodePath}.type${idLabel} (available: ${validNodeTypes})`,
        );
      }
    }

    const inputs: Record<string, string> = {};
    if (Object.hasOwn(rawNode, "inputs")) {
      if (!isPlainObject(rawNode.inputs)) {
        issues.push(`field "${nodePath}.inputs"${idLabel} must be an object`);
      } else {
        const expectedPorts = spec
          ? new Set(spec.inputs.map((p) => p.name))
          : undefined;
        for (const [port, target] of Object.entries(rawNode.inputs)) {
          if (expectedPorts && !expectedPorts.has(port)) {
            issues.push(
              `unknown input port "${nodePath}.inputs.${port}"${idLabel}`,
            );
            continue;
          }
          if (typeof target !== "string") {
            issues.push(
              `field "${nodePath}.inputs.${port}"${idLabel} must be a node id string`,
            );
            continue;
          }
          inputs[port] = target;
        }
        if (spec) {
          for (const portDef of spec.inputs) {
            if (!Object.hasOwn(rawNode.inputs, portDef.name)) {
              issues.push(
                `missing required input port "${nodePath}.inputs.${portDef.name}"${idLabel}`,
              );
            }
          }
        }
      }
    } else if (spec && spec.inputs.length > 0) {
      for (const portDef of spec.inputs) {
        issues.push(
          `missing required input port "${nodePath}.inputs.${portDef.name}"${idLabel}`,
        );
      }
    }

    const params: Record<string, ResolvedNodeParam> = {};
    if (Object.hasOwn(rawNode, "params")) {
      if (!isPlainObject(rawNode.params)) {
        issues.push(`field "${nodePath}.params"${idLabel} must be an object`);
      } else if (spec) {
        const paramSpecs = new Map(spec.params.map((p) => [p.name, p]));
        for (const key of Object.keys(rawNode.params)) {
          if (!paramSpecs.has(key)) {
            issues.push(
              `unknown parameter "${nodePath}.params.${key}"${idLabel}`,
            );
          }
        }
        for (const paramSpec of spec.params) {
          if (Object.hasOwn(rawNode.params, paramSpec.name)) {
            const val = validateParamValue(
              paramSpec,
              rawNode.params[paramSpec.name],
              frames,
              `${nodePath}.params.${paramSpec.name}${idLabel}`,
              issues,
            );
            if (val !== undefined) {
              params[paramSpec.name] = val;
            }
          } else if (paramSpec.type === "string" && paramSpec.required) {
            issues.push(
              `missing required parameter "${nodePath}.params.${paramSpec.name}"${idLabel}`,
            );
          } else {
            params[paramSpec.name] = defaultParamValue(paramSpec);
          }
        }
      }
    } else if (spec) {
      for (const paramSpec of spec.params) {
        if (paramSpec.type === "string" && paramSpec.required) {
          issues.push(
            `missing required parameter "${nodePath}.params.${paramSpec.name}"${idLabel}`,
          );
        } else {
          params[paramSpec.name] = defaultParamValue(paramSpec);
        }
      }
    }

    const nodePalette = validatePalette(rawNode, `${nodePath}.palette`, issues, {
      required: false,
      labelSuffix: idLabel,
    });

    const effectivePaletteLen = nodePalette?.length ?? globalPaletteLength;
    if (
      spec !== undefined &&
      spec.type === "paletteCycle" &&
      effectivePaletteLen !== undefined
    ) {
      const rs = typeof params.rangeStart === "number" ? params.rangeStart : 0;
      const re = typeof params.rangeEnd === "number" ? params.rangeEnd : -1;
      const effEnd = re === -1 ? effectivePaletteLen - 1 : re;
      if (
        rs < 0 ||
        rs >= effectivePaletteLen ||
        effEnd < 0 ||
        effEnd >= effectivePaletteLen ||
        rs > effEnd
      ) {
        issues.push(
          `invalid paletteCycle segment [${rs}, ${re}] at ${nodePath}.params${idLabel} for palette length ${effectivePaletteLen} (expected 0 <= rangeStart <= rangeEnd < ${effectivePaletteLen}, or rangeEnd = -1)`,
        );
      }
    }

    if (id !== undefined && spec !== undefined) {
      const parsedNode: ParsedGraphNode =
        nodePalette !== undefined
          ? {
              id,
              type: spec.type,
              inputs: Object.freeze(inputs),
              params: Object.freeze(params),
              palette: nodePalette,
            }
          : {
              id,
              type: spec.type,
              inputs: Object.freeze(inputs),
              params: Object.freeze(params),
            };
      parsedNodes.push(Object.freeze(parsedNode));
    }
  }

  // Only run DAG validation once individual node entries parsed cleanly enough.
  if (!hasOutputField || parsedNodes.length !== obj.nodes.length) {
    return undefined;
  }

  try {
    const compiled = validateAndSortGraph(parsedNodes, obj.output);
    return {
      nodes: Object.freeze(parsedNodes),
      output: compiled.output,
      compiled,
    };
  } catch (err) {
    if (err instanceof GraphValidationError) {
      issues.push(...err.issues);
      return undefined;
    }
    throw err;
  }
}

export function parseRecipe(value: unknown): Recipe {
  if (!isPlainObject(value)) {
    throw new RecipeValidationError(["recipe must be a JSON object"]);
  }

  const issues: string[] = [];

  let effect: EffectType | undefined;
  if (!Object.hasOwn(value, "effect")) {
    issues.push('missing required field "effect"');
  } else if (value.effect === "shockwave" || value.effect === "graph") {
    effect = value.effect;
  } else {
    issues.push(
      `field "effect" must be "shockwave" or "graph" (got ${JSON.stringify(value.effect)})`,
    );
  }

  const allowedKeys = effect === "graph" ? GRAPH_KEYS : COMMON_KEYS;
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      issues.push(`unknown field "${key}"`);
    }
  }

  let width: number | undefined;
  let height: number | undefined;
  let size: number | undefined;

  if (effect === "graph") {
    const hasSize = Object.hasOwn(value, "size");
    const hasWidth = Object.hasOwn(value, "width");
    const hasHeight = Object.hasOwn(value, "height");
    if (hasSize && (hasWidth || hasHeight)) {
      issues.push('cannot mix "size" with "width"/"height"; specify either "size" or paired "width" and "height"');
    } else if (hasWidth !== hasHeight) {
      issues.push('"width" and "height" must be provided together');
    } else if (!hasSize && !hasWidth) {
      issues.push('missing required field "size" (or paired "width" and "height")');
    } else if (hasSize) {
      size = validateIntegerField(value, "size", issues);
      width = size;
      height = size;
    } else {
      width = validateIntegerField(value, "width", issues);
      height = validateIntegerField(value, "height", issues);
      if (width !== undefined && height !== undefined) {
        size = Math.min(width, height);
      }
    }
  } else {
    size = validateIntegerField(value, "size", issues);
    width = size;
    height = size;
  }

  const frames = validateIntegerField(value, "frames", issues);
  const fps = validateIntegerField(value, "fps", issues);
  const seed = validateIntegerField(value, "seed", issues);
  const palette = validatePalette(value, "palette", issues);

  if (width !== undefined && height !== undefined && frames !== undefined) {
    const totalPixels = width * height * frames;
    if (totalPixels > RECIPE_LIMITS.maxTotalPixels) {
      issues.push(
        `total pixel count ${width}x${height}x${frames} (${totalPixels}) exceeds limit ${RECIPE_LIMITS.maxTotalPixels}`,
      );
    }
  }

  if (effect === "graph") {
    // Pass valid frames or default 1 so structural graph errors are still reported together.
    const graphResult = parseGraphSection(value, frames ?? 1, palette?.length, issues);
    if (
      issues.length > 0 ||
      size === undefined ||
      width === undefined ||
      height === undefined ||
      frames === undefined ||
      fps === undefined ||
      seed === undefined ||
      palette === undefined ||
      graphResult === undefined
    ) {
      throw new RecipeValidationError(issues);
    }

    const recipe: GraphRecipe = Object.freeze({
      effect: "graph",
      size,
      width,
      height,
      frames,
      fps,
      seed,
      palette,
      nodes: graphResult.nodes,
      output: graphResult.output,
    });
    compiledGraphCache.set(recipe, graphResult.compiled);
    return recipe;
  }

  if (
    issues.length > 0 ||
    effect !== "shockwave" ||
    size === undefined ||
    width === undefined ||
    height === undefined ||
    frames === undefined ||
    fps === undefined ||
    seed === undefined ||
    palette === undefined
  ) {
    throw new RecipeValidationError(issues);
  }

  return Object.freeze({
    effect: "shockwave",
    size,
    frames,
    fps,
    seed,
    palette,
  });
}

export function getRecipeDimensions(recipe: Recipe): {
  readonly width: number;
  readonly height: number;
} {
  if (recipe.effect === "graph") {
    return { width: recipe.width, height: recipe.height };
  }
  return { width: recipe.size, height: recipe.size };
}

export function hasCompiledGraph(recipe: GraphRecipe): boolean {
  return compiledGraphCache.has(recipe);
}

export function getCompiledGraph(
  recipe: GraphRecipe,
): CompiledGraph<ParsedGraphNode> {
  const cached = compiledGraphCache.get(recipe);
  if (cached) {
    return cached;
  }
  const compiled = validateAndSortGraph(recipe.nodes, recipe.output);
  compiledGraphCache.set(recipe, compiled);
  return compiled;
}

export function getNodePalettes(
  recipe: Recipe,
): Readonly<Record<string, Palette>> | undefined {
  if (recipe.effect !== "graph") {
    return undefined;
  }
  const map: Record<string, Palette> = {};
  let count = 0;
  for (const node of recipe.nodes) {
    if (node.palette !== undefined) {
      map[node.id] = node.palette;
      count++;
    }
  }
  return count > 0 ? Object.freeze(map) : undefined;
}

export function hexToRgb(hex: string): readonly [number, number, number] {
  if (!HEX_COLOR_RE.test(hex)) {
    throw new RangeError(`Invalid #RRGGBB color: ${hex}`);
  }
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ] as const;
}
