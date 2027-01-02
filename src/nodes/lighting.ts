import {
  clamp01,
  createEmptyImage,
  getContextDims,
  luminance,
  unitToByte,
} from "./types.ts";
import type { NodeSpec } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/**
 * 1D exact squared Euclidean distance transform (Felzenszwalb & Huttenlocher, O(n)).
 */
function edt1D(
  f: Float64Array,
  n: number,
  out: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = Number.NEGATIVE_INFINITY;
  z[1] = Number.POSITIVE_INFINITY;

  for (let q = 1; q < n; q++) {
    const fq = f[q]!;
    let s: number;
    while (true) {
      const vk = v[k]!;
      s = (fq + q * q - (f[vk]! + vk * vk)) / (2 * q - 2 * vk);
      if (s <= z[k]!) {
        k--;
        if (k < 0) {
          k = 0;
          break;
        }
      } else {
        break;
      }
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Number.POSITIVE_INFINITY;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) {
      k++;
    }
    const vk = v[k]!;
    const dq = q - vk;
    out[q] = dq * dq + f[vk]!;
  }
}

/**
 * Compute exact Euclidean distance from every solid pixel to the nearest transparent pixel.
 * Canvas boundaries are treated as extending the edge (not empty sky) so full-bleed
 * landscape clouds/mountains touching the canvas edges never produce false border rims.
 */
function computeInteriorDistanceField(
  solid: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const maxDim = Math.max(width, height);
  const inf = (width + height) * (width + height);
  const grid = new Float64Array(width * height);

  let anyEmpty = false;
  for (let i = 0; i < solid.length; i++) {
    if (solid[i] === 0) {
      grid[i] = 0;
      anyEmpty = true;
    } else {
      grid[i] = inf;
    }
  }

  const dist = new Float32Array(width * height);
  if (!anyEmpty) {
    dist.fill(maxDim);
    return dist;
  }

  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  // Column pass
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      f[y] = grid[y * width + x]!;
    }
    edt1D(f, height, d, v, z);
    for (let y = 0; y < height; y++) {
      grid[y * width + x] = d[y]!;
    }
  }

  // Row pass
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      f[x] = grid[rowOff + x]!;
    }
    edt1D(f, width, d, v, z);
    for (let x = 0; x < width; x++) {
      dist[rowOff + x] = Math.sqrt(d[x]!);
    }
  }

  return dist;
}

