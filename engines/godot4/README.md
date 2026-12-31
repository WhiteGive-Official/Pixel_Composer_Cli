# PixelFX Godot 4 Adapter

Minimal Godot 4 loader and player using `AtlasTexture` and `SpriteFrames`.

## Export From PixelFX

```bash
node src/cli.ts render presets/hit_spark.json --out output/hit_spark --engines godot4 --atlas-cols 4 --atlas-padding 2 --pivot 0.5,0.5 --loop false
```

Outputs under `output/hit_spark/engine/`:
- `atlas.png`: lossless RGBA8 PNG grid atlas with transparent padding.
- `atlas.json`: versioned portable manifest (`schemaVersion: 1`).
- `godot4/sprite_frames.json`: Godot 4 metadata (`region`, `offset`, `speed`, `loop`, `TEXTURE_FILTER_NEAREST`).
- `godot4/sprite_frames.tres`: starter `SpriteFrames` resource referencing `../atlas.png`.

## Import Settings (Important)

1. Copy `engine/` into your Godot 4 project (e.g. `res://vfx/hit_spark/`), plus `pixelfx_loader.gd` and `pixelfx_player.gd`.
2. Select `atlas.png` in the **Import** dock:
   - **Compress → Mode**: `Lossless` (no VRAM lossy compression).
   - **Mipmaps → Generate**: `Off`.
   - Reimport.
3. On your `AnimatedSprite2D` node, attach `pixelfx_player.gd` and set `atlas_json_path` to `res://vfx/hit_spark/atlas.json`.
   - If using `godot4/sprite_frames.tres` directly, update its `ExtResource` path to match your `res://` folder and set **Texture → Filter** to `Nearest` and `centered = false` with the `offset` from `sprite_frames.json`.

## Coordinate & Timing Conventions

- **Origin**: top-left pixel `(0, 0)` (matches PNG and Godot `Rect2`).
- **Pivot**: normalized `[0, 1]` from top-left; `offset = (-pivot.x * frameWidth, -pivot.y * frameHeight)` with `centered = false`.
- **Timing**: `speed = fps`, every frame uses `duration = 1.0`.
- **Playback**: `loop = true` repeats continuously; `loop = false` plays once and stops on the last frame (firing `animation_finished`).

## In-Engine Verification Checklist

> Verification boundary: atlas generation, schema fields, PNG byte parity, and CLI/batch/MCP behavior are automatically verified in Node.js (`npm.cmd run check` and `npm.cmd --prefix mcp run check`). `pixelfx_loader.gd` and `pixelfx_player.gd` have only undergone static code review and have **not** been executed inside a Godot 4 editor runtime in this repository.

To verify inside Godot 4 (4.0+):

1. **Loop & one-shot playback**: Run `node src/cli.ts batch examples/p44_engine_batch_manifest.json`, import `output/p4/p44_batch/portrait_drift/engine/` (`loop: true`, `64x128`, pivot `0.25,0.75`) and `output/p4/p44_batch/hit_spark/engine/` (`loop: false`, `64x64`, pivot `0.5,0.5`). Confirm `portrait_drift` loops seamlessly at `12 fps` and `hit_spark` stops on its last frame and emits `animation_finished`.
2. **Non-center pivot alignment**: Place a marker at the `AnimatedSprite2D` node origin for `portrait_drift`. Confirm `centered == false`, `offset == Vector2(-16, -96)` (matching `-0.25 * 64`, `-0.75 * 128`), and edges stay crisp (`TEXTURE_FILTER_NEAREST`).
3. **Invalid manifest rejection**: Duplicate `atlas.json` and test calling `PixelFxLoader.load_sprite_frames(path)` on each broken copy; each must log `push_error(...)` and return `{}`:
   - Empty frame table: `"frames": []`
   - Truncated / missing frame: drop one entry from `frames` (triggers `frameCount != frames.size()`)
   - Skipped / reordered frame index: change `frames[1].index` from `1` to `2` (triggers unexpected `index`)
   - Out-of-bounds rect: set `frames[0].x` to `textureWidth`
   - Missing or invalid pivot: remove `"pivot"` or set `"pivot": { "x": 1.5, "y": 0.5 }`
