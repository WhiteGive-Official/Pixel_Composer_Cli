# PixelFX (Agent-Ready Pixel VFX Node Engine)

English | [简体中文](README.zh-CN.md)

Lightweight, deterministic pixel-art VFX node engine designed for AI agents — CPU by default, with optional `worker_threads` parallelism and optional WebGPU compute acceleration.

The core CLI runs completely offline on Node.js 24 + TypeScript with only two required pure-JS runtime dependencies (`pngjs`, `omggif`); no GameMaker, browser, GPU, or external APIs are required. An optional `webgpu` native addon accelerates `paletteMap`, `paletteCycle`, and `outline` when explicitly requested. An optional, independently installed **stdio MCP server** lives under [`mcp/`](mcp/), and a distributable **Agent Skill** lives under [`skills/pixelfx/SKILL.md`](skills/pixelfx/SKILL.md).

## Requirements

- Node.js `>= 24.0.0`
- npm

## Installation

```bash
# Base CLI & engine (2 runtime deps: pngjs, omggif; optional webgpu for GPU compute)
npm install

# CPU-only lightweight install (skip optional native webgpu / Dawn addon ~131 MB)
npm install --omit=optional

# Optional: local stdio MCP adapter (isolated dependencies)
npm --prefix mcp install
```

## Reduce tokens during revisions

Keep one working recipe and read only the nodes involved in an edit. Append `--compact` to shorten JSON replies. Omit it for the original full response. Both modes write identical images and metadata.

```bash
# Create a working copy once
node src/cli.ts preset-copy cloudscape --out output/work/sky.json

# Look up IDs if needed, then read just the relevant nodes
node src/cli.ts validate output/work/sky.json --nodes "*" --compact
node src/cli.ts validate output/work/sky.json --nodes cloud_noise,cloud_bands --compact

# After editing, check the loop if needed and export
node src/cli.ts analyze output/work/sky.json --frames all --compact
node src/cli.ts render output/work/sky.json --out output/sky --compact
```

- Preview, analysis and rendering already validate inputs. If you know the nodes, edit and render directly. Compact replies keep seam status and warnings, artifact paths and batch errors while omitting per-frame details. Use `tune --compact` for a patch and metrics.
- Start the MCP server with `--compact` to enable it by default. Override per call with `compact: true` or `compact: false`. Reuse `recipePath` and pass `nodeIds: ["cloud_noise"]` or `["*"]` to `pixelfx_validate`. For a file-only preview pass both `outPath` and `includeImage: false` to `pixelfx_preview`.
- If you installed a copy of the [pixelfx skill](skills/pixelfx/), refresh the whole directory. It now defaults to a short description of visible changes and the GIF link. Ask for parameters, file lists or reproduction commands when needed.

**Measurement** With the 24-frame `presets/cloudscape.json`, combined JSON output for `list`, `describe fractalNoise`, `validate`, `preview`, `analyze` and `render` fell from 5,367 to 845 tokens (84.3% less). We counted stdout with `o200k_base`, using `--frames key --scale 1` for the preview at `output/compact-check/cloud/keys.png` and `output/compact-check/cloud` for the render. Total conversation cost also depends on the model, tool calls, images and replies.

## CLI Workflow

All commands emit **exactly one JSON object** to `stdout` on success. On failure, commands exit non-zero, print nothing to `stdout`, and write a locatable reason to `stderr`. (Exception: `batch` partial failure exits non-zero **and** prints the parseable per-task JSON report to `stdout` plus a concise summary on `stderr`.)

```bash
# Discovery (supports Chinese & English queries and loop filtering)
node src/cli.ts list
node src/cli.ts presets --query 火焰 --loop true
node src/cli.ts describe png

# Copy an editable preset JSON (refuses overwrite without --overwrite)
node src/cli.ts preset-copy fire --out output/work/my_fire.json

# Validate recipe + PNG assets without rendering or writing files
node src/cli.ts validate examples/sword_glow.json

# On-demand keyframe preview PNG (first/mid/last, nearest-neighbor scaled)
node src/cli.ts preview examples/sword_glow.json --out output/work/sword_preview.png --frames key --scale 3

# Quantitative per-frame metrics & full-sequence loop seam diagnostics
node src/cli.ts analyze examples/loop_pulse.json --frames all

# Deterministic auto-tuning for one static numeric parameter (never overwrites keyframes)
node src/cli.ts tune <recipe.json> --node <id> --param <name> --target 0.28 --steps 9 --out output/work/tuned.json

# Generate reproducible variant recipes (rewrites relative PNG paths cleanly)
node src/cli.ts variants presets/fire.json --spec examples/fire_variants.json --out output/work/variants

# Full render (frames/*.png, spritesheet.png, preview.gif, metadata.json)
node src/cli.ts render examples/sword_glow.json --out output/p3/sword_glow

# Inline overrides (--seed, repeatable --set), union bbox --trim, and integer --scale upscale
node src/cli.ts render presets/hit_spark.json --out output/hit_2x --trim --scale 2 --seed 99 --set impact_ring.softness=0.1 --set sparks.count=12
node src/cli.ts preview presets/arcane_vortex.json --out output/work/vortex.png --set spiral_arms.twist=2.0

# CLI version / help (structured JSON)
node src/cli.ts --version
node src/cli.ts --help

# Optional CPU worker_threads parallelism (reusable WorkerPool for heavy renders & multi-task batches)
node src/cli.ts render presets/nebula.json --out output/p53/nebula --workers 4
node src/cli.ts batch examples/batch_manifest.json --workers 4

# Optional WebGPU backend (cpu default | auto with safe fallback | webgpu strict)
node src/cli.ts render examples/lava_cycle.json --out output/p54/lava --backend webgpu
node src/cli.ts batch examples/batch_manifest.json --backend auto

# Reproducible CPU/GPU performance benchmark (pure render vs PNG/GIF encode vs export vs WebGPU)
node scripts/benchmark.ts --label local --repeats 3 --workers 1,2,4,8 --out output/p53/bench.json
node scripts/benchmark.ts --label p54 --repeats 5 --gpu-only --out output/p54/bench_gpu.json

# Optional Godot 4 & Unity 6 multi-row atlas export (with optional 1px --atlas-extrude edge clamping)
node src/cli.ts render presets/hit_spark.json --out output/hit_spark --engines godot4,unity6 --atlas-cols 4 --atlas-padding 2 --atlas-extrude --pivot 0.5,0.5 --loop false --anim-name hit_spark

# Batch render manifest (preflights unique IDs & outDirs; partial failure preserves successes)
node src/cli.ts batch examples/batch_manifest.json

# Legacy P0/P1 shortcut remains supported
npm run --silent render -- examples/shockwave.json --out output
```

