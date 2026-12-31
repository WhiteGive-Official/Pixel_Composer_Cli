import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { getCompiledGraph, hexToRgb, parseRecipe } from "../src/recipe.ts";
import type { GraphRecipe } from "../src/recipe.ts";
import type { NumberTrack } from "../src/animation.ts";
import { analyzeFrames } from "../src/inspect.ts";
import { renderFrames } from "../src/render.ts";

function loadGraphExample(filePath: string): GraphRecipe {
  const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const recipe = parseRecipe(raw);
  assert.equal(recipe.effect, "graph");
  return recipe;
}

function frameStats(rgba: Uint8Array, size: number) {
  let opaque = 0;
  let sumX = 0;
  let sumY = 0;
  let borderHits = 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = rgba[(y * size + x) * 4 + 3]!;
      if (a === 0) continue;
      opaque++;
      sumX += x;
      sumY += y;
      if (x === 0 || y === 0 || x === size - 1 || y === size - 1) {
        borderHits++;
      }
    }
  }

  return {
    opaque,
    centroidX: opaque > 0 ? sumX / opaque : 0,
    centroidY: opaque > 0 ? sumY / opaque : 0,
    borderHits,
  };
}

test("orb and comet examples cover all 8 node types and demonstrate branch reuse", () => {
  const orb = loadGraphExample("examples/orb.json");
  const comet = loadGraphExample("examples/comet.json");

  const usedTypes = new Set<string>();
  for (const n of [...orb.nodes, ...comet.nodes]) {
    usedTypes.add(n.type);
  }
  assert.deepEqual(Array.from(usedTypes).sort(), [
    "blend",
    "circle",
    "colorize",
    "glow",
    "mask",
    "noise",
    "outline",
    "ring",
  ]);

  // Verify branch reuse in orb: "core" feeds multiple downstream nodes.
  const coreConsumers = orb.nodes.filter((n) =>
    Object.values(n.inputs).includes("core"),
  );
  assert.ok(coreConsumers.length >= 2, "orb core node should be reused by >=2 nodes");
  assert.equal(getCompiledGraph(orb).reachableOrder.length, orb.nodes.length);
});

test("orb renders cleanly with pulsing motion, exact palette, and transparent border", () => {
  const orb = loadGraphExample("examples/orb.json");
  const frames = renderFrames(orb);
  const allowed = new Set(
    orb.palette.map((hex) => {
      const [r, g, b] = hexToRgb(hex);
      return `${r},${g},${b},255`;
    }),
  );

  const counts: number[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const stats = frameStats(f, orb.size);
    assert.ok(stats.opaque > 150, `orb frame ${i} should be substantial`);
    assert.equal(stats.borderHits, 0, `orb frame ${i} should not clip edges`);
    counts.push(stats.opaque);

    for (let p = 0; p < f.length; p += 4) {
      if (f[p + 3] === 0) continue;
      const key = `${f[p]},${f[p + 1]},${f[p + 2]},${f[p + 3]}`;
      assert.ok(allowed.has(key), `orb frame ${i} emitted unexpected color ${key}`);
    }
  }

  assert.equal(
    Buffer.from(frames[0]!).equals(Buffer.from(frames[6]!)),
    false,
    "orb should animate across pulse cycle",
  );
  assert.ok(Math.max(...counts) > Math.min(...counts), "orb silhouette should pulse");
});

test("comet moves diagonally across the canvas without edge clipping", () => {
  const comet = loadGraphExample("examples/comet.json");
  const frames = renderFrames(comet);

  const first = frameStats(frames[0]!, comet.size);
  const last = frameStats(frames[frames.length - 1]!, comet.size);

  assert.ok(first.opaque > 80);
  assert.ok(last.opaque > 80);
  assert.ok(last.centroidX > first.centroidX + 12, "comet should move right");
  assert.ok(last.centroidY < first.centroidY - 12, "comet should move up");

  for (let i = 0; i < frames.length; i++) {
    const s = frameStats(frames[i]!, comet.size);
    assert.equal(s.borderHits, 0, `comet frame ${i} should stay inside canvas bounds`);
  }
});

test("loop_pulse wraps keyframes across frame 0 and passes loopSeam diagnostics without clipping", () => {
  const pulse = loadGraphExample("examples/loop_pulse.json");
  const loopTracks = pulse.nodes.flatMap((n) =>
    Object.values(n.params).filter(
      (v): v is NumberTrack =>
        typeof v === "object" &&
        v !== null &&
        "kind" in v &&
        v.kind === "animated" &&
        v.loop === true,
    ),
  );
  assert.ok(loopTracks.length >= 1, "loop_pulse should use loop: true tracks");
  assert.ok(
    loopTracks.some((t) => t.keyframes[0]!.frame > 0),
    "loop_pulse should include a loop track whose first keyframe starts after frame 0",
  );

  const report = analyzeFrames(pulse);
  assert.equal(report.summary.emptyFrames.length, 0);
  assert.equal(report.summary.edgeTouchingFrames.length, 0);
  assert.equal(report.loopSeam.status, "ok");
  assert.equal(report.loopSeam.warnings.length, 0);
  assert.ok(report.loopSeam.seam!.changedPixels > 0, "loop_pulse should stay in motion across the seam");
});
