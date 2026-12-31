import assert from "node:assert/strict";
import test from "node:test";
import {
  GraphValidationError,
  evaluateGraph,
  validateAndSortGraph,
} from "../src/graph.ts";
import type { GraphNodeRef } from "../src/graph.ts";

interface TestNode extends GraphNodeRef {
  readonly label: string;
}

test("supports forward references, evaluates each shared branch once, skips unused branches", () => {
  const nodes: TestNode[] = [
    { id: "out", inputs: { a: "left", b: "right" }, label: "out" },
    { id: "left", inputs: { src: "shared" }, label: "left" },
    { id: "right", inputs: { src: "shared" }, label: "right" },
    { id: "shared", inputs: {}, label: "shared" },
    { id: "unused", inputs: { src: "shared" }, label: "unused" },
  ];

  const compiled = validateAndSortGraph(nodes, "out");
  assert.equal(compiled.reachableIds.has("unused"), false);
  assert.equal(compiled.reachableOrder.length, 4);

  const calls: string[] = [];
  const result = evaluateGraph(compiled, (node, inputs) => {
    calls.push(node.id);
    if (node.id === "shared") return "S";
    if (node.id === "left") return `L(${inputs.src})`;
    if (node.id === "right") return `R(${inputs.src})`;
    return `O(${inputs.a},${inputs.b})`;
  });

  assert.equal(result, "O(L(S),R(S))");
  assert.equal(calls.filter((id) => id === "shared").length, 1);
  assert.equal(calls.includes("unused"), false);
});

test("canonicalizes topological order regardless of node definition order", () => {
  const a: TestNode[] = [
    { id: "c", inputs: { x: "a", y: "b" }, label: "c" },
    { id: "b", inputs: {}, label: "b" },
    { id: "a", inputs: {}, label: "a" },
  ];
  const b: TestNode[] = [
    { id: "a", inputs: {}, label: "a" },
    { id: "c", inputs: { y: "b", x: "a" }, label: "c" },
    { id: "b", inputs: {}, label: "b" },
  ];

  const ga = validateAndSortGraph(a, "c");
  const gb = validateAndSortGraph(b, "c");
  assert.deepEqual(
    ga.reachableOrder.map((n) => n.id),
    gb.reachableOrder.map((n) => n.id),
  );
});

test("detects duplicate ids, invalid ids, dangling refs, invalid output, self-loops, and orphan cycles", () => {
  const cases: Array<{ nodes: TestNode[]; output: unknown; match: RegExp }> = [
    { nodes: [], output: "a", match: /nodes count/ },
    {
      nodes: [{ id: "1bad", inputs: {}, label: "bad" }],
      output: "1bad",
      match: /must match/,
    },
    {
      nodes: [
        { id: "dup", inputs: {}, label: "1" },
        { id: "dup", inputs: {}, label: "2" },
      ],
      output: "dup",
      match: /duplicate node id "dup"/,
    },
    {
      nodes: [{ id: "a", inputs: {}, label: "a" }],
      output: "missing",
      match: /output node "missing"/,
    },
    {
      nodes: [{ id: "a", inputs: { src: "nope" }, label: "a" }],
      output: "a",
      match: /dangling input reference "nope"/,
    },
    {
      nodes: [{ id: "a", inputs: { src: "a" }, label: "a" }],
      output: "a",
      match: /self-loop/,
    },
    {
      nodes: [
        { id: "a", inputs: { src: "b" }, label: "a" },
        { id: "b", inputs: { src: "a" }, label: "b" },
      ],
      output: "a",
      match: /cycle detected/,
    },
    {
      // Disconnected orphan cycle must still be rejected!
      nodes: [
        { id: "out", inputs: {}, label: "out" },
        { id: "x", inputs: { in: "y" }, label: "x" },
        { id: "y", inputs: { in: "x" }, label: "y" },
      ],
      output: "out",
      match: /cycle detected/,
    },
  ];

  for (const c of cases) {
    assert.throws(
      () => validateAndSortGraph(c.nodes, c.output),
      (err) => {
        assert.ok(err instanceof GraphValidationError);
        assert.match(err.message, c.match);
        return true;
      },
      `Expected ${c.match} for output=${String(c.output)}`,
    );
  }
});

test("enforces max 32 nodes limit", () => {
  const nodes: TestNode[] = Array.from({ length: 33 }, (_, i) => ({
    id: `n${i}`,
    inputs: {},
    label: `n${i}`,
  }));
  assert.throws(() => validateAndSortGraph(nodes, "n0"), GraphValidationError);
});
