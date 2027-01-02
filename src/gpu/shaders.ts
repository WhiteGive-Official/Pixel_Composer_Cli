export const WORKGROUP_X = 8;
export const WORKGROUP_Y = 8;

/**
 * Exact integer RGBA8 paletteMap compute shader.
 *
 * Packing convention (little-endian RGBA8 matching Uint8Array):
 *   pixel = r | (g << 8) | (b << 16) | (a << 24)
 *   pal   = r | (g << 8) | (b << 16)
 *
 * Distance formulas match CPU src/nodes/palette.ts identically:
 *   rgb:     dr*dr + dg*dg + db*db                        (<= 195,075)
 *   redmean: 512 * [(2 + rm/256)*dr^2 + 4*dg^2 + (2 + (255-rm)/256)*db^2]
 *          = (1024 + r + pr)*dr^2 + 2048*dg^2 + (1534 - r - pr)*db^2
 *                                                          (<= 332,667,900 < u32::MAX)
 *
 * Strict '<' guarantees equidistant ties deterministically pick the smallest index.
 */
export const PALETTE_MAP_WGSL = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  paletteLen: u32,
  metric: u32, // 0 = rgb, 1 = redmean
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> src: array<u32>;
@group(0) @binding(2) var<storage, read> palette: array<u32>;
@group(0) @binding(3) var<storage, read_write> dst: array<u32>;

@compute @workgroup_size(${WORKGROUP_X}, ${WORKGROUP_Y})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let idx = gid.y * params.width + gid.x;
  let pixel = src[idx];
  let a = (pixel >> 24u) & 255u;
  if (a == 0u) {
    dst[idx] = 0u;
    return;
  }

  let r = pixel & 255u;
  let g = (pixel >> 8u) & 255u;
  let b = (pixel >> 16u) & 255u;

  var bestIdx: u32 = 0u;
  var bestDist: u32 = 4294967295u;
  let palLen = params.paletteLen;
  let useRedmean = params.metric == 1u;

  for (var i: u32 = 0u; i < palLen; i = i + 1u) {
    let c = palette[i];
    let pr = c & 255u;
    let pg = (c >> 8u) & 255u;
    let pb = (c >> 16u) & 255u;

    let dr_i = i32(r) - i32(pr);
    let dg_i = i32(g) - i32(pg);
    let db_i = i32(b) - i32(pb);

    let dr2 = u32(dr_i * dr_i);
    let dg2 = u32(dg_i * dg_i);
    let db2 = u32(db_i * db_i);

    var dist: u32;
    if (useRedmean) {
      let rSum = r + pr;
      dist = (1024u + rSum) * dr2 + 2048u * dg2 + (1534u - rSum) * db2;
    } else {
      dist = dr2 + dg2 + db2;
    }

    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
      if (dist == 0u) {
        break;
      }
    }
  }

  let mapped = palette[bestIdx] & 0x00FFFFFFu;
  dst[idx] = mapped | (a << 24u);
}
`;

/**
 * Exact integer RGBA8 paletteCycle compute shader.
 *
 * Host precomputes:
 *   segLen   = effEnd - rangeStart + 1
 *   shiftMod = ((totalShift % segLen) + segLen) % segLen   (in [0, segLen - 1])
 *
 * Duplicate colors pick the first (smallest) matching palette index, matching CPU.
 */
export const PALETTE_CYCLE_WGSL = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  paletteLen: u32,
  rangeStart: u32,
  rangeEnd: u32,
  segLen: u32,
  shiftMod: u32,
  exactMatch: u32, // 0 = snap nearest rgb, 1 = keep unmatched rgb
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> src: array<u32>;
@group(0) @binding(2) var<storage, read> palette: array<u32>;
@group(0) @binding(3) var<storage, read_write> dst: array<u32>;

@compute @workgroup_size(${WORKGROUP_X}, ${WORKGROUP_Y})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let idx = gid.y * params.width + gid.x;
  let pixel = src[idx];
  let a = (pixel >> 24u) & 255u;
  if (a == 0u) {
    dst[idx] = 0u;
    return;
  }

  let rgb = pixel & 0x00FFFFFFu;
  let r = pixel & 255u;
  let g = (pixel >> 8u) & 255u;
  let b = (pixel >> 16u) & 255u;
  let palLen = params.paletteLen;

  var found = false;
  var matchedIdx: u32 = 0u;

  for (var i: u32 = 0u; i < palLen; i = i + 1u) {
    if ((palette[i] & 0x00FFFFFFu) == rgb) {
      found = true;
      matchedIdx = i;
      break;
    }
  }

  if (!found) {
    if (params.exactMatch == 1u) {
      dst[idx] = pixel;
      return;
    }
    var bestIdx: u32 = 0u;
    var bestDist: u32 = 4294967295u;
    for (var i: u32 = 0u; i < palLen; i = i + 1u) {
      let c = palette[i];
      let dr_i = i32(r) - i32(c & 255u);
      let dg_i = i32(g) - i32((c >> 8u) & 255u);
      let db_i = i32(b) - i32((c >> 16u) & 255u);
      let dist = u32(dr_i * dr_i + dg_i * dg_i + db_i * db_i);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist == 0u) {
          break;
        }
      }
    }
    matchedIdx = bestIdx;
  }

  if (matchedIdx < params.rangeStart || matchedIdx > params.rangeEnd) {
    let kept = palette[matchedIdx] & 0x00FFFFFFu;
    dst[idx] = kept | (a << 24u);
    return;
  }

  let rel = matchedIdx - params.rangeStart;
  let targetIdx = params.rangeStart + ((rel + params.shiftMod) % params.segLen);
  let mapped = palette[targetIdx] & 0x00FFFFFFu;
  dst[idx] = mapped | (a << 24u);
}
`;

