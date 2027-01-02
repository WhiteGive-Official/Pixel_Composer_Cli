import { GPU_SUPPORTED_NODE_TYPES } from "../gpu/types.ts";
import { celestialNode } from "./celestial.ts";
import { cellularNode } from "./cellular.ts";
import { ditherNode } from "./dither.ts";
import {
  applyPaletteMapping,
  blendNode,
  blobifyNode,
  colorizeNode,
  glowNode,
  maskNode,
  outlineNode,
} from "./effects.ts";
export type { PaletteMapMode, PaletteMapOptions } from "./effects.ts";
export { applyPaletteMapping };
import { extrude2dNode } from "./extrude.ts";
import { treelineNode } from "./foliage.ts";
import { gradientNode } from "./gradient.ts";
import { pngNode } from "./image.ts";
import { landmarkNode } from "./landmark.ts";
import { cumulusNode, ridgeNode, skyNode } from "./landscape.ts";
import { levelsNode } from "./levels.ts";
import { godRaysNode, normalLightNode, rimLightNode } from "./lighting.ts";
import { smearNode } from "./motion.ts";
import { paletteCycleNode, paletteMapNode } from "./palette.ts";
import { particlesNode } from "./particles.ts";
import { pixelCleanNode } from "./pixel-clean.ts";
import {
  bloomNode,
  chromaticAberrationNode,
  colorAdjustNode,
  reflectNode,
  vignetteNode,
} from "./postfx.ts";
import { posterizeNode } from "./posterize.ts";
import { causticsNode, dissolveNode, fractalNoiseNode, strokeNode } from "./procedural.ts";
import { ripplesNode } from "./ripples.ts";
import { circleNode, noiseNode, ringNode } from "./shapes.ts";
import { sparkleNode } from "./sparkle.ts";
import { displaceNode, polarNode, transformNode } from "./transform.ts";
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
  paletteMapNode,
  paletteCycleNode,
  ditherNode,
  skyNode,
  cumulusNode,
  ridgeNode,
  treelineNode,
  celestialNode,
  godRaysNode,
  rimLightNode,
  reflectNode,
  bloomNode,
  chromaticAberrationNode,
  vignetteNode,
  colorAdjustNode,
  polarNode,
  pixelCleanNode,
  smearNode,
  extrude2dNode,
  normalLightNode,
  causticsNode,
  blobifyNode,
  landmarkNode,
]);

export const PALETTE_NATIVE_NODE_TYPES: ReadonlySet<string> = new Set([
  "colorize",
  "paletteMap",
  "paletteCycle",
  "dither",
  "sky",
  "celestial",
  "landmark",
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
  let paletteBehavior: string;
  if (spec.type === "colorize") {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) overrides the inherited recipe palette using this node's mode, gamma, and alphaThreshold.";
  } else if (spec.type === "paletteMap") {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) overrides the inherited recipe palette for nearest-RGB color distance matching (no default luminance mapping).";
  } else if (spec.type === "paletteCycle") {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) overrides the inherited recipe palette for cyclic index rotation (no default luminance mapping).";
  } else if (spec.type === "dither") {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) overrides the inherited recipe palette for screentone/ordered dithering in luminance or palette colorMode (no extra post-stepped remap).";
  } else if (spec.type === "sky") {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) overrides the inherited recipe palette for zenith-to-horizon sky gradient interpolation (smooth, dither, or stepped; no extra post-stepped remap).";
  } else if (spec.type === "celestial") {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) overrides the inherited recipe palette for rendering the sun/moon disc and stepped concentric halo rings (no extra post-stepped remap).";
  } else if (spec.type === "landmark") {
    paletteBehavior =
      "In colorMode='natural' (default), renders multi-material painterly RGB shifted by warmth; in colorMode='palette', maps shaded luminance onto the optional node-level or inherited recipe palette (no extra post-stepped remap).";
  } else {
    paletteBehavior =
      "Optional node-level palette (2-256 #RRGGBB colors, sibling to params) applies one default stepped luminance mapping (gamma=1) to this node's output while preserving alpha; omitted keeps original output unchanged.";
  }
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
    palette: {
      optional: true,
      minColors: 2,
      maxColors: 256,
      format: "#RRGGBB",
      allowDuplicates: true,
      behavior: paletteBehavior,
    },
    gpu: {
      supported: GPU_SUPPORTED_NODE_TYPES.has(spec.type),
      backend: "webgpu",
    },
  };
}
