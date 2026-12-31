import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MCP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(MCP_DIR, "..");
const SERVER_PATH = path.join(MCP_DIR, "src", "server.ts");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");

test("MCP compact defaults, per-call opt-out, selective validation and file-only preview", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-mcp-compact-"));
  const recipePath = "loop_pulse.json";
  fs.copyFileSync(path.join(REPO_ROOT, "examples", recipePath), path.join(workDir, recipePath));
  const client = new Client({ name: "pixelfx-compact-test", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH, "--work-root", workDir, "--compact"],
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: { recipePath, ...args } });
    const blocks = res.content as Array<{ type: string; text: string }>;
    assert.equal(Boolean(res.isError), false, blocks[0]?.text);
    assert.deepEqual(blocks.map(b => b.type), ["text"]);
    return JSON.parse(blocks[0]!.text);
  };
  try {
    await client.connect(transport);
    const validation = await call("pixelfx_validate", { nodeIds: ["halo"] });
    assert.equal(validation.palette, undefined);
    assert.deepEqual(validation.nodes.map((n: { id: string }) => n.id), ["halo"]);
    const full = await call("pixelfx_validate", { compact: false });
    assert.ok(full.palette.length > 0);
    const compact = await call("pixelfx_analyze", {});
    assert.equal(compact.summary.sampledCount, 24);
    assert.equal(compact.frames, undefined);
    const missingPath = await client.callTool({
      name: "pixelfx_preview", arguments: { recipePath, includeImage: false },
    });
    assert.equal(missingPath.isError, true);
    const preview = await call("pixelfx_preview", {
      includeImage: false, outPath: "preview.png", frames: [1, 5], scale: 1,
    });
    assert.deepEqual(preview.frames, [1, 5]);
    assert.ok(fs.statSync(preview.file).size > 0);
    const result = await call("pixelfx_render", {
      outDir: "test", overrides: { nodeParams: { halo: { radius: 3 } } },
    });
    assert.equal(result.files.frames, undefined);
    assert.ok(fs.existsSync(path.join(workDir, "output", result.files.preview)));
  } finally {
    await client.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("MCP stdio server works from non-repo cwd, enforces roots, recovers after errors, and matches CLI PNG preview byte-for-byte", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-mcp-work-"));
  const outDir = path.join(workDir, "out");
  const cwdDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-mcp-cwd-"));
  fs.mkdirSync(outDir, { recursive: true });

  // Copy sword example & its PNG into workDir to test real workspace PNG loading under root confinement
  fs.mkdirSync(path.join(workDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", "assets", "crystal_sword.png"),
    path.join(workDir, "assets", "crystal_sword.png"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", "sword_glow.json"),
    path.join(workDir, "sword_glow.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", "portrait_drift.json"),
    path.join(workDir, "portrait_drift.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", "palette_prism.json"),
    path.join(workDir, "palette_prism.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", "lava_cycle.json"),
    path.join(workDir, "lava_cycle.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", "sword_palette_map.json"),
    path.join(workDir, "sword_palette_map.json"),
  );
  fs.writeFileSync(
    path.join(workDir, "custom.hex"),
    "\uFEFF; custom hex\n#112233\n#445566\n#445566\n#FFEEDD\n",
    "utf8",
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH, "--work-root", workDir, "--out-root", outDir],
    cwd: cwdDir,
  });

  const client = new Client({ name: "pixelfx-e2e-test", version: "0.1.0" });

  try {
    await client.connect(transport);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "pixelfx_analyze",
      "pixelfx_batch",
      "pixelfx_copy_preset",
      "pixelfx_describe_node",
      "pixelfx_list",
      "pixelfx_palette_extract",
      "pixelfx_palette_get",
      "pixelfx_palette_import",
      "pixelfx_palettes",
      "pixelfx_preview",
      "pixelfx_render",
      "pixelfx_tune",
      "pixelfx_validate",
      "pixelfx_variants",
    ]);

    // 1. Discover presets via Chinese query
    const listRes = await client.callTool({
      name: "pixelfx_list",
      arguments: { query: "火焰" },
    });
    assert.equal(Boolean(listRes.isError), false);
    const listPayload = JSON.parse(
      (listRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { presets: Array<{ name: string }> };
    assert.deepEqual(listPayload.presets.map((p) => p.name), ["fire"]);

    // 2. Path traversal outside workRoot must fail cleanly
    const escapeRes = await client.callTool({
      name: "pixelfx_validate",
      arguments: { recipePath: "../outside.json" },
    });
    assert.equal(escapeRes.isError, true);
    assert.match(
      (escapeRes.content as Array<{ type: string; text: string }>)[0]!.text,
      /outside allowed work root/i,
    );

    // 3. Server stays alive after error: validate & preview sword_glow.json (with PNG asset!)
    const valRes = await client.callTool({
      name: "pixelfx_validate",
      arguments: { recipePath: "sword_glow.json" },
    });
    assert.equal(Boolean(valRes.isError), false);

    const previewRes = await client.callTool({
      name: "pixelfx_preview",
      arguments: {
        recipePath: "sword_glow.json",
        frames: [0],
        scale: 1,
        layout: "single",
        background: "transparent",
      },
    });
    assert.equal(Boolean(previewRes.isError), false);
    const content = previewRes.content as Array<{
      type: string;
      data?: string;
      mimeType?: string;
    }>;
    const imgBlock = content.find((c) => c.type === "image");
    assert.ok(imgBlock && imgBlock.mimeType === "image/png" && imgBlock.data);
    const mcpPng = Buffer.from(imgBlock.data, "base64");

    // Compare MCP preview PNG byte-for-byte against CLI preview PNG!
    const cliOutPng = path.join(outDir, "cli_sword_f0.png");
    const cliRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "preview",
        path.join(workDir, "sword_glow.json"),
        "--out",
        cliOutPng,
        "--frames",
        "0",
        "--scale",
        "1",
        "--layout",
        "single",
        "--bg",
        "transparent",
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliPng = fs.readFileSync(cliOutPng);
    assert.equal(mcpPng.equals(cliPng), true, "MCP and CLI PNG preview must match byte-for-byte");

    // 3b. MCP pixelfx_analyze returns identical loopSeam diagnostics as CLI analyze
    const analyzeRes = await client.callTool({
      name: "pixelfx_analyze",
      arguments: { recipePath: "sword_glow.json", frames: "all" },
    });
    assert.equal(Boolean(analyzeRes.isError), false);
    const mcpAnalyze = JSON.parse(
      (analyzeRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { loopSeam: unknown };
    const cliAnalyzeRes = spawnSync(
      process.execPath,
      [CLI_PATH, "analyze", path.join(workDir, "sword_glow.json"), "--frames", "all"],
      { encoding: "utf8" },
    );
    assert.equal(cliAnalyzeRes.status, 0, cliAnalyzeRes.stderr);
    const cliAnalyze = JSON.parse(cliAnalyzeRes.stdout.trim()) as { loopSeam: unknown };
    assert.deepEqual(mcpAnalyze.loopSeam, cliAnalyze.loopSeam);

    // 3c. Rectangular portrait recipe works identically across MCP validate, preview, and analyze
    const rectValRes = await client.callTool({
      name: "pixelfx_validate",
      arguments: { recipePath: "portrait_drift.json" },
    });
    assert.equal(Boolean(rectValRes.isError), false);
    const rectVal = JSON.parse(
      (rectValRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { width: number; height: number; size?: number };
    assert.equal(rectVal.width, 64);
    assert.equal(rectVal.height, 128);
    assert.equal(rectVal.size, undefined);

    const rectPrevRes = await client.callTool({
      name: "pixelfx_preview",
      arguments: {
        recipePath: "portrait_drift.json",
        frames: [0],
        scale: 1,
        layout: "single",
        background: "transparent",
      },
    });
    assert.equal(Boolean(rectPrevRes.isError), false);
    const rectImg = (rectPrevRes.content as Array<{ type: string; data?: string; mimeType?: string }>).find(
      (c) => c.type === "image",
    );
    assert.ok(rectImg?.data);
    const cliRectPng = path.join(outDir, "cli_portrait_f0.png");
    const cliRectRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "preview",
        path.join(workDir, "portrait_drift.json"),
        "--out",
        cliRectPng,
        "--frames",
        "0",
        "--scale",
        "1",
        "--layout",
        "single",
        "--bg",
        "transparent",
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliRectRes.status, 0, cliRectRes.stderr);
    assert.equal(Buffer.from(rectImg.data, "base64").equals(fs.readFileSync(cliRectPng)), true);

    // 3d. Dynamic multicolor palette & node-independent palette parity across MCP describe, validate, preview, render, and batch
    const descColRes = await client.callTool({
      name: "pixelfx_describe_node",
      arguments: { type: "colorize" },
    });
    assert.equal(Boolean(descColRes.isError), false);
    const descCol = JSON.parse(
      (descColRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { node: { palette: { minColors: number; maxColors: number } } };
    assert.equal(descCol.node.palette.minColors, 2);
    assert.equal(descCol.node.palette.maxColors, 256);

    const prismValRes = await client.callTool({
      name: "pixelfx_validate",
      arguments: { recipePath: "palette_prism.json" },
    });
    assert.equal(Boolean(prismValRes.isError), false);
    const prismVal = JSON.parse(
      (prismValRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { palette: string[]; nodePalettes: Record<string, string[]> };
    assert.equal(prismVal.palette.length, 12);
    assert.deepEqual(Object.keys(prismVal.nodePalettes).sort(), [
      "core_colored",
      "outer_ring",
      "stars",
    ]);

    const prismRenderRes = await client.callTool({
      name: "pixelfx_render",
      arguments: { recipePath: "palette_prism.json", outDir: "prism_mcp" },
    });
    assert.equal(Boolean(prismRenderRes.isError), false, JSON.stringify(prismRenderRes.content));

    const prismCliDir = path.join(outDir, "prism_cli");
    const prismCliRes = spawnSync(
      process.execPath,
      [CLI_PATH, "render", path.join(workDir, "palette_prism.json"), "--out", prismCliDir],
      { encoding: "utf8" },
    );
    assert.equal(prismCliRes.status, 0, prismCliRes.stderr);
    assert.equal(
      fs.readFileSync(path.join(outDir, "prism_mcp/spritesheet.png")).equals(
        fs.readFileSync(path.join(prismCliDir, "spritesheet.png")),
      ),
      true,
      "MCP and CLI palette_prism spritesheet.png must match byte-for-byte",
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, "prism_mcp/metadata.json"), "utf8"),
      fs.readFileSync(path.join(prismCliDir, "metadata.json"), "utf8"),
      "MCP and CLI palette_prism metadata.json must match identically",
    );

    const prismBatchRes = await client.callTool({
      name: "pixelfx_batch",
      arguments: {
        manifest: {
          tasks: [
            { id: "prism_b", recipe: "palette_prism.json", outDir: "prism_batch" },
          ],
        },
      },
    });
    assert.equal(Boolean(prismBatchRes.isError), false, JSON.stringify(prismBatchRes.content));
    assert.equal(
      fs.readFileSync(path.join(outDir, "prism_batch/spritesheet.png")).equals(
        fs.readFileSync(path.join(prismCliDir, "spritesheet.png")),
      ),
      true,
      "MCP batch and CLI palette_prism spritesheet.png must match byte-for-byte",
    );

    // 3e. P5.2 palette library, import, extract, paletteMap & paletteCycle MCP/CLI parity
    const palListRes = await client.callTool({
      name: "pixelfx_palettes",
      arguments: { query: "熔岩" },
    });
    assert.equal(Boolean(palListRes.isError), false);
    const palList = JSON.parse(
      (palListRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { palettes: Array<{ id: string }> };
    assert.ok(palList.palettes.some((p) => p.id === "molten_lava"));

    const palGetRes = await client.callTool({
      name: "pixelfx_palette_get",
      arguments: { id: "ocean_caustics" },
    });
    assert.equal(Boolean(palGetRes.isError), false);
    const palGet = JSON.parse(
      (palGetRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { palette: { id: string; colorCount: number } };
    assert.equal(palGet.palette.colorCount, 12);

    const palImpRes = await client.callTool({
      name: "pixelfx_palette_import",
      arguments: { filePath: "custom.hex", outPath: "imported_custom.json" },
    });
    assert.equal(Boolean(palImpRes.isError), false, JSON.stringify(palImpRes.content));
    const palImp = JSON.parse(
      (palImpRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { colors: string[] };
    assert.deepEqual(palImp.colors, ["#112233", "#445566", "#445566", "#FFEEDD"]);
    assert.equal(fs.existsSync(path.join(outDir, "imported_custom.json")), true);

    const palImpEscape = await client.callTool({
      name: "pixelfx_palette_import",
      arguments: { filePath: "../outside.hex" },
    });
    assert.equal(palImpEscape.isError, true);

    const palExtRes = await client.callTool({
      name: "pixelfx_palette_extract",
      arguments: { filePath: "assets/crystal_sword.png", maxColors: 8 },
    });
    assert.equal(Boolean(palExtRes.isError), false, JSON.stringify(palExtRes.content));
    const palExt = JSON.parse(
      (palExtRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { colorCount: number; colors: string[] };
    assert.ok(palExt.colorCount >= 2 && palExt.colorCount <= 8);

    const lavaMcpRes = await client.callTool({
      name: "pixelfx_render",
      arguments: { recipePath: "lava_cycle.json", outDir: "lava_mcp" },
    });
    assert.equal(Boolean(lavaMcpRes.isError), false, JSON.stringify(lavaMcpRes.content));
    const lavaCliDir = path.join(outDir, "lava_cli");
    const lavaCliRes = spawnSync(
      process.execPath,
      [CLI_PATH, "render", path.join(workDir, "lava_cycle.json"), "--out", lavaCliDir],
      { encoding: "utf8" },
    );
    assert.equal(lavaCliRes.status, 0, lavaCliRes.stderr);
    assert.equal(
      fs.readFileSync(path.join(outDir, "lava_mcp/spritesheet.png")).equals(
        fs.readFileSync(path.join(lavaCliDir, "spritesheet.png")),
      ),
      true,
      "MCP and CLI lava_cycle spritesheet.png must match byte-for-byte",
    );

    const swordMapPrevRes = await client.callTool({
      name: "pixelfx_preview",
      arguments: {
        recipePath: "sword_palette_map.json",
        frames: [0],
        scale: 1,
        layout: "single",
        background: "transparent",
      },
    });
    assert.equal(Boolean(swordMapPrevRes.isError), false, JSON.stringify(swordMapPrevRes.content));
    const swordMapImg = (
      swordMapPrevRes.content as Array<{ type: string; data?: string }>
    ).find((c) => c.type === "image");
    assert.ok(swordMapImg?.data);
    const cliSwordMapPng = path.join(outDir, "cli_sword_map.png");
    const cliSwordMapRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "preview",
        path.join(workDir, "sword_palette_map.json"),
        "--out",
        cliSwordMapPng,
        "--frames",
        "0",
        "--scale",
        "1",
        "--layout",
        "single",
        "--bg",
        "transparent",
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliSwordMapRes.status, 0, cliSwordMapRes.stderr);
    assert.equal(
      Buffer.from(swordMapImg.data, "base64").equals(fs.readFileSync(cliSwordMapPng)),
      true,
    );

    // 3f. P5.3 optional worker_threads parity for MCP pixelfx_render (serial vs workers=4)
    fs.copyFileSync(
      path.join(REPO_ROOT, "presets", "nebula.json"),
      path.join(workDir, "nebula.json"),
    );
    const nebW1 = await client.callTool({
      name: "pixelfx_render",
      arguments: { recipePath: "nebula.json", outDir: "neb_w1", workers: 1 },
    });
    const nebW4 = await client.callTool({
      name: "pixelfx_render",
      arguments: { recipePath: "nebula.json", outDir: "neb_w4", workers: 4 },
    });
    assert.equal(Boolean(nebW1.isError), false, JSON.stringify(nebW1.content));
    assert.equal(Boolean(nebW4.isError), false, JSON.stringify(nebW4.content));
    assert.equal(
      fs.readFileSync(path.join(outDir, "neb_w1/spritesheet.png")).equals(
        fs.readFileSync(path.join(outDir, "neb_w4/spritesheet.png")),
      ),
      true,
      "MCP serial and parallel nebula spritesheet.png must match byte-for-byte",
    );

    // 3g. P5.4 optional WebGPU backend parity for MCP pixelfx_render / pixelfx_batch / describe
    const descPmRes = await client.callTool({
      name: "pixelfx_describe_node",
      arguments: { type: "paletteMap" },
    });
    assert.equal(Boolean(descPmRes.isError), false);
    const descPm = JSON.parse(
      (descPmRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { node: { gpu: { supported: boolean } } };
    assert.equal(descPm.node.gpu.supported, true);

    const lavaAutoRes = await client.callTool({
      name: "pixelfx_render",
      arguments: { recipePath: "lava_cycle.json", outDir: "lava_auto_mcp", backend: "auto" },
    });
    assert.equal(Boolean(lavaAutoRes.isError), false, JSON.stringify(lavaAutoRes.content));
    const lavaAutoPayload = JSON.parse(
      (lavaAutoRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { backend: { requestedBackend: string; actualBackend: string } };
    assert.equal(lavaAutoPayload.backend.requestedBackend, "auto");
    assert.equal(
      fs.readFileSync(path.join(outDir, "lava_auto_mcp/spritesheet.png")).equals(
        fs.readFileSync(path.join(lavaCliDir, "spritesheet.png")),
      ),
      true,
      "MCP auto-backend and CLI lava_cycle spritesheet.png must match byte-for-byte",
    );

    const lavaBatchAutoRes = await client.callTool({
      name: "pixelfx_batch",
      arguments: {
        backend: "auto",
        manifest: {
          tasks: [
            { id: "lb1", recipe: "lava_cycle.json", outDir: "lava_batch_auto" },
            { id: "sb1", recipe: "sword_palette_map.json", outDir: "sword_batch_auto" },
          ],
        },
      },
    });
    assert.equal(Boolean(lavaBatchAutoRes.isError), false, JSON.stringify(lavaBatchAutoRes.content));
    const lavaBatchAuto = JSON.parse(
      (lavaBatchAutoRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { ok: boolean; requestedBackend: string; results: Array<{ id: string; backendInfo?: { actualBackend: string } }> };
    assert.equal(lavaBatchAuto.ok, true);
    assert.equal(lavaBatchAuto.requestedBackend, "auto");
    assert.equal(lavaBatchAuto.results.length, 2);
    assert.ok(lavaBatchAuto.results[0]?.backendInfo?.actualBackend);
    assert.equal(
      fs.readFileSync(path.join(outDir, "lava_batch_auto/spritesheet.png")).equals(
        fs.readFileSync(path.join(lavaCliDir, "spritesheet.png")),
      ),
      true,
    );

    // 3h. P5.5 expanded long-animation recipe via MCP validate + render
    fs.copyFileSync(
      path.join(REPO_ROOT, "examples", "long_cycle_128.json"),
      path.join(workDir, "long_cycle_128.json"),
    );
    const longValRes = await client.callTool({
      name: "pixelfx_validate",
      arguments: { recipePath: "long_cycle_128.json" },
    });
    assert.equal(Boolean(longValRes.isError), false, JSON.stringify(longValRes.content));
    const longRenderRes = await client.callTool({
      name: "pixelfx_render",
      arguments: {
        recipePath: "long_cycle_128.json",
        outDir: "long_mcp",
        backend: "auto",
      },
    });
    assert.equal(Boolean(longRenderRes.isError), false, JSON.stringify(longRenderRes.content));
    const longMeta = JSON.parse(
      fs.readFileSync(path.join(outDir, "long_mcp/metadata.json"), "utf8"),
    ) as { frameCount: number; spritesheet: { layout: string }; frames: Array<{ file: string }> };
    assert.equal(longMeta.frameCount, 128);
    assert.equal(longMeta.spritesheet.layout, "grid");
    assert.equal(longMeta.frames[0]!.file, "frames/000.png");
    assert.equal(longMeta.frames[127]!.file, "frames/127.png");

    // 4. Copy preset & render inside outRoot
    const copyRes = await client.callTool({
      name: "pixelfx_copy_preset",
      arguments: { name: "fire", outPath: "my_fire.json" },
    });
    assert.equal(Boolean(copyRes.isError), false);
    assert.equal(fs.existsSync(path.join(outDir, "my_fire.json")), true);

    const renderRes = await client.callTool({
      name: "pixelfx_render",
      arguments: { recipePath: "sword_glow.json", outDir: "sword_out" },
    });
    assert.equal(Boolean(renderRes.isError), false);
    assert.equal(fs.existsSync(path.join(outDir, "sword_out/spritesheet.png")), true);
    assert.equal(fs.existsSync(path.join(outDir, "sword_out/preview.gif")), true);

    // 4b. Optional Godot 4 & Unity 6 engine atlas export via MCP pixelfx_render
    const engRenderRes = await client.callTool({
      name: "pixelfx_render",
      arguments: {
        recipePath: "portrait_drift.json",
        outDir: "portrait_eng",
        engines: ["godot4", "unity6"],
        atlasColumns: 5,
        atlasPadding: 2,
        pivot: { x: 0.25, y: 0.75 },
        loop: true,
        animationName: "portrait_drift",
        pixelsPerUnit: 16,
      },
    });
    assert.equal(Boolean(engRenderRes.isError), false, JSON.stringify(engRenderRes.content));
    assert.equal(fs.existsSync(path.join(outDir, "portrait_eng/engine/atlas.png")), true);
    assert.equal(fs.existsSync(path.join(outDir, "portrait_eng/engine/atlas.json")), true);
    assert.equal(fs.existsSync(path.join(outDir, "portrait_eng/engine/godot4/sprite_frames.tres")), true);
    const uMeta = JSON.parse(
      fs.readFileSync(path.join(outDir, "portrait_eng/engine/unity6/unity6_meta.json"), "utf8"),
    ) as { origin: string; loop: boolean; pivot: { x: number; y: number } };
    assert.equal(uMeta.origin, "bottom-left");
    assert.equal(uMeta.loop, true);
    assert.deepEqual(uMeta.pivot, { x: 0.25, y: 0.25 });

    // Cross-entry parity: real MCP engine export must match CLI byte-for-byte on atlas.png and atlas.json!
    const cliEngDir = path.join(outDir, "portrait_eng_cli");
    const cliEngRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "render",
        path.join(workDir, "portrait_drift.json"),
        "--out",
        cliEngDir,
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
    assert.equal(cliEngRes.status, 0, cliEngRes.stderr);
    assert.equal(
      fs.readFileSync(path.join(outDir, "portrait_eng/engine/atlas.png")).equals(
        fs.readFileSync(path.join(cliEngDir, "engine/atlas.png")),
      ),
      true,
      "MCP and CLI atlas.png must match byte-for-byte",
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, "portrait_eng/engine/atlas.json"), "utf8"),
      fs.readFileSync(path.join(cliEngDir, "engine/atlas.json"), "utf8"),
      "MCP and CLI atlas.json must match identically",
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, "portrait_eng/engine/godot4/sprite_frames.json"), "utf8"),
      fs.readFileSync(path.join(cliEngDir, "engine/godot4/sprite_frames.json"), "utf8"),
      "MCP and CLI godot4/sprite_frames.json must match identically",
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, "portrait_eng/engine/godot4/sprite_frames.tres"), "utf8"),
      fs.readFileSync(path.join(cliEngDir, "engine/godot4/sprite_frames.tres"), "utf8"),
      "MCP and CLI godot4/sprite_frames.tres must match identically",
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, "portrait_eng/engine/unity6/unity6_meta.json"), "utf8"),
      fs.readFileSync(path.join(cliEngDir, "engine/unity6/unity6_meta.json"), "utf8"),
      "MCP and CLI unity6/unity6_meta.json must match identically",
    );

    // Engine extras without `engines` must fail cleanly
    const badEngRes = await client.callTool({
      name: "pixelfx_render",
      arguments: {
        recipePath: "portrait_drift.json",
        outDir: "should_not_exist_eng",
        atlasColumns: 4,
      },
    });
    assert.equal(badEngRes.isError, true);
    assert.match(
      (badEngRes.content as Array<{ type: string; text: string }>)[0]!.text,
      /require "engines"/,
    );
    assert.equal(fs.existsSync(path.join(outDir, "should_not_exist_eng")), false);

    // 5. Inline batch resolves relative outDir against outRoot even when outRoot != workRoot
    const batchRes = await client.callTool({
      name: "pixelfx_batch",
      arguments: {
        manifest: {
          tasks: [
            { id: "j1", recipe: "sword_glow.json", outDir: "batch_job1" },
          ],
        },
      },
    });
    assert.equal(Boolean(batchRes.isError), false, JSON.stringify(batchRes.content));
    assert.equal(fs.existsSync(path.join(outDir, "batch_job1/spritesheet.png")), true);

    // 6. Nested batch outDirs rejected cleanly
    const nestedBatchRes = await client.callTool({
      name: "pixelfx_batch",
      arguments: {
        manifest: {
          tasks: [
            { id: "p1", recipe: "sword_glow.json", outDir: "nest_dir" },
            { id: "p2", recipe: "sword_glow.json", outDir: "nest_dir/frames" },
          ],
        },
      },
    });
    assert.equal(nestedBatchRes.isError, true);
    assert.match(
      (nestedBatchRes.content as Array<{ type: string; text: string }>)[0]!.text,
      /Nested batch output directory/,
    );

    // 7. Out-of-outRoot write must fail cleanly
    const badWrite = await client.callTool({
      name: "pixelfx_copy_preset",
      arguments: { name: "fire", outPath: "../escape.json" },
    });
    assert.equal(badWrite.isError, true);
  } finally {
    await client.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(cwdDir, { recursive: true, force: true });
  }
});

test("MCP refuses overwriting source recipe or input PNG even when overwrite=true and outRoot equals workRoot", async () => {
  const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-mcp-protect-"));
  const cwdDir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelfx-mcp-protect-cwd-"));
  fs.mkdirSync(path.join(sharedRoot, "assets"), { recursive: true });
  const swordCopy = path.join(sharedRoot, "assets", "crystal_sword.png");
  const recipeCopy = path.join(sharedRoot, "sword_glow.json");
  fs.copyFileSync(path.join(REPO_ROOT, "examples", "assets", "crystal_sword.png"), swordCopy);
  fs.copyFileSync(path.join(REPO_ROOT, "examples", "sword_glow.json"), recipeCopy);
  const origPng = fs.readFileSync(swordCopy);
  const origRecipe = fs.readFileSync(recipeCopy, "utf8");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH, "--work-root", sharedRoot, "--out-root", sharedRoot],
    cwd: cwdDir,
  });
  const client = new Client({ name: "pixelfx-protect-test", version: "0.1.0" });

  try {
    await client.connect(transport);

    const prevOverwrite = await client.callTool({
      name: "pixelfx_preview",
      arguments: {
        recipePath: "sword_glow.json",
        outPath: "assets/crystal_sword.png",
        overwrite: true,
      },
    });
    assert.equal(prevOverwrite.isError, true);
    assert.match(
      (prevOverwrite.content as Array<{ type: string; text: string }>)[0]!.text,
      /Refusing to overwrite input file/,
    );
    assert.equal(fs.readFileSync(swordCopy).equals(origPng), true);

    const tuneOverwriteReal = await client.callTool({
      name: "pixelfx_tune",
      arguments: {
        recipePath: "sword_glow.json",
        nodeId: "aura_colored",
        param: "gamma",
        targetCoverage: 0.3,
        outPath: "sword_glow.json",
        overwrite: true,
      },
    });
    assert.equal(tuneOverwriteReal.isError, true);
    assert.match(
      (tuneOverwriteReal.content as Array<{ type: string; text: string }>)[0]!.text,
      /Refusing to overwrite input file/,
    );
    assert.equal(fs.readFileSync(recipeCopy, "utf8"), origRecipe);

    // MCP pixelfx_batch must refuse overwriting its own manifestPath (metadata.json) even with overwrite: true
    const manifestPath = path.join(sharedRoot, "metadata.json");
    const manifestText = JSON.stringify({
      tasks: [
        {
          id: "clobber-mcp-manifest",
          recipe: "sword_glow.json",
          outDir: ".",
          overwrite: true,
        },
      ],
    });
    fs.writeFileSync(manifestPath, manifestText, "utf8");
    const batchSelf = await client.callTool({
      name: "pixelfx_batch",
      arguments: { manifestPath: "metadata.json" },
    });
    assert.equal(batchSelf.isError, true);
    assert.match(
      (batchSelf.content as Array<{ type: string; text: string }>)[0]!.text,
      /Refusing to overwrite input file/,
    );
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestText);
  } finally {
    await client.close();
    fs.rmSync(sharedRoot, { recursive: true, force: true });
    fs.rmSync(cwdDir, { recursive: true, force: true });
  }
});
