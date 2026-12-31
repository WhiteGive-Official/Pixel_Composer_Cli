using System;
using UnityEngine;

namespace PixelFx.Unity6
{
    /// <summary>
    /// Minimal Unity 6 runtime player for PixelFX sprite atlases supporting loop and one-shot modes.
    /// </summary>
    [RequireComponent(typeof(SpriteRenderer))]
    public class PixelFxPlayer : MonoBehaviour
    {
        public Texture2D atlasTexture;
        public TextAsset unityMetaJson;
        public bool playOnStart = true;

        public event Action OnCompleted;

        private SpriteRenderer _renderer;
        private PixelFxUnityMeta _meta;
        private Sprite[] _sprites;
        private float _elapsed;
        private int _currentIndex;
        private bool _playing;

        private void Awake()
        {
            _renderer = GetComponent<SpriteRenderer>();
        }

        private void Start()
        {
            if (atlasTexture != null && unityMetaJson != null)
            {
                (_meta, _sprites) = PixelFxAtlasLoader.LoadSprites(atlasTexture, unityMetaJson);
                if (playOnStart) Play();
            }
        }

        public void Play()
        {
            if (_sprites == null || _sprites.Length == 0) return;
            _elapsed = 0f;
            _currentIndex = 0;
            _playing = true;
            _renderer.sprite = _sprites[0];
        }

        private void Update()
        {
            if (!_playing || _meta == null || _sprites == null || _sprites.Length == 0) return;

            float frameSec = 1f / Mathf.Max(1, _meta.fps);
            _elapsed += Time.deltaTime;
            int rawIndex = Mathf.FloorToInt(_elapsed / frameSec);

            if (_meta.loop)
            {
                _currentIndex = rawIndex % _sprites.Length;
                _renderer.sprite = _sprites[_currentIndex];
                return;
            }

            if (rawIndex >= _sprites.Length)
            {
                _currentIndex = _sprites.Length - 1;
                _renderer.sprite = _sprites[_currentIndex];
                _playing = false;
                OnCompleted?.Invoke();
                return;
            }

            _currentIndex = rawIndex;
            _renderer.sprite = _sprites[_currentIndex];
        }
    }
}
