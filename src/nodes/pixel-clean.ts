import { createEmptyImage, getContextDims } from "./types.ts";
import type { NodeSpec } from "./types.ts";

function premulDist(
  buf: Uint8Array,
  o1: number,
  o2: number,
): number {
  const a1 = buf[o1 + 3]! / 255;
  const a2 = buf[o2 + 3]! / 255;
  if (a1 === 0 && a2 === 0) return 0;
  const dr = (buf[o1]! * a1 - buf[o2]! * a2) / 255;
  const dg = (buf[o1 + 1]! * a1 - buf[o2 + 1]! * a2) / 255;
  const db = (buf[o1 + 2]! * a1 - buf[o2 + 2]! * a2) / 255;
  const da = a1 - a2;
  return Math.sqrt((dr * dr + dg * dg + db * db + da * da) * 0.25);
}

function selectClosest3(
  buf: Uint8Array,
  centerOff: number,
  o0: number,
  o1: number,
  o2: number,
): number {
  const d0 = premulDist(buf, centerOff, o0);
  const d1 = premulDist(buf, centerOff, o1);
  const d2 = premulDist(buf, centerOff, o2);
  if (d0 <= d1 && d0 <= d2) return o0;
  if (d1 <= d2) return o1;
  return o2;
}

function selectClosest4(
  buf: Uint8Array,
  centerOff: number,
  o0: number,
  o1: number,
  o2: number,
  o3: number,
): number {
  const d0 = premulDist(buf, centerOff, o0);
  const d1 = premulDist(buf, centerOff, o1);
  const d2 = premulDist(buf, centerOff, o2);
  const d3 = premulDist(buf, centerOff, o3);
  const m = Math.min(d0, d1, d2, d3);
  if (m === d0) return o0;
  if (m === d1) return o1;
  if (m === d2) return o2;
  return o3;
}

function copyPixel(dst: Uint8Array, dstOff: number, src: Uint8Array, srcOff: number): void {
  dst[dstOff] = src[srcOff]!;
  dst[dstOff + 1] = src[srcOff + 1]!;
  dst[dstOff + 2] = src[srcOff + 2]!;
  dst[dstOff + 3] = src[srcOff + 3]!;
}

function runDeCornerPass(
  src: Uint8Array,
  width: number,
  height: number,
  strictDiagonal: boolean,
  tolerance: number,
): Uint8Array {
  const out = new Uint8Array(src);
  const offAt = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return (cy * width + cx) * 4;
  };

  const sim = (o1: number, o2: number): boolean => premulDist(src, o1, o2) <= tolerance;
  const notSim = (o1: number, o2: number): boolean => premulDist(src, o1, o2) > tolerance;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a4 = (y * width + x) * 4;
      if (src[a4 + 3] === 0) continue;

      // 0 1 2
      // 3 4 5
      // 6 7 8
      const a0 = offAt(x - 1, y - 1);
      const a1 = offAt(x, y - 1);
      const a2 = offAt(x + 1, y - 1);
      const a3 = offAt(x - 1, y);
      const a5 = offAt(x + 1, y);
      const a6 = offAt(x - 1, y + 1);
      const a7 = offAt(x, y + 1);
      const a8 = offAt(x + 1, y + 1);

      if (!strictDiagonal) {
        // Double L-corner mode (sh_de_corner.fsh strict == 0, inner == 0, side == 1)
        if (
          sim(a4, a1) &&
          sim(a4, a3) &&
          notSim(a4, a0) &&
          notSim(a4, a2) &&
          notSim(a4, a5) &&
          notSim(a4, a6) &&
          notSim(a4, a7) &&
          notSim(a4, a8)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a5, a7, a8));
          continue;
        }
        if (
          sim(a4, a1) &&
          sim(a4, a5) &&
          notSim(a4, a2) &&
          notSim(a4, a0) &&
          notSim(a4, a3) &&
          notSim(a4, a6) &&
          notSim(a4, a7) &&
          notSim(a4, a8)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a3, a6, a7));
          continue;
        }
        if (
          sim(a4, a3) &&
          sim(a4, a7) &&
          notSim(a4, a6) &&
          notSim(a4, a0) &&
          notSim(a4, a1) &&
          notSim(a4, a2) &&
          notSim(a4, a5) &&
          notSim(a4, a8)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a1, a2, a5));
          continue;
        }
        if (
          sim(a4, a5) &&
          sim(a4, a7) &&
          notSim(a4, a8) &&
          notSim(a4, a0) &&
          notSim(a4, a1) &&
          notSim(a4, a2) &&
          notSim(a4, a3) &&
          notSim(a4, a6)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a0, a1, a3));
          continue;
        }
      } else {
        // Strict diagonal 1px staircase L-corner mode (sh_de_corner.fsh strict == 1)
        if (
          sim(a5, a7) &&
          sim(a4, a1) &&
          sim(a4, a3) &&
          notSim(a4, a0) &&
          notSim(a4, a2) &&
          notSim(a4, a5) &&
          notSim(a4, a6) &&
          notSim(a4, a7)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a5, a7, a8));
          continue;
        }
        if (
          sim(a3, a7) &&
          sim(a4, a1) &&
          sim(a4, a5) &&
          notSim(a4, a2) &&
          notSim(a4, a0) &&
          notSim(a4, a3) &&
          notSim(a4, a7) &&
          notSim(a4, a8)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a3, a6, a7));
          continue;
        }
        if (
          sim(a5, a1) &&
          sim(a4, a3) &&
          sim(a4, a7) &&
          notSim(a4, a6) &&
          notSim(a4, a0) &&
          notSim(a4, a1) &&
          notSim(a4, a5) &&
          notSim(a4, a8)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a1, a2, a5));
          continue;
        }
        if (
          sim(a3, a1) &&
          sim(a4, a5) &&
          sim(a4, a7) &&
          notSim(a4, a8) &&
          notSim(a4, a2) &&
          notSim(a4, a1) &&
          notSim(a4, a3) &&
          notSim(a4, a6)
        ) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a0, a1, a3));
          continue;
        }
      }
    }
  }
  return out;
}

