import { clamp01, createEmptyImage, getContextDims, luminance } from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;
const TAU = Math.PI * 2;
const BOUNDARY_MODES = ["transparent", "clamp", "wrap"] as const;
export type BoundaryMode = (typeof BOUNDARY_MODES)[number];

function sampleCoord(coord: number, limit: number, boundary: BoundaryMode): number {
  if (coord >= 0 && coord < limit) return coord;
  if (boundary === "clamp") {
    return coord < 0 ? 0 : limit - 1;
  }
  if (boundary === "wrap") {
    const mod = coord % limit;
    return mod < 0 ? mod + limit : mod === 0 ? 0 : mod;
  }
  return -1;
}

type RgbaTuple = readonly [number, number, number, number];
const TRANSPARENT_PX: RgbaTuple = [0, 0, 0, 0];

function readPixelTuple(
  src: Uint8Array,
  width: number,
  height: number,
  ix: number,
  iy: number,
  boundary: BoundaryMode,
): RgbaTuple {
  const sx = sampleCoord(ix, width, boundary);
  const sy = sampleCoord(iy, height, boundary);
  if (sx < 0 || sy < 0) return TRANSPARENT_PX;
  const o = (sy * width + sx) * 4;
  if (src[o + 3]! === 0) return TRANSPARENT_PX;
  return [src[o]!, src[o + 1]!, src[o + 2]!, src[o + 3]!];
}

// ============================================================================
// CleanEdge pixel-art rotation & slope reconstruction
// Adapted from torcado's cleanEdge shader (MIT License, Copyright (c) 2022 torcado)
// via Pixel Composer (sh_scale_cleanedge.fsh). Strictly preserves source palette colors.
// ============================================================================

function colorDistNorm(a: RgbaTuple, b: RgbaTuple): number {
  const dr = (a[0] - b[0]) / 255;
  const dg = (a[1] - b[1]) / 255;
  const db = (a[2] - b[2]) / 255;
  const da = (a[3] - b[3]) / 255;
  return Math.sqrt(dr * dr + dg * dg + db * db + da * da);
}

function similarPx(a: RgbaTuple, b: RgbaTuple, thresh: number): boolean {
  if (a[3] === 0 && b[3] === 0) return true;
  return colorDistNorm(a, b) <= thresh;
}

function similar3(a: RgbaTuple, b: RgbaTuple, c: RgbaTuple, thresh: number): boolean {
  return similarPx(a, b, thresh) && similarPx(b, c, thresh);
}

function similar4(
  a: RgbaTuple,
  b: RgbaTuple,
  c: RgbaTuple,
  d: RgbaTuple,
  thresh: number,
): boolean {
  return (
    similarPx(a, b, thresh) &&
    similarPx(b, c, thresh) &&
    similarPx(c, d, thresh)
  );
}

function higherPx(thisCol: RgbaTuple, otherCol: RgbaTuple, thresh: number): boolean {
  if (similarPx(thisCol, otherCol, thresh)) return false;
  if (thisCol[3] === otherCol[3]) {
    // Distance to white (1, 1, 1): brighter colors take overlap priority.
    const dThis =
      (255 - thisCol[0]) * (255 - thisCol[0]) +
      (255 - thisCol[1]) * (255 - thisCol[1]) +
      (255 - thisCol[2]) * (255 - thisCol[2]);
    const dOther =
      (255 - otherCol[0]) * (255 - otherCol[0]) +
      (255 - otherCol[1]) * (255 - otherCol[1]) +
      (255 - otherCol[2]) * (255 - otherCol[2]);
    return dThis < dOther;
  }
  return thisCol[3] > otherCol[3];
}

function distToLine(
  testX: number,
  testY: number,
  pt1X: number,
  pt1Y: number,
  pt2X: number,
  pt2Y: number,
  dirX: number,
  dirY: number,
): number {
  const lineX = pt2X - pt1X;
  const lineY = pt2Y - pt1Y;
  const perpX = lineY;
  const perpY = -lineX;
  const len = Math.hypot(perpX, perpY);
  if (len <= 1e-8) return 1;
  const nx = perpX / len;
  const ny = perpY / len;
  const sign = perpX * dirX + perpY * dirY > 0 ? 1 : -1;
  return sign * (nx * (pt1X - testX) + ny * (pt1Y - testY));
}

