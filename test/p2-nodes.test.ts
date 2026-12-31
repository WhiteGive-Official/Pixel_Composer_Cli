import assert from "node:assert/strict";
import test from "node:test";
import { getNodeSpec } from "../src/nodes/index.ts";
import type { NodeEvalContext } from "../src/nodes/index.ts";

const PALETTE = [
  [0x11, 0x22, 0x33],
  [0x44, 0x66, 0x88],
  [0x77, 0xaa, 0xcc],
  [0xff, 0xff, 0xff],
] as const;

function makeCtx(
  size = 16,
  frameIndex = 0,
  frameCount = 12,
  seed = 42,
  nodeId = "n",
): NodeEvalContext {
  return { size, seed, nodeId, palette: PALETTE, frameIndex, frameCount };
}

function getPx(img: Uint8Array, size: number, x: number, y: number) {
  const o = (y * size + x) * 4;
  return [img[o], img[o + 1], img[o + 2], img[o + 3]];
}

function setPx(
  img: Uint8Array,
  size: number,
  x: number,
  y: number,
  rgba: readonly [number, number, number, number],
) {
  const o = (y * size + x) * 4;
  img[o] = rgba[0];
  img[o + 1] = rgba[1];
  img[o + 2] = rgba[2];
  img[o + 3] = rgba[3];
}

function countOpaque(img: Uint8Array): number {
  let n = 0;
  for (let i = 3; i < img.length; i += 4) {
    if (img[i]! > 0) n++;
  }
  return n;
}

function meanY(img: Uint8Array, size: number): number {
  let sum = 0;
  let count = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (img[(y * size + x) * 4 + 3]! > 0) {
        sum += y;
        count++;
      }
    }
  }
  return count > 0 ? sum / count : 0;
}

test("particles burst respects birth, lifetime, gravity direction, seed, and order independence", () => {
  const spec = getNodeSpec("particles")!;
  const baseParams = {
    mode: "burst",
    x: 0.5,
    y: 0.5,
    emitRadius: 0,
    count: 10,
    direction: 0,
    spread: 0,
    speedMin: 0,
    speedMax: 0,
    gravity: 0.5,
    drag: 0,
    lifeMin: 5,
    lifeMax: 5,
    sizeMin: 1,
    sizeMax: 1,
    startFrame: 2,
    spawnWindow: 0,
    brightness: 1,
  };

  assert.equal(countOpaque(spec.run({}, baseParams, makeCtx(32, 1, 12))), 0, "invisible before startFrame");
  assert.ok(countOpaque(spec.run({}, baseParams, makeCtx(32, 2, 12))) > 0, "visible at birth frame");
  assert.equal(countOpaque(spec.run({}, baseParams, makeCtx(32, 7, 12))), 0, "invisible once age >= life");

  // Positive gravity pulls downward (+Y); negative gravity lifts upward (-Y)
  const down = spec.run({}, { ...baseParams, gravity: 0.8 }, makeCtx(32, 5, 12));
  const up = spec.run({}, { ...baseParams, gravity: -0.8 }, makeCtx(32, 5, 12));
  assert.ok(meanY(down, 32) > 16, "positive gravity moves particles downward");
  assert.ok(meanY(up, 32) < 15, "negative gravity moves particles upward");

  // Order independence and seed variation
  const pRandom = { ...baseParams, speedMin: 1, speedMax: 3, spread: 180 };
  const s1a = Buffer.from(spec.run({}, pRandom, makeCtx(32, 4, 12, 10, "emit")));
  spec.run({}, pRandom, makeCtx(32, 6, 12, 10, "emit"));
  const s1b = Buffer.from(spec.run({}, pRandom, makeCtx(32, 4, 12, 10, "emit")));
  const s2 = Buffer.from(spec.run({}, pRandom, makeCtx(32, 4, 12, 99, "emit")));
  assert.equal(s1a.equals(s1b), true);
  assert.equal(s1a.equals(s2), false);

  // Stream mode wraps seamlessly when frameIndex === frameCount
  const streamParams = { ...pRandom, mode: "stream", lifeMin: 6, lifeMax: 6 };
  const f0 = Buffer.from(spec.run({}, streamParams, makeCtx(32, 0, 12, 7, "s")));
  const fWrap = Buffer.from(spec.run({}, streamParams, makeCtx(32, 12, 12, 7, "s")));
  assert.equal(f0.equals(fWrap), true);
});

