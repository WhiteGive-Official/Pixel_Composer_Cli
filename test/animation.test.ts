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

test("samples all five easing modes using start keyframe easing", () => {
  assert.deepEqual(EASING_NAMES, [
    "linear",
    "step",
    "easeIn",
    "easeOut",
    "easeInOut",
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