function cleanEdgeSliceDist(
  localX: number,
  localY: number,
  mainDirX: number,
  mainDirY: number,
  pointDirX: number,
  pointDirY: number,
  lineWidth: number,
  thresh: number,
  u: RgbaTuple,
  uf: RgbaTuple,
  uff: RgbaTuple,
  b: RgbaTuple,
  c: RgbaTuple,
  f: RgbaTuple,
  ff: RgbaTuple,
  db: RgbaTuple,
  d: RgbaTuple,
  df: RgbaTuple,
  dff: RgbaTuple,
  ddb: RgbaTuple,
  dd: RgbaTuple,
  ddf: RgbaTuple,
): RgbaTuple | null {
  const lw = Math.max(0.44, Math.min(1.142, lineWidth));
  const ptX = mainDirX * (localX - 0.5) + 0.5;
  const ptY = mainDirY * (localY - 0.5) + 0.5;

  const distAgainst =
    4 * colorDistNorm(f, d) +
    colorDistNorm(uf, c) +
    colorDistNorm(c, db) +
    colorDistNorm(ff, df) +
    colorDistNorm(df, dd);
  const distTowards =
    4 * colorDistNorm(c, df) +
    colorDistNorm(u, f) +
    colorDistNorm(f, dff) +
    colorDistNorm(b, d) +
    colorDistNorm(d, ddf);

  let shouldSlice =
    distAgainst < distTowards ||
    (distAgainst < distTowards + 0.001 && !higherPx(c, f, thresh));
  if (
    similar4(f, d, b, u, thresh) &&
    similar3(uf, df, db, thresh) &&
    !similarPx(c, f, thresh)
  ) {
    shouldSlice = false;
  }
  if (!shouldSlice) return null;

  let dist = 1;
  let flip = false;

  if (
    similar3(f, d, db, thresh) &&
    !similar3(f, d, b, thresh) &&
    !similarPx(uf, db, thresh)
  ) {
    // Lower shallow 2:1 slant
    if (!(similarPx(c, df, thresh) && higherPx(c, f, thresh))) {
      if (higherPx(c, f, thresh)) flip = true;
      if (similarPx(u, f, thresh) && !similarPx(c, df, thresh) && !higherPx(c, u, thresh)) {
        flip = true;
      }
    }
    if (flip) {
      dist =
        lw -
        distToLine(
          ptX,
          ptY,
          0.5 + 1.5 * pointDirX,
          0.5 - 1.0 * pointDirY,
          0.5 - 0.5 * pointDirX,
          0.5,
          -pointDirX,
          -pointDirY,
        );
    } else {
      dist = distToLine(
        ptX,
        ptY,
        0.5 + 1.5 * pointDirX,
        0.5,
        0.5 - 0.5 * pointDirX,
        0.5 + 1.0 * pointDirY,
        pointDirX,
        pointDirY,
      );
    }
    if (
      !flip &&
      similarPx(c, uf, thresh) &&
      !(
        similar3(c, uf, uff, thresh) &&
        !similar3(c, uf, ff, thresh) &&
        !similarPx(d, uff, thresh)
      )
    ) {
      const dist2 = distToLine(
        ptX,
        ptY,
        0.5 + 2.0 * pointDirX,
        0.5 - 1.0 * pointDirY,
        0.5,
        0.5 + 1.0 * pointDirY,
        pointDirX,
        pointDirY,
      );
      dist = Math.min(dist, dist2);
    }
    dist -= lw * 0.5;
    return dist <= 0 ? (colorDistNorm(c, f) <= colorDistNorm(c, d) ? f : d) : null;
  }

  if (
    similar3(uf, f, d, thresh) &&
    !similar3(u, f, d, thresh) &&
    !similarPx(uf, db, thresh)
  ) {
    // Forward steep 2:1 slant
    if (!(similarPx(c, df, thresh) && higherPx(c, d, thresh))) {
      if (higherPx(c, d, thresh)) flip = true;
      if (similarPx(b, d, thresh) && !similarPx(c, df, thresh) && !higherPx(c, d, thresh)) {
        flip = true;
      }
    }
    if (flip) {
      dist =
        lw -
        distToLine(
          ptX,
          ptY,
          0.5,
          0.5 - 0.5 * pointDirY,
          0.5 - 1.0 * pointDirX,
          0.5 + 1.5 * pointDirY,
          -pointDirX,
          -pointDirY,
        );
    } else {
      dist = distToLine(
        ptX,
        ptY,
        0.5 + 1.0 * pointDirX,
        0.5 - 0.5 * pointDirY,
        0.5,
        0.5 + 1.5 * pointDirY,
        pointDirX,
        pointDirY,
      );
    }
    if (
      !flip &&
      similarPx(c, db, thresh) &&
      !(
        similar3(c, db, ddb, thresh) &&
        !similar3(c, db, dd, thresh) &&
        !similarPx(f, ddb, thresh)
      )
    ) {
      const dist2 = distToLine(
        ptX,
        ptY,
        0.5 + 1.0 * pointDirX,
        0.5,
        0.5 - 1.0 * pointDirX,
        0.5 + 2.0 * pointDirY,
        pointDirX,
        pointDirY,
      );
      dist = Math.min(dist, dist2);
    }
    dist -= lw * 0.5;
    return dist <= 0 ? (colorDistNorm(c, f) <= colorDistNorm(c, d) ? f : d) : null;
  }

  if (similarPx(f, d, thresh)) {
    // 45-degree diagonal
    if (similarPx(c, df, thresh) && higherPx(c, f, thresh)) {
      if (!similarPx(c, dd, thresh) && !similarPx(c, ff, thresh)) {
        flip = true;
      }
    } else {
      if (higherPx(c, f, thresh)) flip = true;
      if (!similarPx(c, b, thresh) && similar4(b, f, d, u, thresh)) {
        flip = true;
      }
    }
    if (
      ((similarPx(f, db, thresh) && similar3(u, f, df, thresh)) ||
        (similarPx(uf, d, thresh) && similar3(b, d, df, thresh))) &&
      !similarPx(c, df, thresh)
    ) {
      flip = true;
    }

    if (flip) {
      dist =
        lw -
        distToLine(
          ptX,
          ptY,
          0.5 + 1.0 * pointDirX,
          0.5 - 1.0 * pointDirY,
          0.5 - 1.0 * pointDirX,
          0.5 + 1.0 * pointDirY,
          -pointDirX,
          -pointDirY,
        );
    } else {
      dist = distToLine(
        ptX,
        ptY,
        0.5 + 1.0 * pointDirX,
        0.5,
        0.5,
        0.5 + 1.0 * pointDirY,
        pointDirX,
        pointDirY,
      );
    }

    if (
      !flip &&
      similar3(c, uf, uff, thresh) &&
      !similar3(c, uf, ff, thresh) &&
      !similarPx(d, uff, thresh)
    ) {
      const dist2 = distToLine(
        ptX,
        ptY,
        0.5 + 1.5 * pointDirX,
        0.5,
        0.5 - 0.5 * pointDirX,
        0.5 + 1.0 * pointDirY,
        pointDirX,
        pointDirY,
      );
      dist = Math.max(dist, dist2);
    }
    if (
      !flip &&
      similar3(ddb, db, c, thresh) &&
      !similar3(dd, db, c, thresh) &&
      !similarPx(ddb, f, thresh)
    ) {
      const dist2 = distToLine(
        ptX,
        ptY,
        0.5 + 1.0 * pointDirX,
        0.5 - 0.5 * pointDirY,
        0.5,
        0.5 + 1.5 * pointDirY,
        pointDirX,
        pointDirY,
      );
      dist = Math.max(dist, dist2);
    }

    dist -= lw * 0.5;
    return dist <= 0 ? (colorDistNorm(c, f) <= colorDistNorm(c, d) ? f : d) : null;
  }

  if (
    similar3(ff, df, d, thresh) &&
    !similar3(ff, df, c, thresh) &&
    !similarPx(uff, d, thresh)
  ) {
    // Far corner of shallow 2:1 slant
    if (!(similarPx(f, dff, thresh) && higherPx(f, ff, thresh))) {
      if (higherPx(f, ff, thresh)) flip = true;
      if (similarPx(uf, ff, thresh) && !similarPx(f, dff, thresh) && !higherPx(f, uf, thresh)) {
        flip = true;
      }
    }
    if (flip) {
      dist =
        lw -
        distToLine(
          ptX,
          ptY,
          0.5 + 2.5 * pointDirX,
          0.5 - 1.0 * pointDirY,
          0.5 + 0.5 * pointDirX,
          0.5,
          -pointDirX,
          -pointDirY,
        );
    } else {
      dist = distToLine(
        ptX,
        ptY,
        0.5 + 2.5 * pointDirX,
        0.5,
        0.5 + 0.5 * pointDirX,
        0.5 + 1.0 * pointDirY,
        pointDirX,
        pointDirY,
      );
    }
    dist -= lw * 0.5;
    return dist <= 0 ? (colorDistNorm(f, ff) <= colorDistNorm(f, df) ? ff : df) : null;
  }

  if (
    similar3(f, df, dd, thresh) &&
    !similar3(c, df, dd, thresh) &&
    !similarPx(f, ddb, thresh)
  ) {
    // Far corner of steep 2:1 slant
    if (!(similarPx(d, ddf, thresh) && higherPx(d, dd, thresh))) {
      if (higherPx(d, dd, thresh)) flip = true;
      if (similarPx(db, dd, thresh) && !similarPx(d, ddf, thresh) && !higherPx(d, dd, thresh)) {
        flip = true;
      }
    }
    if (flip) {
      dist =
        lw -
        distToLine(
          ptX,
          ptY,
          0.5,
          0.5 + 0.5 * pointDirY,
          0.5 - 1.0 * pointDirX,
          0.5 + 2.5 * pointDirY,
          -pointDirX,
          -pointDirY,
        );
    } else {
      dist = distToLine(
        ptX,
        ptY,
        0.5 + 1.0 * pointDirX,
        0.5 + 0.5 * pointDirY,
        0.5,
        0.5 + 2.5 * pointDirY,
        pointDirX,
        pointDirY,
      );
    }
    dist -= lw * 0.5;
    return dist <= 0 ? (colorDistNorm(d, df) <= colorDistNorm(d, dd) ? df : dd) : null;
  }

  return null;
}

