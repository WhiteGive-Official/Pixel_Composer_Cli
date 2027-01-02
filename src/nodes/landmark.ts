import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec, PaletteRgb, Rgb } from "./types.ts";

const TAU = Math.PI * 2;

function hash1D(ix: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp01(t);
  return [
    clampByte(a[0] + (b[0] - a[0]) * k),
    clampByte(a[1] + (b[1] - a[1]) * k),
    clampByte(a[2] + (b[2] - a[2]) * k),
  ];
}

function rampRgb(stops: readonly Rgb[], t: number): Rgb {
  const k = clamp01(t);
  const scaled = k * (stops.length - 1);
  const i0 = Math.min(stops.length - 1, Math.floor(scaled));
  const i1 = Math.min(stops.length - 1, i0 + 1);
  return lerpRgb(stops[i0]!, stops[i1]!, scaled - i0);
}

function tintWarmth(c: Rgb, warmth: number): Rgb {
  if (warmth === 0) return c;
  if (warmth > 0) {
    // Golden sunset tint: enrich warm amber/gold, gently cool deep shadows slightly less
    const l = luminance(c[0], c[1], c[2]);
    const w = warmth * (0.35 + 0.65 * l);
    return [
      clampByte(c[0] + (255 - c[0]) * w * 0.24),
      clampByte(c[1] + (222 - c[1]) * w * 0.14),
      clampByte(c[2] * (1 - w * 0.22)),
    ];
  }
  // Cool moonlit blue-silver tint
  const cool = -warmth;
  return [
    clampByte(c[0] * (1 - cool * 0.34) + 28 * cool * 0.3),
    clampByte(c[1] * (1 - cool * 0.16) + 52 * cool * 0.22),
    clampByte(c[2] + (212 - c[2]) * cool * 0.28),
  ];
}

function plotRgba(
  out: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height || a <= 0) return;
  const o = (iy * width + ix) * 4;
  if (a >= 255 || out[o + 3]! === 0) {
    out[o] = clampByte(r);
    out[o + 1] = clampByte(g);
    out[o + 2] = clampByte(b);
    out[o + 3] = clampByte(a);
    return;
  }
  const sa = a / 255;
  const da = out[o + 3]! / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  out[o] = clampByte((r * sa + out[o]! * da * (1 - sa)) / outA);
  out[o + 1] = clampByte((g * sa + out[o + 1]! * da * (1 - sa)) / outA);
  out[o + 2] = clampByte((b * sa + out[o + 2]! * da * (1 - sa)) / outA);
  out[o + 3] = clampByte(outA * 255);
}

function blendScreenGlow(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  color: Rgb,
  strength: number,
): void {
  if (strength <= 0 || radius <= 0.5) return;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - cx, y - cy) / radius;
      if (dist >= 1) continue;
      // Crisp stepped pixel-art glow rings
      const stepVal = dist < 0.35 ? 1 : dist < 0.68 ? 0.52 : 0.22;
      const a = clamp01(stepVal * strength * 0.65);
      const o = (y * width + x) * 4;
      const curA = out[o + 3]! / 255;
      if (curA <= 0) {
        out[o] = color[0];
        out[o + 1] = color[1];
        out[o + 2] = color[2];
        out[o + 3] = unitToByte(a);
      } else {
        // Screen-blend luminous lantern spill onto existing opaque geometry
        out[o] = clampByte(out[o]! + (color[0] - out[o]!) * a * 0.72);
        out[o + 1] = clampByte(out[o + 1]! + (color[1] - out[o + 1]!) * a * 0.72);
        out[o + 2] = clampByte(out[o + 2]! + (color[2] - out[o + 2]!) * a * 0.72);
      }
    }
  }
}

const ROCK_RAMP: readonly Rgb[] = [
  [36, 28, 30],
  [66, 48, 41],
  [108, 76, 55],
  [156, 114, 78],
  [206, 162, 108],
];

const SCRUB_RAMP: readonly Rgb[] = [
  [32, 38, 28],
  [54, 64, 38],
  [88, 94, 48],
  [136, 128, 62],
];

const WALL_RAMP: readonly Rgb[] = [
  [66, 59, 64],
  [118, 106, 104],
  [182, 168, 152],
  [236, 222, 198],
  [255, 245, 218],
];

const ROOF_RED_RAMP: readonly Rgb[] = [
  [82, 26, 24],
  [138, 42, 32],
  [196, 66, 42],
  [238, 104, 58],
];

const WOOD_RAMP: readonly Rgb[] = [
  [44, 34, 30],
  [84, 62, 46],
  [134, 102, 72],
  [186, 152, 112],
];

const HULL_SKIFF_RAMP: readonly Rgb[] = [
  [48, 46, 48],
  [94, 88, 80],
  [146, 136, 118],
  [196, 186, 162],
  [238, 228, 202],
];

const SAIL_RAMP: readonly Rgb[] = [
  [120, 96, 74],
  [186, 156, 116],
  [238, 214, 164],
  [255, 247, 218],
];

interface IslandMetrics {
  readonly crestY: number;
  readonly shoulderX: number;
  readonly shoulderY: number;
  readonly halfWidth: number;
}