### Path Semantics & Conflict Policy

- Built-in presets resolve relative to the module installation directory (works from any cwd).
- CLI file arguments resolve against the current working directory.
- `png` node `params.path` resolves relative to **its recipe file directory**. When copying, generating variants, or saving tuned recipes to another directory, relative PNG paths are rewritten so they still point to the original asset.
- Built-in `presets/` is strictly read-only. Output commands never clear unrelated files in `--out`, and refuse to overwrite input recipes or input PNG files (in `batch`, this protection spans all tasks' recipes and PNG assets across the entire manifest).
- `preset-copy`, `variants`, `preview`, `tune --out`, `batch` tasks, and MCP `pixelfx_render` refuse to overwrite existing target files/artifacts unless `--overwrite` / `overwrite: true` is passed. CLI `render` overwrites its own output artifact files (`frames/*.png`, `spritesheet.png`, `preview.gif`, `metadata.json`) while keeping unrelated files and still refusing to overwrite inputs or `presets/`.

### npm Scripts

| Command | Purpose |
| --- | --- |
| `npm run check` | Run strict `tsc --noEmit` and all root unit/CLI/preset tests |
| `npm --prefix mcp run check` | Typecheck and run real stdio MCP client E2E tests |
| `npm run list` | Same as `node src/cli.ts list` |
| `npm run describe -- <type>` | Same as `node src/cli.ts describe <type>` |
| `npm run validate -- <recipe.json>` | Same as `node src/cli.ts validate <recipe.json>` |

## Optional Local MCP Server (`mcp/`)

Implemented with `@modelcontextprotocol/sdk@1.32.3` and `zod@3.25.76` over **stdio** transport (no HTTP ports, `stdout` strictly carries MCP protocol messages).

### Start Manually

```bash
node mcp/src/server.ts --work-root <workspace-dir> --out-root <output-dir>
```

Both `--work-root` and `--out-root` are locked at startup and cannot be overridden by tool arguments. Reads are restricted inside `work-root` (realpath + symlink checked; remote URLs rejected), and writes are restricted inside `out-root`. Built-in presets are always read-only.

### Portable MCP Client Config Example

```json
{
  "mcpServers": {
    "pixelfx": {
      "command": "node",
      "args": [
        "<path-to-pixelfx>/mcp/src/server.ts",
        "--work-root",
        "<your-workspace-dir>",
        "--out-root",
        "<your-output-dir>"
      ]
    }
  }
}
```

### Exposed MCP Tools

`pixelfx_list`, `pixelfx_describe_node`, `pixelfx_copy_preset`, `pixelfx_palettes`, `pixelfx_palette_get`, `pixelfx_palette_import`, `pixelfx_palette_extract`, `pixelfx_validate`, `pixelfx_preview` (returns `image/png` content block + frame map), `pixelfx_analyze`, `pixelfx_tune`, `pixelfx_variants`, `pixelfx_render`, `pixelfx_batch`.

## Agent Skill Installation

The distributable skill lives at [`skills/pixelfx/SKILL.md`](skills/pixelfx/SKILL.md).

- **Codex (project skill)**: copy `skills/pixelfx/` into `<your-project>/.agents/skills/pixelfx/`.
- **Claude Code (project skill)**: copy `skills/pixelfx/` into `<your-project>/.claude/skills/pixelfx/`.

## Presets & Examples

| File | Effect | Mode | Description |
| --- | --- | --- | --- |
| [`presets/fire.json`](presets/fire.json) | `graph` | Loop | Warm flame with curling tongues & rising embers |
| [`presets/smoke.json`](presets/smoke.json) | `graph` | One-shot | Cool billowing smoke dissolving upward |
| [`presets/lightning.json`](presets/lightning.json) | `graph` | One-shot | Branching blue-white lightning with afterglow |
| [`presets/explosion.json`](presets/explosion.json) | `graph` | One-shot | Turbulent fireball with falling gravity debris |
| [`presets/slash.json`](presets/slash.json) | `graph` | One-shot | Sweeping tapered crescent blade slash |
| [`presets/portal.json`](presets/portal.json) | `graph` | Loop | Hollow violet portal with rotating vortex & motes |
| [`presets/cloudscape.json`](presets/cloudscape.json) | `graph` | Loop | Full-frame landscape `128×64` layered cloud sea (`posterize`, `levels`, `gradient`) |
| [`presets/nebula.json`](presets/nebula.json) | `graph` | Loop | Full-frame portrait `64×128` deep-space nebula (`cellular`, `sparkle`, `levels`) |
| [`presets/water_ripples.json`](presets/water_ripples.json) | `graph` | Loop | Full-frame top-down `96×96` water surface with 5 staggered `ripples` in 7 nodes |
| [`presets/aurora.json`](presets/aurora.json) | `graph` | Loop | Full-frame landscape `128×64` aurora curtains (`displace` `clamp`, `sparkle`) |
| [`presets/rain.json`](presets/rain.json) | `graph` | Loop | Full-frame landscape `96×64` angled rain streaks with top-down ground splashes |
| [`presets/shield.json`](presets/shield.json) | `graph` | Loop | Transparent foreground energy shield dome (`cellular` mesh, pulsing rim, glints) |
| [`presets/heal_motes.json`](presets/heal_motes.json) | `graph` | Loop | Transparent side-view upward-drifting healing motes with glow & twinkles |
| [`presets/hit_spark.json`](presets/hit_spark.json) | `graph` | One-shot | Transparent impact flash with cross rays, 8-point `sparkle`, ring, and burst |
| [`presets/sunbreak_clouds.json`](presets/sunbreak_clouds.json) | `graph` | Loop | Ultrawide `320×132` emerald sunbreak landscape with cloud-occluded `godRays`, `cumulus`, graphic `dither`, `reflect`, `bloom`, and `chromaticAberration` |
| [`presets/alpine_lake.json`](presets/alpine_lake.json) | `graph` | Loop | Dusk `256×128` alpine mountain lake with parallax `ridge` layers, `rimLight`, occluded sunset `godRays`, `sky`, `cumulus`, `reflect`, and `bloom` |
| [`presets/moonlit_coast.json`](presets/moonlit_coast.json) | `graph` | Loop | Night `256×128` moonlit misty coast with `sky`, `sparkle`, cloud-occluded moonbeams, `ridge` cliffs, `rimLight`, crosshatch `dither`, and `reflect` |
| [`presets/granite_valley.json`](presets/granite_valley.json) | `graph` | Loop | Painterly `320×180` daylight granite `mesa` monolith with drifting golden-bellied `floating` `cumulus`, autumn `treeline` conifers & rocks, and `glassy` `reflect` lake |
| [`presets/pastel_dusk_lake.json`](presets/pastel_dusk_lake.json) | `graph` | Loop | Painterly `320×180` pastel rose-peach sunset lake with stepped-halo `celestial` sun, swept `ribbon` `cumulus`, `alpine` `ridge`, mixed autumn `treeline`, and `glassy` `reflect` |
| [`presets/starry_fjord.json`](presets/starry_fjord.json) | `graph` | Loop | Painterly `320×180` starry alpine fjord night with `stripes` `sky`, `dotted` cross `sparkle` stars, stepped-halo crescent `celestial` moon, snowy `alpine` `ridge`, pine `treeline`, and `glassy` `reflect` |
| [`presets/arcane_vortex.json`](presets/arcane_vortex.json) | `graph` | Loop | Transparent `64×64` arcane sigil vortex wrapping seamless `caustics` through `polar` spiral coordinates with `sine`-driven glyph ring and selective `outline` |
| [`presets/rune_relic.json`](presets/rune_relic.json) | `graph` | Loop | Transparent `64×64` faux-3D levitating rune relic using `transform` (`cleanEdge`), `pingpong` rotation, `normalLight` (posterized bands), `extrude2d`, selective `outline`, and wiggling `particles` |
| [`presets/sunset_lighthouse.json`](presets/sunset_lighthouse.json) | `graph` | Loop | Painterly `320×180` ocean sunset seascape with monumental parted `storm` & `cauliflower` `cumulus` (`underlight`), coastal `lighthouse` + cottage + `boat` + `birds` (`landmark`), and `glassy` `reflect` (`rippleContrast`, `glintWarmth`) |
| [`examples/shockwave.json`](examples/shockwave.json) | `shockwave` | One-shot | P0 blue-purple magic shockwave |
| [`examples/orb.json`](examples/orb.json) | `graph` | Loop | P1 cyan-green pulsing orb with branch reuse |
| [`examples/comet.json`](examples/comet.json) | `graph` | One-shot | P1 warm-gold diagonal comet |
| [`examples/loop_pulse.json`](examples/loop_pulse.json) | `graph` | Loop | P4.1 cyclic `loop: true` pulsing core & ring wrapping across frame 0 |
| [`examples/portrait_drift.json`](examples/portrait_drift.json) | `graph` | Loop | P4.2 portrait `64×128` full-frame `displace` (`boundary: "clamp"`) with round moon & ring |
| [`examples/landscape_horizon.json`](examples/landscape_horizon.json) | `graph` | Loop | P4.2 landscape `128×64` full-frame `displace` (`boundary: "wrap"`) with round sun & halo |
| [`examples/sword_glow.json`](examples/sword_glow.json) | `graph` | Loop | P3 original 24×24 PNG prop (`examples/assets/crystal_sword.png`) with rear blue aura & foreground particles |
| [`examples/palette_prism.json`](examples/palette_prism.json) | `graph` | Loop | P5.1 multicolor prism orb (12-color global palette + independent 8/6/5-color node palettes) |
| [`examples/sword_palette_map.json`](examples/sword_palette_map.json) | `graph` | Static | P5.2 colorful PNG sprite (`examples/assets/crystal_sword.png`) nearest-RGB matched to `twilight_cga` via `paletteMap` |
| [`examples/lava_cycle.json`](examples/lava_cycle.json) | `graph` | Loop | P5.2 static magma terrain with cyclic `molten_lava` band animation via `paletteCycle` |
| [`examples/lava_variants.json`](examples/lava_variants.json) | spec | — | P5.2 `ocean_caustics`, `cyber_neon`, and reverse `rainbow_prism` (`overrides.nodePalettes`) variants for `lava_cycle` |
| [`examples/large_aura_512.json`](examples/large_aura_512.json) | `graph` | Loop | P5.5 large `512×512×16` pulsing energy aura with `outline` (GPU-acceleratable) |
| [`examples/long_cycle_128.json`](examples/long_cycle_128.json) | `graph` | Loop | P5.5 long `128×128×128` cyclic palette animation (`000.png..127.png`, auto grid spritesheet) |
| [`examples/fire_variants.json`](examples/fire_variants.json) | spec | — | Azure & emerald fire variant definitions |
| [`examples/cloudscape_variants.json`](examples/cloudscape_variants.json) | spec | — | Clear sky vs sunset palette-only swap for `cloudscape` |
| [`examples/batch_manifest.json`](examples/batch_manifest.json) | manifest | — | Batch manifest rendering two fire variants + sword glow |
| [`examples/p43_batch_manifest.json`](examples/p43_batch_manifest.json) | manifest | — | P4.3 batch manifest rendering scenes, ripples, and foreground VFX |
| [`examples/p44_engine_batch_manifest.json`](examples/p44_engine_batch_manifest.json) | manifest | — | P4.4 batch manifest exporting portrait loop & one-shot VFX with `engineExport` for Godot 4 & Unity 6 |

## Dynamic Palettes & Per-Node Coloring

- Global `palette` accepts **2–256** `#RRGGBB` hex colors (normalized to uppercase, original order preserved, duplicate colors allowed, immutable after parsing).
- Any `graph` node accepts an optional `palette` array (2–256 `#RRGGBB` colors) as a sibling field to `params`:
  - **`colorize`**: uses its own `palette` when specified, otherwise inherits the global `palette`. All three modes (`stepped`, `dither`, `smooth`) map luminance across the actual palette length while preserving `gamma`, `alphaThreshold`, and Bayer 4×4 behavior (no double colorizing).
  - **Other image nodes** (including `png`, `ring`, `sparkle`, `levels`, etc.): only when `palette` is explicitly set, apply one default `stepped` luminance mapping (`gamma = 1`, `alphaThreshold = 0`) to that node's output while preserving alpha, without mutating upstream inputs or shared sibling branches. Omitting `palette` keeps original output colors unchanged.
- Legacy `shockwave` maps its 4 intensity tiers via `round(i * (N - 1) / 3)` to dynamic palettes, preserving the original 4-tier silhouette.
- `metadata.json`, CLI `validate`/`render`, and MCP `pixelfx_validate`/`pixelfx_render` include `nodePalettes` whenever any node sets a local `palette`. `posterize` keeps its independent per-channel quantization semantics.
- **Built-in palette library (18 original palettes)**: `gameboy_moss` (4), `amber_crt` (4), `twilight_cga` (8), `frost_fire` (8), `ocean_caustics` (12), `molten_lava` (12), `cyber_neon` (12), `forest_canopy` (8), `sunset_dune` (8), `rainbow_prism` (16), plus 8 landscape palettes: `emerald_sunbreak` (8), `alpine_dusk` (8), `misty_peaks` (8), `golden_horizon` (8), `pastel_sunset_lake` (8), `granite_canyon_gold` (8), `starry_fjord_night` (8), `storm_lighthouse_dusk` (8). Discover and reuse via CLI (`palettes`, `palette-get`) or MCP (`pixelfx_palettes`, `pixelfx_palette_get`).
- **Import & PNG extraction**: CLI (`palette-import`, `palette-extract`) and MCP (`pixelfx_palette_import`, `pixelfx_palette_extract`) import local `.hex` (6-digit `#RRGGBB` or 8-digit `#RRGGBBAA`, UTF-8 BOM stripped, `;` / `//` comments, order & duplicates preserved, line-numbered errors), `.gpl` (`GIMP Palette` header, `#` comments, `Name:`/`Columns:` metadata, `0..255` RGB checked with line numbers), `.pal` (`JASC-PAL` `0100` format), and `.json` (LoSpec `{ name, colors }` or plain hex arrays), or extract 2–256 colors from local transparent PNGs (ignoring `alpha = 0`, preserving exact colors when under budget, deterministic bounded median-cut picking actual representative source colors when over budget, failing cleanly on `< 2` visible colors). Reuses existing size limits, `workRoot`/symlink checks, and output overwrite protections — no network reads, no file I/O during rendering.
- **`paletteMap` vs `colorize` vs `paletteCycle`**:
  - `paletteMap`: matches each pixel's **actual RGB** to the nearest palette entry (`rgb` squared Euclidean default or `redmean`; equidistant ties pick the smallest index), preserving alpha (no default luminance re-mapping).
  - `paletteCycle`: rotates matched palette indices across frames (`forward`/`reverse`, integer `cycles`, `offset` with Euclidean modulo for negative values, optional `rangeStart`/`rangeEnd`, `exactMatch: true` keeps unmatched RGB untouched; duplicate colors select the first/smallest index; non-divisible `frameCount` wraps cleanly with no extra duplicate end frame). Pair with `paletteMap` upstream for arbitrary colorful inputs.
- **Per-node variant/batch overrides**: `variants`, `batch`, and MCP `pixelfx_render` `overrides` accept `nodePalettes: { "<nodeId>": ["#RRGGBB", ...] }` (strictly validating node IDs and 2–256 color palettes without mutating source recipes).

## Built-in Node Library (44 Nodes)

- **Core & VFX (23)**: `circle`, `ring`, `noise`, `fractalNoise`, `particles` (multi-cycle seamless `stream` prewarm even when `life > frames`, plus `wiggleAmp`/`wiggleFreq` & `sizeCurve: "shrink" | "grow" | "bell"`), `stroke`, `png`, `outline` (`outside`/`inside`, selective neighbor tinting `selective`, 8-sector `direction` compass, `offset` ring gap, `outlineOnly` — with full CPU/WebGPU parity), `glow`, `blend` (`normal`, `add`, `multiply`, `screen`, `overlay`, `softLight`, `hardLight`, `darken`, `lighten`, `subtract`, `colorDodge`), `colorize`, `mask`, `transform` (`nearest`, palette-preserving `cleanEdge` 45°/2:1 slope reconstruction, `scale2x`, `flipX`/`flipY`, `roundPosition`), `displace`, `dissolve`, `posterize`, `levels`, `gradient`, `cellular` (`f1`, `f2`, `edge`, exact constant-width `border`), `ripples`, `sparkle` (`solid` and `dotted` night-sky cross stars), `paletteMap`, `paletteCycle`.
- **Pixel-Art Stylization, Warps, Faux-3D & Procedural VFX (7)**: `polar` (`cartesianToPolar`, `polarToCartesian`, `twirl`), `pixelClean` (2×2 L-corner `deCorner` + `deStray` + `fillPinhole`), `smear` (palette-safe motion streak with `spread` & `brightProportional`), `extrude2d` (faux-3D sprite walls with 1px `bevelHighlight` & hard `shadow` mode), `normalLight` (bevel + luminance-relief normals with posterized pixel-art `bands`), `caustics` (seamless gradient-warped `caustics`, harmonic `flow`, and crystalline `shard` noise), `blobify` (fast separable metaball coalescer).
- **Painterly Landscape, Foliage, Landmarks, Celestial, Lighting, Dither & Optical Post-FX (14)**: `sky` (with horizontal `stripes` horizon banding), `cumulus` (`bank`, `floating`, `ribbon`, `parted`, plus volumetric multi-dome `storm`, `cauliflower`, and diagonal backlit `cascade` clouds with horizon `underlight`), `ridge` (`smooth`, `ridged`, `terrace`, `jagged`, `alpine`, `mesa`, `canyon`; `painterly` two-tone strata shading & `snowLine`), `treeline` (`conifer`, `deciduous`, `mixed`, `rocks`), `landmark` (painterly `lighthouse` with keeper's cottage & island base, rocky `island`, gliding `boat` with wake & integrated reflection, `sailboat`, `cabin`, and flapping `birds`), `celestial` (palette-native `sun`/`fullMoon`/`crescent` with stepped concentric halo rings), `godRays`, `rimLight`, `dither` (13 patterns incl. `screentone`, `stripes`, and serpentine `atkinson` / `floydSteinberg` error diffusion), `reflect` (`wavy` & `glassy` mirror water with `rippleContrast` wavelets and `glintWarmth`), `bloom`, `chromaticAberration`, `vignette`, `colorAdjust`.
- Graphs support up to **64 nodes** per recipe. Run `node src/cli.ts describe <type>` for authoritative live ports, defaults, ranges, units, and animatability.

## Canvas Dimensions & Boundary Sampling

- `graph` recipes support either square `"size"` or paired `"width"` and `"height"` (integers in `16..1024`; mixing `"size"` with `"width"`/`"height"` or omitting one side is rejected). Total pixel budget is `width × height × frames ≤ 8,388,608` (e.g., `1024×1024×8`, `512×512×32`, `256×256×128`, `128×128×256`, `1024×256×32`, `256×1024×32`; `frames` in `1..256`).
- **Frame naming & spritesheet layout**: sequences up to `100` frames keep 2-digit filenames (`00.png..99.png`); `101..256` frames zero-pad to 3 digits (`000.png..255.png`) for lexicographical sorting. Spritesheets keep legacy `layout: "horizontal"` when `width × frames <= 4096` (or legacy `frames <= 64 && max(width, height) <= 256 && width × height × frames <= 1,048,576`), and automatically wrap wider new outputs into `layout: "grid"` (`<= 4096 px` wide, with exact `columns`, `rows`, `x`, `y` in `metadata.json`).
- **Preview & batch memory guards**: `preview` enforces `<= 4096 px/side` and `<= 4,194,304` pixels before allocating output buffers. Async `batch` writes artifacts and releases RGBA buffers per completed task immediately (never holding all 32 tasks' frames in RAM), preserving full preflight checks, cross-task input protection, failed-task isolation, and manifest-order results.
- **P5.5 RTX 5060 Laptop GPU scaling measurements** (`node scripts/benchmark-scaling.ts --out output/p55/scaling_bench.json`, isolated child process per case, formal recipes with schema defaults, non-degeneration checks, `diffBytes === 0` parity verified for CPU/GPU/workers, formal `composeSpritesheet`, OS `maxRSS` peak RSS, 15.2 GB RAM):
  - **4M pixels** (`16 MiB` raw RGBA): `light 512×512×16` CPU `185.73 ms` / GPU warm **`82.33 ms`** (`2.26×`, `grid 2048×2048`, encode `437.90 ms`, export `440.59 ms`, peak RSS `362.21 MB`); `light 1024×1024×4` CPU `239.91 ms` / GPU warm **`69.85 ms`** (`3.43×`, `horizontal 4096×1024`, export `396.70 ms`, peak RSS `368.15 MB`); `light 128×128×256` CPU `188.15 ms` / GPU warm **`130.81 ms`** (`1.44×`, `grid 2048×2048`, export `634.10 ms`, peak RSS `381.04 MB`); `png 512×512×16` CPU `156.91 ms` / GPU warm **`17.52 ms`** (`8.95×`, peak RSS `346.98 MB`); `pal 512×512×16` CPU `124.71 ms` / GPU warm **`45.73 ms`** (`2.73×`); `dyn 512×512×16` CPU `599.54 ms` (`export 632.14 ms`, peak RSS `206.52 MB`).
  - **8M pixels** (`32 MiB` raw RGBA, chosen final budget): `light 512×512×32` CPU `401.85 ms` / GPU warm **`151.09 ms`** (`2.66×`) / `workers=4` **`257.47 ms`** (`1.56×`, `grid 3072×3072`, export `891.48 ms`, peak RSS `612.35 MB`); `dyn 512×512×32` CPU `1,185.62 ms` / `workers=4` **`563.40 ms`** (`2.10×`, `grid 3072×3072`, export `1,472.32 ms`, peak RSS `445.72 MB`); `pal 1024×1024×8` CPU `259.58 ms` / GPU warm **`54.42 ms`** (`4.77×`) / `workers=4` `260.68 ms` (`1.00×`, `grid 3072×3072`, export `1,117.51 ms`, peak RSS `629.19 MB`).
  - **16M pixels** (`64 MiB` raw RGBA, exploratory CPU-only with schema defaults, intentionally **not** enabled yet): `dyn 512×512×64` CPU `2,638.67 ms` + encode `2,457.87 ms` (`5.10 s` total, `grid 4096×4096`, peak RSS `412.28 MB`); `light 1024×1024×16` CPU `1,014.59 ms` + encode `1,550.49 ms` (peak RSS `390.55 MB`); `pal 1024×1024×16` CPU `429.69 ms` + encode `2,052.70 ms` (peak RSS `401.54 MB`).
  - Engine atlas limits stay `4096 px/side` and `4,194,304` total pixels; sequences that overflow (e.g., `1024×1024×8`) are rejected before rendering or writing.
- Normalized `x`/`y` coordinates scale by `width` and `height` separately; `circle` and `ring` radii (plus stroke width/curve and emitter radius) scale by the short side `min(width, height)` so circles stay round on non-square canvases. `png` preserves aspect ratio.
- `transform` and `displace` accept an optional `"boundary"` enum (`"transparent"` default, `"clamp"`, or `"wrap"`). Sampling stays nearest-neighbor (crisp pixel edges). Note that `"wrap"` sampling prevents out-of-bounds transparent gaps during shifts/warps, but **does NOT by itself make arbitrary artwork spatially tileable**, and spatial tiling is distinct from temporal looping (`"loop": true`).

## Looping, Easings & Procedural Drivers

Numeric keyframe tracks support `loopMode` (plus backward-compatible boolean `"loop"`), 14 easing curves, and optional procedural `driver` modifiers:

- **`loopMode`**:
  - `"hold"` (default / `loop: false`): clamps outside `[first.frame, last.frame]`.
  - `"wrap"` (`loop: true`): wraps across the recipe `frames` period, interpolating from the last keyframe back to the first via the last keyframe's `easing`.
  - `"loop"`: repeats the keyframe sub-range `[first.frame, last.frame)` cyclically across the timeline.
  - `"pingpong"`: triangle-wave back-and-forth reflection across `[first.frame, last.frame]` without doubling endpoints.
- **Easings**: `linear`, `step`, `smoothstep`, `easeIn`, `easeOut`, `easeInOut`, `cubicIn`, `cubicOut`, `cubicInOut`, `backIn`, `backOut`, `backInOut`, `bounceOut`, `elasticOut` (all final sampled values are safely clamped to parameter bounds).
- **Procedural `driver`** (works even on a 1-keyframe track):
  - `{ "kind": "sine", "amplitude": 0.1, "cycles": 1, "phase": 0 }`: seamless periodic oscillation when `cycles` is an integer.
  - `{ "kind": "wiggle", "amplitude": 0.08, "frequency": 4, "octaves": 2, "seed": 1, "loop": true }`: deterministic 1D periodic flicker/shake.
  - `{ "kind": "snap", "step": 0.125 }`: quantizes animation into crisp stepped pixel increments.

Keep these three concepts distinct when checking animations:

- **Time phase (`loop: true`)**: wraps parameter interpolation modulo `frames` so motion stays continuous across frame `0`.
- **Loop seam perception (`analyze` / `pixelfx_analyze` `loopSeam`)**: when all frames are analyzed in chronological order (`0..N-1`, `N >= 2`), compares visible pixel change from frame `N-1 -> 0` against normal adjacent median and P95 (ignoring hidden RGB under `alpha = 0`, counting `alpha` changes, and separating `static`, `empty`, and `insufficient_data`). This flags jump risks only — **pixel-identical endpoints are NOT a pass criterion** and can look like a brief pause in continuous motion.
- **GIF playback count**: `preview.gif` is written with infinite loop playback (`loop: 0`), which only tells viewers to repeat the file and does not make a jumping animation seamless.

## Game Engine Export (Godot 4 & Unity 6)

Engine export is **opt-in** via CLI (`--engines godot4,unity6`), MCP (`pixelfx_render` `engines`), or batch task (`engineExport`), leaving default exports unchanged and keeping core CLI dependencies engine-free.

- Shared lossless RGBA8 grid atlas and versioned manifest (`schemaVersion: 1`, `origin: "top-left"`): `engine/atlas.png` and `engine/atlas.json` (with transparent `padding`, optional 1px `--atlas-extrude` / `atlasExtrude` border clamping into padding gutters to eliminate GPU tile seam bleeding, `columns`, `rows`, `fps`, `frameDurationMs`, `loop`, normalized `pivot`, and relative texture path). Atlas budget limit: `4096 px` per side / `4,194,304` total pixels.
- **Godot 4** ([`engines/godot4/`](engines/godot4/README.md)): exports `engine/godot4/sprite_frames.json` and starter `sprite_frames.tres`, plus reusable `pixelfx_loader.gd` / `pixelfx_player.gd` (`AtlasTexture`, `SpriteFrames`, `TEXTURE_FILTER_NEAREST`, `Lossless`, `centered = false`, top-left `offset`).
- **Unity 6** ([`engines/unity6/`](engines/unity6/README.md)): exports `engine/unity6/unity6_meta.json` (bottom-left Y-flipped `rect` and `pivot`), plus reusable `PixelFxAtlasImporter.cs` / `PixelFxPlayer.cs` (`Sprite.Create`, `FilterMode.Point`, `Uncompressed`, `alphaIsTransparency`, `mipmapEnabled = false`).
- **Verification boundary**: atlas pixel round-trip slicing (asymmetric rects, non-center pivots, padded multi-row incomplete final rows), coordinate/pivot math, timing, loop/one-shot semantics, and CLI/MCP/batch protections are tested in Node.js; no local Godot 4 or Unity 6 editor runtime was available for live editor import testing.

## Performance & CPU Parallelism

- **Cross-frame static subgraph cache**: scoped to each `createRenderer` instance with bounded limits (`16 MiB` / `64` entries). Only nodes that are explicitly time-independent, have no animated keyframe tracks, and whose upstream inputs are all static are reused across frames (e.g., `lava_cycle`'s static `fractalNoise` + `colorize` branches and `sword_glow`'s `png` node evaluate once per sequence). `particles`, `ripples`, `sparkle`, `paletteCycle`, flowing `fractalNoise`, `loop: true` `cellular`, and unknown node types stay dynamic. Returned frame buffers are always copied so caller mutations never pollute cached state.
- **Hotspot optimizations**: `cellular` precomputes cell feature point offsets once per frame and compares squared distances before taking `Math.sqrt`; `fractalNoise` moves the octave loop outside `(y, x)` and reuses per-row lattice hashes across consecutive rows. All outputs remain bit-for-bit deterministic (exact match with the 21-recipe / 372-frame SHA256 baseline).
- **Optional `worker_threads` (`--workers` / `workers`, `1..32`, default `1`)**: available on CLI `render`/`batch` and MCP `pixelfx_render`/`pixelfx_batch` (small renders below `131,072` total pixels automatically stay serial). Main thread owns all preflight checks, PNG decoding, and file writes; a bounded reusable `WorkerPool` keeps warm worker threads alive across multi-task batches with zero-copy ArrayBuffer transfers and reliable teardown in `finally`.

## Optional WebGPU Backend (`--backend` / `backend`)

- **Opt-in & non-breaking**: sync CPU rendering remains the default (`backend: "cpu"`). Optional dependency `webgpu` (`dawn-gpu/node-webgpu` v0.6.2, prebuilt Dawn native addon, ~131 MB on disk) is loaded lazily only when `auto` or `webgpu` is requested; use `npm install --omit=optional` for CPU-only installs. TypeScript compilation uses minimal structural interfaces and does not require `@webgpu/types`.
- **Supported backend values** (CLI `render`/`batch` `--backend` and MCP `pixelfx_render`/`pixelfx_batch` `backend`):
  - `cpu` (default): synchronous CPU engine (or `worker_threads` when `workers > 1`).
  - `auto`: uses WebGPU when a compatible adapter is available and the recipe contains GPU-supported nodes; safely falls back to CPU on missing runtime, unsupported recipes, or runtime faults, disclosing `fallbackReason`.
  - `webgpu`: requires an available adapter and at least one GPU-supported node; throws a clear error instead of falling back silently.
- **First-batch WGSL compute shaders (exact integer arithmetic, byte-for-byte RGBA8 parity with CPU)**: `paletteMap` (2–256 colors, `rgb` / `512×`-scaled integer `redmean`, smallest-index tie-breaking, duplicates, alpha preservation), `paletteCycle` (forward/reverse, cycles, offset, local segments, duplicates, `exactMatch`), and `outline` (radii `1..6`, 4-way/8-way, `outside`/`inside`, `offset`, 8-sector `direction`, `selective` neighbor tinting, `outlineOnly`, alpha threshold, animated `brightness`/`alpha`, explicit node-level `palette`). Mixed graphs keep all other nodes on CPU without double colorization or shared-branch mutation.
- **Hardware reporting & resource safety**: software/fallback adapters (`isFallbackAdapter`, SwiftShader, llvmpipe, WARP/Microsoft Basic Render Driver) and unknown adapters are never labeled `hardwareAccelerated: true`. Pipelines and pooled buffers are bounded (`16 MiB` / `24` entries), device loss recovers on next acquisition, and GPU-assisted batches share a single session sequentially (avoiding duplicate devices or queue contention). All frames render in memory before writing files — zero partial exports on GPU failure.
- **Real RTX 5060 Laptop GPU measurements** (`node 24.21.0`, `webgpu@0.6.2`, D3D12 driver `32.0.16.1088`, `isFallbackAdapter: false`, `deviceInitMs: 30.02 ms`, cold compile `9.70–14.55 ms` per shader once cached):
  - Small sprites (`48×48` to `64×64`) are typically **not accelerated** due to per-dispatch upload/readback overhead (`sword_palette_map` `48×48×1`: CPU `0.11 ms` vs GPU `0.34 ms`, `0.31×`; `comet`/`orb`/`fire`/`explosion`/`portal`/`smoke`: `0.67×–0.88×`; `lava_cycle`: `2.67 ms` vs `2.60 ms`, `1.02×`).
  - Heavy 256-color workload (`256×256×12`, `paletteMap(redmean)` + `paletteCycle` + `outline(r=6, 8-way)`): CPU `85.57 ms` vs GPU warm `35.47 ms` (**`2.41×`** end-to-end speedup; `8.35 ms` GPU dispatch/transfer/readback across 25 dispatches).

## Output Format Limits

- **PNG (`frames/*.png`, `spritesheet.png`) is the canonical baseline** for full non-premultiplied RGBA8 color and partial alpha transparency.
- **GIF (`preview.gif`) is for quick preview only**: 1-bit transparency (`alpha < 128` mapped to transparent index `0` with `disposal = 2`), up to 255 opaque colors (exact mapping when `<= 255`; above 255, preserves exact high-frequency colors verbatim and maps remaining colors deterministically to active non-padding palette entries), and cumulative centisecond delays (`metadata.preview` keeps nominal `delayMs` and adds `frameDelaysMs`, `durationMs`, and `minDelayClamped` matching the written GIF). For 1–50 fps, cumulative timing error stays within ±5 ms (e.g., 12 fps yields 4000 ms for 48 frames and 3000 ms for 36 frames). For 51–60 fps, each frame is clamped to the 20 ms GIF minimum delay and `minDelayClamped: true` discloses the actual longer duration.
- **Export Trim & Integer Upscale (`--trim` / `--scale 1..8`)**: `--trim` crops all frames uniformly to their non-empty union bounding box (recording `trim` & `sourceFrameWidth`/`sourceFrameHeight` in `metadata.json`); `--scale` exports crisp nearest-neighbor integer-upscaled PNG frames, spritesheet, and preview GIF.

## License & Acknowledgments

Released under the [MIT License](LICENSE).

- Reference inspiration & pixel-art algorithm concepts adapted from [Ttanasart-pt/Pixel-Composer](https://github.com/Ttanasart-pt/Pixel-Composer) (MIT License, Copyright © 2023 Tanasart).
- CleanEdge pixel-art rotation & slope reconstruction adapted from torcado's [cleanEdge](https://gist.github.com/torcado194/e2794f5a4b22049ac0a41f972d14c329) shader (MIT License, Copyright © 2022 torcado).
