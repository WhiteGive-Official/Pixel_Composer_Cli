import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { runBatchManifest } from "../src/engine.ts";
import { renderValidatedToDir } from "../src/engine.ts";
import {
  composeGridAtlas,
  exportEngineArtifacts,
  normalizeEngineExportOptions,
} from "../src/engine-export.ts";
import { parseRecipe } from "../src/recipe.ts";

const CLI_PATH = path.resolve("src/cli.ts");

function makeAsymmetricFrame(index: number, w: number, h: number): Uint8Array {
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Leave top-left corner transparent and encode asymmetric (index, x, y) + partial alpha.
      if (x === 0 && y === 0) continue;
      const o = (y * w + x) * 4;
      buf[o] = (index * 47 + x * 9) & 0xff;
      buf[o + 1] = (index * 71 + y * 7) & 0xff;
      buf[o + 2] = (index * 19 + x * 3 + y * 5) & 0xff;
      buf[o + 3] = x === w - 1 && y === h - 1 ? 128 : 255;
    }
  }
  return buf;
}

function sliceRect(
  sheet: PNG,
  x: number,
  y: number,
  w: number,
  h: number,
): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    const srcStart = ((y + row) * sheet.width + x) * 4;
    out.set(sheet.data.subarray(srcStart, srcStart + w * 4), row * w * 4);
  }
  return out;
}