function drawRockyIsland(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  waterlineY: number,
  halfW: number,
  peakH: number,
  lightSide: number,
  warmth: number,
  detail: boolean,
  count: number,
  seed: number,
  flipSign: number,
): IslandMetrics {
  const bottomRow = Math.min(height - 1, Math.round(waterlineY));
  const xMin = Math.max(0, Math.floor(cx - halfW - 3));
  const xMax = Math.min(width - 1, Math.ceil(cx + halfW + 3));

  // Build organic terraced rocky islet profile
  const topProfile = new Float32Array(width);
  topProfile.fill(bottomRow + 4);

  const boulderCount = Math.max(5, Math.min(28, count + 6));
  const boulders: Array<{
    bx: number;
    by: number;
    rx: number;
    ry: number;
    depth: number;
    seed: number;
  }> = [];

  // Primary crest boulder mound
  boulders.push({
    bx: cx + flipSign * halfW * 0.04,
    by: bottomRow - peakH * 0.25,
    rx: halfW * 0.56,
    ry: peakH * 0.78,
    depth: 0,
    seed: seed ^ 0x1001,
  });

  // Layered surrounding boulders tapering smoothly into the sea
  for (let i = 0; i < boulderCount; i++) {
    const t = (i / Math.max(1, boulderCount - 1)) * 2 - 1; // -1 .. +1
    const h1 = hash1D(i + 1, seed);
    const h2 = hash1D(i + 1, seed ^ 0x517cc1b7);
    const h3 = hash1D(i + 1, seed ^ 0x9e3779b9);
    const absT = Math.abs(t);
    const env = Math.pow(Math.max(0.08, 1 - absT * absT), 0.72);
    const bx = cx + t * halfW * 0.84 + (h1 - 0.5) * halfW * 0.14;
    const ry = Math.max(2.2, peakH * env * (0.34 + h2 * 0.36));
    const rx = Math.max(3.5, ry * (1.28 + h3 * 0.75));
    const by = bottomRow - ry * (0.12 + env * 0.38) + (1 - env) * 1.5;
    boulders.push({
      bx,
      by,
      rx,
      ry,
      depth: 1 + (i % 3),
      seed: (seed + Math.imul(i + 7, 7919)) >>> 0,
    });
  }

  // Paint boulders back-to-front with crisp faceted painterly rock clusters
  for (let bi = 0; bi < boulders.length; bi++) {
    const b = boulders[bi]!;
    const bx0 = Math.max(xMin, Math.floor(b.bx - b.rx - 2));
    const bx1 = Math.min(xMax, Math.ceil(b.bx + b.rx + 2));
    const by0 = Math.max(0, Math.floor(b.by - b.ry - 2));
    const by1 = Math.min(bottomRow, Math.ceil(bottomRow));
    for (let y = by0; y <= by1; y++) {
      for (let x = bx0; x <= bx1; x++) {
        const nx = (x - b.bx) / b.rx;
        const ny = (y - b.by) / b.ry;
        const jag =
          (hash2D(Math.floor(x / 2) + b.seed, Math.floor(y / 2), 313) - 0.5) * 0.24;
        if (ny < 0 && nx * nx + ny * ny + jag > 1) continue;
        if (ny >= 0 && Math.abs(nx) > 1.02 - ny * 0.18 + jag * 0.25) continue;

        if (y < topProfile[x]!) {
          topProfile[x] = y;
        }
        const shoreDark = clamp01(1 - (bottomRow - y) / Math.max(3, peakH * 0.22));
        const facetNoise =
          (hash2D(Math.floor(x / 3) + b.seed, Math.floor(y / 2), 607) - 0.5) * 0.26;
        const lit = clamp01(
          0.38 +
            nx * lightSide * 0.58 -
            ny * 0.32 +
            facetNoise -
            shoreDark * 0.26 -
            b.depth * 0.04,
        );
        // Step into 5 crisp painterly tones
        const stepped = Math.floor(lit * 5) / 4;
        const col = tintWarmth(rampRgb(ROCK_RAMP, stepped), warmth);
        plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
      }
    }
  }

  // Optional coastal scrub / moss grass tufts dotted cleanly along upper rock ledges
  if (detail && peakH >= 8) {
    for (let x = xMin + 3; x <= xMax - 3; x++) {
      const topY = topProfile[x]!;
      if (topY > bottomRow - 3) continue;
      const h = hash1D(x, seed ^ 0x3c6ef372);
      if (h < 0.72) continue;
      const u = (x - cx) / Math.max(1, halfW);
      if (Math.abs(u) > 0.85) continue;
      const tuftH = Math.max(1, Math.round(1 + (h - 0.72) * 8 * Math.min(1.5, peakH / 18)));
      const sideLit = clamp01(0.45 + u * lightSide * 0.45);
      const col = tintWarmth(rampRgb(SCRUB_RAMP, sideLit), warmth);
      for (let k = 0; k < tuftH; k++) {
        plotRgba(out, width, height, x, topY - k, col[0], col[1], col[2], 255);
      }
    }
  }

  const crestIdx = Math.max(0, Math.min(width - 1, Math.round(cx)));
  const crestY = Math.min(bottomRow - 2, topProfile[crestIdx]! + 2);
  const shoulderX = cx - flipSign * halfW * 0.36;
  const sIdx = Math.max(0, Math.min(width - 1, Math.round(shoulderX)));
  const shoulderY = Math.min(bottomRow - 1, topProfile[sIdx]! + 3);
  return { crestY, shoulderX, shoulderY, halfWidth: halfW };
}