function sampleCleanEdge(
  src: Uint8Array,
  width: number,
  height: number,
  fx: number,
  fy: number,
  boundary: BoundaryMode,
  similarThreshold: number,
  lineWidth: number,
): RgbaTuple {
  // Texel (ix, iy) spans [ix - 0.5, ix + 0.5) with exact center at local = (0.5, 0.5).
  const shiftedX = fx + 0.5;
  const shiftedY = fy + 0.5;
  const ix = Math.floor(shiftedX);
  const iy = Math.floor(shiftedY);
  const localX = shiftedX - ix;
  const localY = shiftedY - iy;
  const pdx = localX > 0.5 ? 1 : -1;
  const pdy = localY > 0.5 ? 1 : -1;

  const getN = (ox: number, oy: number): RgbaTuple =>
    readPixelTuple(src, width, height, ix + ox * pdx, iy + oy * pdy, boundary);

  const c = getN(0, 0);
  const u = getN(0, -1);
  const d = getN(0, 1);
  const b = getN(-1, 0);
  const f = getN(1, 0);
  const ub = getN(-1, -1);
  const uf = getN(1, -1);
  const db = getN(-1, 1);
  const df = getN(1, 1);

  // Fast flat-region exit: if immediate 3x3 neighborhood is completely uniform, skip 5x5 fetches.
  if (
    similarPx(c, u, similarThreshold) &&
    similarPx(c, d, similarThreshold) &&
    similarPx(c, b, similarThreshold) &&
    similarPx(c, f, similarThreshold) &&
    similarPx(c, ub, similarThreshold) &&
    similarPx(c, uf, similarThreshold) &&
    similarPx(c, db, similarThreshold) &&
    similarPx(c, df, similarThreshold)
  ) {
    return c;
  }

  const uub = getN(-1, -2);
  const uu = getN(0, -2);
  const uuf = getN(1, -2);
  const ubb = getN(-2, -2);
  const uff = getN(2, -1);
  const bb = getN(-2, 0);
  const ff = getN(2, 0);
  const dbb = getN(-2, 1);
  const dff = getN(2, 1);
  const ddb = getN(-1, 2);
  const dd = getN(0, 2);
  const ddf = getN(1, 2);

  let col = c;
  const cCol = cleanEdgeSliceDist(
    localX,
    localY,
    1,
    1,
    pdx,
    pdy,
    lineWidth,
    similarThreshold,
    u,
    uf,
    uff,
    b,
    c,
    f,
    ff,
    db,
    d,
    df,
    dff,
    ddb,
    dd,
    ddf,
  );
  const bCol = cleanEdgeSliceDist(
    localX,
    localY,
    -1,
    1,
    pdx,
    pdy,
    lineWidth,
    similarThreshold,
    u,
    ub,
    ubb,
    f,
    c,
    b,
    bb,
    df,
    d,
    db,
    dbb,
    ddf,
    dd,
    ddb,
  );
  const uCol = cleanEdgeSliceDist(
    localX,
    localY,
    1,
    -1,
    pdx,
    pdy,
    lineWidth,
    similarThreshold,
    d,
    df,
    dff,
    b,
    c,
    f,
    ff,
    ub,
    u,
    uf,
    uff,
    uub,
    uu,
    uuf,
  );

  if (cCol !== null) col = cCol;
  if (bCol !== null) col = bCol;
  if (uCol !== null) col = uCol;
  return col;
}