export const godRaysNode: NodeSpec = {
  type: "godRays",
  summary:
    "Cast volumetric crepuscular light shafts, dark shadow beams, or a physically cloud/terrain-occluded sun with edge light-wrap from an occluder silhouette.",
  inputs: [
    {
      name: "occluder",
      description:
        "Silhouette RGBA8 image (clouds, mountains, or foliage) whose opaque pixels physically block the light source.",
    },
  ],
  params: [
    {
      name: "cx",
      type: "number",
      default: 0.16,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized X position of the light source hidden behind the occluder.",
    },
    {
      name: "cy",
      type: "number",
      default: 0.18,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized Y position of the light source hidden behind the occluder.",
    },
    {
      name: "sunRadius",
      type: "number",
      default: 0.18,
      min: 0.02,
      max: 0.85,
      unit: "norm",
      animatable: true,
      description: "Hidden sun core & corona emitter radius as a fraction of the short canvas side.",
    },
    {
      name: "samples",
      type: "integer",
      default: 32,
      min: 8,
      max: 64,
      unit: "steps",
      animatable: false,
      description: "Number of ray-march steps between each pixel and the light source.",
    },
    {
      name: "length",
      type: "number",
      default: 0.88,
      min: 0.1,
      max: 1.5,
      unit: "factor",
      animatable: true,
      description: "Fraction of pixel-to-sun distance traversed by crepuscular rays.",
    },
    {
      name: "decay",
      type: "number",
      default: 0.96,
      min: 0.85,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Per-step radial ray attenuation factor (closer to 1 = longer dramatic shafts).",
    },
    {
      name: "intensity",
      type: "number",
      default: 1.1,
      min: 0,
      max: 2.5,
      unit: "factor",
      animatable: true,
      description: "Brightness / contrast multiplier for rays or shadow shafts.",
    },
    {
      name: "alphaThreshold",
      type: "number",
      default: 0.3,
      min: 0.05,
      max: 0.95,
      unit: "factor",
      animatable: false,
      description: "Occluder alpha threshold above which pixels block sunlight.",
    },
    {
      name: "lightWrap",
      type: "number",
      default: 0.35,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description:
        "Optical light-wrap bleed around occluder lips near the sun in occludedSun or rays mode.",
    },
    {
      name: "mode",
      type: "enum",
      default: "occludedSun",
      values: ["occludedSun", "rays", "shadow"],
      unit: "none",
      animatable: false,
      description:
        "occludedSun = blazing sun + rays physically hidden behind occluder; rays = volumetric bright shafts only; shadow = dark shadow shafts (neutral white background for multiply blending).",
    },
  ],
  run(inputs, params, ctx) {
    const occImg = inputs.occluder!;
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const sx = (params.cx as number) * Math.max(1, width - 1);
    const sy = (params.cy as number) * Math.max(1, height - 1);
    const sunRadPx = Math.max(1, (params.sunRadius as number) * shortSide);
    const samples = params.samples as number;
    const rayLength = params.length as number;
    const decay = params.decay as number;
    const intensity = params.intensity as number;
    const threshByte = Math.max(1, Math.round((params.alphaThreshold as number) * 255));
    const lightWrap = params.lightWrap as number;
    const mode = params.mode as string;

    const pixelCount = width * height;
    const solid = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      solid[i] = occImg[i * 4 + 3]! >= threshByte ? 1 : 0;
    }

    // Distance inside occluder used for tight optical light-wrap bleed on sun-facing cloud lips.
    const interiorDist =
      lightWrap > 0 && mode !== "shadow"
        ? computeInteriorDistanceField(solid, width, height)
        : undefined;

    const maxDiag = Math.hypot(width, height);
    const wrapBandPx = Math.max(2, sunRadPx * 0.28);
    const coronaRadPx = sunRadPx * 2.15;

    // 3-tap soft angular penumbra offsets (in pixels perpendicular to sun ray) so crepuscular
    // shafts cast crisp yet organic beams from every jagged peak and gap in `occluder`.
    const penumbraOffsets = [-1.5, 0, 1.5] as const;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const dx = sx - x;
        const dy = sy - y;
        const distToSun = Math.hypot(dx, dy);

        // True line-of-sight volumetric ray march from (x, y) toward (sx, sy) with soft penumbra.
        // Stop march cleanly at the sun core edge before dividing by `samples` to prevent step-ring aliasing.
        const coreStop = sunRadPx * 0.35;
        const maxMarchDist = Math.max(0, Math.min(distToSun - coreStop, maxDiag * rayLength));
        const invDist = distToSun > 1e-4 ? 1 / distToSun : 0;
        const perpX = -dy * invDist;
        const perpY = dx * invDist;

        let visibleRays = 0;
        let blockedWeight = 0;

        for (let tIdx = 0; tIdx < penumbraOffsets.length; tIdx++) {
          const pOff = penumbraOffsets[tIdx]!;
          const targetX = sx + perpX * pOff;
          const targetY = sy + perpY * pOff;
          const rdx = targetX - x;
          const rdy = targetY - y;
          const rLen = Math.hypot(rdx, rdy);
          const stepScale = rLen > 1e-4 ? maxMarchDist / (rLen * samples) : 0;
          const stepX = rdx * stepScale;
          const stepY = rdy * stepScale;

          let hitCount = 0;
          let firstHitFrac = 1;
          let px = x;
          let py = y;

          if (maxMarchDist > 0.5) {
            for (let s = 1; s <= samples; s++) {
              px += stepX;
              py += stepY;
              const ix = Math.round(px);
              const iy = Math.round(py);
              if (ix < 0 || ix >= width || iy < 0 || iy >= height) break;
              if (solid[iy * width + ix] === 1) {
                if (hitCount === 0) {
                  firstHitFrac = s / samples;
                }
                hitCount++;
              }
            }
          }

          const occlusionFrac = hitCount / Math.max(1, samples);
          // A ray is unobstructed when almost no solid occluder blocks the path to the sun gap!
          const rayTransmittance = Math.pow(decay, hitCount * 4.5) * (1 - occlusionFrac * 0.85);
          visibleRays += rayTransmittance;

          if (hitCount > 0) {
            // Protruding peaks closer to the sun cast longer, bolder shadow shafts
            blockedWeight += clamp01(0.45 + 0.55 * (1 - firstHitFrac)) * clamp01(occlusionFrac * 3.2);
          }
        }

        const transmittance = visibleRays / penumbraOffsets.length;
        const shadowScore = blockedWeight / penumbraOffsets.length;

        const o = idx * 4;
        if (mode === "shadow") {
          // Neutral white (255) outside shadow shafts; crisp dark diagonal beams behind protruding occluders.
          const radialMask =
            smoothstep(clamp01((distToSun - sunRadPx * 0.4) / Math.max(1, sunRadPx * 0.75))) *
            clamp01(1 - distToSun / (maxDiag * rayLength * 0.95));
          const dark = clamp01(shadowScore * radialMask * intensity * 0.68);
          const lum = unitToByte(1 - dark);
          out[o] = lum;
          out[o + 1] = lum;
          out[o + 2] = lum;
          out[o + 3] = 255;
          continue;
        }

        // Volumetric sunbeams fanning out through open gaps in the occluder
        const rayFalloff =
          Math.pow(clamp01(1 - distToSun / Math.max(1, maxDiag * rayLength)), 1.35) *
          Math.pow(decay, (distToSun / Math.max(4, sunRadPx)) * 2.2);
        let val = transmittance * rayFalloff * intensity * 0.78;

        if (mode === "occludedSun") {
          // Tight crisp sun/moon disc + smooth exponential atmospheric corona
          const disc =
            distToSun <= sunRadPx * 0.95
              ? smoothstep(clamp01(1 - (distToSun - sunRadPx * 0.35) / Math.max(1, sunRadPx * 0.6)))
              : 0;
          const corona =
            distToSun <= coronaRadPx
              ? Math.pow(clamp01(1 - distToSun / coronaRadPx), 2.4) * 0.68
              : 0;
          const directSun = clamp01((disc + corona) * intensity);

          if (solid[idx] === 0) {
            // Unoccluded sky gap: crisp glowing sun/moon disc + corona + volumetric rays!
            val = Math.max(val, directSun);
          } else {
            // Physically occluded behind cloud/terrain: ZERO direct sun disc!
            // Keep only faint forward-scattered shaft haze + tight optical light-wrap right along the lip.
            let wrap = 0;
            if (interiorDist && lightWrap > 0) {
              const edgeD = interiorDist[idx]!;
              if (edgeD <= wrapBandPx) {
                const edgeFall = smoothstep(clamp01(1 - edgeD / wrapBandPx));
                const prox = clamp01(1 - distToSun / (coronaRadPx * 1.15));
                wrap = edgeFall * prox * lightWrap * 0.85;
              }
            }
            val = clamp01(val * 0.36 + wrap);
          }
        } else {
          // mode === "rays": volumetric bright shafts only (softened on occluder edges)
          if (solid[idx] === 1 && interiorDist && lightWrap > 0) {
            const edgeD = interiorDist[idx]!;
            const edgeFall =
              edgeD <= wrapBandPx ? smoothstep(clamp01(1 - edgeD / wrapBandPx)) : 0;
            val = val * (0.32 + 0.68 * edgeFall * lightWrap);
          }
        }

        const clamped = clamp01(val);
        if (clamped <= 0.004) continue;
        const b = unitToByte(clamped);
        out[o] = b;
        out[o + 1] = b;
        out[o + 2] = b;
        out[o + 3] = b;
      }
    }

    return out;
  },
};