function drawCottage(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  baseY: number,
  u: number,
  lightSide: number,
  warmth: number,
  glow: number,
  porch: boolean,
  flipSign: number,
): void {
  const houseW = Math.max(8, Math.round(15 * u));
  const wallH = Math.max(4, Math.round(6 * u));
  const roofH = Math.max(3, Math.round(4.5 * u));
  const halfW = Math.floor(houseW / 2);
  const x0 = Math.round(cx - halfW);
  const x1 = x0 + houseW - 1;
  const wallTop = Math.round(baseY - wallH);
  const roofTop = wallTop - roofH;

  // Chimney
  const chimX = Math.round(cx + flipSign * halfW * 0.35);
  const chimW = Math.max(1, Math.round(1.6 * u));
  const chimCol = tintWarmth(WOOD_RAMP[1]!, warmth);
  for (let y = roofTop - Math.max(1, Math.round(2 * u)); y <= wallTop; y++) {
    for (let dx = 0; dx < chimW; dx++) {
      plotRgba(out, width, height, chimX + dx, y, chimCol[0], chimCol[1], chimCol[2], 255);
    }
  }

  // Walls (sunlit side vs shaded side)
  for (let y = wallTop; y <= Math.round(baseY); y++) {
    for (let x = x0; x <= x1; x++) {
      const uRel = ((x - x0) / Math.max(1, houseW - 1)) * 2 - 1;
      const lit = clamp01(0.45 + uRel * lightSide * 0.52);
      const col = tintWarmth(rampRgb(WOOD_RAMP, lit * 0.72), warmth);
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }

  // Pitched terracotta-red roof overhanging eaves by 1px
  for (let ry = 0; ry <= roofH; ry++) {
    const frac = ry / Math.max(1, roofH);
    const overhang = Math.round(1 * u);
    const inset = Math.round((1 - frac) * Math.max(1, halfW * 0.35));
    const rx0 = x0 - overhang + inset;
    const rx1 = x1 + overhang - inset;
    const y = roofTop + ry;
    for (let x = rx0; x <= rx1; x++) {
      const uRel = ((x - rx0) / Math.max(1, rx1 - rx0)) * 2 - 1;
      const lit = clamp01(0.55 + uRel * lightSide * 0.5 - frac * 0.18);
      const col = tintWarmth(rampRgb(ROOF_RED_RAMP, lit), warmth);
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }

  // Warm glowing cottage windows
  const winW = Math.max(1, Math.round(1.6 * u));
  const winH = Math.max(1, Math.round(2 * u));
  const winY = wallTop + Math.max(1, Math.round(wallH * 0.3));
  const winOffsets = [-0.32, 0.08, 0.42];
  const winColor: Rgb = glow > 0.15 ? [255, 224, 134] : [36, 30, 34];
  for (let i = 0; i < winOffsets.length; i++) {
    if (houseW < 11 && i === 1) continue;
    const wx = Math.round(cx + winOffsets[i]! * halfW);
    for (let dy = 0; dy < winH; dy++) {
      for (let dx = 0; dx < winW; dx++) {
        plotRgba(out, width, height, wx + dx, winY + dy, winColor[0], winColor[1], winColor[2], 255);
      }
    }
    if (glow > 0.25) {
      blendScreenGlow(out, width, height, wx + winW * 0.5, winY + winH * 0.5, 3.2 * u, [255, 198, 96], glow * 0.45);
    }
  }

  // Optional porch deck & railing
  if (porch) {
    const railCol = tintWarmth(WOOD_RAMP[0]!, warmth);
    const py = Math.round(baseY);
    for (let x = x0 - 1; x <= x1 + 1; x++) {
      plotRgba(out, width, height, x, py, railCol[0], railCol[1], railCol[2], 255);
    }
  }
}

function drawLighthouse(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  u: number,
  lightSide: number,
  warmth: number,
  glow: number,
  detail: boolean,
  islandBase: boolean,
  spreadPx: number,
  seed: number,
  flipSign: number,
  pulse: number,
): void {
  let towerBaseY = cy;
  let cottageX = cx - flipSign * 16 * u;
  let cottageY = cy;

  if (islandBase) {
    const halfW = Math.max(28 * u, spreadPx * 0.5);
    const peakH = Math.max(12 * u, halfW * 0.38);
    const metrics = drawRockyIsland(
      out,
      width,
      height,
      cx,
      cy,
      halfW,
      peakH,
      lightSide,
      warmth,
      detail,
      10,
      seed,
      flipSign,
    );
    towerBaseY = metrics.crestY + 1;
    cottageX = metrics.shoulderX;
    cottageY = metrics.shoulderY;
  }

  // Adjacent red-roofed keeper's cottage on rocky terrace
  if (detail) {
    drawCottage(
      out,
      width,
      height,
      cottageX,
      cottageY,
      u * 0.85,
      lightSide,
      warmth,
      glow,
      false,
      flipSign,
    );
  }

  const towerH = Math.max(18, Math.round(30 * u));
  const baseHalfW = Math.max(2.2, 3.6 * u);
  const topHalfW = Math.max(1.6, 2.0 * u);
  const shaftTopY = Math.round(towerBaseY - towerH);

  // Tapered cylindrical lighthouse tower shaft
  for (let y = shaftTopY; y <= Math.round(towerBaseY); y++) {
    const t = clamp01((y - shaftTopY) / Math.max(1, towerH));
    const halfW = topHalfW + (baseHalfW - topHalfW) * t;
    const x0 = Math.round(cx - halfW);
    const x1 = Math.round(cx + halfW);
    // Subtle dark plinth near bottom
    const isPlinth = t > 0.88;
    for (let x = x0; x <= x1; x++) {
      const uRel = ((x - cx) / Math.max(0.8, halfW));
      const cylLit = clamp01(0.52 + uRel * lightSide * 0.62 - t * 0.14);
      const col = tintWarmth(
        rampRgb(isPlinth ? ROCK_RAMP : WALL_RAMP, isPlinth ? cylLit * 0.55 : cylLit),
        warmth,
      );
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }

  // Tiny dark vertical slit windows on the shaft
  const slitCol: Rgb = [42, 34, 38];
  const slitH = Math.max(1, Math.round(2 * u));
  for (const frac of [0.32, 0.66]) {
    const wy = Math.round(shaftTopY + towerH * frac);
    const wx = Math.round(cx - lightSide * 0.5 * u);
    for (let dy = 0; dy < slitH; dy++) {
      plotRgba(out, width, height, wx, wy + dy, slitCol[0], slitCol[1], slitCol[2], 255);
    }
  }

  // Red gallery overhang deck & parapet
  const galHalfW = Math.max(3, Math.round(topHalfW + 1.8 * u));
  const galH = Math.max(2, Math.round(2.4 * u));
  for (let dy = 0; dy < galH; dy++) {
    const y = shaftTopY - dy;
    const hw = dy === galH - 1 ? galHalfW : Math.max(topHalfW, galHalfW - 0.6 * u);
    for (let x = Math.round(cx - hw); x <= Math.round(cx + hw); x++) {
      const uRel = (x - cx) / Math.max(1, hw);
      const lit = clamp01(0.54 + uRel * lightSide * 0.5);
      const col = tintWarmth(rampRgb(ROOF_RED_RAMP, lit), warmth);
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }

  // Lantern room (warm glowing glass panes)
  const lanternH = Math.max(3, Math.round(4 * u));
  const lanternHalfW = Math.max(1.5, topHalfW * 0.88);
  const lanternBotY = shaftTopY - galH;
  const lanternTopY = lanternBotY - lanternH + 1;
  const lanternCy = (lanternBotY + lanternTopY) * 0.5;
  const coreCol: Rgb = glow > 0.1 ? [255, 250, 212] : [180, 188, 198];
  const paneCol: Rgb = glow > 0.1 ? [255, 206, 114] : [118, 128, 142];
  for (let y = lanternTopY; y <= lanternBotY; y++) {
    for (let x = Math.round(cx - lanternHalfW); x <= Math.round(cx + lanternHalfW); x++) {
      const isEdge = Math.abs(x - cx) >= lanternHalfW - 0.6;
      const col = isEdge ? paneCol : coreCol;
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }

  // Pointed red cupola roof + pinnacle spire
  const capH = Math.max(3, Math.round(5.2 * u));
  const capBaseW = Math.max(2.2, lanternHalfW + 1.0 * u);
  for (let dy = 0; dy < capH; dy++) {
    const frac = dy / Math.max(1, capH - 1);
    const hw = capBaseW * (1 - frac);
    const y = lanternTopY - 1 - dy;
    for (let x = Math.round(cx - hw); x <= Math.round(cx + hw); x++) {
      const uRel = (x - cx) / Math.max(0.8, capBaseW);
      const lit = clamp01(0.56 + uRel * lightSide * 0.52);
      const col = tintWarmth(rampRgb(ROOF_RED_RAMP, lit), warmth);
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }
  // 2px spire finial
  const tipCol = tintWarmth(ROOF_RED_RAMP[2]!, warmth);
  plotRgba(out, width, height, cx, lanternTopY - capH - 1, tipCol[0], tipCol[1], tipCol[2], 255);

  // Subtle glowing warm lantern aura
  if (glow > 0) {
    const gRad = Math.max(4, (7.5 + pulse * 1.4) * u);
    blendScreenGlow(
      out,
      width,
      height,
      cx,
      lanternCy,
      gRad,
      [255, 224, 138],
      glow * (0.72 + pulse * 0.16),
    );
  }
}

function addLocalWaterReflection(
  out: Uint8Array,
  width: number,
  height: number,
  xMin: number,
  xMax: number,
  topY: number,
  waterlineY: number,
  phase: number,
  seed: number,
): void {
  const wRow = Math.round(waterlineY);
  const reflH = Math.max(4, Math.min(height - 1 - wRow, Math.round((wRow - topY) * 0.88)));
  if (reflH <= 1) return;

  // Snapshot source band above waterline so we don't sample our own writes
  const srcSnap = new Uint8Array(out);
  const rx0 = Math.max(0, xMin - 3);
  const rx1 = Math.min(width - 1, xMax + 3);

  for (let d = 1; d <= reflH; d++) {
    const y = wRow + d;
    if (y >= height) break;
    const srcY = Math.max(0, wRow - Math.round(d / 0.88));
    const depthFrac = d / reflH;
    const rowWave =
      Math.sin(d * 0.85 + phase) * (0.5 + depthFrac * 1.4) +
      (hash1D(d, seed ^ 0x51a7) - 0.5) * depthFrac * 1.1;
    const darkMul = 0.82 - depthFrac * 0.24;
    const alphaMul = 0.84 - depthFrac * 0.36;

    for (let x = rx0; x <= rx1; x++) {
      const sx = Math.max(0, Math.min(width - 1, Math.round(x + rowWave)));
      const so = (srcY * width + sx) * 4;
      const sa = srcSnap[so + 3]!;
      if (sa < 24) continue;
      // Subtle cool water absorption on reflection
      const r = srcSnap[so]! * darkMul * 0.94;
      const g = srcSnap[so + 1]! * darkMul * 0.97;
      const b = Math.min(255, srcSnap[so + 2]! * darkMul * 1.04);
      const a = Math.round(sa * alphaMul);
      plotRgba(out, width, height, x, y, r, g, b, a);
    }
  }
}

function drawBoat(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  waterlineY: number,
  u: number,
  lightSide: number,
  warmth: number,
  detail: boolean,
  wake: number,
  reflect: boolean,
  flipSign: number,
  phase: number,
  seed: number,
): void {
  // Boat points in +flipSign direction (+1 = right, -1 = left)
  const hullLen = Math.max(24, Math.round(54 * u));
  const halfLen = hullLen * 0.5;
  const hullH = Math.max(5, Math.round(9 * u));
  const bowX = cx + flipSign * halfLen;
  const sternX = cx - flipSign * halfLen;
  const xMin = Math.floor(Math.min(bowX, sternX) - 6 * u);
  const xMax = Math.ceil(Math.max(bowX, sternX) + 4 * u);
  const topEst = Math.floor(waterlineY - hullH - 13 * u);

  // 1. Optional animated crisp white foam wake trailing behind stern
  if (wake > 0) {
    const wakeLen = Math.max(12, Math.round((24 + 14 * wake) * u));
    const foamBright: Rgb = tintWarmth([250, 250, 246], warmth * 0.45);
    const foamMid: Rgb = tintWarmth([208, 224, 232], warmth * 0.35);
    const foamSoft: Rgb = tintWarmth([156, 182, 198], warmth * 0.3);

    for (let dx = 0; dx < wakeLen; dx++) {
      const f = dx / wakeLen;
      const wx = Math.round(sternX - flipSign * (dx - 2 * u));
      if (wx < 0 || wx >= width) continue;
      const waveOff = Math.sin(f * 10 - phase * 2) * 0.9 * u;
      const halfSpread = Math.max(0.6, (2.6 * (1 - f * 0.65) + f * 1.4) * u);
      const yStart = Math.round(waterlineY - halfSpread * 0.5 + waveOff * 0.4);
      const yEnd = Math.round(waterlineY + halfSpread * 0.75 + waveOff * 0.4);
      for (let wy = yStart; wy <= yEnd; wy++) {
        const h = hash2D(Math.round(wx + Math.floor((phase / TAU) * 8)), wy, seed ^ 0x7777);
        const density = (1 - f * 0.78) * wake;
        if (h > density * 0.96 && dx > 4 * u) continue;
        const col = f < 0.25 && h < 0.55 ? foamBright : f < 0.62 ? foamMid : foamSoft;
        const alpha = Math.round(clamp01((1 - f * 0.72) * wake * 1.15) * 255);
        plotRgba(out, width, height, wx, wy, col[0], col[1], col[2], alpha);
      }
    }
  }

  // 2. Outboard motor mounted on stern transom
  if (detail) {
    const motorX = sternX - flipSign * 1.2 * u;
    const cowlW = Math.max(3, Math.round(5.2 * u));
    const cowlH = Math.max(3, Math.round(4.6 * u));
    const motorTop = Math.round(waterlineY - hullH - cowlH * 0.55);
    const darkMetal = tintWarmth([42, 46, 54], warmth * 0.4);
    const midMetal = tintWarmth([118, 126, 134], warmth * 0.5);
    const litMetal = tintWarmth([188, 194, 196], warmth * 0.6);
    for (let dy = 0; dy < cowlH; dy++) {
      for (let dx = -Math.floor(cowlW / 2); dx <= Math.floor(cowlW / 2); dx++) {
        const isTop = dy === 0;
        const col = isTop ? litMetal : dy < cowlH - 1 ? midMetal : darkMetal;
        plotRgba(out, width, height, motorX + dx, motorTop + dy, col[0], col[1], col[2], 255);
      }
    }
    // Shaft dipping into water
    for (let sy = motorTop + cowlH; sy <= Math.round(waterlineY + 1); sy++) {
      plotRgba(out, width, height, motorX, sy, darkMetal[0], darkMetal[1], darkMetal[2], 255);
    }
  }

  // 3. Traveler & companion silhouette sitting inside the skiff (drawn behind gunwale rim)
  if (detail) {
    // Seated traveler near stern-midship
    const px = cx - flipSign * halfLen * 0.42;
    const seatY = waterlineY - hullH * 0.72;
    const vestCol = tintWarmth([48, 56, 78], warmth * 0.4);
    const shirtCol = tintWarmth([168, 148, 124], warmth * 0.7);
    const skinCol = tintWarmth([184, 134, 96], warmth * 0.6);
    const hatCol = tintWarmth([102, 72, 54], warmth * 0.6);

    const torsoW = Math.max(3, Math.round(5.4 * u));
    const torsoH = Math.max(4, Math.round(6.2 * u));
    const headR = Math.max(1.2, 2.0 * u);
    const headCy = seatY - torsoH - headR * 0.7;

    // Torso
    for (let dy = 0; dy < torsoH; dy++) {
      const y = Math.round(seatY - dy);
      const hw = Math.round(torsoW * (0.48 - dy / (torsoH * 3.8)));
      for (let dx = -hw; dx <= hw; dx++) {
        const isLitEdge = dx * lightSide > 0 && Math.abs(dx) >= hw - 1;
        const col = isLitEdge ? shirtCol : vestCol;
        plotRgba(out, width, height, px + dx, y, col[0], col[1], col[2], 255);
      }
    }
    // Head + brimmed cap
    for (let dy = -Math.ceil(headR); dy <= Math.ceil(headR); dy++) {
      for (let dx = -Math.ceil(headR); dx <= Math.ceil(headR); dx++) {
        if (dx * dx + dy * dy > headR * headR + 0.4) continue;
        const col = dy < 0 ? hatCol : skinCol;
        plotRgba(out, width, height, px + dx, headCy + dy, col[0], col[1], col[2], 255);
      }
    }

    // Companion dog perched proudly near the raised bow
    const dogX = cx + flipSign * halfLen * 0.66;
    const dogBaseY = waterlineY - hullH * 0.85;
    const furLit = tintWarmth([214, 152, 92], warmth * 0.7);
    const furDark = tintWarmth([138, 86, 52], warmth * 0.6);
    const dogW = Math.max(3, Math.round(5.2 * u));
    const dogH = Math.max(3, Math.round(4.6 * u));
    for (let dy = 0; dy < dogH; dy++) {
      const hw = Math.max(1, Math.round(dogW * 0.42 * (1 - dy / (dogH * 1.8))));
      for (let dx = -hw; dx <= hw; dx++) {
        const col = dx * lightSide >= 0 ? furLit : furDark;
        plotRgba(out, width, height, dogX + dx, dogBaseY - dy, col[0], col[1], col[2], 255);
      }
    }
    // Snout & perky ear
    const earY = dogBaseY - dogH - Math.max(1, Math.round(1 * u));
    plotRgba(out, width, height, dogX + flipSign * Math.round(1.5 * u), dogBaseY - dogH + 1, furLit[0], furLit[1], furLit[2], 255);
    plotRgba(out, width, height, dogX, earY, furLit[0], furLit[1], furLit[2], 255);
    plotRgba(out, width, height, dogX - flipSign * Math.max(1, Math.round(1.2 * u)), earY, furDark[0], furDark[1], furDark[2], 255);
  }

  // 4. Sweeping skiff hull (curved sheer line rising slightly at bow, curved lower chine)
  const hullStartX = Math.round(Math.min(sternX, bowX));
  const hullEndX = Math.round(Math.max(sternX, bowX));
  for (let x = hullStartX; x <= hullEndX; x++) {
    // s = 0 at stern, s = 1 at bow tip
    const s = clamp01(flipSign > 0 ? (x - sternX) / Math.max(1, hullLen) : (sternX - x) / Math.max(1, hullLen));
    const bowRise = Math.pow(s, 2.2) * hullH * 0.42;
    const gunwaleY = waterlineY - hullH * 0.72 - bowRise;
    // Lower keel curves sharply upward near the bow tip and gently at stern
    const keelLift = s > 0.72 ? Math.pow((s - 0.72) / 0.28, 1.55) * hullH * 0.92 : s < 0.08 ? (0.08 - s) * hullH * 1.6 : 0;
    const keelY = waterlineY - keelLift;

    const y0 = Math.round(gunwaleY);
    const y1 = Math.round(keelY);
    if (y0 > y1) continue;
    for (let y = y0; y <= y1; y++) {
      const vFrac = (y - y0) / Math.max(1, y1 - y0);
      const isGunwale = y === y0;
      const isWaterShadow = vFrac > 0.78;
      const sideBias = (s - 0.5) * flipSign * lightSide * 0.3;
      const lit = isGunwale
        ? clamp01(0.86 + sideBias * 0.4)
        : isWaterShadow
          ? 0.14
          : clamp01(0.64 - vFrac * 0.44 + sideBias);
      const col = tintWarmth(rampRgb(HULL_SKIFF_RAMP, lit), warmth);
      plotRgba(out, width, height, x, y, col[0], col[1], col[2], 255);
    }
  }

  // 5. Optional crisp integrated waterline reflection directly underneath the boat
  if (reflect) {
    addLocalWaterReflection(out, width, height, xMin, xMax, topEst, waterlineY, phase, seed);
  }
}

function drawSailboat(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  waterlineY: number,
  u: number,
  lightSide: number,
  warmth: number,
  wake: number,
  reflect: boolean,
  flipSign: number,
  phase: number,
  seed: number,
): void {
  const hullW = Math.max(10, Math.round(18 * u));
  const hullH = Math.max(3, Math.round(4.6 * u));
  const mastH = Math.max(11, Math.round(19 * u));
  const halfW = hullW * 0.5;
  const mastX = Math.round(cx + flipSign * halfW * 0.08);
  const topEst = Math.floor(waterlineY - hullH - mastH - 2);

  // Subtle horizontal waterline wake glints
  if (wake > 0) {
    const wCol = tintWarmth([248, 246, 232], warmth * 0.5);
    const tailLen = Math.round((10 + 8 * wake) * u);
    for (let dx = 0; dx < tailLen; dx++) {
      const f = dx / tailLen;
      const wx = Math.round(cx - flipSign * (halfW * 0.8 + dx));
      const h = hash1D(wx + Math.floor((phase / TAU) * 6), seed ^ 0x3333);
      if (h > (1 - f * 0.7) * wake) continue;
      plotRgba(out, width, height, wx, Math.round(waterlineY), wCol[0], wCol[1], wCol[2], Math.round((1 - f * 0.65) * 210));
    }
  }

  // Mast
  const mastCol = tintWarmth(WOOD_RAMP[0]!, warmth);
  for (let y = Math.round(waterlineY - hullH - mastH); y <= Math.round(waterlineY - hullH); y++) {
    plotRgba(out, width, height, mastX, y, mastCol[0], mastCol[1], mastCol[2], 255);
  }

  // Mainsail (aft of mast, billowing triangular sail with sunlit cream face & soft curve shadow)
  const sailTopY = Math.round(waterlineY - hullH - mastH + 1);
  const sailBotY = Math.round(waterlineY - hullH - Math.max(1, Math.round(1.5 * u)));
  const sailSpan = Math.max(4, Math.round(halfW * 0.92));
  for (let y = sailTopY; y <= sailBotY; y++) {
    const t = clamp01((y - sailTopY) / Math.max(1, sailBotY - sailTopY));
    const widthHere = Math.max(1, Math.round(t * sailSpan));
    for (let d = 1; d <= widthHere; d++) {
      const sx = mastX - flipSign * d;
      const uRel = (d / Math.max(1, widthHere)) * 2 - 1;
      const billowLit = clamp01(0.68 - uRel * flipSign * lightSide * 0.44 - t * 0.14);
      const col = tintWarmth(rampRgb(SAIL_RAMP, billowLit), warmth);
      plotRgba(out, width, height, sx, y, col[0], col[1], col[2], 255);
    }
  }

  // Forward jib sail (front of mast)
  const jibTopY = Math.round(sailTopY + mastH * 0.18);
  const jibSpan = Math.max(3, Math.round(halfW * 0.72));
  for (let y = jibTopY; y <= sailBotY; y++) {
    const t = clamp01((y - jibTopY) / Math.max(1, sailBotY - jibTopY));
    const widthHere = Math.max(1, Math.round(t * jibSpan));
    for (let d = 1; d <= widthHere; d++) {
      const sx = mastX + flipSign * d;
      const billowLit = clamp01(0.54 + flipSign * lightSide * 0.28 + (1 - t) * 0.2);
      const col = tintWarmth(rampRgb(SAIL_RAMP, billowLit), warmth);
      plotRgba(out, width, height, sx, y, col[0], col[1], col[2], 255);
    }
  }

  // Crisp crimson-red sailboat hull
  for (let dy = 0; dy < hullH; dy++) {
    const frac = dy / Math.max(1, hullH - 1);
    const y = Math.round(waterlineY - hullH + dy + 1);
    const hw = Math.max(2, Math.round(halfW * (1 - frac * 0.32)));
    for (let dx = -hw; dx <= hw; dx++) {
      const uRel = dx / Math.max(1, hw);
      const lit = clamp01(0.56 + uRel * lightSide * 0.45 - frac * 0.36);
      const col = tintWarmth(rampRgb(ROOF_RED_RAMP, lit), warmth);
      plotRgba(out, width, height, cx + dx, y, col[0], col[1], col[2], 255);
    }
  }

  if (reflect) {
    addLocalWaterReflection(
      out,
      width,
      height,
      Math.floor(cx - halfW - 2),
      Math.ceil(cx + halfW + 2),
      topEst,
      waterlineY,
      phase,
      seed,
    );
  }
}

function drawBirds(
  out: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  spreadPx: number,
  count: number,
  u: number,
  warmth: number,
  driftPx: number,
  phase: number,
  seed: number,
): void {
  const darkCol = tintWarmth([38, 42, 54], warmth * 0.35);
  const edgeCol = tintWarmth([92, 86, 88], warmth * 0.6);

  for (let i = 0; i < count; i++) {
    const f = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
    const h1 = hash1D(i + 1, seed);
    const h2 = hash1D(i + 1, seed ^ 0x9e3779b9);
    const h3 = hash1D(i + 1, seed ^ 0x517cc1b7);
    const bx = cx + f * spreadPx * 0.5 + (h1 - 0.5) * spreadPx * 0.2 + driftPx;
    const by = cy + Math.abs(f) * spreadPx * 0.16 + (h2 - 0.5) * spreadPx * 0.22;
    const bScale = Math.max(1, Math.round((0.75 + h3 * 0.55) * u));
    const flap = Math.sin(phase + h1 * TAU);
    const wingY = flap > 0.35 ? -1 : flap < -0.35 ? 1 : 0;

    // Crisp 5-7px pixel-art gull silhouette (body + flapping wings)
    const ix = Math.round(bx);
    const iy = Math.round(by);
    plotRgba(out, width, height, ix, iy, darkCol[0], darkCol[1], darkCol[2], 255);
    for (let s = 1; s <= 2 * bScale; s++) {
      const lift = s <= bScale ? wingY : wingY + (wingY === 0 ? -1 : 0);
      const col = s === 2 * bScale ? edgeCol : darkCol;
      plotRgba(out, width, height, ix - s, iy + lift, col[0], col[1], col[2], 240);
      plotRgba(out, width, height, ix + s, iy + lift, col[0], col[1], col[2], 240);
    }
  }
}

function remapToPalette(
  out: Uint8Array,
  width: number,
  height: number,
  palette: PaletteRgb,
): void {
  const last = palette.length - 1;
  const count = width * height;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (out[o + 3]! === 0) continue;
    const lum = luminance(out[o]!, out[o + 1]!, out[o + 2]!);
    const idx = Math.min(last, Math.floor(lum * palette.length));
    const c = palette[idx]!;
    out[o] = c[0];
    out[o + 1] = c[1];
    out[o + 2] = c[2];
  }
}

export const landmarkNode: NodeSpec = {
  type: "landmark",
  summary:
    "Render deterministic painterly pixel-art scenic focal landmarks and vessels (coastal lighthouse with cottage, rocky coastal island, gliding skiff boat with wake and reflection, sailboat, lakeside cabin, or soaring seabirds).",
  inputs: [],
  params: [
    {
      name: "kind",
      type: "enum",
      default: "lighthouse",
      values: ["lighthouse", "island", "boat", "sailboat", "cabin", "birds"],
      unit: "none",
      animatable: false,
      description:
        "Focal subject: coastal lighthouse, sculpted rocky coastal island, gliding skiff boat, crimson sailboat, wooden cabin, or flapping seabirds.",
    },
    {
      name: "cx",
      type: "number",
      default: 0.55,
      min: -0.2,
      max: 1.2,
      unit: "norm",
      animatable: true,
      description: "Normalized horizontal anchor position.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.68,
      min: 0.05,
      max: 0.98,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical waterline or ground baseline.",
    },
    {
      name: "scale",
      type: "number",
      default: 1,
      min: 0.35,
      max: 3,
      unit: "factor",
      animatable: true,
      description: "Sprite scale multiplier relative to the canvas height.",
    },
    {
      name: "spread",
      type: "number",
      default: 0.22,
      min: 0.04,
      max: 0.85,
      unit: "norm",
      animatable: true,
      description: "Normalized horizontal span for rocky islands or seabird flocks.",
    },
    {
      name: "count",
      type: "integer",
      default: 5,
      min: 1,
      max: 24,
      unit: "items",
      animatable: false,
      description: "Number of birds in a flock or extra boulder clusters on a rocky island.",
    },
    {
      name: "flipX",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Horizontally mirror vessel heading or cottage/island layout.",
    },
    {
      name: "lightSide",
      type: "number",
      default: -0.75,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Horizontal light direction (-1 = lit from left, +1 = lit from right).",
    },
    {
      name: "warmth",
      type: "number",
      default: 0.45,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Lighting color temperature (<0 cool moonlit silver-blue, 0 daylight, >0 golden sunset).",
    },
    {
      name: "colorMode",
      type: "enum",
      default: "natural",
      values: ["natural", "palette"],
      unit: "none",
      animatable: false,
      description:
        "natural = full multi-material painterly RGB shading shifted by warmth; palette = map shaded luminance cleanly onto the node or recipe palette.",
    },
    {
      name: "detail",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description:
        "Toggle companion details (keeper's cottage on lighthouse, traveler+dog+motor on boat, coastal scrub on island, porch on cabin).",
    },
    {
      name: "islandBase",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description: "Generate a sculpted rocky coastal islet underneath a lighthouse or cabin.",
    },
    {
      name: "glow",
      type: "number",
      default: 0.85,
      min: 0,
      max: 1.5,
      unit: "factor",
      animatable: true,
      description: "Warm lantern and window glow intensity for lighthouse and cabin.",
    },
    {
      name: "wake",
      type: "number",
      default: 0.75,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Animated crisp white foam wake strength behind boat and sailboat.",
    },
    {
      name: "reflect",
      type: "boolean",
      default: false,
      unit: "none",
      animatable: false,
      description:
        "Render an integrated animated waterline reflection directly below foreground boat/sailboat vessels placed below the horizon.",
    },
    {
      name: "bobAmp",
      type: "number",
      default: 0.6,
      min: 0,
      max: 4,
      unit: "px",
      animatable: true,
      description: "Gentle vertical wave bobbing amplitude in pixels for boat and sailboat.",
    },
    {
      name: "driftX",
      type: "number",
      default: 0,
      min: -0.5,
      max: 0.5,
      unit: "norm",
      animatable: false,
      description: "Horizontal drift across the animation duration (gentle sway when loop=true).",
    },
    {
      name: "loop",
      type: "boolean",
      default: true,
      unit: "none",
      animatable: false,
      description: "Loop bobbing, wake foam, lighthouse glow pulse, and bird wingbeats seamlessly.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const kind = params.kind as string;
    const cxNorm = params.cx as number;
    const cyNorm = params.cy as number;
    const scale = params.scale as number;
    const spread = params.spread as number;
    const count = params.count as number;
    const flipX = params.flipX as boolean;
    const lightSide = params.lightSide as number;
    const warmth = params.warmth as number;
    const colorMode = params.colorMode as string;
    const detail = params.detail as boolean;
    const islandBase = params.islandBase as boolean;
    const glow = params.glow as number;
    const wake = params.wake as number;
    const reflect = params.reflect as boolean;
    const bobAmp = params.bobAmp as number;
    const driftX = params.driftX as number;
    const loop = params.loop as boolean;

    const seed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;
    const flipSign = flipX ? -1 : 1;
    const tNorm = ctx.frameIndex / Math.max(1, ctx.frameCount);
    const phase = loop ? tNorm * TAU : ctx.frameIndex * 0.45;
    const pulse = Math.sin(phase);

    const u = scale * Math.max(0.55, shortSide / 270);
    const driftPx =
      driftX === 0
        ? 0
        : loop
          ? Math.sin(phase) * driftX * width * 0.35
          : driftX * width * tNorm;
    const cx = cxNorm * Math.max(1, width - 1) + (kind === "birds" ? 0 : driftPx);
    const cy = cyNorm * Math.max(1, height - 1);
    const spreadPx = spread * width;

    if (kind === "island") {
      const halfW = Math.max(10 * u, spreadPx * 0.5);
      const peakH = Math.max(4 * u, halfW * 0.36 * Math.min(1.4, scale));
      drawRockyIsland(
        out,
        width,
        height,
        cx,
        cy,
        halfW,
        peakH,
        lightSide,
        warmth,
        detail,
        count,
        seed,
        flipSign,
      );
    } else if (kind === "lighthouse") {
      drawLighthouse(
        out,
        width,
        height,
        cx,
        cy,
        u,
        lightSide,
        warmth,
        glow,
        detail,
        islandBase,
        spreadPx,
        seed,
        flipSign,
        pulse,
      );
    } else if (kind === "cabin") {
      let cabY = cy;
      if (islandBase) {
        const halfW = Math.max(24 * u, spreadPx * 0.5);
        const peakH = Math.max(10 * u, halfW * 0.34);
        const metrics = drawRockyIsland(
          out,
          width,
          height,
          cx,
          cy,
          halfW,
          peakH,
          lightSide,
          warmth,
          detail,
          8,
          seed,
          flipSign,
        );
        cabY = metrics.crestY + 1;
      }
      drawCottage(out, width, height, cx, cabY, u * 1.15, lightSide, warmth, glow, detail, flipSign);
    } else if (kind === "boat") {
      const bobY = bobAmp > 0 ? Math.round(Math.sin(phase) * bobAmp) : 0;
      drawBoat(
        out,
        width,
        height,
        cx,
        cy + bobY,
        u,
        lightSide,
        warmth,
        detail,
        wake,
        reflect,
        flipSign,
        phase,
        seed,
      );
    } else if (kind === "sailboat") {
      const bobY = bobAmp > 0 ? Math.round(Math.sin(phase) * bobAmp) : 0;
      drawSailboat(
        out,
        width,
        height,
        cx,
        cy + bobY,
        u,
        lightSide,
        warmth,
        wake,
        reflect,
        flipSign,
        phase,
        seed,
      );
    } else {
      drawBirds(
        out,
        width,
        height,
        cx,
        cy,
        spreadPx,
        count,
        u,
        warmth,
        driftPx,
        phase,
        seed,
      );
    }

    if (colorMode === "palette") {
      remapToPalette(out, width, height, ctx.palette);
    }

    return out;
  },
};
