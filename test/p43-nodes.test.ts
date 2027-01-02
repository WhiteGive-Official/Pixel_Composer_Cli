import assert from "node:assert/strict";
import test from "node:test";
import { getNodeSpec, listNodeTypes } from "../src/nodes/index.ts";
import { RecipeValidationError, parseRecipe } from "../src/recipe.ts";

const PALETTE = ["#111122", "#335588", "#66BBDD", "#FFFFFF"] as const;
const PALETTE_RGB: readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] = [
  [0x11, 0x11, 0x22],
  [0x33, 0x55, 0x88],
  [0x66, 0xbb, 0xdd],
  [0xff, 0xff, 0xff],
];

function makeCtx(width: number, height: number, seed = 42, nodeId = "n", frameIndex = 0, frameCount = 12) {
  return {
    size: Math.min(width, height),
    width,
    height,
    seed,
    nodeId,
    palette: PALETTE_RGB,
    frameIndex,
    frameCount,
  };
}

function getPx(buf: Uint8Array, w: number, x: number, y: number): [number, number, number, number] {
  const o = (y * w + x) * 4;
  return [buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!];
}

test("all 44 built-in nodes are registered with complete metadata and reject invalid params", () => {
  const types = listNodeTypes().map((n) => n.type).sort();
  assert.equal(types.length, 44);
  for (const t of ["posterize", "levels", "gradient", "cellular", "ripples", "sparkle"]) {
    assert.ok(types.includes(t), `missing new node ${t}`);
    const spec = getNodeSpec(t)!;
    assert.ok(spec.summary.length > 10);
    assert.ok(spec.params.length >= 3);
  }

  const badRecipes: Array<[string, Record<string, unknown>, RegExp]> = [
    ["posterize", { levels: 1 }, /between 2 and 16/],
    ["levels", { gamma: 0 }, /between 0.1 and 5/],
    ["gradient", { mode: "conic" }, /linear, radial/],
    ["cellular", { metric: "f3" }, /f1, f2, edge/],
    ["ripples", { count: 20 }, /between 1 and 16/],
    ["sparkle", { points: "six" }, /four, eight/],
  ];
  for (const [type, params, pat] of badRecipes) {
    const spec = getNodeSpec(type)!;
    const inputs = Object.fromEntries(spec.inputs.map((p) => [p.name, "base"]));
    const nodes: Array<Record<string, unknown>> = [];
    if (spec.inputs.length > 0) nodes.push({ id: "base", type: "circle" });
    nodes.push({ id: "bad", type, ...(spec.inputs.length > 0 ? { inputs } : {}), params });
    assert.throws(
      () =>
        parseRecipe({
          effect: "graph",
          size: 32,
          frames: 8,
          fps: 12,
          seed: 1,
          palette: [...PALETTE],
          nodes,
          output: "bad",
        }),
      (err) => {
        assert.ok(err instanceof RecipeValidationError);
        assert.match(err.message, pat);
        return true;
      },
    );
  }
});

