# PixelFX options

## Scenes and sprites

- Use `size` or paired `width` and `height` (16–1024). Allow 1–256 frames with at most 8,388,608 pixels across all frames. Graphs allow up to 64 nodes. Positions scale per axis. Circle and ring radii use the shorter side.
- For full-frame scenes like `granite_valley`, `pastel_dusk_lake`, `starry_fjord`, `sunbreak_clouds`, `alpine_lake`, `moonlit_coast`, `cloudscape`, `aurora` and `rain`, check coverage and unintended holes. Use `clamp` or `wrap` boundaries for shifted backgrounds. Wrapping alone cannot make a texture tileable.
- For painterly pixel-art landscapes, prefer bold silhouettes and clean flat color clusters over heavy noise or muddy blur: `sky` (palette-native smooth or `stripes`/`bayer4` dithered gradient with solar glow and horizon haze) + optional `sparkle` (`style: "dotted"` for starry skies) -> `celestial` (palette-native `sun`, `fullMoon`, or `crescent` with 2–3 crisp flat stepped concentric `haloRings`) or `godRays` (`occluder` mask) -> layered `cumulus` (`shape: "parted"` for towering backlit storm clouds, `"ribbon"` for swept sunset/night banners, `"floating"` for flat-bottomed golden-bellied puffs, or `"bank"`) -> broad monumental `ridge` (`style: "alpine" | "mesa" | "canyon"`, `shading: "painterly"`, optional `snowLine`) -> `treeline` (`style: "conifer" | "deciduous" | "mixed" | "rocks"`, `gapCenter`/`gapWidth` for open lake vistas) -> `reflect` (`rippleStyle: "glassy"` for serene mirror lakes with sparse 1px shimmer dashes, or `"wavy"` for choppy seas) -> subtle `bloom`, `colorAdjust`, and light `vignette`. For graphic halftone styles, pair `dither` (`screentone`, `checker`, `dots`, `hatch45`, `stripes`, `contrast: 2.0-3.0`).
- For transparent effects such as `shield`, `heal_motes` and `hit_spark`, check clipping and silhouette. Composite a `png` source (`fit` of `contain` or `center`) over background glow with normal blending. Add foreground sparks on top.
- For overhead water use `ripples`. For rising side-view particles use `direction: -90` and negative gravity. Numeric tracks with `loop: true` wrap from the last keyframe to the first with the last easing. Avoid a duplicate end frame. GIF repeat count controls playback only.

## Palettes

- Use 2–256 `#RRGGBB` entries. A node palette sits beside `params`. Use `colorize` for luminance mapping, `dither` for screentone/ordered dithering (luminance, nearest-2 RGB `palette`, `rgb`, or screen-door `alpha`), `sky` for zenith-to-horizon gradients, `celestial` for sun/moon discs with stepped halo rings, `paletteMap` for nearest RGB and `paletteCycle` for rotating indices. Other nodes with a local palette apply stepped luminance mapping. Omit it on a PNG to preserve colors.
- Discover with `palettes --compact` (including landscape ramps `pastel_sunset_lake`, `granite_canyon_gold`, `starry_fjord_night`, `storm_lighthouse_dusk`, `emerald_sunbreak`, `alpine_dusk`, `misty_peaks`, `golden_horizon`), then `palette-get <id>`. Import a local .hex/.gpl with `palette-import` or use `palette-extract` on a PNG. Compact replies omit colors when saving with `--out`.

## Iteration

- `variants presets/cloudscape.json --spec edits.json --out output/work --compact` saves editable recipes and rewrites relative PNG paths. Example edits.json for one variant
  ```json
  [{"name":"clear","overrides":{"nodeParams":{"cloud_noise":{"scale":34,"octaves":4}}}}]
  ```
  MCP `pixelfx_variants` takes this array as `variants`. For a temporary change, `pixelfx_render` accepts `overrides` directly. Use `nodePalettes` for per-node color arrays.
- `tune scene.json --node <id> --param <name> --target 0.25 --out tuned.json --compact` targets coverage for one static numeric parameter. Check `improved` and reuse the returned patch.
- Use `includeImage: false` with `outPath` in `pixelfx_preview` for a file-only export. Otherwise inspect the returned PNG. Preview limits are 4096 pixels per side and 4,194,304 total.

## Export

- `render` writes PNG frames, spritesheet, GIF and metadata. Sheets wrap beyond 4096 pixels wide. Look up grid coordinates and frame delays in `metadata.json`. Use PNGs for exact colors and partial alpha. GIF supports one transparent index and up to 255 opaque colors.
- To export engine atlases add `--engines godot4,unity6` and optionally `--atlas-cols`, `--atlas-padding`, `--pivot x,y` and `--loop true`. Atlas limits match preview limits.
- `batch examples/batch_manifest.json --compact` reports each task, including failures. Retry only failed tasks when appropriate. Both render and batch take `--workers 1..32` and `--backend cpu|auto|webgpu`. CPU is the default. Auto can fall back to CPU. Check `fallbackReason` if performance matters.
