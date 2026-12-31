import { cellularNode } from "./cellular.ts";
import {
  blendNode,
  colorizeNode,
  glowNode,
  maskNode,
  outlineNode,
} from "./effects.ts";
import { gradientNode } from "./gradient.ts";
import { pngNode } from "./image.ts";
import { levelsNode } from "./levels.ts";
import { particlesNode } from "./particles.ts";
import { posterizeNode } from "./posterize.ts";
import { dissolveNode, fractalNoiseNode, strokeNode } from "./procedural.ts";
import { ripplesNode } from "./ripples.ts";
import { circleNode, noiseNode, ringNode } from "./shapes.ts";
import { sparkleNode } from "./sparkle.ts";
import { displaceNode, transformNode } from "./transform.ts";
import type { NodeSpec } from "./types.ts";

export type {
  DecodedAsset,
  NodeEvalContext,
  NodeSpec,
  ParamSpec,
  PaletteRgb,
  PortSpec,
  Rgb,
  StaticParamValue,
} from "./types.ts";

const ALL_NODES: readonly NodeSpec[] = Object.freeze([
  circleNode,
  ringNode,
  noiseNode,
  outlineNode,
  glowNode,
  blendNode,
  colorizeNode,
  maskNode,
  particlesNode,
  transformNode,
  displaceNode,
  fractalNoiseNode,
  dissolveNode,
  strokeNode,
  pngNode,
  posterizeNode,
  levelsNode,
  gradientNode,
  cellularNode,
  ripplesNode,
  sparkleNode,
]);

export const NODE_REGISTRY: ReadonlyMap<string, NodeSpec> = new Map(
  ALL_NODES.map((node) => [node.type, node]),
);

export function listNodeTypes(): readonly NodeSpec[] {
  return ALL_NODES;
}

export function getNodeSpec(type: string): NodeSpec | undefined {
  return NODE_REGISTRY.get(type);
}

export function describeNode(spec: NodeSpec) {
  return {
    type: spec.type,
    summary: spec.summary,
    inputs: spec.inputs.map((port) => ({
      name: port.name,
      description: port.description,
    })),
    params: spec.params.map((param) => {
      const base = {
        name: param.name,
        type: param.type,
        default: param.default,
        unit: param.unit,
        animatable: param.animatable,
        description: param.description,
      };
      if (param.type === "number" || param.type === "integer") {
        return { ...base, min: param.min, max: param.max };
      }
      if (param.type === "enum") {
        return { ...base, values: [...param.values] };
      }
      if (param.type === "string" && param.required) {
        return { ...base, required: true };
      }
      return base;
    }),
  };
}