/**
 * Exact Scale2x / EPX 2x pixel-art upscaler (sh_scale2x.fsh).
 * Preserves exact palette colors without introducing intermediate blends.
 */
export function upscaleScale2x(
  src: Uint8Array,
  width: number,
  height: number,
  tolerance: number,
): Uint8Array {
  const outW = width * 2;
  const outH = height * 2;
  const out = new Uint8Array(outW * outH * 4);
  const tolSq = Math.round(tolerance * 255) * Math.round(tolerance * 255) * 4;

  const eqOffset = (o1: number, o2: number): boolean => {
    const a1 = src[o1 + 3]!;
    const a2 = src[o2 + 3]!;
    if (a1 === 0 && a2 === 0) return true;
    if (tolSq === 0) {
      return (
        a1 === a2 &&
        src[o1] === src[o2] &&
        src[o1 + 1] === src[o2 + 1] &&
        src[o1 + 2] === src[o2 + 2]
      );
    }
    const dr = src[o1]! - src[o2]!;
    const dg = src[o1 + 1]! - src[o2 + 1]!;
    const db = src[o1 + 2]! - src[o2 + 2]!;
    const da = a1 - a2;
    return dr * dr + dg * dg + db * db + da * da <= tolSq;
  };

  const writePx = (dstX: number, dstY: number, srcOff: number): void => {
    const d = (dstY * outW + dstX) * 4;
    out[d] = src[srcOff]!;
    out[d + 1] = src[srcOff + 1]!;
    out[d + 2] = src[srcOff + 2]!;
    out[d + 3] = src[srcOff + 3]!;
  };

  for (let y = 0; y < height; y++) {
    const yU = y > 0 ? y - 1 : 0;
    const yD = y + 1 < height ? y + 1 : height - 1;
    for (let x = 0; x < width; x++) {
      const xL = x > 0 ? x - 1 : 0;
      const xR = x + 1 < width ? x + 1 : width - 1;

      const oE = (y * width + x) * 4;
      const oB = (yU * width + x) * 4;
      const oD = (y * width + xL) * 4;
      const oF = (y * width + xR) * 4;
      const oH = (yD * width + x) * 4;

      if (!eqOffset(oB, oH) && !eqOffset(oD, oF)) {
        writePx(x * 2, y * 2, eqOffset(oD, oB) ? oD : oE);
        writePx(x * 2 + 1, y * 2, eqOffset(oB, oF) ? oF : oE);
        writePx(x * 2, y * 2 + 1, eqOffset(oD, oH) ? oD : oE);
        writePx(x * 2 + 1, y * 2 + 1, eqOffset(oH, oF) ? oF : oE);
      } else {
        writePx(x * 2, y * 2, oE);
        writePx(x * 2 + 1, y * 2, oE);
        writePx(x * 2, y * 2 + 1, oE);
        writePx(x * 2 + 1, y * 2 + 1, oE);
      }
    }
  }

  return out;
}

