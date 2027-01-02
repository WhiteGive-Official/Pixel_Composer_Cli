import {
  clamp01,
  createEmptyImage,
  getContextDims,
  hashString,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

function hash2D(ix: number, iy: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  h ^= Math.imul(iy | 0, 668_265_263);
  h = Math.imul(h ^ (h >>> 16), 2_246_822_519);
  return ((h ^ (h >>> 13)) >>> 0) / 4_294_967_296;
}

export const celestialNode: NodeSpec = {
  type: "celestial",
  summary:
    "Render a crisp pixel-art sun, full moon, or crescent moon surrounded by clean flat stepped concentric halo rings using the node or recipe palette.",
  inputs: [],
  params: [
    {
      name: "cx",
      type: "number",
      default: 0.55,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized horizontal center coordinate.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.28,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized vertical center coordinate.",
    },
    {
      name: "radius",
      type: "number",
      default: 0.055,
      min: 0.01,
      max: 0.4,
      unit: "norm",
      animatable: true,
      description: "Celestial disc radius as a fraction of the shorter canvas side.",
    },
    {
      name: "kind",
      type: "enum",
      default: "sun",
      values: ["sun", "fullMoon", "crescent"],
      unit: "none",
      animatable: false,
      description: "Body silhouette: glowing sun, full moon with optional craters, or crisp crescent moon.",
    },
    {
      name: "phase",
      type: "number",
      default: 0.48,
      min: -1,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Crescent thickness/polarity when kind=crescent (>0 opens right, <0 opens left).",
    },
    {
      name: "crescentAngle",
      type: "number",
      default: -18,
      min: -180,
      max: 180,
      unit: "deg",
      animatable: true,
      description: "Tilt angle of the crescent moon shadow cutout in degrees.",
    },
    {
      name: "haloRings",
      type: "integer",
      default: 2,
      min: 0,
      max: 5,
      unit: "rings",
      animatable: false,
      description: "Number of crisp stepped concentric pixel-art halo rings around the orb.",
    },
    {
      name: "haloScale",
      type: "number",
      default: 2.6,
      min: 1.2,
      max: 6,
      unit: "factor",
      animatable: true,
      description: "Outer radius multiplier of the outermost halo ring relative to disc radius.",
    },
    {
      name: "haloOpacity",
      type: "number",
      default: 0.42,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Alpha opacity of the innermost concentric halo ring (outer rings step down cleanly).",
    },
    {
      name: "craterDetail",
      type: "number",
      default: 0,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Subtle pixel lunar mare shading strength when kind=fullMoon.",
    },
  ],
  run(_inputs, params, ctx) {
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);
    const palette = ctx.palette;
    const last = palette.length - 1;

    const cx = (params.cx as number) * Math.max(1, width - 1);
    const cy = (params.cy as number) * Math.max(1, height - 1);
    const discR = Math.max(1.5, (params.radius as number) * shortSide);
    const kind = params.kind as string;
    const phase = params.phase as number;
    const cAngle = (params.crescentAngle as number) * DEG_TO_RAD;
    const haloRings = params.haloRings as number;
    const haloScale = params.haloScale as number;
    const haloOpacity = params.haloOpacity as number;
    const craterDetail = params.craterDetail as number;
    const seed = (ctx.seed ^ hashString(ctx.nodeId)) >>> 0;

    const outerR = haloRings > 0 && haloOpacity > 0 ? discR * haloScale : discR;
    const scan = Math.ceil(outerR + 2);
    const x0 = Math.max(0, Math.floor(cx - scan));
    const x1 = Math.min(width - 1, Math.ceil(cx + scan));
    const y0 = Math.max(0, Math.floor(cy - scan));
    const y1 = Math.min(height - 1, Math.ceil(cy + scan));

    const coreColor = palette[last]!;
    const subCoreColor = palette[Math.max(0, last - 1)]!;

    // Shadow cutout circle for crisp crescent moon
    const sign = phase >= 0 ? 1 : -1;
    const absPhase = clamp01(Math.abs(phase));
    const cutOffset = discR * (0.18 + absPhase * 0.92) * sign;
    const cutX = cx + Math.cos(cAngle) * cutOffset;
    const cutY = cy + Math.sin(cAngle) * cutOffset;
    const cutR = discR * 0.92;

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        if (dist > outerR) continue;

        const o = (y * width + x) * 4;
        const insideDisc = dist <= discR;
        const carvedOut =
          kind === "crescent" && insideDisc && Math.hypot(x - cutX, y - cutY) <= cutR;

        if (insideDisc && !carvedOut) {
          let c = coreColor;
          if (kind === "fullMoon" && craterDetail > 0) {
            const gx = Math.floor((x - cx) / Math.max(1, discR * 0.35));
            const gy = Math.floor((y - cy) / Math.max(1, discR * 0.35));
            const m = hash2D(gx, gy, seed);
            if (m < craterDetail * 0.38) {
              c = subCoreColor;
            }
          } else if (kind === "sun" && dist > discR * 0.84 && palette.length >= 3) {
            c = subCoreColor;
          }
          out[o] = c[0];
          out[o + 1] = c[1];
          out[o + 2] = c[2];
          out[o + 3] = 255;
          continue;
        }

        // Clean flat stepped concentric halo rings (also fills inside crescent dark side cleanly!)
        if (haloRings > 0 && haloOpacity > 0) {
          const haloFrac =
            dist <= discR
              ? 0
              : clamp01((dist - discR) / Math.max(1, outerR - discR));
          const ringIdx = Math.min(haloRings - 1, Math.floor(haloFrac * haloRings));
          // Inner ring (0) is brightest & most opaque; outer ring (haloRings - 1) is softest
          const strength = (haloRings - ringIdx) / haloRings;
          const ringAlpha = haloOpacity * Math.pow(strength, 1.3);
          const aByte = unitToByte(ringAlpha);
          if (aByte === 0) continue;

          const palSpan = Math.max(1, last);
          const palIdx = Math.max(
            0,
            Math.min(last, Math.round(palSpan * (0.48 + 0.44 * strength))),
          );
          const hc = palette[palIdx]!;
          out[o] = hc[0];
          out[o + 1] = hc[1];
          out[o + 2] = hc[2];
          out[o + 3] = aByte;
        }
      }
    }

    return out;
  },
};
