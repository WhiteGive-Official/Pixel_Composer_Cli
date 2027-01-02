import assert from "node:assert/strict";
import test from "node:test";
import {
  AnimationValidationError,
  EASING_NAMES,
  applyEasing,
  parseAnimatableNumber,
  parseNumberTrack,
  sampleNumberParam,
  sampleNumberTrack,
} from "../src/animation.ts";

test("supports single-keyframe constant track and clamps outside range", () => {
  const track = parseNumberTrack(
    { keyframes: [{ frame: 3, value: 0.5 }] },
    { frames: 12, min: 0, max: 1, path: "r" },
  );
  assert.equal(sampleNumberTrack(track, 0), 0.5);
  assert.equal(sampleNumberTrack(track, 3), 0.5);
  assert.equal(sampleNumberTrack(track, 11), 0.5);

  const rangeTrack = parseNumberTrack(
    {
      keyframes: [
        { frame: 2, value: 10 },
        { frame: 6, value: 50 },
      ],
    },
    { frames: 12, min: 0, max: 100, path: "x" },
  );
  assert.equal(sampleNumberTrack(rangeTrack, 0), 10);
  assert.equal(sampleNumberTrack(rangeTrack, 4), 30);
  assert.equal(sampleNumberTrack(rangeTrack, 10), 50);
});

test("samples all easing modes using start keyframe easing", () => {
  assert.deepEqual(EASING_NAMES, [
    "linear",
    "step",
    "smoothstep",
    "easeIn",
    "easeOut",
    "easeInOut",
    "cubicIn",
    "cubicOut",
    "cubicInOut",
    "backIn",
    "backOut",
    "backInOut",
    "bounceOut",
    "elasticOut",
  ]);

  assert.equal(applyEasing("linear", 0.25), 0.25);
  assert.equal(applyEasing("step", 0.99), 0);
  assert.equal(applyEasing("easeIn", 0.5), 0.25);
  assert.equal(applyEasing("easeOut", 0.5), 0.75);
  assert.equal(applyEasing("easeInOut", 0.25), 0.125);
  assert.equal(applyEasing("easeInOut", 0.5), 0.5);
  assert.equal(applyEasing("easeInOut", 0.75), 0.875);

  const track = parseNumberTrack(
    {
      keyframes: [
        { frame: 0, value: 0, easing: "step" },
        { frame: 4, value: 10, easing: "easeIn" },
        { frame: 8, value: 20, easing: "easeOut" },
        { frame: 12, value: 30, easing: "easeInOut" },
        { frame: 16, value: 40 },
      ],
    },
    { frames: 20, min: 0, max: 50, path: "p" },
  );

  // step holds until frame 4
  assert.equal(sampleNumberTrack(track, 0), 0);
  assert.equal(sampleNumberTrack(track, 3), 0);
  assert.equal(sampleNumberTrack(track, 4), 10);

  // easeIn rises slowly at start
  assert.equal(sampleNumberTrack(track, 6), 12.5);
  assert.equal(sampleNumberTrack(track, 8), 20);

  // easeOut rises fast at start
  assert.equal(sampleNumberTrack(track, 10), 27.5);
  assert.equal(sampleNumberTrack(track, 12), 30);

  // easeInOut is symmetric around midpoint
  assert.equal(sampleNumberTrack(track, 13), 31.25);
  assert.equal(sampleNumberTrack(track, 14), 35);
  assert.equal(sampleNumberTrack(track, 15), 38.75);
  assert.equal(sampleNumberTrack(track, 16), 40);

  // Order-independent sampling check
  assert.equal(sampleNumberTrack(track, 2), 0);
  assert.equal(sampleNumberTrack(track, 10), 27.5);
});

test("parseAnimatableNumber handles static values and tracks", () => {
  const s = parseAnimatableNumber(0.25, { frames: 8, min: 0, max: 1, path: "a" });
  assert.equal(s.kind, "static");
  assert.equal(sampleNumberParam(s, 0), 0.25);
  assert.equal(sampleNumberParam(s, 7), 0.25);

  const a = parseAnimatableNumber(
    { keyframes: [{ frame: 0, value: 0 }, { frame: 4, value: 1 }] },
    { frames: 8, min: 0, max: 1, path: "a" },
  );
  assert.equal(a.kind, "animated");
  assert.equal(sampleNumberParam(a, 2), 0.5);
});