test("posterize quantizes RGB bands cleanly, preserves alpha, and supports dither", () => {
  const src = new Uint8Array(4 * 1 * 4);
  src.set([
    0, 0, 0, 255,
    100, 100, 100, 128,
    200, 200, 200, 0, // transparent pixel preserved
    255, 255, 255, 255,
  ]);
  const spec = getNodeSpec("posterize")!;
  const out = spec.run({ image: src }, { levels: 3, gamma: 1, dither: false }, makeCtx(4, 1));
  assert.deepEqual(getPx(out, 4, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(getPx(out, 4, 1, 0), [128, 128, 128, 128]); // alpha preserved!
  assert.deepEqual(getPx(out, 4, 2, 0), [0, 0, 0, 0]);
  assert.deepEqual(getPx(out, 4, 3, 0), [255, 255, 255, 255]);

  const grad = new Uint8Array(16 * 1 * 4);
  for (let x = 0; x < 16; x++) {
    const v = Math.round((x / 15) * 255);
    grad.set([v, v, v, 255], x * 4);
  }
  const dithered = spec.run({ image: grad }, { levels: 3, gamma: 1, dither: true }, makeCtx(16, 1));
  const unique = new Set<number>();
  for (let x = 0; x < 16; x++) unique.add(getPx(dithered, 16, x, 0)[0]!);
  assert.deepEqual(Array.from(unique).sort((a, b) => a - b), [0, 128, 255]);
});

test("levels remaps black/white points, lifts midtones with gamma>1, and preserves alpha", () => {
  const src = new Uint8Array(3 * 1 * 4);
  src.set([
    51, 51, 51, 255,    // 0.2 -> clamped to outBlack (0)
    128, 128, 128, 180, // ~0.5 -> midtone lifted when gamma=2
    204, 204, 204, 0,   // transparent stays transparent
  ]);
  const out = getNodeSpec("levels")!.run(
    { image: src },
    { blackPoint: 0.2, whitePoint: 0.8, gamma: 2, outBlack: 0, outWhite: 1 },
    makeCtx(3, 1),
  );
  assert.deepEqual(getPx(out, 3, 0, 0), [0, 0, 0, 255]);
  const mid = getPx(out, 3, 1, 0);
  assert.ok(mid[0]! > 170, `gamma=2 should lift midtone, got ${mid[0]}`);
  assert.equal(mid[3], 180);
  assert.deepEqual(getPx(out, 3, 2, 0), [0, 0, 0, 0]);
});

test("gradient supports linear, circular radial on rectangular canvas, and repeat modes", () => {
  const spec = getNodeSpec("gradient")!;
  // Linear top->bottom (angle=90)
  const lin = spec.run(
    {},
    { mode: "linear", angle: 90, cx: 0.5, cy: 0.5, radius: 0.5, startValue: 0, endValue: 1, repeat: "clamp", alpha: 1 },
    makeCtx(8, 16),
  );
  assert.equal(getPx(lin, 8, 4, 0)[0], 0);
  assert.equal(getPx(lin, 8, 4, 15)[0], 255);

  // Radial keeps circular contour using shortSide on rectangular 16x32 (center is (7.5, 15.5))
  const rad = spec.run(
    {},
    { mode: "radial", angle: 0, cx: 0.5, cy: 0.5, radius: 0.25, startValue: 1, endValue: 0, repeat: "clamp", alpha: 1 },
    makeCtx(16, 32),
  );
  assert.equal(getPx(rad, 16, 7, 15)[0], getPx(rad, 16, 8, 16)[0]);
  assert.ok(getPx(rad, 16, 8, 16)[0]! > 200);
  assert.equal(getPx(rad, 16, 0, 0)[0], 0);
  // (+3.5, -0.5) and (-0.5, +3.5) from (7.5, 15.5) are equidistant -> circular
  assert.equal(getPx(rad, 16, 11, 15)[0], getPx(rad, 16, 7, 19)[0]);

  // Repeat wrap and mirror stay valid inside [0, 255]
  const wrapped = spec.run(
    {},
    { mode: "radial", angle: 0, cx: 0.5, cy: 0.5, radius: 0.2, startValue: 0, endValue: 1, repeat: "wrap", alpha: 1 },
    makeCtx(16, 16),
  );
  const mirrored = spec.run(
    {},
    { mode: "radial", angle: 0, cx: 0.5, cy: 0.5, radius: 0.2, startValue: 0, endValue: 1, repeat: "mirror", alpha: 1 },
    makeCtx(16, 16),
  );
  assert.ok(getPx(wrapped, 16, 0, 0)[0]! >= 0 && getPx(mirrored, 16, 0, 0)[0]! >= 0);
});

test("cellular noise is deterministic, supports edge metric, rectangular canvas, and periodic loop", () => {
  const spec = getNodeSpec("cellular")!;
  const params = {
    scale: 12,
    metric: "edge",
    jitter: 0.85,
    offsetX: 0,
    offsetY: 0,
    flowX: 1,
    flowY: 0,
    loop: true,
    period: 4,
    invert: true,
    contrast: 1.2,
    brightness: 1,
    threshold: 0,
  };
  const f0a = Buffer.from(spec.run({}, params, makeCtx(24, 48, 99, "cell", 0, 8)));
  const f0b = Buffer.from(spec.run({}, params, makeCtx(24, 48, 99, "cell", 0, 8)));
  const fWrapped = Buffer.from(spec.run({}, params, makeCtx(24, 48, 99, "cell", 8, 8)));
  const fMid = Buffer.from(spec.run({}, params, makeCtx(24, 48, 99, "cell", 4, 8)));

  assert.equal(f0a.equals(f0b), true);
  assert.equal(f0a.equals(fWrapped), true, "loop cellular must wrap seamlessly at period N");
  assert.equal(f0a.equals(fMid), false, "loop cellular must animate mid-cycle");
});

test("ripples renders staggered concentric rings deterministically, loops cleanly, and stays round on rectangular canvases", () => {
  const spec = getNodeSpec("ripples")!;
  const singleParams = {
    count: 1,
    cx: 0.5,
    cy: 0.5,
    spread: 0,
    minRadius: 0.1,
    maxRadius: 0.4,
    width: 0.06,
    taper: 0.4,
    stagger: 1,
    speed: 1,
    loop: true,
    centerDot: false,
    brightness: 1,
    softness: 0,
  };
  // Single ripple on 32x64 must stay round (bbox.width === bbox.height)
  const one = spec.run({}, singleParams, makeCtx(32, 64, 7, "rip", 3, 12));
  let minX = 32, maxX = -1, minY = 64, maxY = -1;
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 32; x++) {
      if (getPx(one, 32, x, y)[3]! > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  assert.equal(maxX - minX, maxY - minY, "ripple ring must stay circular on rectangular canvas");

  // 5 staggered ripples in 1 node are deterministic and seamless at period N
  const five = { ...singleParams, count: 5, spread: 0.35, centerDot: true };
  const f0 = Buffer.from(spec.run({}, five, makeCtx(48, 48, 42, "r5", 0, 16)));
  const f0Repeat = Buffer.from(spec.run({}, five, makeCtx(48, 48, 42, "r5", 0, 16)));
  const fN = Buffer.from(spec.run({}, five, makeCtx(48, 48, 42, "r5", 16, 16)));
  const fDiffSeed = Buffer.from(spec.run({}, five, makeCtx(48, 48, 43, "r5", 0, 16)));
  assert.equal(f0.equals(f0Repeat), true);
  assert.equal(f0.equals(fN), true);
  assert.equal(f0.equals(fDiffSeed), false);
});

test("sparkle renders deterministic twinkling stars, supports 4/8 points, rectangular canvas, and periodic loop", () => {
  const spec = getNodeSpec("sparkle")!;
  const params = {
    count: 10,
    sizeMin: 2,
    sizeMax: 5,
    points: "eight",
    margin: 0.08,
    duty: 0.6,
    twinkleSpeed: 1,
    loop: true,
    brightness: 1,
    softness: 0.3,
  };
  const f0 = Buffer.from(spec.run({}, params, makeCtx(32, 64, 17, "sp", 0, 12)));
  const fN = Buffer.from(spec.run({}, params, makeCtx(32, 64, 17, "sp", 12, 12)));
  const f6 = Buffer.from(spec.run({}, params, makeCtx(32, 64, 17, "sp", 6, 12)));
  assert.equal(f0.equals(fN), true, "sparkle loop must wrap seamlessly");
  assert.equal(f0.equals(f6), false, "sparkle must twinkle across frames");
  let lit = 0;
  for (let i = 3; i < f0.length; i += 4) if (f0[i]! > 0) lit++;
  assert.ok(lit > 0, "sparkle frame 0 should have visible starlight");
});
