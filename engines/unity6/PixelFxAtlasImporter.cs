using System;
using System.IO;
using UnityEngine;

#if UNITY_EDITOR
using UnityEditor;
#endif

namespace PixelFx.Unity6
{
    [Serializable]
    public class PixelFxPivot
    {
        public float x = float.NaN;
        public float y = float.NaN;
    }

    [Serializable]
    public class PixelFxRect
    {
        public int x = -1;
        public int y = -1;
        public int width = -1;
        public int height = -1;
    }

    [Serializable]
    public class PixelFxUnityFrame
    {
        public int index = -1;
        public string name;
        public PixelFxRect rect;
        public float durationMs;
    }

    [Serializable]
    public class PixelFxUnityMeta
    {
        public int schemaVersion;
        public string engine;
        public string texture;
        public string origin;
        public string filterMode;
        public string compression;
        public bool alphaIsTransparency;
        public bool mipmapEnabled;
        public float pixelsPerUnit = float.NaN;
        public string animation;
        public int frameCount = -1;
        public int fps;
        public float frameDurationMs;
        public bool loop;
        public PixelFxPivot pivot;
        public PixelFxUnityFrame[] frames;
    }

    public static class PixelFxAtlasLoader
    {
        /// <summary>
        /// Slice a lossless RGBA8 Texture2D into Unity 6 Sprites using unity6/unity6_meta.json.
        /// Expects bottom-left origin rects and pivots already flipped by PixelFX.
        /// </summary>
        public static (PixelFxUnityMeta meta, Sprite[] sprites) LoadSprites(Texture2D atlasTexture, TextAsset metaJson)
        {
            if (atlasTexture == null) throw new ArgumentNullException(nameof(atlasTexture));
            if (metaJson == null) throw new ArgumentNullException(nameof(metaJson));

            var meta = JsonUtility.FromJson<PixelFxUnityMeta>(metaJson.text);
            if (meta == null || meta.schemaVersion != 1 || meta.frames == null || meta.frames.Length == 0)
            {
                throw new InvalidDataException("Invalid PixelFX unity6_meta.json (expected schemaVersion 1 and non-empty frames).");
            }
            if (meta.fps <= 0)
            {
                throw new InvalidDataException($"Invalid PixelFX fps ({meta.fps}); expected positive integer.");
            }
            if (meta.pivot == null ||
                float.IsNaN(meta.pivot.x) || float.IsInfinity(meta.pivot.x) || meta.pivot.x < 0f || meta.pivot.x > 1f ||
                float.IsNaN(meta.pivot.y) || float.IsInfinity(meta.pivot.y) || meta.pivot.y < 0f || meta.pivot.y > 1f)
            {
                throw new InvalidDataException("Invalid PixelFX pivot; coordinates must be finite values in [0, 1].");
            }

            if (meta.frameCount <= 0 || meta.frameCount != meta.frames.Length)
            {
                throw new InvalidDataException($"Invalid PixelFX frameCount ({meta.frameCount}); expected match with frames.Length ({meta.frames.Length}).");
            }
            if (float.IsNaN(meta.pixelsPerUnit) || float.IsInfinity(meta.pixelsPerUnit) || meta.pixelsPerUnit <= 0f)
            {
                throw new InvalidDataException($"Invalid PixelFX pixelsPerUnit ({meta.pixelsPerUnit}); expected finite positive number.");
            }

            // Validate every frame index and rect before mutating texture settings or creating any Sprite.
            for (int i = 0; i < meta.frames.Length; i++)
            {
                var f = meta.frames[i];
                if (f == null || f.rect == null)
                {
                    throw new InvalidDataException($"PixelFX frame {i} is missing rect data.");
                }
                if (f.index != i)
                {
                    throw new InvalidDataException($"PixelFX frame index mismatch at slot {i}: got {f.index}.");
                }
                if (f.rect.width <= 0 || f.rect.height <= 0 ||
                    f.rect.x < 0 || f.rect.y < 0 ||
                    (long)f.rect.x + f.rect.width > atlasTexture.width ||
                    (long)f.rect.y + f.rect.height > atlasTexture.height)
                {
                    throw new InvalidDataException(
                        $"PixelFX frame {i} rect ({f.rect.x},{f.rect.y},{f.rect.width},{f.rect.height}) is out of texture bounds ({atlasTexture.width}x{atlasTexture.height})."
                    );
                }
            }

            atlasTexture.filterMode = FilterMode.Point;
            atlasTexture.wrapMode = TextureWrapMode.Clamp;

            var pivot = new Vector2(meta.pivot.x, meta.pivot.y);
            var ppu = meta.pixelsPerUnit;
            var sprites = new Sprite[meta.frames.Length];

            for (int i = 0; i < meta.frames.Length; i++)
            {
                var f = meta.frames[i];
                var rect = new Rect(f.rect.x, f.rect.y, f.rect.width, f.rect.height);
                var sprite = Sprite.Create(atlasTexture, rect, pivot, ppu, 0, SpriteMeshType.FullRect);
                sprite.name = string.IsNullOrEmpty(f.name) ? $"{meta.animation}_{i:00}" : f.name;
                sprites[i] = sprite;
            }

            return (meta, sprites);
        }
    }

#if UNITY_EDITOR
    /// <summary>
    /// Automatically applies crisp lossless pixel-art texture import settings for PixelFX atlases.
    /// Put atlas textures inside a folder containing "PixelFX" (or adjust the path check below).
    /// </summary>
    public class PixelFxTexturePostprocessor : AssetPostprocessor
    {
        private void OnPreprocessTexture()
        {
            if (!assetPath.EndsWith("/atlas.png", StringComparison.OrdinalIgnoreCase) &&
                !assetPath.EndsWith("\\atlas.png", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            if (!assetPath.Contains("PixelFX", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            var importer = (TextureImporter)assetImporter;
            importer.textureType = TextureImporterType.Sprite;
            importer.spriteImportMode = SpriteImportMode.Multiple;
            importer.filterMode = FilterMode.Point;
            importer.textureCompression = TextureImporterCompression.Uncompressed;
            importer.alphaIsTransparency = true;
            importer.mipmapEnabled = false;
            importer.npotScale = TextureImporterNPOTScale.None;
            importer.sRGBTexture = true;
        }
    }
#endif
}