/**
 * Exact integer RGBA8 outline compute shader.
 *
 * Host computes lum, alphaByte, threshByte, dirCode, and sel256 identically to CPU src/nodes/effects.ts.
 * Supports outside/inside outlines, offset ring gaps, 8-sector compass directions, selective neighbor
 * tinting (sel-out), and outlineOnly isolation with 100% byte-for-byte CPU parity.
 */
export const OUTLINE_WGSL = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  radius: i32,
  offset: i32,
  lum: u32,
  alphaByte: u32,
  threshByte: u32,
  useEight: u32,    // 0 = 4-way Manhattan, 1 = 8-way Chebyshev
  inside: u32,      // 0 = outside, 1 = inside
  dirCode: u32,     // 0=all, 1=top, 2=bottom, 3=left, 4=right, 5=noBottom, 6=topLeft, 7=bottomRight
  sel256: u32,      // 0..256 selective neighbor RGB mix
  outlineOnly: u32, // 0 = composite with source, 1 = isolated outline
};

fn isDirAllowed(dx: i32, dy: i32, inside: bool, dirCode: u32) -> bool {
  if (dirCode == 0u) {
    return true;
  }
  let nx = select(-dx, dx, inside);
  let ny = select(-dy, dy, inside);
  let absNx = select(-nx, nx, nx >= 0);
  let absNy = select(-ny, ny, ny >= 0);

  if (dirCode == 1u) {
    return ny < 0 && absNy >= absNx;
  }
  if (dirCode == 2u) {
    return ny > 0 && absNy >= absNx;
  }
  if (dirCode == 3u) {
    return nx < 0 && absNx >= absNy;
  }
  if (dirCode == 4u) {
    return nx > 0 && absNx >= absNy;
  }
  if (dirCode == 5u) {
    return !(ny > 0 && absNy > absNx);
  }
  if (dirCode == 6u) {
    return nx <= 0 && ny <= 0;
  }
  if (dirCode == 7u) {
    return nx >= 0 && ny >= 0;
  }
  return true;
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> src: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst: array<u32>;

@compute @workgroup_size(${WORKGROUP_X}, ${WORKGROUP_Y})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let x = i32(gid.x);
  let y = i32(gid.y);
  let w = i32(params.width);
  let h = i32(params.height);
  let idx = gid.y * params.width + gid.x;
  let pixel = src[idx];
  let r0 = pixel & 255u;
  let g0 = (pixel >> 8u) & 255u;
  let b0 = (pixel >> 16u) & 255u;
  let a0 = (pixel >> 24u) & 255u;

  let outlineOnly = params.outlineOnly == 1u;
  let bgPixel = select(pixel, 0u, outlineOnly);

  if (params.alphaByte == 0u) {
    dst[idx] = bgPixel;
    return;
  }

  let inside = params.inside == 1u;
  let thresh = params.threshByte;
  if ((!inside && a0 >= thresh) || (inside && a0 < thresh)) {
    dst[idx] = bgPixel;
    return;
  }

  let maxR = params.offset + params.radius;
  let useEight = params.useEight == 1u;
  var bestMetric: i32 = 999999;
  var bestEuclid: i32 = 999999;
  var nearR: u32 = r0;
  var nearG: u32 = g0;
  var nearB: u32 = b0;

  for (var dy: i32 = -maxR; dy <= maxR; dy = dy + 1) {
    let absDy = select(-dy, dy, dy >= 0);
    let ny = y + dy;
    for (var dx: i32 = -maxR; dx <= maxR; dx = dx + 1) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let absDx = select(-dx, dx, dx >= 0);
      let cheb = select(absDy, absDx, absDx > absDy);
      let metric = select(absDx + absDy, cheb, useEight);
      if (metric > maxR) {
        continue;
      }
      if (!isDirAllowed(dx, dy, inside, params.dirCode)) {
        continue;
      }

      let nx = x + dx;
      if (!inside) {
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) {
          continue;
        }
        let np = src[u32(ny * w + nx)];
        let na = (np >> 24u) & 255u;
        if (na < thresh) {
          continue;
        }
        let euclid = dx * dx + dy * dy;
        if (metric < bestMetric || (metric == bestMetric && euclid < bestEuclid)) {
          bestMetric = metric;
          bestEuclid = euclid;
          nearR = np & 255u;
          nearG = (np >> 8u) & 255u;
          nearB = (np >> 16u) & 255u;
        }
      } else {
        var isBg = true;
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
          let na = (src[u32(ny * w + nx)] >> 24u) & 255u;
          isBg = na < thresh;
        }
        if (!isBg) {
          continue;
        }
        let euclid = dx * dx + dy * dy;
        if (metric < bestMetric || (metric == bestMetric && euclid < bestEuclid)) {
          bestMetric = metric;
          bestEuclid = euclid;
        }
      }
    }
  }

  if (bestMetric > params.offset && bestMetric <= maxR) {
    let sel = params.sel256;
    let invSel = 256u - sel;
    let lum = params.lum & 255u;
    let outR = ((nearR * sel + lum * invSel + 128u) >> 8u) & 255u;
    let outG = ((nearG * sel + lum * invSel + 128u) >> 8u) & 255u;
    let outB = ((nearB * sel + lum * invSel + 128u) >> 8u) & 255u;
    let alphaByte = params.alphaByte & 255u;

    if (inside && !outlineOnly) {
      let invA = 255u - alphaByte;
      let cR = ((outR * alphaByte + r0 * invA + 127u) / 255u) & 255u;
      let cG = ((outG * alphaByte + g0 * invA + 127u) / 255u) & 255u;
      let cB = ((outB * alphaByte + b0 * invA + 127u) / 255u) & 255u;
      dst[idx] = cR | (cG << 8u) | (cB << 16u) | (a0 << 24u);
    } else if (inside && outlineOnly) {
      let effA = ((a0 * alphaByte + 127u) / 255u) & 255u;
      dst[idx] = outR | (outG << 8u) | (outB << 16u) | (effA << 24u);
    } else {
      dst[idx] = outR | (outG << 8u) | (outB << 16u) | (alphaByte << 24u);
    }
  } else {
    dst[idx] = bgPixel;
  }
}
`;