test("multi-row padded asymmetric atlas round-trips identically for portable, Godot 4, and Unity 6 exports", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p44-"));
  try {
    const frameW = 24;
    const frameH = 32;
    const frameCount = 5; // 3 cols x 2 rows -> incomplete final row (2 filled, 1 empty)
    const padding = 3;
    const pivot = { x: 0.25, y: 0.875 };
    const recipe = parseRecipe({
      effect: "graph",
      width: frameW,
      height: frameH,
      frames: frameCount,
      fps: 12,
      seed: 1,
      palette: ["#111122", "#335588", "#66BBDD", "#FFFFFF"],
      nodes: [{ id: "c", type: "circle" }],
      output: "c",
    });

    const frames = Array.from({ length: frameCount }, (_, i) =>
      makeAsymmetricFrame(i, frameW, frameH),
    );
    const res = exportEngineArtifacts(recipe, frames, tmpDir, "out", {
      targets: ["godot4", "unity6"],
      columns: 3,
      padding,
      pivot,
      loop: true,
      animationName: "hero_pulse",
      pixelsPerUnit: 32,
    });

    const expectedTexW = 3 * frameW + 2 * padding; // 78
    const expectedTexH = 2 * frameH + 1 * padding; // 67
    assert.equal(res.textureWidth, expectedTexW);
    assert.equal(res.textureHeight, expectedTexH);
    assert.equal(res.columns, 3);
    assert.equal(res.rows, 2);

    const atlasPng = PNG.sync.read(fs.readFileSync(path.join(tmpDir, "engine/atlas.png")));
    assert.equal(atlasPng.width, expectedTexW);
    assert.equal(atlasPng.height, expectedTexH);

    // Unused cell in bottom-right (col 2, row 1) and padding gutters must stay transparent.
    const unusedCell = sliceRect(atlasPng, 2 * (frameW + padding), frameH + padding, frameW, frameH);
    assert.equal(unusedCell.every((b) => b === 0), true, "unused atlas cell must remain transparent");
    const gutter = sliceRect(atlasPng, frameW, 0, padding, expectedTexH);
    assert.equal(gutter.every((b) => b === 0), true, "padding gutter must remain transparent");

    // 1. Portable atlas.json round-trip
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, "engine/atlas.json"), "utf8")) as {
      schemaVersion: number;
      texture: string;
      origin: string;
      loop: boolean;
      frameCount: number;
      fps: number;
      pivot: { x: number; y: number };
      frames: Array<{ index: number; x: number; y: number; width: number; height: number; durationMs: number }>;
    };
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.texture, "atlas.png");
    assert.equal(manifest.origin, "top-left");
    assert.equal(manifest.frameCount, frameCount);
    assert.equal(manifest.frames.length, frameCount);
    assert.equal(manifest.loop, true);
    assert.deepEqual(manifest.pivot, pivot);
    for (const f of manifest.frames) {
      const sliced = sliceRect(atlasPng, f.x, f.y, f.width, f.height);
      assert.equal(Buffer.from(sliced).equals(Buffer.from(frames[f.index]!)), true);
    }

    // 2. Godot 4 metadata & SpriteFrames .tres round-trip
    const gMeta = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "engine/godot4/sprite_frames.json"), "utf8"),
    ) as {
      origin: string;
      textureFilter: string;
      compression: string;
      centered: boolean;
      offset: { x: number; y: number };
      speed: number;
      loop: boolean;
      frames: Array<{ index: number; region: { x: number; y: number; w: number; h: number }; duration: number }>;
    };
    assert.equal(gMeta.origin, "top-left");
    assert.equal(gMeta.textureFilter, "TEXTURE_FILTER_NEAREST");
    assert.equal(gMeta.compression, "lossless");
    assert.equal(gMeta.centered, false);
    assert.deepEqual(gMeta.offset, { x: -6, y: -28 });
    assert.equal(gMeta.speed, 12);
    assert.equal(gMeta.loop, true);
    for (const gf of gMeta.frames) {
      const sliced = sliceRect(atlasPng, gf.region.x, gf.region.y, gf.region.w, gf.region.h);
      assert.equal(Buffer.from(sliced).equals(Buffer.from(frames[gf.index]!)), true);
    }

    const tres = fs.readFileSync(path.join(tmpDir, "engine/godot4/sprite_frames.tres"), "utf8");
    assert.match(tres, /\[gd_resource type="SpriteFrames"/);
    assert.match(tres, /"loop": true/);
    assert.match(tres, /"speed": 12\.0/);
    assert.match(tres, /region = Rect2\(0, 0, 24, 32\)/);
    assert.match(tres, /region = Rect2\(27, 35, 24, 32\)/); // frame 4 (col 1, row 1)

    // 3. Unity 6 Y-flipped bottom-left rect & pivot round-trip
    const uMeta = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "engine/unity6/unity6_meta.json"), "utf8"),
    ) as {
      origin: string;
      filterMode: string;
      compression: string;
      alphaIsTransparency: boolean;
      pixelsPerUnit: number;
      frameCount: number;
      loop: boolean;
      pivot: { x: number; y: number };
      frames: Array<{ index: number; rect: { x: number; y: number; width: number; height: number } }>;
    };
    assert.equal(uMeta.origin, "bottom-left");
    assert.equal(uMeta.filterMode, "Point");
    assert.equal(uMeta.compression, "Uncompressed");
    assert.equal(uMeta.alphaIsTransparency, true);
    assert.equal(uMeta.pixelsPerUnit, 32);
    assert.equal(uMeta.frameCount, manifest.frameCount);
    assert.equal(uMeta.frames.length, uMeta.frameCount);
    assert.equal(uMeta.loop, true);
    assert.deepEqual(uMeta.pivot, { x: 0.25, y: 0.125 }); // 1 - 0.875
    for (const uf of uMeta.frames) {
      // Flip bottom-left Unity rect back to top-left PNG space and compare byte-for-byte.
      const topLeftY = atlasPng.height - uf.rect.y - uf.rect.height;
      const sliced = sliceRect(atlasPng, uf.rect.x, topLeftY, uf.rect.width, uf.rect.height);
      assert.equal(Buffer.from(sliced).equals(Buffer.from(frames[uf.index]!)), true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("engine export validates options, enforces atlas pixel budget, and rejects invalid CLI flag combinations", () => {
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["unreal" as never] }, 4),
    /Unknown engine export target/,
  );
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["godot4"], padding: 17 }, 4),
    /atlas padding/,
  );
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["godot4"], columns: 0 }, 4),
    /atlas columns/,
  );
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["unity6"], pivot: { x: 1.2, y: 0.5 } }, 4),
    /pivot/,
  );
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["unity6"], animationName: "bad name!" }, 4),
    /animationName/,
  );
  assert.throws(
    () => normalizeEngineExportOptions(null as never, 4),
    /plain object/,
  );
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["godot4"], pading: 2 } as never, 4),
    /Unknown engineExport option "pading"/,
  );
  assert.throws(
    () => normalizeEngineExportOptions({ targets: ["godot4"], pivot: { x: 0.5, y: 0.5, z: 1 } as never }, 4),
    /Unknown engineExport\.pivot field "z"/,
  );

  // Atlas pixel budget enforcement: 64x64? No, 500 frames of 128x128 would exceed 4,194,304 px.
  const dummy = new Uint8Array(256 * 256 * 4);
  assert.throws(
    () => composeGridAtlas(Array.from({ length: 65 }, () => dummy), 256, 256, { columns: 9 }),
    /exceed limit/,
  );

  // Over-budget atlas in renderValidatedToDir must fail BEFORE creating outDir or writing any artifact!
  const overDir = path.join(os.tmpdir(), `pixelfx-over-${Date.now()}`);
  const overRecipe = parseRecipe({
    effect: "graph",
    size: 256,
    frames: 16,
    fps: 12,
    seed: 1,
    palette: ["#111111", "#444444", "#888888", "#FFFFFF"],
    nodes: [{ id: "c", type: "circle" }],
    output: "c",
  });
  assert.throws(
    () =>
      renderValidatedToDir(overRecipe, new Map(), overDir, path.dirname(overDir), {
        engineExport: { targets: ["godot4"], columns: 16, padding: 2 },
      }),
    /4126x256.*exceed limit/,
  );
  assert.equal(fs.existsSync(overDir), false, "over-budget export must not create outDir");

  // CLI rejects engine extras without --engines and empty pivot segments
  const badCli = spawnSync(
    process.execPath,
    [CLI_PATH, "render", "examples/shockwave.json", "--out", "output/nope", "--atlas-cols", "4"],
    { encoding: "utf8" },
  );
  assert.notEqual(badCli.status, 0);
  assert.match(badCli.stderr, /require --engines/);

  for (const badPivot of ["0.5,", ",0.5", ","]) {
    const badPivCli = spawnSync(
      process.execPath,
      [CLI_PATH, "render", "examples/shockwave.json", "--out", "output/nope", "--engines", "godot4", "--pivot", badPivot],
      { encoding: "utf8" },
    );
    assert.notEqual(badPivCli.status, 0);
    assert.match(badPivCli.stderr, /Invalid --pivot/);
  }
});