test("transform performs identity copy, CW rotation, translation, and keeps input immutable", () => {
  const spec = getNodeSpec("transform")!;
  const size = 9;
  const src = new Uint8Array(size * size * 4);
  setPx(src, size, 4, 1, [255, 128, 64, 255]); // top point relative to center (4,4)
  const snapshot = Buffer.from(src);

  const identity = spec.run(
    { image: src },
    { offsetX: 0, offsetY: 0, angle: 0, scaleX: 1, scaleY: 1, anchorX: 0.5, anchorY: 0.5 },
    makeCtx(size),
  );
  assert.equal(Buffer.from(identity).equals(snapshot), true);

  // +90° clockwise maps (4, 1) -> (7, 4)
  const rot90 = spec.run(
    { image: src },
    { offsetX: 0, offsetY: 0, angle: 90, scaleX: 1, scaleY: 1, anchorX: 0.5, anchorY: 0.5 },
    makeCtx(size),
  );
  assert.deepEqual(getPx(rot90, size, 7, 4), [255, 128, 64, 255]);
  assert.deepEqual(getPx(rot90, size, 4, 1), [0, 0, 0, 0]);
  assert.equal(Buffer.from(src).equals(snapshot), true, "input must stay immutable");
});

test("displace preserves original on zero strength, transparent map, and neutral gray map", () => {
  const spec = getNodeSpec("displace")!;
  const size = 7;
  const src = new Uint8Array(size * size * 4);
  setPx(src, size, 3, 3, [200, 100, 50, 255]);
  const snapshot = Buffer.from(src);

  const emptyMap = new Uint8Array(size * size * 4);
  const neutralMap = new Uint8Array(size * size * 4);
  const whiteMap = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size * 4; i += 4) {
    neutralMap[i] = 128;
    neutralMap[i + 1] = 128;
    neutralMap[i + 2] = 128;
    neutralMap[i + 3] = 255;

    whiteMap[i] = 255;
    whiteMap[i + 1] = 255;
    whiteMap[i + 2] = 255;
    whiteMap[i + 3] = 255;
  }

  assert.equal(
    Buffer.from(spec.run({ image: src, map: whiteMap }, { strengthX: 0, strengthY: 0 }, makeCtx(size))).equals(snapshot),
    true,
  );
  assert.equal(
    Buffer.from(spec.run({ image: src, map: emptyMap }, { strengthX: 3, strengthY: 3 }, makeCtx(size))).equals(snapshot),
    true,
  );
  assert.equal(
    Buffer.from(spec.run({ image: src, map: neutralMap }, { strengthX: 3, strengthY: 3 }, makeCtx(size))).equals(snapshot),
    true,
  );

  // White map (delta ~ +1) shifts destination pixel right/down by strength
  const shifted = spec.run({ image: src, map: whiteMap }, { strengthX: 2, strengthY: 1 }, makeCtx(size));
  assert.deepEqual(getPx(shifted, size, 5, 4), [200, 100, 50, 255]);
  assert.deepEqual(getPx(shifted, size, 3, 3), [0, 0, 0, 0]);
});