export const transformNode: NodeSpec = {
  type: "transform",
  summary:
    "Apply translation, clockwise rotation, mirroring, and scaling with nearest-neighbor, palette-preserving CleanEdge slope reconstruction, or Scale2x/EPX pixel-art resampling.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "offsetX",
      type: "number",
      default: 0,
      min: -2,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Horizontal translation as fraction of canvas size (+ moves right).",
    },
    {
      name: "offsetY",
      type: "number",
      default: 0,
      min: -2,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Vertical translation as fraction of canvas size (+ moves down).",
    },
    {
      name: "angle",
      type: "number",
      default: 0,
      min: -720,
      max: 720,
      unit: "deg",
      animatable: true,
      description: "Clockwise rotation angle in degrees around anchor (+Y points down).",
    },
    {
      name: "scaleX",
      type: "number",
      default: 1,
      min: 0.05,
      max: 8,
      unit: "factor",
      animatable: true,
      description: "Horizontal scale factor (strictly positive).",
    },
    {
      name: "scaleY",
      type: "number",
      default: 1,
      min: 0.05,
      max: 8,
      unit: "factor",
      animatable: true,
      description: "Vertical scale factor (strictly positive).",
    },
    {
      name: "anchorX",
      type: "number",
      default: 0.5,
      min: -1,
      max: 2,
      unit: "norm",
      animatable: false,
      description: "Normalized pivot X coordinate (0.5 = center).",
    },
    {
      name: "anchorY",
      type: "number",
      default: 0.5,
      min: -1,
      max: 2,
      unit: "norm",
      animatable: false,
      description: "Normalized pivot Y coordinate (0.5 = center).",
    },
    {
      name: "flipX",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Mirror horizontally around anchorX before rotation.",
    },
    {
      name: "flipY",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Mirror vertically around anchorY before rotation.",
    },
    {
      name: "algorithm",
      type: "enum",
      default: "nearest",
      values: ["nearest", "cleanEdge", "scale2x"],
      unit: "none",
      animatable: false,
      description:
        "Resampling mode: nearest (raw nearest-neighbor), cleanEdge (reconstructs 45-deg & 2:1 pixel slopes with zero out-of-palette colors), or scale2x (EPX 2x corner smoothing).",
    },
    {
      name: "similarThreshold",
      type: "number",
      default: 0.02,
      min: 0,
      max: 0.5,
      unit: "factor",
      animatable: false,
      description: "Normalized RGBA distance tolerance for grouping similar neighbor colors in cleanEdge/scale2x.",
    },
    {
      name: "lineWidth",
      type: "number",
      default: 1,
      min: 0.45,
      max: 1.14,
      unit: "px",
      animatable: false,
      description: "Slope slice thickness in cleanEdge mode (1.0 preserves 1px outlines cleanly).",
    },
    {
      name: "roundPosition",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Snap translated pixel offset to integer grid to prevent subpixel crawl on moving sprites.",
    },
    {
      name: "boundary",
      type: "enum",
      default: "transparent",
      values: [...BOUNDARY_MODES],
      unit: "none",
      animatable: false,
      description:
        "Out-of-bounds sampling mode: transparent (default), clamp (repeat edge pixel), or wrap (periodic modulo; does not by itself guarantee seamless spatial tiling).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const offsetX = params.offsetX as number;
    const offsetY = params.offsetY as number;
    const angleDeg = params.angle as number;
    const scaleX = params.scaleX as number;
    const scaleY = params.scaleY as number;
    const flipX = params.flipX === true;
    const flipY = params.flipY === true;
    const algorithm = (params.algorithm as string | undefined) ?? "nearest";
    const similarThreshold = (params.similarThreshold as number | undefined) ?? 0.02;
    const lineWidth = (params.lineWidth as number | undefined) ?? 1;
    const roundPosition = params.roundPosition === true;
    const boundary = (params.boundary as BoundaryMode | undefined) ?? "transparent";

    if (
      offsetX === 0 &&
      offsetY === 0 &&
      angleDeg === 0 &&
      scaleX === 1 &&
      scaleY === 1 &&
      !flipX &&
      !flipY &&
      algorithm === "nearest"
    ) {
      return new Uint8Array(src);
    }

    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const ax = (params.anchorX as number) * (width - 1);
    const ay = (params.anchorY as number) * (height - 1);
    const tx = roundPosition ? Math.round(offsetX * width) : offsetX * width;
    const ty = roundPosition ? Math.round(offsetY * height) : offsetY * height;
    const rad = angleDeg * DEG_TO_RAD;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    const signedScaleX = flipX ? -scaleX : scaleX;
    const signedScaleY = flipY ? -scaleY : scaleY;

    if (algorithm === "cleanEdge") {
      for (let y = 0; y < height; y++) {
        const ry = y - ay - ty;
        for (let x = 0; x < width; x++) {
          const rx = x - ax - tx;
          const dx = rx * cosA + ry * sinA;
          const dy = -rx * sinA + ry * cosA;
          const fx = dx / signedScaleX + ax;
          const fy = dy / signedScaleY + ay;
          const px = sampleCleanEdge(
            src,
            width,
            height,
            fx,
            fy,
            boundary,
            similarThreshold,
            lineWidth,
          );
          if (px[3] === 0) continue;
          const o = (y * width + x) * 4;
          out[o] = px[0];
          out[o + 1] = px[1];
          out[o + 2] = px[2];
          out[o + 3] = px[3];
        }
      }
      return out;
    }

    if (algorithm === "scale2x") {
      const up = upscaleScale2x(src, width, height, similarThreshold);
      const upW = width * 2;
      const upH = height * 2;
      for (let y = 0; y < height; y++) {
        const ry = y - ay - ty;
        for (let x = 0; x < width; x++) {
          const rx = x - ax - tx;
          const dx = rx * cosA + ry * sinA;
          const dy = -rx * sinA + ry * cosA;
          const fx = dx / signedScaleX + ax;
          const fy = dy / signedScaleY + ay;
          const rawX = Math.round(fx * 2 + 0.5);
          const rawY = Math.round(fy * 2 + 0.5);
          const sx = sampleCoord(rawX, upW, boundary);
          const sy = sampleCoord(rawY, upH, boundary);
          if (sx < 0 || sy < 0) continue;
          const so = (sy * upW + sx) * 4;
          if (up[so + 3] === 0) continue;
          const o = (y * width + x) * 4;
          out[o] = up[so]!;
          out[o + 1] = up[so + 1]!;
          out[o + 2] = up[so + 2]!;
          out[o + 3] = up[so + 3]!;
        }
      }
      return out;
    }

    for (let y = 0; y < height; y++) {
      const ry = y - ay - ty;
      for (let x = 0; x < width; x++) {
        const rx = x - ax - tx;
        // Inverse of CW rotation: [cos, sin; -sin, cos]
        const dx = rx * cosA + ry * sinA;
        const dy = -rx * sinA + ry * cosA;
        const rawX = Math.round(dx / signedScaleX + ax);
        const rawY = Math.round(dy / signedScaleY + ay);
        const sx = sampleCoord(rawX, width, boundary);
        const sy = sampleCoord(rawY, height, boundary);
        if (sx < 0 || sy < 0) continue;
        const so = (sy * width + sx) * 4;
        if (src[so + 3] === 0) continue;
        const o = (y * width + x) * 4;
        out[o] = src[so]!;
        out[o + 1] = src[so + 1]!;
        out[o + 2] = src[so + 2]!;
        out[o + 3] = src[so + 3]!;
      }
    }
    return out;
  },
};