export const rimLightNode: NodeSpec = {
  type: "rimLight",
  summary:
    "Compute directional or point-lit backlit rim highlights and beveled volume shading on any silhouette using an exact interior distance field and surface normals.",
  inputs: [{ name: "image", description: "Source silhouette RGBA8 image." }],
  params: [
    {
      name: "lightMode",
      type: "enum",
      default: "directional",
      values: ["directional", "point"],
      unit: "none",
      animatable: false,
      description: "directional uses uniform light angle; point aims rim normals toward (lightX, lightY).",
    },
    {
      name: "angle",
      type: "number",
      default: -135,
      min: -360,
      max: 360,
      unit: "deg",
      animatable: true,
      description: "Direction toward light source in degrees (-135 = upper-left, -90 = top, 0 = right).",
    },
    {
      name: "lightX",
      type: "number",
      default: 0.16,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized point light X coordinate when lightMode is point.",
    },
    {
      name: "lightY",
      type: "number",
      default: 0.18,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized point light Y coordinate when lightMode is point.",
    },
    {
      name: "width",
      type: "integer",
      default: 4,
      min: 1,
      max: 24,
      unit: "px",
      animatable: false,
      description: "Rim highlight thickness in pixels inward from the silhouette edge.",
    },
    {
      name: "wrap",
      type: "number",
      default: 0.15,
      min: -0.5,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Angular light wrap around silhouette sides (higher wraps further past 90 degrees).",
    },
    {
      name: "softness",
      type: "number",
      default: 0.35,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "0 produces a crisp hard pixel rim; higher values create beveled falloff.",
    },
    {
      name: "threshold",
      type: "number",
      default: 0.1,
      min: 0.01,
      max: 1,
      unit: "factor",
      animatable: false,
      description: "Alpha threshold distinguishing silhouette foreground from background.",
    },
    {
      name: "intensity",
      type: "number",
      default: 1,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: true,
      description: "Rim highlight brightness multiplier.",
    },
    {
      name: "shadowStrength",
      type: "number",
      default: 0.35,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Shadow-side darkening strength in composite or shade mode.",
    },
    {
      name: "outputMode",
      type: "enum",
      default: "rim",
      values: ["rim", "shade", "composite"],
      unit: "none",
      animatable: false,
      description:
        "rim = bright directional rim mask only; shade = full lit-to-shadow grayscale ramp inside silhouette; composite = apply rim highlight and opposite shading directly onto input RGB.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const lightMode = params.lightMode as string;
    const rad = (params.angle as number) * DEG_TO_RAD;
    const dirLx = Math.cos(rad);
    const dirLy = Math.sin(rad);
    const lightPx = (params.lightX as number) * Math.max(1, width - 1);
    const lightPy = (params.lightY as number) * Math.max(1, height - 1);
    const rimW = params.width as number;
    const wrap = params.wrap as number;
    const softness = params.softness as number;
    const threshByte = Math.max(1, Math.round((params.threshold as number) * 255));
    const intensity = params.intensity as number;
    const shadowStrength = params.shadowStrength as number;
    const outputMode = params.outputMode as string;

    const pixelCount = width * height;
    const solid = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      solid[i] = src[i * 4 + 3]! >= threshByte ? 1 : 0;
    }

    const dist = computeInteriorDistanceField(solid, width, height);
    const sampleDist = (x: number, y: number): number => {
      const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
      const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
      return dist[cy * width + cx]!;
    };

    const wrapNorm = 1 + Math.max(0, wrap);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const o = idx * 4;
        const sa = src[o + 3]!;
        if (sa === 0 || solid[idx] === 0) {
          if (outputMode === "composite" && sa > 0) {
            out[o] = src[o]!;
            out[o + 1] = src[o + 1]!;
            out[o + 2] = src[o + 2]!;
            out[o + 3] = sa;
          }
          continue;
        }

        const d = dist[idx]!;
        // 3x3 Sobel gradient of interior distance field -> outward normal = -grad
        const dTL = sampleDist(x - 1, y - 1);
        const dT = sampleDist(x, y - 1);
        const dTR = sampleDist(x + 1, y - 1);
        const dL = sampleDist(x - 1, y);
        const dR = sampleDist(x + 1, y);
        const dBL = sampleDist(x - 1, y + 1);
        const dB = sampleDist(x, y + 1);
        const dBR = sampleDist(x + 1, y + 1);

        const gx = dTR + 2 * dR + dBR - (dTL + 2 * dL + dBL);
        const gy = dBL + 2 * dB + dBR - (dTL + 2 * dT + dTR);
        const gLen = Math.hypot(gx, gy);
        const nx = gLen > 1e-4 ? -gx / gLen : 0;
        const ny = gLen > 1e-4 ? -gy / gLen : -1;

        let lx = dirLx;
        let ly = dirLy;
        if (lightMode === "point") {
          const dx = lightPx - x;
          const dy = lightPy - y;
          const len = Math.max(1e-4, Math.hypot(dx, dy));
          lx = dx / len;
          ly = dy / len;
        }

        const dot = nx * lx + ny * ly;
        const facing = clamp01((dot + wrap) / wrapNorm);

        let edgeFactor = 0;
        if (d <= rimW + 0.5) {
          const normDist = clamp01((d - 1) / Math.max(0.5, rimW));
          edgeFactor =
            softness <= 0
              ? normDist <= 1
                ? 1
                : 0
              : normDist <= 1 - softness
                ? 1
                : smoothstep(clamp01((1 - normDist) / softness));
        }

        const rimVal = clamp01(edgeFactor * facing * intensity);

        if (outputMode === "rim") {
          if (rimVal <= 0.004) continue;
          const b = unitToByte(rimVal);
          out[o] = b;
          out[o + 1] = b;
          out[o + 2] = b;
          out[o + 3] = unitToByte(rimVal * (sa / 255));
          continue;
        }

        const away = clamp01((-dot + 0.1) * 0.65) * shadowStrength;

        if (outputMode === "shade") {
          const depthDecay = Math.exp(-Math.max(0, d - 1) / Math.max(3, rimW * 2.5));
          const shade = clamp01(
            0.35 + depthDecay * facing * 0.42 + rimVal * 0.48 - away * 0.38,
          );
          const b = unitToByte(shade);
          out[o] = b;
          out[o + 1] = b;
          out[o + 2] = b;
          out[o + 3] = sa;
          continue;
        }

        // composite: lift RGB on sunlit rim and darken shadow side while keeping alpha intact
        const darkMul = 1 - away * 0.55;
        const r = clamp01((src[o]! / 255) * darkMul + rimVal * (1 - (src[o]! / 255) * 0.55));
        const g = clamp01((src[o + 1]! / 255) * darkMul + rimVal * (1 - (src[o + 1]! / 255) * 0.55));
        const b = clamp01((src[o + 2]! / 255) * darkMul + rimVal * (1 - (src[o + 2]! / 255) * 0.65));
        out[o] = unitToByte(r);
        out[o + 1] = unitToByte(g);
        out[o + 2] = unitToByte(b);
        out[o + 3] = sa;
      }
    }

    return out;
  },
};

