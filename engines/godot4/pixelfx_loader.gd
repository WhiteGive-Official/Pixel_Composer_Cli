class_name PixelFxLoader
extends RefCounted

## Build a Godot 4 SpriteFrames resource from a PixelFX engine/atlas.json export.
## Coordinates use top-left pixel origin (matching PNG and Godot Rect2).
static func _is_finite_number(v: float) -> bool:
	return not is_nan(v) and not is_inf(v)

static func load_sprite_frames(atlas_json_path: String) -> Dictionary:
	var file := FileAccess.open(atlas_json_path, FileAccess.READ)
	if file == null:
		push_error("PixelFX: failed to open %s" % atlas_json_path)
		return {}

	var parsed: Variant = JSON.parse_string(file.get_as_text())
	if typeof(parsed) != TYPE_DICTIONARY:
		push_error("PixelFX: invalid JSON in %s" % atlas_json_path)
		return {}

	var data: Dictionary = parsed
	if int(data.get("schemaVersion", 0)) != 1:
		push_error("PixelFX: unsupported schemaVersion in %s" % atlas_json_path)
		return {}

	if typeof(data.get("texture")) != TYPE_STRING or String(data["texture"]).is_empty():
		push_error("PixelFX: missing or invalid texture path in %s" % atlas_json_path)
		return {}
	var base_dir := atlas_json_path.get_base_dir()
	var tex_path := base_dir.path_join(String(data["texture"]))
	var texture := load(tex_path) as Texture2D
	if texture == null:
		push_error("PixelFX: failed to load texture %s" % tex_path)
		return {}

	if typeof(data.get("animation")) != TYPE_STRING or String(data["animation"]).is_empty():
		push_error("PixelFX: missing or invalid animation name in %s" % atlas_json_path)
		return {}
	var anim_name := String(data["animation"])
	var raw_fps: Variant = data.get("fps")
	if not (typeof(raw_fps) in [TYPE_INT, TYPE_FLOAT]):
		push_error("PixelFX: missing or non-numeric fps in %s" % atlas_json_path)
		return {}
	var fps := float(raw_fps)
	if not _is_finite_number(fps) or fps <= 0.0:
		push_error("PixelFX: invalid fps in %s" % atlas_json_path)
		return {}
	if typeof(data.get("loop")) != TYPE_BOOL:
		push_error("PixelFX: missing or non-boolean loop in %s" % atlas_json_path)
		return {}
	var loop := bool(data["loop"])

	if typeof(data.get("layout")) != TYPE_DICTIONARY:
		push_error("PixelFX: missing layout dictionary in %s" % atlas_json_path)
		return {}
	var layout: Dictionary = data["layout"]
	var raw_fw: Variant = layout.get("frameWidth")
	var raw_fh: Variant = layout.get("frameHeight")
	if not (typeof(raw_fw) in [TYPE_INT, TYPE_FLOAT]) or not (typeof(raw_fh) in [TYPE_INT, TYPE_FLOAT]):
		push_error("PixelFX: missing or non-numeric frame dimensions in %s" % atlas_json_path)
		return {}
	var frame_w := float(raw_fw)
	var frame_h := float(raw_fh)
	if not _is_finite_number(frame_w) or frame_w <= 0.0 or not _is_finite_number(frame_h) or frame_h <= 0.0:
		push_error("PixelFX: invalid frame dimensions in %s" % atlas_json_path)
		return {}

	if typeof(data.get("pivot")) != TYPE_DICTIONARY:
		push_error("PixelFX: missing pivot dictionary in %s" % atlas_json_path)
		return {}
	var pivot: Dictionary = data["pivot"]
	var raw_px: Variant = pivot.get("x")
	var raw_py: Variant = pivot.get("y")
	if not (typeof(raw_px) in [TYPE_INT, TYPE_FLOAT]) or not (typeof(raw_py) in [TYPE_INT, TYPE_FLOAT]):
		push_error("PixelFX: missing or non-numeric pivot in %s" % atlas_json_path)
		return {}
	var px := float(raw_px)
	var py := float(raw_py)
	if not _is_finite_number(px) or px < 0.0 or px > 1.0 or not _is_finite_number(py) or py < 0.0 or py > 1.0:
		push_error("PixelFX: invalid pivot (%s, %s) in %s" % [px, py, atlas_json_path])
		return {}

	if typeof(data.get("frames")) != TYPE_ARRAY or (data["frames"] as Array).is_empty():
		push_error("PixelFX: missing or empty frames array in %s" % atlas_json_path)
		return {}
	var frames: Array = data["frames"]
	var raw_frame_count: Variant = data.get("frameCount")
	if not (typeof(raw_frame_count) in [TYPE_INT, TYPE_FLOAT]):
		push_error("PixelFX: missing or non-numeric frameCount in %s" % atlas_json_path)
		return {}
	var frame_count := float(raw_frame_count)
	if not _is_finite_number(frame_count) or frame_count <= 0.0 or frame_count != floor(frame_count):
		push_error("PixelFX: invalid frameCount (%s) in %s" % [frame_count, atlas_json_path])
		return {}
	if int(frame_count) != frames.size():
		push_error("PixelFX: frameCount (%d) does not match frames.size() (%d) in %s" % [int(frame_count), frames.size(), atlas_json_path])
		return {}
	var tex_w := texture.get_width()
	var tex_h := texture.get_height()

	var sprite_frames := SpriteFrames.new()
	if sprite_frames.has_animation("default"):
		sprite_frames.remove_animation("default")
	sprite_frames.add_animation(anim_name)
	sprite_frames.set_animation_speed(anim_name, fps)
	sprite_frames.set_animation_loop(anim_name, loop)

	for i in frames.size():
		var entry_var: Variant = frames[i]
		if typeof(entry_var) != TYPE_DICTIONARY:
			push_error("PixelFX: frame %d is not a dictionary in %s" % [i, atlas_json_path])
			return {}
		var entry: Dictionary = entry_var
		if not entry.has("index") or not (typeof(entry["index"]) in [TYPE_INT, TYPE_FLOAT]):
			push_error("PixelFX: frame %d missing or non-numeric 'index' in %s" % [i, atlas_json_path])
			return {}
		var frame_index := float(entry["index"])
		if not _is_finite_number(frame_index) or frame_index != floor(frame_index) or int(frame_index) != i:
			push_error("PixelFX: frame %d has unexpected index (%s) in %s" % [i, entry["index"], atlas_json_path])
			return {}
		for key in ["x", "y", "width", "height"]:
			if not entry.has(key) or not (typeof(entry[key]) in [TYPE_INT, TYPE_FLOAT]):
				push_error("PixelFX: frame %d missing or non-numeric '%s' in %s" % [i, key, atlas_json_path])
				return {}
		var fx := float(entry["x"])
		var fy := float(entry["y"])
		var fw := float(entry["width"])
		var fh := float(entry["height"])
		if not _is_finite_number(fx) or not _is_finite_number(fy) or not _is_finite_number(fw) or not _is_finite_number(fh) or fw <= 0.0 or fh <= 0.0 or fx < 0.0 or fy < 0.0 or fx + fw > tex_w or fy + fh > tex_h:
			push_error("PixelFX: frame %d rect (%s,%s,%s,%s) out of texture bounds (%dx%d) in %s" % [i, fx, fy, fw, fh, tex_w, tex_h, atlas_json_path])
			return {}

		var atlas_tex := AtlasTexture.new()
		atlas_tex.atlas = texture
		atlas_tex.region = Rect2(fx, fy, fw, fh)
		sprite_frames.add_frame(anim_name, atlas_tex, 1.0)

	# Align normalized top-left pivot to the AnimatedSprite2D origin when centered = false.
	var offset := Vector2(-px * frame_w, -py * frame_h)
	return {
		"sprite_frames": sprite_frames,
		"animation": anim_name,
		"loop": loop,
		"offset": offset,
		"fps": fps,
	}