export const displaceNode: NodeSpec = {
  type: "displace",
  summary:
    "Warp an image using nearest-neighbor inverse lookup driven by a displacement map (luminance 0.5 = neutral).",
  inputs: [
    { name: "image", description: "Source RGBA8 image to warp." },
    {
      name: "map",
      description:
        "Displacement map RGBA8 image (luminance 0.5 is neutral; transparent pixels cause zero shift).",
    },
  ],
  params: [
    {
      name: "strengthX",
      type: "number",
      default: 4,
      min: -32,
      max: 32,
      unit: "px",
      animatable: true,
      description: "Maximum horizontal pixel displacement at map luminance 0 or 1.",
    },
    {
      name: "strengthY",
      type: "number",
      default: 4,
      min: -32,
      max: 32,
      unit: "px",
      animatable: true,
      description: "Maximum vertical pixel displacement at map luminance 0 or 1.",
    },
    {
      name: "boundary",
      type: "enum",
      default: "transparent",
      values: [...BOUNDARY_MODES],
      unit: "none",
      animatable: false,
      description:
        "Out-of-bounds sampling mode: transparent (default), clamp (repeat edge pixel), or wrap (periodic modulo; does not by itself guarantee seamless spatial tiling).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const map = inputs.map!;
    const strengthX = params.strengthX as number;
    const strengthY = params.strengthY as number;
    const boundary = (params.boundary as BoundaryMode | undefined) ?? "transparent";
    if (strengthX === 0 && strengthY === 0) {
      return new Uint8Array(src);
    }

    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const ma = map[o + 3]! / 255;
        let rawX = x;
        let rawY = y;
        if (ma > 0) {
          const delta = (luminance(map[o]!, map[o + 1]!, map[o + 2]!) - 0.5) * 2 * ma;
          rawX = Math.round(x - delta * strengthX);
          rawY = Math.round(y - delta * strengthY);
        }
        const sx = sampleCoord(rawX, width, boundary);
        const sy = sampleCoord(rawY, height, boundary);
        if (sx < 0 || sy < 0) continue;
        const so = (sy * width + sx) * 4;
        if (src[so + 3] === 0) continue;
        out[o] = src[so]!;
        out[o + 1] = src[so + 1]!;
        out[o + 2] = src[so + 2]!;
        out[o + 3] = src[so + 3]!;
      }
    }
    return out;
  },
};

