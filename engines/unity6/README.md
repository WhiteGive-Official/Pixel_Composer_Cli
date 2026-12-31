# PixelFX Unity 6 Adapter

Minimal Unity 6 importer and runtime player using `Sprite.Create` and `SpriteRenderer`.

## Export From PixelFX

```bash
node src/cli.ts render presets/hit_spark.json --out output/hit_spark --engines unity6 --atlas-cols 4 --atlas-padding 2 --pivot 0.5,0.5 --loop false
```

Outputs under `output/hit_spark/engine/`:
- `atlas.png`: lossless RGBA8 PNG grid atlas with transparent padding.
- `atlas.json`: versioned portable manifest (`schemaVersion: 1`, top-left origin).
- `unity6/unity6_meta.json`: Unity 6 metadata with bottom-left Y-flipped `rect` and `pivot`.

## Import Settings (Important)

1. Copy `engine/atlas.png` and `engine/unity6/unity6_meta.json` into your Unity 6 project (e.g. `Assets/PixelFX/hit_spark/`), plus `PixelFxAtlasImporter.cs` and `PixelFxPlayer.cs`.
2. Ensure `atlas.png` Texture Importer settings match (applied automatically by `PixelFxTexturePostprocessor` when inside a folder containing `PixelFX`):
   - **Filter Mode**: `Point (no filter)`
   - **Compression**: `None` (`Uncompressed`)
   - **Alpha Is Transparency**: `Enabled`
   - **Generate Mip Maps**: `Disabled`
   - **Non-Power of 2**: `None`
   - **Read/Write / Sprite Mode**: `Sprite (2D and UI)` / `Multiple`
3. Attach `PixelFxPlayer` to a GameObject with `SpriteRenderer`, assign `atlasTexture` and `unityMetaJson`, and press Play.

## Coordinate & Timing Conventions

- **Origin**: bottom-left pixel `(0, 0)` (pre-converted in `unity6_meta.json`: `rect.y = textureHeight - topLeftY - frameHeight`).
- **Pivot**: normalized `[0, 1]` from bottom-left (pre-converted: `pivot.y = 1 - topLeftPivotY`).
- **Timing**: constant frame step `1 / fps` seconds (`frameDurationMs = 1000 / fps`).
- **Playback**: `loop = true` wraps modulo frame count; `loop = false` holds on the final frame and invokes `OnCompleted`.

## In-Engine Verification Checklist

> Verification boundary: atlas generation, Y-flipped metadata, PNG byte parity, and CLI/batch/MCP behavior are automatically verified in Node.js (`npm.cmd run check` and `npm.cmd --prefix mcp run check`). `PixelFxAtlasImporter.cs` and `PixelFxPlayer.cs` have only undergone static code review and have **not** been compiled or executed inside a Unity 6 editor runtime in this repository.

To verify inside Unity 6:

1. **Loop & one-shot playback**: Run `node src/cli.ts batch examples/p44_engine_batch_manifest.json`, import `output/p4/p44_batch/portrait_drift/engine/` (`loop: true`, `64x128`, top-left pivot `0.25,0.75` → Unity bottom-left `0.25,0.25`) and `output/p4/p44_batch/hit_spark/engine/` (`loop: false`, `64x64`, pivot `0.5,0.5`). Confirm `portrait_drift` loops continuously at `12 fps` and `hit_spark` holds on the last frame and invokes `OnCompleted`.
2. **Non-center pivot alignment**: Place a child gizmo/marker at the `SpriteRenderer` GameObject origin for `portrait_drift`. Confirm every sliced sprite uses `pivot = (0.25, 0.25)` from bottom-left, crisp `Point` filtering, and no vertical inversion.
3. **Invalid manifest rejection**: Duplicate `unity6_meta.json` and call `PixelFxAtlasLoader.LoadSprites(atlasTexture, brokenTextAsset)` on each copy; each must throw `InvalidDataException`:
   - Empty frame table: `"frames": []`
   - Trailing truncated frame: delete the **last** entry in `frames` while keeping `frameCount` unchanged (e.g., `portrait_drift` 24 → 23 or `hit_spark` 10 → 9; triggers `frameCount != frames.Length` before any `Sprite.Create`)
   - Missing / omitted `frameCount`: remove `"frameCount"` (defaults to `-1`, rejected before any `Sprite.Create`)
   - Missing / skipped frame index: remove `frames[0]` or change `frames[1].index` from `1` to `2` (triggers frame index mismatch)
   - Out-of-bounds rect: set `frames[0].rect.y` to `atlasTexture.height`
   - Missing or invalid pivot: remove `"pivot"` completely (defaults initialize to `NaN` so `JsonUtility` cannot silently pass `[0, 0]`) or set `"pivot": { "x": -0.1, "y": 0.5 }`
   - Invalid `pixelsPerUnit`: omit `"pixelsPerUnit"` or set it to `0` / `-1`
