import { clamp01, createEmptyImage, getContextDims, unitToByte } from "./types.ts";
import type { NodeSpec } from "./types.ts";

export const pngNode: NodeSpec = {
  type: "png",
  summary:
    "Load a pre-decoded local transparent PNG sprite onto the canvas while preserving aspect ratio and crisp non-premultiplied RGBA8 pixels.",
  inputs: [],
  params: [
    {
      name: "path",
      type: "string",
      default: "",
      required: true,
      unit: "path",
      animatable: false,
      description:
        "Local PNG file path (relative paths resolve against the recipe file directory).",
    },
    {
      name: "fit",
      type: "enum",
      default: "contain",
      values: ["center", "contain"],
      unit: "none",
      animatable: false,
      description:
        "center keeps original 1:1 pixels centered; contain scales with nearest-neighbor preserving aspect ratio.",
    },
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -2,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Horizontal offset as fraction of canvas size (+ moves right).",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -2,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Vertical offset as fraction of canvas size (+ moves down).",
    },
    {
      name: "opacity",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Opacity multiplier applied to the image alpha channel.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const asset = ctx.assets?.get(ctx.nodeId);
    if (!asset) {
      throw new Error(
        `PNG asset for node "${ctx.nodeId}" (${String(params.path)}) was not preloaded before rendering`,
      );
    }

    const opacity = params.opacity as number;
    if (opacity <= 0) return out;

    const fit = params.fit as string;
    const tx = (params.offsetX as number) * width;
    const ty = (params.offsetY as number) * height;

    const scale =
      fit === "contain"
        ? Math.min(width / asset.width, height / asset.height)
        : 1;

    const drawW = Math.max(1, Math.round(asset.width * scale));
    const drawH = Math.max(1, Math.round(asset.height * scale));
    const startX = Math.floor((width - drawW) / 2 + tx);
    const startY = Math.floor((height - drawH) / 2 + ty);

    for (let dy = 0; dy < drawH; dy++) {
      const dstY = startY + dy;
      if (dstY < 0 || dstY >= height) continue;
      const srcY = Math.min(
        asset.height - 1,
        Math.floor((dy * asset.height) / drawH),
      );

      for (let dx = 0; dx < drawW; dx++) {
        const dstX = startX + dx;
        if (dstX < 0 || dstX >= width) continue;
        const srcX = Math.min(
          asset.width - 1,
          Math.floor((dx * asset.width) / drawW),
        );

        const so = (srcY * asset.width + srcX) * 4;
        const sa = asset.data[so + 3]!;
        if (sa === 0) continue;

        const outA = unitToByte(clamp01((sa / 255) * opacity));
        if (outA === 0) continue;

        const o = (dstY * width + dstX) * 4;
        out[o] = asset.data[so]!;
        out[o + 1] = asset.data[so + 1]!;
        out[o + 2] = asset.data[so + 2]!;
        out[o + 3] = outA;
      }
    }

    return out;
  },
};
