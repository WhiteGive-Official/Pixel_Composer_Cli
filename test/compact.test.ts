import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["src/cli.ts", ...args], { encoding: "utf8" });
}

function json(...args: string[]) {
  const result = cli(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("compact discovery preserves filters, input ports, bounds and required parameters", () => {
  const catalog = json("list", "--query", "火焰", "--compact");
  assert.deepEqual(catalog.presets, [{ name: "fire", loop: true }]);
  assert.ok(catalog.nodes.includes("transform"));
  const transform = json("describe", "transform", "--compact").node;
  assert.deepEqual(transform.inputs, ["image"]);
  const params = new Map<string, Record<string, unknown>>(
    transform.params.map((p: { name: string }) => [p.name, p]),
  );
  assert.equal(params.get("scaleX")?.min, 0.05);
  assert.equal(params.get("angle")?.animatable, true);
  assert.deepEqual(params.get("boundary")?.values, ["transparent", "clamp", "wrap"]);
  const png = json("describe", "png", "--compact").node;
  assert.ok(png.params.some((p: { name: string; required?: boolean }) => p.name === "path" && p.required));
  const palettes = json("palettes", "--compact").palettes;
  assert.equal(palettes[0].colors, undefined);
  assert.equal(json("palette-get", palettes[0].id, "--compact").palette.colors.length, palettes[0].colorCount);
});

test("validate selects source nodes without internal wrappers, expanded defaults or other nodes", () => {
  const file = "examples/loop_pulse.json";
  const original = JSON.parse(fs.readFileSync(file, "utf8"));
  const index = json("validate", file, "--nodes", "*", "--compact");
  assert.equal(index.nodeTypes.halo, "glow");
  assert.equal(index.nodes, undefined);
  assert.equal(index.palette, undefined);
  const result = json("validate", file, "--compact", "--nodes", "halo, core,halo");
  assert.deepEqual(result.nodes, [original.nodes[1], original.nodes[0]]);
  assert.equal(result.nodeTypes, undefined);
  assert.equal(json("validate", file, "--compact").nodes, undefined);
  const bad = cli("validate", file, "--nodes", "missing", "--compact");
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /Unknown node id "missing"/);
  assert.match(cli("validate", "examples/shockwave.json", "--nodes", "*").stderr, /graph recipe/);
});

test("compact render and preview preserve every artifact byte and avoid frame path arrays", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-compact-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = "presets/cloudscape.json";
  const originalDir = path.join(dir, "full");
  const full = json("render", file, "--out", originalDir, "--backend", "cpu");
  const paths = [full.files.preview, full.files.spritesheet, full.files.metadata, ...full.files.frames];
  const compact = json(file, "--out", dir, "--backend", "cpu", "--compact");
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 3);
  assert.equal(compact.frames, 24);
  assert.equal(compact.files.frames, undefined);
  assert.equal(path.resolve(compact.files.preview), path.join(dir, "preview.gif"));
  assert.equal(compact.backend.actualBackend, "cpu");
  assert.equal(compact.backend.cpuNodes, undefined);
  for (const p of paths) {
    const copy = path.join(dir, path.relative(originalDir, p));
    assert.deepEqual(fs.readFileSync(copy), fs.readFileSync(p));
  }

  const preview = path.join(dir, "key.png");
  const args = ["preview", file, "--scale", "1", "--out"];
  const original = json(...args, path.join(originalDir, "key.png"));
  const indices = original.frames.map((f: { index: number }) => f.index);
  assert.deepEqual(json(...args, preview, "--compact").frames, indices);
  assert.deepEqual(fs.readFileSync(preview), fs.readFileSync(original.file));
});

test("compact analysis preserves seam warnings and tune returns the applicable patch", () => {
  const file = "examples/loop_pulse.json";
  const full = json("analyze", file);
  const compact = json("analyze", file, "--compact");
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 5);
  assert.equal(compact.summary.avgCoverage, full.summary.avgCoverage);
  assert.equal(compact.summary.emptyCount, full.summary.emptyFrames.length);
  assert.equal(compact.summary.edgeTouchingCount, full.summary.edgeTouchingFrames.length);
  assert.equal(compact.loopSeam.status, full.loopSeam.status);
  assert.deepEqual(compact.loopSeam.warnings, full.loopSeam.warnings);
  assert.equal(json("analyze", file, "--frames", "key", "--compact").loopSeam.status, "insufficient_data");
  const args = ["tune", file, "--node", "wave", "--param", "width", "--target", "0.25"];
  const patch = json(...args, "--compact");
  assert.deepEqual(patch.patch, json(...args).patch);
  assert.equal(patch.recipe, undefined);
  assert.equal(patch.candidates, undefined);
});

test("compact batch keeps per-task failures and nonzero exit status", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-compact-batch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = path.join(dir, "batch.json");
  fs.copyFileSync("examples/shockwave.json", path.join(dir, "ok.json"));
  fs.writeFileSync(manifest, JSON.stringify({ tasks: [
    { id: "a", recipe: "ok.json", outDir: "a" },
    { id: "b", recipe: "missing.json", outDir: "b" },
  ] }));
  const result = cli("batch", manifest, "--compact");
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.failed, 1);
  assert.equal(report.succeeded, 1);
  assert.equal(report.results[0].files, undefined);
  assert.match(report.results[1].error, /missing.json/);
});
