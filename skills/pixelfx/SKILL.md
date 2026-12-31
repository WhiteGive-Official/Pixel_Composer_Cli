---
name: pixelfx
description: Create, inspect, tune, and batch-export deterministic pixel-art VFX animations (fire, smoke, lightning, explosion, slash, portal, shockwave, orb, comet, or effects composited onto transparent PNG sprites) using PixelFX via MCP or CLI. Use when asked to generate pixel VFX spritesheets, GIF previews, recolored variants, or aura/particle overlays for game assets.
---

# PixelFX Workflow

PixelFX renders deterministic pixel-art VFX (CPU by default, with optional `worker_threads` and optional WebGPU acceleration) from JSON recipes into transparent RGBA8 PNG frames, spritesheets (single-row horizontal or auto-wrapped multi-row grid above `4096 px` wide), looping GIF previews, and JSON metadata. Prefer the local **MCP** tools (`pixelfx_*`) when connected; fall back to the **CLI** (`node src/cli.ts ...`) from the repository root.

## 1. Discover Live Schema First

Never guess node names, port names, or parameter bounds.

- **MCP**: call `pixelfx_list` (supports `query` in English or Chinese and `loop` boolean filter), then `pixelfx_describe_node` for any node you plan to edit.
- **CLI**:
  ```bash
  node src/cli.ts list
  node src/cli.ts presets --query fire --loop true
  node src/cli.ts describe particles
  ```

## 2. Start from a Preset or Composite a Transparent PNG

- Copy an editable preset JSON instead of modifying files inside `presets/`:
  - **MCP**: `pixelfx_copy_preset`
  - **CLI**: `node src/cli.ts preset-copy fire --out work/my_fire.json`
- To decorate an existing transparent PNG sprite (weapon, character, prop), use a `graph` recipe with a `png` source node (`params.path` relative to the recipe file directory, `fit`: `"contain"` or `"center"`). Place background glow/halos under the sprite with `blend` (`normal`) and foreground particles on top with `blend` (`add`). Never overwrite the source PNG or source recipe.
- Rectangular `graph` canvases accept paired `"width"` and `"height"` (16..1024, `frames` 1..256, never mixed with `"size"`, joint budget `width * height * frames <= 8,388,608`; e.g., `1024×1024×8`, `512×512×32`, `256×256×128`, `128×128×256`). Sequences over 100 frames zero-pad to 3 digits (`000.png..255.png`); wide spritesheets auto-wrap to multi-row `layout: "grid"` (`<= 4096 px` wide, exact `columns`/`rows`/`x`/`y` in `metadata.json`). `preview` caps output at `4096 px/side` and `4,194,304` pixels; engine atlas exports keep `4096 px/side` and `4,194,304` pixel limits. Normalized coordinates scale per axis; `circle`/`ring` radii use the short side. For full-frame drifting/warping backgrounds, set `boundary: "clamp"` or `"wrap"` on `transform`/`displace` instead of zooming to crop edges (do not claim `"wrap"` alone makes arbitrary art spatially tileable).
- Global `palette` accepts **2–256** `#RRGGBB` colors (order and duplicates preserved, uppercased). Any `graph` node also accepts an optional sibling `palette` field (2–256 `#RRGGBB` colors): `colorize` prioritizes its node palette over global across `stepped`/`dither`/`smooth` (with `gamma`/`alphaThreshold` and Bayer 4×4), `paletteMap` matches actual RGB distance (`rgb`/`redmean`, equidistant ties pick smallest index), and `paletteCycle` rotates matched indices cyclically across frames (`forward`/`reverse`, integer `cycles`, Euclidean-modulo `offset`, optional `rangeStart`/`rangeEnd`, `exactMatch`, first index wins on duplicates, no extra duplicate end frame; pair with `paletteMap` upstream for arbitrary colorful inputs). Other image nodes with an explicit `palette` apply one default `stepped` luminance mapping (`gamma = 1`) preserving alpha without mutating shared branches. Omit `palette` on `png` (and other nodes) to preserve original colors. Legacy `shockwave` maps its 4 tiers via `round(i * (N - 1) / 3)`. Keep `posterize` separate (per-channel quantization). `metadata.json`, CLI, and MCP report `nodePalettes` when local palettes are used.
- Discover/reuse the 10 built-in palettes via CLI (`palettes`, `palette-get`) or MCP (`pixelfx_palettes`, `pixelfx_palette_get`). Import local `.hex`/`.gpl` or extract 2–256 colors from transparent PNGs via CLI (`palette-import`, `palette-extract`) or MCP (`pixelfx_palette_import`, `pixelfx_palette_extract`) — normalized offline inside `workRoot`, never reading files during rendering. Variants/batch/render overrides accept `nodePalettes: { "<nodeId>": ["#RRGGBB", ...] }`.
- Distinguish **transparent foreground sprites** (`shield`, `heal_motes`, `hit_spark`, `sword_glow`) from **full-frame scenes** (`cloudscape`, `nebula`, `water_ripples`, `aurora`, `rain`), **static vs animated**, and **perspective / motion direction**: use `ripples` for **top-down outward radial expansion** (e.g., bubbling water surface — 5+ staggered rings in 1 node) and `particles` (`direction: -90`, negative `gravity`) for **side-view upward drift** (e.g., rising embers or healing motes). On full-frame scenes, check dominant color distribution, accidental transparent holes (`coverage === 1`), and `loopSeam` instead of relying on sprite margin metrics.

