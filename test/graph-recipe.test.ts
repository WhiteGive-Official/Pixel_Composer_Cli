import assert from "node:assert/strict";
import test from "node:test";
import {
  RecipeValidationError,
  getCompiledGraph,
  parseRecipe,
} from "../src/recipe.ts";
import { renderFrame, renderFrames } from "../src/render.ts";

const BASE_GRAPH = {
  effect: "graph",
  size: 32,
  frames: 6,
  fps: 12,
  seed: 7,
  palette: ["#0b4f6c", "#16b8a8", "#66ffe0", "#f2fff9"],
  nodes: [
    {
      id: "colored",
      type: "colorize",
      inputs: { image: "comp" },
      params: { mode: "stepped" },
    },
    {
      id: "comp",
      type: "blend",
      inputs: { base: "orb", layer: "maskedNoise" },
      params: { mode: "add", opacity: 0.6 },
    },
    {
      id: "maskedNoise",
      type: "mask",
      inputs: { image: "plasma", mask: "orb" },
    },
    {
      id: "plasma",
      type: "noise",
      params: {
        scale: 6,
        offsetX: {
          keyframes: [
            { frame: 0, value: 0, easing: "linear" },
            { frame: 5, value: 10 },
          ],
        },
      },
    },
    {
      id: "orb",
      type: "circle",
      params: {
        radius: {
          keyframes: [
            { frame: 0, value: 0.2, easing: "easeInOut" },
            { frame: 3, value: 0.32, easing: "easeInOut" },
            { frame: 5, value: 0.2 },
          ],
        },
      },
    },
  ],
  output: "colored",
};

test("parses graph recipe with forward references, fills defaults, and reuses compiled graph", () => {
  const recipe = parseRecipe(BASE_GRAPH);
  assert.equal(recipe.effect, "graph");
  assert.deepEqual(recipe.palette, ["#0B4F6C", "#16B8A8", "#66FFE0", "#F2FFF9"]);

  const compiled = getCompiledGraph(recipe);
  assert.equal(compiled.output, "colored");
  assert.equal(compiled.reachableOrder.length, 5);
  assert.equal(compiled.reachableOrder[compiled.reachableOrder.length - 1]!.id, "colored");

  // Calling getCompiledGraph again returns the exact cached instance
  assert.equal(getCompiledGraph(recipe), compiled);
});

test("renders deterministically across out-of-order calls and node reordering", () => {
  const r1 = parseRecipe(BASE_GRAPH);
  const r2 = parseRecipe({
    ...BASE_GRAPH,
    nodes: [...BASE_GRAPH.nodes].reverse(),
  });

  const batch1 = renderFrames(r1);
  assert.equal(batch1.length, 6);

  for (const idx of [5, 2, 0, 4, 1, 3]) {
    const f1 = Buffer.from(renderFrame(r1, idx));
    const f2 = Buffer.from(renderFrame(r2, idx));
    assert.equal(f1.equals(Buffer.from(batch1[idx]!)), true, `batch mismatch at ${idx}`);
    assert.equal(f1.equals(f2), true, `reorder mismatch at ${idx}`);
  }
});

test("rejects graph validation errors with locatable field paths and node IDs", () => {
  const cases: Array<{ patch: Record<string, unknown>; match: RegExp }> = [
    {
      patch: { unknownTop: true },
      match: /unknown field "unknownTop"/,
    },
    {
      patch: { output: "doesNotExist" },
      match: /output node "doesNotExist"/,
    },
    {
      patch: {
        nodes: [{ id: "badType", type: "teleport" }],
        output: "badType",
      },
      match: /unknown node type "teleport".*badType/,
    },
    {
      patch: {
        nodes: [{ id: "o", type: "outline", inputs: {} }],
        output: "o",
      },
      match: /missing required input port.*image.*o/,
    },
    {
      patch: {
        nodes: [
          { id: "c", type: "circle" },
          { id: "o", type: "outline", inputs: { image: "c", extra: "c" } },
        ],
        output: "o",
      },
      match: /unknown input port.*extra.*o/,
    },
    {
      patch: {
        nodes: [{ id: "c", type: "circle", params: { bogus: 1 } }],
        output: "c",
      },
      match: /unknown parameter.*bogus.*c/,
    },
    {
      patch: {
        nodes: [
          { id: "c", type: "circle" },
          {
            id: "o",
            type: "outline",
            inputs: { image: "c" },
            params: {
              width: { keyframes: [{ frame: 0, value: 1 }, { frame: 5, value: 3 }] },
            },
          },
        ],
        output: "o",
      },
      match: /discrete "integer" parameter.*cannot be animated/,
    },
    {
      patch: {
        nodes: [
          { id: "c", type: "circle", extraNodeField: 123 },
        ],
        output: "c",
      },
      match: /unknown field "nodes\[0\]\.extraNodeField"/,
    },
    {
      patch: {
        nodes: [
          { id: "a", type: "outline", inputs: { image: "b" } },
          { id: "b", type: "glow", inputs: { image: "a" } },
        ],
        output: "a",
      },
      match: /cycle detected/,
    },
    {
      patch: {
        nodes: [
          { id: "ok", type: "circle" },
          { id: "bad1", type: "outline", inputs: { image: "bad2" } },
          { id: "bad2", type: "glow", inputs: { image: "bad1" } },
        ],
        output: "ok",
      },
      match: /cycle detected/,
    },
    {
      patch: {
        nodes: [
          {
            id: "c",
            type: "circle",
            params: {
              radius: { keyframes: [{ frame: 0, value: 99 }] },
            },
          },
        ],
        output: "c",
      },
      match: /between 0 and 1\.5/,
    },
  ];

  for (const c of cases) {
    assert.throws(
      () => parseRecipe({ ...BASE_GRAPH, ...c.patch }),
      (err) => {
        assert.ok(err instanceof RecipeValidationError);
        assert.match(err.message, c.match);
        return true;
      },
      `Expected ${c.match} for patch ${JSON.stringify(c.patch)}`,
    );
  }
});

test("rejects graph fields on shockwave recipes", () => {
  assert.throws(
    () =>
      parseRecipe({
        effect: "shockwave",
        size: 64,
        frames: 12,
        fps: 16,
        seed: 42,
        palette: ["#5522CC", "#8855FF", "#66DDFF", "#FFFFFF"],
        nodes: [],
      }),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /unknown field "nodes"/);
      return true;
    },
  );
});