export const normalLightNode: NodeSpec = {
  type: "normalLight",
  summary:
    "Derive 3D bevel and luminance-relief surface normals on a 2D pixel sprite and apply directional or point lighting with optional posterized pixel-art light banding.",
  inputs: [{ name: "image", description: "Source RGBA8 sprite or relief image." }],
  params: [
    {
      name: "lightMode",
      type: "enum",
      default: "directional",
      values: ["directional", "point"],
      unit: "none",
      animatable: false,
      description: "directional shines uniformly from angle/elevation; point shines from (lightX, lightY, lightZ).",
    },
    {
      name: "angle",
      type: "number",
      default: -135,
      min: -360,
      max: 360,
      unit: "deg",
      animatable: true,
      description: "Azimuthal direction toward light source in degrees (-135 = upper-left).",
    },
    {
      name: "elevation",
      type: "number",
      default: 42,
      min: 5,
      max: 85,
      unit: "deg",
      animatable: true,
      description: "Light elevation angle above the 2D canvas plane in directional mode.",
    },
    {
      name: "lightX",
      type: "number",
      default: 0.25,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized point light X coordinate.",
    },
    {
      name: "lightY",
      type: "number",
      default: 0.25,
      min: -0.5,
      max: 1.5,
      unit: "norm",
      animatable: true,
      description: "Normalized point light Y coordinate.",
    },
    {
      name: "lightZ",
      type: "number",
      default: 0.35,
      min: 0.05,
      max: 2,
      unit: "norm",
      animatable: true,
      description: "Point light height above canvas as fraction of shorter canvas side.",
    },
    {
      name: "bevelWidth",
      type: "integer",
      default: 6,
      min: 1,
      max: 32,
      unit: "px",
      animatable: false,
      description: "Silhouette bevel ramp width in pixels derived from the exact interior distance field.",
    },
    {
      name: "bevelProfile",
      type: "enum",
      default: "circular",
      values: ["circular", "smooth", "linear"],
      unit: "none",
      animatable: false,
      description: "Cross-section dome curve of the bevel heightmap (circular = round dome, smooth = S-curve, linear = faceted).",
    },
    {
      name: "bumpStrength",
      type: "number",
      default: 0.5,
      min: 0,
      max: 3,
      unit: "factor",
      animatable: true,
      description: "Micro-surface height relief strength derived from source pixel luminance.",
    },
    {
      name: "ambient",
      type: "number",
      default: 0.36,
      min: 0,
      max: 1,
      unit: "factor",
      animatable: true,
      description: "Base ambient illumination level.",
    },
    {
      name: "diffuse",
      type: "number",
      default: 0.85,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: true,
      description: "Lambertian diffuse shading strength.",
    },
    {
      name: "specular",
      type: "number",
      default: 0.3,
      min: 0,
      max: 2,
      unit: "factor",
      animatable: true,
      description: "Blinn-Phong specular highlight intensity.",
    },
    {
      name: "shininess",
      type: "number",
      default: 16,
      min: 2,
      max: 64,
      unit: "power",
      animatable: false,
      description: "Specular tightness exponent.",
    },
    {
      name: "bands",
      type: "integer",
      default: 4,
      min: 0,
      max: 16,
      unit: "bands",
      animatable: false,
      description:
        "Posterized pixel-art light banding (0 or 1 = smooth continuous lighting; 2..16 = crisp stepped pixel light bands).",
    },
    {
      name: "outputMode",
      type: "enum",
      default: "lit",
      values: ["lit", "lightMask", "normalMap"],
      unit: "none",
      animatable: false,
      description:
        "lit modulates input RGB with banded diffuse + specular lighting; lightMask emits grayscale illumination; normalMap emits tangent-space RGB normals.",
    },
  ],
  run(inputs, params, ctx) {
    const src = inputs.image!;
    const { width, height, shortSide } = getContextDims(ctx);
    const out = createEmptyImage(width, height);

    const lightMode = params.lightMode as string;
    const azRad = (params.angle as number) * DEG_TO_RAD;
    const elRad = (params.elevation as number) * DEG_TO_RAD;
    const cosEl = Math.cos(elRad);
    const dirLx = Math.cos(azRad) * cosEl;
    const dirLy = Math.sin(azRad) * cosEl;
    const dirLz = Math.sin(elRad);

    const lightPx = (params.lightX as number) * Math.max(1, width - 1);
    const lightPy = (params.lightY as number) * Math.max(1, height - 1);
    const lightPz = (params.lightZ as number) * shortSide;

    const bevelWidth = params.bevelWidth as number;
    const bevelProfile = params.bevelProfile as string;
    const bumpStrength = params.bumpStrength as number;
    const ambient = params.ambient as number;
    const diffuse = params.diffuse as number;
    const specular = params.specular as number;
    const shininess = params.shininess as number;
    const bands = params.bands as number;
    const outputMode = params.outputMode as string;

    const pixelCount = width * height;
    const solid = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      solid[i] = src[i * 4 + 3]! >= 16 ? 1 : 0;
    }

    const dist = computeInteriorDistanceField(solid, width, height);
    const heightField = new Float32Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      if (solid[i] === 0) continue;
      const t = clamp01(dist[i]! / Math.max(1, bevelWidth));
      let hVal: number;
      if (bevelProfile === "circular") {
        const u = 1 - t;
        hVal = Math.sqrt(Math.max(0, 1 - u * u));
      } else if (bevelProfile === "smooth") {
        hVal = smoothstep(t);
      } else {
        hVal = t;
      }
      const o = i * 4;
      const lum = luminance(src[o]!, src[o + 1]!, src[o + 2]!);
      heightField[i] = hVal * bevelWidth * 0.55 + lum * bumpStrength * 2.2;
    }

    const sampleH = (x: number, y: number): number => {
      const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
      const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
      return heightField[cy * width + cx]!;
    };

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const o = idx * 4;
        const sa = src[o + 3]!;
        if (sa === 0 || solid[idx] === 0) continue;

        const hL = sampleH(x - 1, y);
        const hR = sampleH(x + 1, y);
        const hU = sampleH(x, y - 1);
        const hD = sampleH(x, y + 1);
        const hTL = sampleH(x - 1, y - 1);
        const hTR = sampleH(x + 1, y - 1);
        const hBL = sampleH(x - 1, y + 1);
        const hBR = sampleH(x + 1, y + 1);

        const dHx = (hTR + 2 * hR + hBR - (hTL + 2 * hL + hBL)) * 0.25;
        const dHy = (hBL + 2 * hD + hBR - (hTL + 2 * hU + hTR)) * 0.25;
        let nx = -dHx;
        let ny = -dHy;
        let nz = 1;
        const nLen = Math.hypot(nx, ny, nz);
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;

        if (outputMode === "normalMap") {
          out[o] = unitToByte(0.5 + 0.5 * nx);
          out[o + 1] = unitToByte(0.5 - 0.5 * ny);
          out[o + 2] = unitToByte(0.5 + 0.5 * nz);
          out[o + 3] = sa;
          continue;
        }

        let lx = dirLx;
        let ly = dirLy;
        let lz = dirLz;
        let atten = 1;
        if (lightMode === "point") {
          const dx = lightPx - x;
          const dy = lightPy - y;
          const dz = lightPz;
          const d3 = Math.max(1e-4, Math.hypot(dx, dy, dz));
          lx = dx / d3;
          ly = dy / d3;
          lz = dz / d3;
          atten = clamp01(1 / (1 + (d3 / Math.max(8, shortSide * 0.85)) ** 2 * 0.65));
        }

        const ndotl = Math.max(0, nx * lx + ny * ly + nz * lz);
        // Half-vector with view V = (0, 0, 1)
        const hx = lx;
        const hy = ly;
        const hz = lz + 1;
        const hLen = Math.max(1e-4, Math.hypot(hx, hy, hz));
        const ndoth = Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen);

        let diffTerm = ndotl * diffuse * atten;
        let specTerm = ndotl > 0 && specular > 0 ? Math.pow(ndoth, shininess) * specular * atten : 0;

        if (bands >= 2) {
          // Pixel Composer posterized light banding (ceil(v * bands) / bands)
          diffTerm = Math.ceil(clamp01(diffTerm) * bands) / bands * Math.max(1, diffuse);
          if (specTerm > 0) {
            specTerm = Math.floor(clamp01(specTerm) * Math.max(2, Math.round(bands * 0.5)) + 0.45) /
              Math.max(2, Math.round(bands * 0.5));
          }
        }

        const totalLight = ambient + diffTerm;
        if (outputMode === "lightMask") {
          const m = unitToByte(clamp01(totalLight * 0.75 + specTerm * 0.5));
          out[o] = m;
          out[o + 1] = m;
          out[o + 2] = m;
          out[o + 3] = sa;
          continue;
        }

        const r = clamp01((src[o]! / 255) * totalLight + specTerm * 0.65);
        const g = clamp01((src[o + 1]! / 255) * totalLight + specTerm * 0.65);
        const b = clamp01((src[o + 2]! / 255) * totalLight + specTerm * 0.65);
        out[o] = unitToByte(r);
        out[o + 1] = unitToByte(g);
        out[o + 2] = unitToByte(b);
        out[o + 3] = sa;
      }
    }

    return out;
  },
};
