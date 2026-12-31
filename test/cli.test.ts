import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const CLI_PATH = path.resolve("src/cli.ts");

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
  });
}

test("CLI renders valid recipe and emits strictly one JSON object on stdout", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-cli-ok-"));
  try {
    const outDir = path.join(tmpDir, "out");
    const res = runCli(["examples/shockwave.json", "--out", outDir]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.equal(res.stderr, "");

    const parsed = JSON.parse(res.stdout.trim()) as {
      ok: boolean;
      effect: string;
      size: number;
      frames: number;
      fps: number;
      seed: number;
      files: {
        preview: string;
        spritesheet: string;
        metadata: string;
        frames: string[];
      };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.effect, "shockwave");
    assert.equal(parsed.size, 64);
    assert.equal(parsed.frames, 12);
    assert.equal(parsed.fps, 16);
    assert.equal(parsed.seed, 42);
    assert.equal(parsed.files.frames.length, 12);
    assert.equal(fs.existsSync(parsed.files.preview), true);
    assert.equal(fs.existsSync(parsed.files.spritesheet), true);
    assert.equal(fs.existsSync(parsed.files.metadata), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI fails cleanly on invalid recipe without creating output directory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-cli-bad-"));
  try {
    const badRecipe = path.join(tmpDir, "bad.json");
    fs.writeFileSync(
      badRecipe,
      JSON.stringify({
        effect: "shockwave",
        size: 64,
        frames: 12,
        fps: 16,
        seed: 42,
        palette: ["#5522CC", "#8855FF", "not-a-color", "#FFFFFF"],
        unknownKey: 1,
      }),
      "utf8",
    );
    const outDir = path.join(tmpDir, "should-not-exist");

    const res = runCli([badRecipe, "--out", outDir]);
    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /validation failed/i);
    assert.match(res.stderr, /unknown field "unknownKey"/);
    assert.match(res.stderr, /palette\[2\]/);
    assert.equal(fs.existsSync(outDir), false, "validation must run before creating outDir");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI fails cleanly when output path is an existing regular file", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-cli-writefail-"));
  try {
    const blocker = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(blocker, "blocker", "utf8");

    const res = runCli(["examples/shockwave.json", "--out", blocker]);
    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Failed to write output artifacts/);
    assert.equal(fs.readFileSync(blocker, "utf8"), "blocker");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI fails cleanly on missing recipe file, malformed JSON, and bad flags", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-cli-misc-"));
  try {
    const missing = runCli([path.join(tmpDir, "missing.json"), "--out", path.join(tmpDir, "o")]);
    assert.notEqual(missing.status, 0);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /Failed to read recipe file/);

    const badJson = path.join(tmpDir, "broken.json");
    fs.writeFileSync(badJson, "{not json", "utf8");
    const parseErr = runCli([badJson, "--out", path.join(tmpDir, "o2")]);
    assert.notEqual(parseErr.status, 0);
    assert.equal(parseErr.stdout, "");
    assert.match(parseErr.stderr, /Failed to parse recipe JSON/);

    const noOut = runCli(["examples/shockwave.json"]);
    assert.notEqual(noOut.status, 0);
    assert.equal(noOut.stdout, "");
    assert.match(noOut.stderr, /Missing --out/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
