class_name PixelFxPlayer
extends AnimatedSprite2D

## Path to PixelFX exported engine/atlas.json inside res://.
@export_file("*.json") var atlas_json_path: String = ""
## Remove node automatically when a one-shot animation finishes.
@export var free_on_finish: bool = false

func _ready() -> void:
	# Point sampling preserves crisp pixel edges without blurring.
	texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	centered = false
	if atlas_json_path.is_empty():
		return

	var loaded := PixelFxLoader.load_sprite_frames(atlas_json_path)
	if loaded.is_empty():
		return

	sprite_frames = loaded["sprite_frames"]
	offset = loaded["offset"]
	var anim_name: String = loaded["animation"]
	var is_loop: bool = loaded["loop"]

	if not is_loop:
		animation_finished.connect(_on_animation_finished)
	play(anim_name)

func _on_animation_finished() -> void:
	if free_on_finish:
		queue_free()