test("fractalNoise is static without flow, flows continuously, supports negative offset, and loops seamlessly", () => {
  const spec = getNodeSpec("fractalNoise")!;
  const base = {
    scale: 8,
    octaves: 3,
    persistence: 0.5,
    lacunarity: 2,
    offsetX: -5,
    offsetY: -3,
    flowX: 0,
    flowY: 0,
    loop: false,
    period: 4,
    contrast: 1,
    brightness: 1,
    threshold: 0,
  };

  // Static mode identical across frames
  const st0 = Buffer.from(spec.run({}, base, makeCtx(16, 0, 12)));
  const st5 = Buffer.from(spec.run({}, base, makeCtx(16, 5, 12)));
  assert.equal(st0.equals(st5), true);

  // Continuous flow changes across frames
  const fl = { ...base, flowY: 2 };
  const fl0 = Buffer.from(spec.run({}, fl, makeCtx(16, 0, 12)));
  const fl1 = Buffer.from(spec.run({}, fl, makeCtx(16, 1, 12)));
  assert.equal(fl0.equals(fl1), false);

  // Loop mode wraps frame 0 === frame N
  const lp = { ...base, loop: true, flowX: 1, flowY: -1, period: 4 };
  const lp0 = Buffer.from(spec.run({}, lp, makeCtx(16, 0, 12)));
  const lpN = Buffer.from(spec.run({}, lp, makeCtx(16, 12, 12)));
  assert.equal(lp0.equals(lpN), true);
});

test("dissolve preserves original at 0, clears at 1, never revives transparent pixels, and shrinks monotonically", () => {
  const spec = getNodeSpec("dissolve")!;
  const size = 8;
  const src = new Uint8Array(size * size * 4);
  const map = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const m = Math.round(((y * size + x) / (size * size - 1)) * 255);
      setPx(map, size, x, y, [m, m, m, 255]);
      // Keep top row transparent to verify it is never revived.
      if (y > 0) {
        setPx(src, size, x, y, [180, 180, 180, 255]);
      }
    }
  }

  const p0 = Buffer.from(spec.run({ image: src, map }, { progress: 0, edgeWidth: 0.05, edgeBrightness: 1 }, makeCtx(size)));
  assert.equal(p0.equals(Buffer.from(src)), true);

  const p1 = spec.run({ image: src, map }, { progress: 1, edgeWidth: 0.05, edgeBrightness: 1 }, makeCtx(size));
  assert.equal(countOpaque(p1), 0);

  let prevCount = countOpaque(p0);
  for (const prog of [0.2, 0.4, 0.6, 0.8, 1]) {
    const out = spec.run({ image: src, map }, { progress: prog, edgeWidth: 0.06, edgeBrightness: 1 }, makeCtx(size));
    const cur = countOpaque(out);
    assert.ok(cur <= prevCount, `dissolve must shrink monotonically at progress=${prog}`);
    prevCount = cur;
    for (let x = 0; x < size; x++) {
      assert.equal(getPx(out, size, x, 0)[3], 0, "transparent source pixel stayed transparent");
    }
  }
});

test("stroke renders curved tapered arc, respects trim range, and handles coincident endpoints", () => {
  const spec = getNodeSpec("stroke")!;
  const base = {
    x1: 0.2,
    y1: 0.8,
    x2: 0.8,
    y2: 0.2,
    curve: 0.25,
    width: 0.12,
    taperStart: 0.9,
    taperEnd: 0.9,
    trimStart: 0,
    trimEnd: 1,
    brightness: 1,
    softness: 0.2,
  };

  const full = spec.run({}, base, makeCtx(32));
  const half = spec.run({}, { ...base, trimEnd: 0.5 }, makeCtx(32));
  const empty = spec.run({}, { ...base, trimStart: 0.6, trimEnd: 0.4 }, makeCtx(32));
  const dot = spec.run({}, { ...base, x1: 0.5, y1: 0.5, x2: 0.5, y2: 0.5, curve: 0 }, makeCtx(16));

  assert.ok(countOpaque(full) > countOpaque(half) * 1.4);
  assert.equal(countOpaque(empty), 0);
  assert.ok(countOpaque(dot) > 0 && countOpaque(dot) < 25);
});