function runDeStrayPass(
  src: Uint8Array,
  width: number,
  height: number,
  mode: string,
  fillPinhole: boolean,
  tolerance: number,
): Uint8Array {
  const out = new Uint8Array(src);
  const offAt = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return (cy * width + cx) * 4;
  };
  const sim = (o1: number, o2: number): boolean => premulDist(src, o1, o2) <= tolerance;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a4 = (y * width + x) * 4;
      const a0 = offAt(x - 1, y - 1);
      const a1 = offAt(x, y - 1);
      const a2 = offAt(x + 1, y - 1);
      const a3 = offAt(x - 1, y);
      const a5 = offAt(x + 1, y);
      const a6 = offAt(x - 1, y + 1);
      const a7 = offAt(x, y + 1);
      const a8 = offAt(x + 1, y + 1);

      if (src[a4 + 3] === 0) {
        if (
          fillPinhole &&
          src[a1 + 3]! > 0 &&
          src[a3 + 3]! > 0 &&
          src[a5 + 3]! > 0 &&
          src[a7 + 3]! > 0
        ) {
          copyPixel(out, a4, src, selectClosest4(src, a1, a1, a3, a5, a7));
        }
        continue;
      }

      if (mode === "low") {
        if (!sim(a4, a1) && sim(a1, a3) && sim(a1, a5)) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a1, a3, a5));
        } else if (!sim(a4, a3) && sim(a3, a1) && sim(a3, a7)) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a3, a1, a7));
        } else if (!sim(a4, a5) && sim(a5, a1) && sim(a5, a7)) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a5, a1, a7));
        } else if (!sim(a4, a7) && sim(a7, a3) && sim(a7, a5)) {
          copyPixel(out, a4, src, selectClosest3(src, a4, a7, a3, a5));
        }
      } else if (mode === "high") {
        if (!sim(a4, a1) && sim(a1, a3) && sim(a1, a5) && sim(a1, a7)) {
          copyPixel(out, a4, src, selectClosest4(src, a4, a1, a3, a5, a7));
        }
      } else if (mode === "strayOnly") {
        if (
          !sim(a4, a1) &&
          sim(a1, a3) &&
          sim(a1, a5) &&
          sim(a1, a7) &&
          sim(a1, a0) &&
          sim(a1, a2) &&
          sim(a1, a6) &&
          sim(a1, a8)
        ) {
          copyPixel(out, a4, src, selectClosest4(src, a4, a1, a3, a5, a7));
        }
      }
    }
  }
  return out;
}

export const pixelCleanNode: NodeSpec = {
  type: "pixelClean",
  summary:
    "Clean pixel-art jaggies and stray 1px noise by removing 2x2 L-corners on diagonal lines and replacing isolated orphan pixels using strictly existing neighbor colors.",
  inputs: [{ name: "image", description: "Source RGBA8 pixel-art image." }],
  params: [
    {
      name: "deCorner",
      type: "enum",
      default: "double",
      values: ["off", "double", "diagonal"],
      unit: "none",
      animatable: false,
      description:
        "L-corner jaggy cleanup: off, double (thins thickened 2px L-elbows on 1px strokes), or diagonal (strict diagonal step corners).",
    },
    {
      name: "deStray",
      type: "enum",
      default: "strayOnly",
      values: ["off", "low", "high", "strayOnly"],
      unit: "none",
      animatable: false,
      description:
        "Orphan pixel removal strictness: off, low (3-cardinal consensus), high (4-cardinal consensus), or strayOnly (all 8 neighbors match).",
    },
    {
      name: "fillPinhole",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Fill isolated 1px transparent pinholes surrounded on all 4 cardinal sides by opaque pixels.",
    },
    {
      name: "tolerance",
      type: "number",
      default: 0.04,
      min: 0,
      max: 0.5,
      unit: "factor",
      animatable: false,
      description: "Normalized RGBA distance threshold below which two neighbor pixels are treated as the same color.",
    },
    {
      name: "iterations",
      type: "integer",
      default: 1,
      min: 1,
      max: 4,
      unit: "passes",
      animatable: false,
      description: "Number of sequential cleanup passes.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    if (width < 3 || height < 3) {
      return new Uint8Array(src);
    }

    const deCorner = params.deCorner as string;
    const deStray = params.deStray as string;
    const fillPinhole = params.fillPinhole === true;
    const tolerance = params.tolerance as number;
    const iterations = params.iterations as number;

    if (deCorner === "off" && deStray === "off" && !fillPinhole) {
      return createEmptyImage(width, height).map((_, i) => src[i]!);
    }

    let cur: Uint8Array = new Uint8Array(src);
    for (let it = 0; it < iterations; it++) {
      if (deCorner !== "off") {
        cur = runDeCornerPass(
          cur,
          width,
          height,
          deCorner === "diagonal",
          tolerance,
        );
      }
      if (deStray !== "off" || fillPinhole) {
        cur = runDeStrayPass(cur, width, height, deStray, fillPinhole, tolerance);
      }
    }
    return cur;
  },
};
