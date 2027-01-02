---
name: pixelfx
description: Create and revise pixel-art VFX, looping landscapes, sprite overlays, GIFs and spritesheets with the local PixelFX CLI or MCP server.
---

# PixelFX

Use `pixelfx_*` MCP tools with `compact: true` where available, or `node src/cli.ts <command> ... --compact` from the repo. Request full output only for missing details.

- **Revisions** — reuse the last working JSON by path (`recipePath`). Edit just the affected nodes. If needed, `validate scene.json --nodes "*"` lists IDs and types. `validate scene.json --nodes sky,cloud` reads those two source nodes (MCP `nodeIds` array). Avoid resending whole recipes, catalogs or metadata.
- **New work** — use `list --query cloud` or `presets --query landscape` if needed, then `preset-copy granite_valley --out work/scene.json` (or `pastel_dusk_lake`, `starry_fjord`, `sunbreak_clouds`, `alpine_lake`, `moonlit_coast`, `cloudscape`). Check unfamiliar ports and parameter bounds with `describe <type>` once. Keep presets, original recipes and PNG inputs intact. PNG paths are recipe-relative.
- **Landscapes** — build crisp painterly multi-plane depth natively in JSON (up to 64 nodes): `sky` (`mode: "dither"`, `ditherPattern: "stripes"` for clean banded dusk/night skies) + optional `sparkle` (`style: "dotted"`) -> `celestial` (`sun`/`fullMoon`/`crescent` with flat stepped concentric `haloRings`) or occluded `godRays` -> layered `cumulus` (`parted` storm clouds with golden undersides, `ribbon` sunset streaks, `floating` flat-bottomed clouds, or `bank` walls) -> broad monumental `ridge` (`alpine`/`mesa`/`canyon`, `shading: "painterly"`, optional `snowLine`) -> `treeline` (`conifer`/`deciduous`/`mixed`/`rocks`) -> `reflect` (`rippleStyle: "glassy"` for crystal-clear lakes with 1px horizontal shimmer dashes, or `"wavy"` for seascapes) -> restrained `bloom` and light `vignette` (keep color clusters crisp and avoid muddy CA/over-dithering).
- **Check** — preview, analyze and render already validate the graph and assets. Inspect one small PNG (`preview work/scene.json --frames key --scale 1 --out output/key.png`) or use an exported frame. For loop checks use `analyze work/scene.json --frames all`. Investigate warnings before claiming seamless motion. Recheck what changed.
- **Deliver** — `render work/scene.json --out output/scene --compact`. CLI render replaces its own artifacts. Other writes and MCP render need explicit overwrite for existing targets. Respect MCP roots.
- **Reply** in the user's language. Default to one short sentence on visible changes and a link to the updated `preview.gif`. Mention unresolved issues. Include parameters, extra files and reproduction steps only when requested or needed.

For advanced palette, landscape, motion, tuning, batch and export options, consult [the relevant section](references/options.md) as needed.