## 3. Validate Before Rendering

Always validate recipes (including PNG asset decoding and DAG cycle checks) before writing full outputs:

- **MCP**: `pixelfx_validate` (accepts inline `recipe` or `recipePath`)
- **CLI**: `node src/cli.ts validate work/my_effect.json`

## 4. Preview, Analyze, and Tune

1. **Quick keyframe preview** (first, middle, last frames without generating a full sequence or GIF):
   - **MCP**: `pixelfx_preview` returns an `image/png` block directly plus frame coordinates.
   - **CLI**: `node src/cli.ts preview work/my_effect.json --out output/preview.png --frames key --scale 3`
2. **Quantitative frame check & loop seam diagnostics** (coverage, bounding box, margins, edge clipping, empty frames, and `loopSeam` risk report comparing frame `N-1 -> 0` against adjacent median/P95 when all frames are analyzed in order):
   - **MCP**: `pixelfx_analyze`
   - **CLI**: `node src/cli.ts analyze work/my_effect.json --frames all`
   - Keep **time phase** (`"loop": true` on numeric keyframe tracks wraps last keyframe across `frames` back to first using last keyframe's `easing`), **seam perception** (`loopSeam` flags jumps only; pixel-identical endpoints are NOT required and can feel like a pause), and **GIF playback count** (`loop: 0` repeats playback only) distinct.
3. **Deterministic auto-tuning** of one static numeric parameter toward a target visible coverage (never overwrites animated keyframes):
   - **MCP**: `pixelfx_tune`
   - **CLI**: `node src/cli.ts tune work/my_effect.json --node <id> --param <name> --target 0.25 --out work/tuned.json`

Check preview images for clear silhouette, transparent background, smooth motion/loop seam, and zero unintended edge clipping.

## 5. Variants and Batch Export

- **Variants** (deterministic seed/palette/fps/nodeParams overrides without mutating the source; relative `png` paths are automatically rewritten):
  - **MCP**: `pixelfx_variants`
  - **CLI**: `node src/cli.ts variants presets/fire.json --spec examples/fire_variants.json --out output/variants`
- **Full render** (writes `frames/*.png`, `spritesheet.png`, `preview.gif`, `metadata.json` without clearing unrelated files):
  - **MCP**: `pixelfx_render` (optionally pass `engines: ["godot4", "unity6"]`, `atlasColumns`, `atlasPadding`, `pivot`, `loop`, `animationName`)
  - **CLI**: `node src/cli.ts render work/my_effect.json --out output/my_effect`
  - Add `--engines godot4,unity6 --atlas-cols <n> --atlas-padding <px> --pivot <x,y> --loop <true|false>` for optional lossless multi-row engine atlas exports under `engine/` (see `engines/godot4/` and `engines/unity6/` adapters; default exports stay unchanged).
  - Pass optional `--workers <1..32>` (CLI `render`/`batch`) or `workers` (MCP `pixelfx_render`/`pixelfx_batch`) for optional `worker_threads` CPU parallelism (defaults to `1`; small renders below `131,072` pixels automatically stay serial, and static subgraphs are cached per renderer automatically).
  - Pass optional `--backend <cpu|auto|webgpu>` (CLI `render`/`batch`) or `backend` (MCP `pixelfx_render`/`pixelfx_batch`) for optional WebGPU compute acceleration (defaults to `cpu`; first-batch WGSL shaders cover `paletteMap`, `paletteCycle`, and `outline` with byte-for-byte RGBA8 parity). `auto` falls back safely to CPU and reports `fallbackReason`; `webgpu` errors clearly when unavailable or when a recipe has no GPU-supported nodes. Check `describe`/`pixelfx_describe_node` `gpu.supported` live. Small sprites (`<=64×64`) are typically faster on CPU; WebGPU pays off on larger 256-color workloads (`256×256`).
- **Batch manifest** (validates unique task IDs and output dirs; single-task errors do not erase successful tasks):
  - **MCP**: `pixelfx_batch`
  - **CLI**: `node src/cli.ts batch examples/batch_manifest.json`

## 6. Error Recovery

- On CLI failure, exit code is non-zero and `stderr` carries a locatable field path, node ID, or file reason (except `batch` partial failure, which also emits a parseable JSON report on `stdout`). Fix the reported field and re-validate before re-rendering.
- On MCP failure, `isError: true` is returned and the server stays alive for subsequent calls.
- Overwrite policy: `preset-copy`, `variants`, `preview`, `tune --out`, `batch` tasks, and MCP `pixelfx_render` refuse to overwrite existing target files/artifacts unless `--overwrite` / `overwrite: true` is set. CLI `render` overwrites its own output artifacts (`frames/*.png`, `spritesheet.png`, `preview.gif`, `metadata.json`) without clearing unrelated files. All commands refuse to write inside `presets/`, refuse to overwrite input recipes or input PNGs (even with overwrite enabled, and across all tasks in a batch), and stay inside configured MCP roots.
- Treat PNG (`frames/*.png`, `spritesheet.png`) as the canonical baseline for color and partial alpha; GIF previews use 1-bit transparency (`alpha < 128` -> transparent index 0, `disposal = 2`), up to 255 opaque colors (exact high-frequency colors kept verbatim when >255), and cumulative 10ms delays (`metadata.preview.frameDelaysMs`, `durationMs`, `minDelayClamped`; 1–50 fps within ±5ms cumulative error, 51–60 fps clamped to 20ms min delay).