test("CLI default render stays unchanged, CLI --engines writes one-shot exports, and batch protects engine outputs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-p44-cli-"));
  try {
    // 1. Default render produces NO engine/ folder and omits engineExport key
    const legacyDir = path.join(tmpDir, "legacy");
    const legacyRes = spawnSync(
      process.execPath,
      [CLI_PATH, "render", "presets/hit_spark.json", "--out", legacyDir],
      { encoding: "utf8" },
    );
    assert.equal(legacyRes.status, 0, legacyRes.stderr);
    const legacyJson = JSON.parse(legacyRes.stdout.trim()) as Record<string, unknown>;
    assert.equal(Object.hasOwn(legacyJson, "engineExport"), false);
    assert.equal(fs.existsSync(path.join(legacyDir, "engine")), false);

    // 2. Explicit one-shot export with --engines godot4,unity6
    const engDir = path.join(tmpDir, "hit_eng");
    const engRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "render",
        "presets/hit_spark.json",
        "--out",
        engDir,
        "--engines",
        "godot4,unity6",
        "--atlas-cols",
        "4",
        "--atlas-padding",
        "2",
        "--pivot",
        "0.5,1.0",
        "--loop",
        "false",
        "--anim-name",
        "hit_spark",
      ],
      { encoding: "utf8" },
    );
    assert.equal(engRes.status, 0, engRes.stderr);
    const engJson = JSON.parse(engRes.stdout.trim()) as {
      engineExport: { loop: boolean; columns: number; rows: number; padding: number };
    };
    assert.equal(engJson.engineExport.loop, false);
    assert.equal(engJson.engineExport.columns, 4);
    assert.equal(engJson.engineExport.rows, 3); // 10 frames across 4 cols
    assert.equal(engJson.engineExport.padding, 2);

    const gMeta = JSON.parse(
      fs.readFileSync(path.join(engDir, "engine/godot4/sprite_frames.json"), "utf8"),
    ) as { loop: boolean; offset: { x: number; y: number } };
    assert.equal(gMeta.loop, false);
    assert.deepEqual(gMeta.offset, { x: -32, y: -64 });

    // 3. Batch refuses overwriting existing engine/atlas.png without overwrite: true
    const batchFirst = runBatchManifest(
      {
        tasks: [
          {
            id: "eng-job",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "batch_eng",
            engineExport: { targets: ["godot4"], columns: 5, padding: 1, loop: false },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(batchFirst.ok, true);
    assert.ok(batchFirst.results[0]!.engineExport);

    const batchSecond = runBatchManifest(
      {
        tasks: [
          {
            id: "eng-job",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "batch_eng",
            engineExport: { targets: ["godot4"], columns: 5, padding: 1, loop: false },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(batchSecond.ok, false);
    assert.match(batchSecond.results[0]!.error ?? "", /overwrite/);

    // 4. Protected input PNG placed at engine/atlas.png must NOT be clobbered even with overwrite: true
    const clobberDir = path.join(tmpDir, "clobber/engine");
    fs.mkdirSync(clobberDir, { recursive: true });
    const protectedAtlas = path.join(clobberDir, "atlas.png");
    const sentinel = new PNG({ width: 4, height: 4, colorType: 6 });
    sentinel.data.fill(200);
    const sentinelBuf = PNG.sync.write(sentinel);
    fs.writeFileSync(protectedAtlas, sentinelBuf);
    const clobberRecipe = path.join(tmpDir, "clobber_recipe.json");
    fs.writeFileSync(
      clobberRecipe,
      JSON.stringify({
        effect: "graph",
        size: 16,
        frames: 2,
        fps: 12,
        seed: 1,
        palette: ["#111111", "#444444", "#888888", "#FFFFFF"],
        nodes: [{ id: "p", type: "png", params: { path: "clobber/engine/atlas.png" } }],
        output: "p",
      }),
      "utf8",
    );
    const clobberReport = runBatchManifest(
      {
        tasks: [
          {
            id: "clobber",
            recipe: clobberRecipe,
            outDir: "clobber",
            overwrite: true,
            engineExport: { targets: ["unity6"] },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(clobberReport.ok, false);
    assert.match(clobberReport.results[0]!.error ?? "", /overwrite input file/i);
    assert.equal(fs.readFileSync(protectedAtlas).equals(sentinelBuf), true);

    // 5. Batch entry validation: engineExport:null, loop:"true", animationName:true, padding:null must ALL fail with zero disk writes while good task succeeds!
    const badBatchReport = runBatchManifest(
      {
        tasks: [
          {
            id: "good-explicit-zero",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "b_good",
            engineExport: { targets: ["godot4"], columns: 5, padding: 0, loop: false, animationName: "ok_anim" },
          },
          {
            id: "bad-null",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "b_bad_null",
            engineExport: null as never,
          },
          {
            id: "bad-loop-str",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "b_bad_loop",
            engineExport: { targets: ["godot4"], loop: "true" as never },
          },
          {
            id: "bad-name-bool",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "b_bad_name",
            engineExport: { targets: ["godot4"], animationName: true as never },
          },
          {
            id: "bad-pad-null",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "b_bad_pad",
            engineExport: { targets: ["godot4"], padding: null as never },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(badBatchReport.ok, false);
    assert.equal(badBatchReport.succeeded, 1);
    assert.equal(badBatchReport.failed, 4);
    assert.equal(badBatchReport.results[0]!.status, "ok");
    assert.equal(badBatchReport.results[0]!.engineExport!.loop, false);
    assert.equal(badBatchReport.results[0]!.engineExport!.padding, 0);
    for (const badOut of ["b_bad_null", "b_bad_loop", "b_bad_name", "b_bad_pad"]) {
      assert.equal(fs.existsSync(path.join(tmpDir, badOut)), false, `${badOut} must not be created on error`);
    }

    // 6. Regular file occupying <outDir>/engine must fail BEFORE writing frames/spritesheet/preview/metadata
    const occupiedDir = path.join(tmpDir, "occupied");
    fs.mkdirSync(occupiedDir, { recursive: true });
    fs.writeFileSync(path.join(occupiedDir, "engine"), "not a directory", "utf8");
    const occupiedReport = runBatchManifest(
      {
        tasks: [
          {
            id: "engine-is-file",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "occupied",
            overwrite: true,
            engineExport: { targets: ["godot4"] },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(occupiedReport.ok, false);
    assert.match(occupiedReport.results[0]!.error ?? "", /non-directory/);
    assert.equal(fs.existsSync(path.join(occupiedDir, "frames")), false);
    assert.equal(fs.existsSync(path.join(occupiedDir, "spritesheet.png")), false);
    assert.equal(fs.existsSync(path.join(occupiedDir, "preview.gif")), false);
    assert.equal(fs.existsSync(path.join(occupiedDir, "metadata.json")), false);

    // 7. Cross-entry consistency check on non-square portrait_drift.json (CLI vs batch atlas.png byte-for-byte & atlas.json exact match)
    const cliRectDir = path.join(tmpDir, "cmp_cli");
    const cliRectRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "render",
        "examples/portrait_drift.json",
        "--out",
        cliRectDir,
        "--engines",
        "godot4,unity6",
        "--atlas-cols",
        "5",
        "--atlas-padding",
        "2",
        "--pivot",
        "0.25,0.75",
        "--loop",
        "true",
        "--anim-name",
        "portrait_drift",
        "--ppu",
        "16",
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliRectRes.status, 0, cliRectRes.stderr);
    const batchCmp = runBatchManifest(
      {
        tasks: [
          {
            id: "cmp-batch",
            recipe: path.resolve("examples/portrait_drift.json"),
            outDir: "cmp_batch",
            engineExport: {
              targets: ["godot4", "unity6"],
              columns: 5,
              padding: 2,
              pivot: { x: 0.25, y: 0.75 },
              loop: true,
              animationName: "portrait_drift",
              pixelsPerUnit: 16,
            },
          },
        ],
      },
      tmpDir,
    );
    assert.equal(batchCmp.ok, true);
    assert.equal(
      fs.readFileSync(path.join(cliRectDir, "engine/atlas.png")).equals(
        fs.readFileSync(path.join(tmpDir, "cmp_batch/engine/atlas.png")),
      ),
      true,
      "CLI and batch atlas.png must match byte-for-byte",
    );
    assert.equal(
      fs.readFileSync(path.join(cliRectDir, "engine/atlas.json"), "utf8"),
      fs.readFileSync(path.join(tmpDir, "cmp_batch/engine/atlas.json"), "utf8"),
      "CLI and batch atlas.json must match identically",
    );
    assert.equal(
      fs.readFileSync(path.join(cliRectDir, "engine/godot4/sprite_frames.json"), "utf8"),
      fs.readFileSync(path.join(tmpDir, "cmp_batch/engine/godot4/sprite_frames.json"), "utf8"),
      "CLI and batch godot4/sprite_frames.json must match identically",
    );
    assert.equal(
      fs.readFileSync(path.join(cliRectDir, "engine/godot4/sprite_frames.tres"), "utf8"),
      fs.readFileSync(path.join(tmpDir, "cmp_batch/engine/godot4/sprite_frames.tres"), "utf8"),
      "CLI and batch godot4/sprite_frames.tres must match identically",
    );
    assert.equal(
      fs.readFileSync(path.join(cliRectDir, "engine/unity6/unity6_meta.json"), "utf8"),
      fs.readFileSync(path.join(tmpDir, "cmp_batch/engine/unity6/unity6_meta.json"), "utf8"),
      "CLI and batch unity6/unity6_meta.json must match identically",
    );
    const cmpAtlas = JSON.parse(
      fs.readFileSync(path.join(cliRectDir, "engine/atlas.json"), "utf8"),
    ) as { frameCount: number; frames: unknown[] };
    const cmpUnity = JSON.parse(
      fs.readFileSync(path.join(cliRectDir, "engine/unity6/unity6_meta.json"), "utf8"),
    ) as { frameCount: number; frames: Array<{ index: number }> };
    assert.equal(cmpUnity.frameCount, cmpAtlas.frameCount);
    assert.equal(cmpUnity.frames.length, cmpUnity.frameCount);
    // Deleting the last frame leaves sequential indices intact, so frameCount mismatch must be observable.
    const truncatedUnityFrames = cmpUnity.frames.slice(0, -1);
    assert.equal(truncatedUnityFrames.every((f, i) => f.index === i), true);
    assert.notEqual(cmpUnity.frameCount, truncatedUnityFrames.length);

    // 8. Child directory symlink/junction or relative traversal escaping outRoot must fail BEFORE writing any files
    const outRoot = path.join(tmpDir, "safe_out_root");
    const outsideDir = path.join(tmpDir, "outside_target");
    const escapeTaskDir = path.join(outRoot, "escape_task");
    fs.mkdirSync(escapeTaskDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    let canCreateJunction = true;
    try {
      fs.symlinkSync(
        outsideDir,
        path.join(escapeTaskDir, "engine"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        canCreateJunction = false;
      } else {
        throw err;
      }
    }

    if (canCreateJunction) {
      const escapeReport = runBatchManifest(
        {
          tasks: [
            {
              id: "escape-engine-link",
              recipe: path.resolve("presets/hit_spark.json"),
              outDir: "escape_task",
              overwrite: true,
              engineExport: { targets: ["godot4", "unity6"] },
            },
          ],
        },
        tmpDir,
        { outBaseDir: outRoot, outRoot },
      );
      assert.equal(escapeReport.ok, false);
      assert.match(escapeReport.results[0]!.error ?? "", /outside allowed output root/i);
      assert.deepEqual(fs.readdirSync(outsideDir), [], "external target directory must remain empty");
      assert.equal(fs.existsSync(path.join(escapeTaskDir, "frames")), false);
      assert.equal(fs.existsSync(path.join(escapeTaskDir, "spritesheet.png")), false);
      assert.equal(fs.existsSync(path.join(escapeTaskDir, "preview.gif")), false);
      assert.equal(fs.existsSync(path.join(escapeTaskDir, "metadata.json")), false);
    }

    assert.throws(
      () =>
        runBatchManifest(
          {
            tasks: [
              {
                id: "escape-relative-outroot",
                recipe: path.resolve("presets/hit_spark.json"),
                outDir: "../outside_target",
                overwrite: true,
                engineExport: { targets: ["godot4", "unity6"] },
              },
            ],
          },
          tmpDir,
          { outBaseDir: outRoot, outRoot },
        ),
      /outside allowed output root/i,
    );
    assert.deepEqual(fs.readdirSync(outsideDir), [], "external target directory must remain empty");

    // 9. Target-type preflight must also run when engineExport is omitted
    const occupiedCoreDir = path.join(tmpDir, "occupied_core");
    fs.mkdirSync(occupiedCoreDir, { recursive: true });
    fs.writeFileSync(path.join(occupiedCoreDir, "frames"), "not a directory", "utf8");
    const occupiedCoreReport = runBatchManifest(
      {
        tasks: [
          {
            id: "frames-is-file",
            recipe: path.resolve("presets/hit_spark.json"),
            outDir: "occupied_core",
            overwrite: true,
          },
        ],
      },
      tmpDir,
    );
    assert.equal(occupiedCoreReport.ok, false);
    assert.match(occupiedCoreReport.results[0]!.error ?? "", /non-directory/);
    assert.equal(fs.existsSync(path.join(occupiedCoreDir, "spritesheet.png")), false);
    assert.equal(fs.existsSync(path.join(occupiedCoreDir, "preview.gif")), false);
    assert.equal(fs.existsSync(path.join(occupiedCoreDir, "metadata.json")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