test("rejects invalid tracks, out-of-range values, duplicate frames, unknown fields and easings", () => {
  const badCases: Array<[unknown, RegExp]> = [
    [{ keyframes: [] }, /at least 1 keyframe/],
    [{ keyframes: [{ frame: 0, value: 0 }], extra: 1 }, /unknown field/],
    [{ keyframes: [{ frame: 0, value: 0, bad: true }] }, /unknown field/],
    [{ keyframes: [{ frame: -1, value: 0 }] }, /between 0 and 7/],
    [{ keyframes: [{ frame: 8, value: 0 }] }, /between 0 and 7/],
    [{ keyframes: [{ frame: 1.5, value: 0 }] }, /must be an integer/],
    [
      { keyframes: [{ frame: 2, value: 0 }, { frame: 2, value: 1 }] },
      /strictly greater/,
    ],
    [
      { keyframes: [{ frame: 4, value: 0 }, { frame: 2, value: 1 }] },
      /strictly greater/,
    ],
    [{ keyframes: [{ frame: 0, value: Number.NaN }] }, /finite number/],
    [{ keyframes: [{ frame: 0, value: 2 }] }, /between 0 and 1/],
    [{ keyframes: [{ frame: 0, value: 0, easing: "bounce" }] }, /easing/],
    [{ keyframes: [{ frame: 0, value: 0 }], loop: "true" }, /\.loop must be a boolean/],
    [{ keyframes: [{ frame: 0, value: 0 }], loop: 1 }, /\.loop must be a boolean/],
    [{ keyframes: [{ frame: 0, value: 0 }], loop: null }, /\.loop must be a boolean/],
    ["bad", /finite number|keyframes/],
  ];

  for (const [input, pattern] of badCases) {
    assert.throws(
      () => parseAnimatableNumber(input, { frames: 8, min: 0, max: 1, path: "n.params.r" }),
      (err) => {
        assert.ok(err instanceof AnimationValidationError);
        assert.match(err.message, pattern);
        return true;
      },
      `Expected ${JSON.stringify(input)} to match ${pattern}`,
    );
  }
});

test("loop: true wraps last keyframe across cycle boundary using last keyframe easing", () => {
  // First keyframe starts later than 0; wrap segment is frame 6 -> (2 + 8 = 10), span = 4.
  const linearLoop = parseNumberTrack(
    {
      loop: true,
      keyframes: [
        { frame: 2, value: 10, easing: "linear" },
        { frame: 6, value: 50, easing: "linear" },
      ],
    },
    { frames: 8, min: 0, max: 100, path: "x" },
  );
  assert.equal(linearLoop.loop, true);
  assert.equal(linearLoop.period, 8);

  // Order-independent sampling across boundary, negative phase, and f + N periodicity.
  assert.equal(sampleNumberTrack(linearLoop, 0), 30);
  assert.equal(sampleNumberTrack(linearLoop, 1), 20);
  assert.equal(sampleNumberTrack(linearLoop, 2), 10);
  assert.equal(sampleNumberTrack(linearLoop, 4), 30);
  assert.equal(sampleNumberTrack(linearLoop, 6), 50);
  assert.equal(sampleNumberTrack(linearLoop, 7), 40);
  assert.equal(sampleNumberTrack(linearLoop, -1), 40);
  assert.equal(sampleNumberTrack(linearLoop, -8), 30);
  for (let f = -16; f < 24; f++) {
    assert.equal(
      sampleNumberTrack(linearLoop, f),
      sampleNumberTrack(linearLoop, f + 8),
      `expected period equality for f=${f}`,
    );
  }

  // Last keyframe easing ("easeIn") controls wrap interpolation.
  const easeLoop = parseNumberTrack(
    {
      loop: true,
      keyframes: [
        { frame: 0, value: 0, easing: "linear" },
        { frame: 4, value: 10, easing: "easeIn" },
      ],
    },
    { frames: 8, min: 0, max: 20, path: "y" },
  );
  assert.equal(sampleNumberTrack(easeLoop, 4), 10);
  assert.equal(sampleNumberTrack(easeLoop, 6), 7.5); // u=0.5, easeIn=0.25 => 10 + (-10)*0.25
  assert.equal(sampleNumberTrack(easeLoop, 8), 0);

  // Step easing on last keyframe holds across the boundary until frame 2.
  const stepLoop = parseNumberTrack(
    {
      loop: true,
      keyframes: [
        { frame: 2, value: 10, easing: "linear" },
        { frame: 6, value: 50, easing: "step" },
      ],
    },
    { frames: 8, min: 0, max: 100, path: "s" },
  );
  assert.equal(sampleNumberTrack(stepLoop, 6), 50);
  assert.equal(sampleNumberTrack(stepLoop, 7), 50);
  assert.equal(sampleNumberTrack(stepLoop, 0), 50);
  assert.equal(sampleNumberTrack(stepLoop, 1), 50);
  assert.equal(sampleNumberTrack(stepLoop, 2), 10);

  // Single-keyframe loop stays constant.
  const singleLoop = parseNumberTrack(
    {
      loop: true,
      keyframes: [{ frame: 3, value: 0.75 }],
    },
    { frames: 8, min: 0, max: 1, path: "k" },
  );
  assert.equal(sampleNumberTrack(singleLoop, -5), 0.75);
  assert.equal(sampleNumberTrack(singleLoop, 0), 0.75);
  assert.equal(sampleNumberTrack(singleLoop, 15), 0.75);

  // Explicit loop: false preserves endpoint clamping.
  const nonLoop = parseNumberTrack(
    {
      loop: false,
      keyframes: [
        { frame: 2, value: 10, easing: "linear" },
        { frame: 6, value: 50, easing: "linear" },
      ],
    },
    { frames: 8, min: 0, max: 100, path: "nl" },
  );
  assert.equal(nonLoop.loop, false);
  assert.equal(sampleNumberTrack(nonLoop, 0), 10);
  assert.equal(sampleNumberTrack(nonLoop, 7), 50);
  assert.equal(sampleNumberTrack(nonLoop, -3), 10);
  assert.equal(sampleNumberTrack(nonLoop, 12), 50);
});