export const polarNode: NodeSpec = {
  type: "polar",
  summary:
    "Map an image between Cartesian and Polar coordinates or apply a localized vortex twirl for shockwave rings, swirling portals, radial speedlines, and magic circles.",
  inputs: [{ name: "image", description: "Source RGBA8 image." }],
  params: [
    {
      name: "mode",
      type: "enum",
      default: "cartesianToPolar",
      values: ["cartesianToPolar", "polarToCartesian", "twirl"],
      unit: "none",
      animatable: false,
      description:
        "cartesianToPolar wraps horizontal textures into concentric rings/vortexes around (cx, cy); polarToCartesian unwraps rings into linear bands; twirl applies localized vortex twist within radius.",
    },
    {
      name: "cx",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized center X coordinate.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.5,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized center Y coordinate.",
    },
    {
      name: "radius",
      type: "number",
      default: 0.5,
      min: 0.05,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Reference radius as fraction of the shorter canvas side.",
    },
    {
      name: "angle",
      type: "number",
      default: 0,
      min: -720,
      max: 720,
      unit: "deg",
      animatable: true,
      description: "Angular phase rotation in degrees.",
    },
    {
      name: "twist",
      type: "number",
      default: 0,
      min: -12,
      max: 12,
      unit: "turns",
      animatable: true,
      description: "Spiral twist turns accumulated across radius (creates swirling vortex arms).",
    },
    {
      name: "distMode",
      type: "enum",
      default: "linear",
      values: ["linear", "sqrt"],
      unit: "none",
      animatable: false,
      description: "Radial distance curve: linear or sqrt (expands inner core detail).",
    },
    {
      name: "tileX",
      type: "number",
      default: 1,
      min: 0.25,
      max: 16,
      unit: "repeats",
      animatable: false,
      description: "Angular repeat count (in polar mode).",
    },
    {
      name: "tileY",
      type: "number",
      default: 1,
      min: 0.25,
      max: 16,
      unit: "repeats",
      animatable: false,
      description: "Radial repeat count (in polar mode).",
    },
    {
      name: "radialOffset",
      type: "number",
      default: 0,
      min: -16,
      max: 16,
      unit: "norm",
      animatable: true,
      description: "Radial scroll offset (animate from 0..1 with boundary=wrap for expanding/imploding waves).",
    },
    {
      name: "mix",
      type: "number",
      default: 1,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Coordinate interpolation factor between identity UV (0) and polar/twirled UV (1).",
    },
    {
      name: "boundary",
      type: "enum",
      default: "wrap",
      values: [...BOUNDARY_MODES],
      unit: "none",
      animatable: false,
      description: "Out-of-bounds sampling mode (wrap tiles seamlessly around the circle).",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height, shortSide } = getContextDims(ctx);
    const mix = params.mix as number;
    if (mix <= 0) {
      return new Uint8Array(src);
    }

    const mode = params.mode as string;
    const cx = (params.cx as number) * Math.max(1, width - 1);
    const cy = (params.cy as number) * Math.max(1, height - 1);
    const maxR = Math.max(1, (params.radius as number) * shortSide);
    const angleRad = (params.angle as number) * DEG_TO_RAD;
    const twistRad = (params.twist as number) * TAU;
    const distMode = params.distMode as string;
    const tileX = params.tileX as number;
    const tileY = params.tileY as number;
    const radialOffset = params.radialOffset as number;
    const boundary = (params.boundary as BoundaryMode | undefined) ?? "wrap";

    const out = createEmptyImage(width, height);
    const invW = width > 1 ? 1 / (width - 1) : 0;
    const invH = height > 1 ? 1 / (height - 1) : 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let targetX: number;
        let targetY: number;

        if (mode === "twirl") {
          const dx = x - cx;
          const dy = y - cy;
          const dist = Math.hypot(dx, dy);
          if (dist >= maxR) {
            targetX = x;
            targetY = y;
          } else {
            const fall = 1 - dist / maxR;
            const rot = angleRad + fall * fall * twistRad;
            const c = Math.cos(rot);
            const s = Math.sin(rot);
            targetX = cx + dx * c + dy * s;
            targetY = cy - dx * s + dy * c;
          }
        } else if (mode === "cartesianToPolar") {
          // Output pixel (x, y) looks up angle -> source X, radial distance -> source Y
          const dx = x - cx;
          const dy = y - cy;
          let rNorm = Math.hypot(dx, dy) / maxR;
          if (distMode === "sqrt") {
            rNorm = Math.sqrt(Math.max(0, rNorm));
          }
          if (boundary !== "wrap" && rNorm > 1) {
            if (boundary === "transparent") continue;
            rNorm = 1;
          }
          const theta = Math.atan2(dy, dx) - angleRad + twistRad * rNorm;
          let uAng = (theta / TAU + 0.5) * tileX;
          uAng = ((uAng % 1) + 1) % 1;
          const vRad = (rNorm - radialOffset) * tileY;

          targetX = uAng * (width - 1);
          targetY = vRad * (height - 1);
        } else {
          // polarToCartesian: output X = angle [0..2pi], output Y = radius [0..maxR]
          const u = x * invW;
          let v = clamp01(y * invH);
          if (distMode === "sqrt") {
            v = v * v;
          }
          const r = (v * tileY + radialOffset) * maxR;
          const theta = (u * tileX - 0.5) * TAU + angleRad - twistRad * v;
          targetX = cx + Math.cos(theta) * r;
          targetY = cy + Math.sin(theta) * r;
        }

        const fx = mix < 1 ? x + (targetX - x) * mix : targetX;
        const fy = mix < 1 ? y + (targetY - y) * mix : targetY;

        const sx = sampleCoord(Math.round(fx), width, boundary);
        const sy = sampleCoord(Math.round(fy), height, boundary);
        if (sx < 0 || sy < 0) continue;

        const so = (sy * width + sx) * 4;
        if (src[so + 3] === 0) continue;
        const o = (y * width + x) * 4;
        out[o] = src[so]!;
        out[o + 1] = src[so + 1]!;
        out[o + 2] = src[so + 2]!;
        out[o + 3] = src[so + 3]!;
      }
    }

    return out;
  },
};
