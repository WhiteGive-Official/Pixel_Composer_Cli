import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { describeNode, getNodeSpec } from "../src/nodes/index.ts";

const CLI_PATH = path.resolve("src/cli.ts");

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
  });
}

const ALL_NODE_TYPES = [
  "blend",
  "blobify",
  "bloom",
  "caustics",
  "celestial",
  "cellular",
  "chromaticAberration",
  "circle",
  "colorAdjust",
  "colorize",
  "cumulus",
  "displace",
  "dissolve",
  "dither",
  "extrude2d",
  "fractalNoise",
  "glow",
  "godRays",
  "gradient",
  "landmark",
  "levels",
  "mask",
  "noise",
  "normalLight",
  "outline",
  "paletteCycle",
  "paletteMap",
  "particles",
  "pixelClean",
  "png",
  "polar",
  "posterize",
  "reflect",
  "ridge",
  "rimLight",
  "ring",
  "ripples",
  "sky",
  "smear",
  "sparkle",
  "stroke",
  "transform",
  "treeline",
  "vignette",
];

test("list returns effects, all 44 registered nodes, and 23 presets as single JSON", () => {
  const res = runCli(["list"]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  const payload = JSON.parse(res.stdout.trim()) as {
    ok: boolean;
    effects: string[];
    nodes: Array<{ type: string; inputs: string[]; params: string[] }>;
    presets: Array<{ name: string; path: string; loop: boolean; summary: string }>;
  };
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.effects, ["shockwave", "graph"]);
  assert.deepEqual(
    payload.nodes.map((n) => n.type).sort(),
    ALL_NODE_TYPES,
  );
  assert.deepEqual(
    payload.presets.map((p) => p.name).sort(),
    [
      "alpine_lake",
      "arcane_vortex",
      "aurora",
      "cloudscape",
      "explosion",
      "fire",
      "granite_valley",
      "heal_motes",
      "hit_spark",
      "lightning",
      "moonlit_coast",
      "nebula",
      "pastel_dusk_lake",
      "portal",
      "rain",
      "rune_relic",
      "shield",
      "slash",
      "smoke",
      "starry_fjord",
      "sunbreak_clouds",
      "sunset_lighthouse",
      "water_ripples",
    ],
  );
  for (const preset of payload.presets) {
    assert.equal(typeof preset.path, "string");
    assert.equal(typeof preset.loop, "boolean");
    assert.ok(preset.path.startsWith("presets/") && preset.path.endsWith(".json"));
  }
});

test("describe matches live node registry schema and rejects unknown types", () => {
  for (const type of ALL_NODE_TYPES) {
    const res = runCli(["describe", type]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    const payload = JSON.parse(res.stdout.trim()) as {
      ok: boolean;
      node: ReturnType<typeof describeNode>;
    };
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.node, describeNode(getNodeSpec(type)!));
  }

  const bad = runCli(["describe", "nonexistent"]);
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /Unknown node type "nonexistent"/);
});

test("validate checks both shockwave and graph recipes without writing files", () => {
  const okShock = runCli(["validate", "examples/shockwave.json"]);
  assert.equal(okShock.status, 0, okShock.stderr);
  assert.equal(okShock.stderr, "");
  const parsedShock = JSON.parse(okShock.stdout.trim()) as { valid: boolean; effect: string };
  assert.equal(parsedShock.valid, true);
  assert.equal(parsedShock.effect, "shockwave");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-validate-"));
  try {
    const validGraphPath = path.join(tmpDir, "valid-graph.json");
    fs.writeFileSync(
      validGraphPath,
      JSON.stringify({
        effect: "graph",
        size: 32,
        frames: 4,
        fps: 12,
        seed: 7,
        palette: ["#112233", "#446688", "#77AACC", "#FFFFFF"],
        nodes: [
          { id: "c", type: "circle" },
          { id: "unused", type: "noise" },
          { id: "out", type: "colorize", inputs: { image: "c" } },
        ],
        output: "out",
      }),
      "utf8",
    );
    const okGraph = runCli(["validate", validGraphPath]);
    assert.equal(okGraph.status, 0, okGraph.stderr);
    const parsedGraph = JSON.parse(okGraph.stdout.trim()) as {
      valid: boolean;
      nodeCount: number;
      reachableNodeCount: number;
    };
    assert.equal(parsedGraph.valid, true);
    assert.equal(parsedGraph.nodeCount, 3);
    assert.equal(parsedGraph.reachableNodeCount, 2);

    const badGraphPath = path.join(tmpDir, "bad-graph.json");
    fs.writeFileSync(
      badGraphPath,
      JSON.stringify({
        effect: "graph",
        size: 32,
        frames: 4,
        fps: 12,
        seed: 7,
        palette: ["#112233", "#446688", "#77AACC", "#FFFFFF"],
        nodes: [{ id: "c", type: "circle", params: { unknownParam: 1 } }],
        output: "c",
      }),
      "utf8",
    );
    const badRes = runCli(["validate", badGraphPath]);
    assert.notEqual(badRes.status, 0);
    assert.equal(badRes.stdout, "");
    assert.match(badRes.stderr, /unknownParam/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("render subcommand works and unknown subcommands fail cleanly", () => {
  const unknown = runCli(["foobar"]);
  assert.notEqual(unknown.status, 0);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /Unknown command "foobar"/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-subcmd-render-"));
  try {
    const outDir = path.join(tmpDir, "out");
    const res = runCli(["render", "examples/shockwave.json", "--out", outDir]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    const payload = JSON.parse(res.stdout.trim()) as { ok: boolean; files: { spritesheet: string } };
    assert.equal(payload.ok, true);
    assert.equal(fs.existsSync(payload.files.spritesheet), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
