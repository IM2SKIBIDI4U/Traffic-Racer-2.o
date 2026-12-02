extends SceneTree

## Bakes the city's wall hitboxes offline with Godot 4.
##
## The web build used to rasterise the wall cells in the browser by walking every
## triangle of the 18 MB city GLB on load. This tool reads the same GLB, applies
## the same face rules and the same map transform, and writes a compact run-length
## encoded payload that the game decodes synchronously instead.
##
##   godot --headless --path tools/hitbox-bake \
##       --script bake_city_hitboxes.gd -- \
##       --glb /path/to/drive-for-speed-city.glb \
##       --out assets/city-hitboxes.js
##
## Add --inspect to only print the material table and bounds.
##
## The rules below mirror buildCityWallBoxes(), addWallLine() and the map
## placement in game.js; keep them in step when either side changes.

const CELL_SIZE := 0.25
const CITY_SPAN := 1400.0
const MIN_FACE_HEIGHT := 0.2
const MIN_FACE_LENGTH := 0.3
const MAX_PROJECTED_AREA2 := 0.55
const MIN_CELL_HEIGHT := 0.5
# Neighbouring cells of one facade differ by a few millimetres; runs may grow a
# cell's height range by at most this much, which keeps the payload small without
# opening gaps in the wall.
const RUN_HEIGHT_TOLERANCE := 0.03
const KEY_OFFSET := 8192
const KEY_STRIDE := 16384

var cells := {}
var materials := {}
var faces := 0
var block_faces := 0
var blocked_material_names := {}
var bounds := AABB()
var have_bounds := false
var map_scale := 1.0
var map_offset := Vector3.ZERO
var collision_pattern := RegEx.new()


func _initialize() -> void:
	var glb_path := ""
	var out_path := ""
	var inspect_only := false
	var args := OS.get_cmdline_user_args()
	var index := 0
	while index < args.size():
		match args[index]:
			"--glb":
				index += 1
				glb_path = args[index]
			"--out":
				index += 1
				out_path = args[index]
			"--inspect":
				inspect_only = true
		index += 1
	if glb_path.is_empty():
		printerr("usage: --glb <file.glb> [--out <file.js>] [--inspect]")
		quit(2)
		return
	if not inspect_only and out_path.is_empty():
		printerr("usage: --glb <file.glb> --out <file.js>")
		quit(2)
		return
	collision_pattern.compile("^(?:building|blocks|buildings texture(?:\\s+\\d+)?|obstacles?)$")

	var started := Time.get_ticks_msec()
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	var error := document.append_from_file(glb_path, state)
	if error != OK:
		printerr("GLB could not be read: ", error)
		quit(3)
		return
	var root := document.generate_scene(state)
	if root == null:
		printerr("GLB scene could not be generated")
		quit(4)
		return
	print("Loaded %s in %d ms" % [glb_path.get_file(), Time.get_ticks_msec() - started])

	_measure(root, Transform3D.IDENTITY)
	if not have_bounds:
		printerr("GLB has no mesh bounds")
		quit(5)
		return
	var size := bounds.size
	var horizontal := maxf(size.x, size.z)
	if horizontal < 0.01 or not is_finite(horizontal) or not is_finite(size.y):
		printerr("GLB has invalid dimensions")
		quit(6)
		return
	map_scale = CITY_SPAN / horizontal
	var center := bounds.get_center()
	map_offset = Vector3(-center.x * map_scale, -bounds.position.y * map_scale, -center.z * map_scale)
	print("Bounds %s size %s -> scale %.6f offset %s" % [bounds.position, size, map_scale, map_offset])
	var walk_started := Time.get_ticks_msec()
	_collect_walls(root, Transform3D.IDENTITY)
	print("Wall faces %d in %d ms (%d block faces ignored)" % [faces, Time.get_ticks_msec() - walk_started, block_faces])
	_print_materials()
	if inspect_only:
		quit(0)
		return
	_prune_low_cells()
	var write_started := Time.get_ticks_msec()
	var written := _write_payload(out_path)
	if not written:
		quit(7)
		return
	print("Wrote %s in %d ms" % [out_path, Time.get_ticks_msec() - write_started])
	quit(0)


func _measure(node: Node, parent_transform: Transform3D) -> void:
	var transform := parent_transform
	if node is Node3D:
		transform = parent_transform * (node as Node3D).transform
	if node is MeshInstance3D:
		var mesh_instance := node as MeshInstance3D
		if mesh_instance.mesh != null:
			var box := _transform_aabb(transform, mesh_instance.mesh.get_aabb())
			if have_bounds:
				bounds = bounds.merge(box)
			else:
				bounds = box
				have_bounds = true
	for child in node.get_children():
		_measure(child, transform)


func _collect_walls(node: Node, parent_transform: Transform3D) -> void:
	var transform := parent_transform
	if node is Node3D:
		transform = parent_transform * (node as Node3D).transform
	if node is MeshInstance3D:
		var mesh_instance := node as MeshInstance3D
		var mesh := mesh_instance.mesh
		if mesh != null:
			for surface in mesh.get_surface_count():
				_collect_surface(mesh_instance, mesh, surface, transform)
	for child in node.get_children():
		_collect_walls(child, transform)


func _collect_surface(mesh_instance: MeshInstance3D, mesh: Mesh, surface: int, transform: Transform3D) -> void:
	var material: Material = mesh_instance.get_surface_override_material(surface)
	if material == null:
		material = mesh.surface_get_material(surface)
	var material_name := "" if material == null else String(material.resource_name).strip_edges()
	var arrays := mesh.surface_get_arrays(surface)
	if arrays.is_empty():
		return
	var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
	var indices: PackedInt32Array = arrays[Mesh.ARRAY_INDEX]
	var triangles := (indices.size() if indices.size() > 0 else vertices.size()) / 3
	var stats: Array = materials.get(material_name, [0, 0])
	stats[0] = stats[0] + 1
	stats[1] = stats[1] + triangles
	materials[material_name] = stats
	if vertices.size() == 0 or not collision_pattern.search(material_name.to_lower()):
		return
	if material_name.to_lower() == "blocks":
		block_faces += triangles
		return
	var indexed := indices.size() > 0
	var count := indices.size() if indexed else vertices.size()
	var a := Vector3.ZERO
	var b := Vector3.ZERO
	var c := Vector3.ZERO
	var tri := 0
	while tri + 2 < count:
		a = _to_city(transform, vertices[indices[tri] if indexed else tri])
		b = _to_city(transform, vertices[indices[tri + 1] if indexed else tri + 1])
		c = _to_city(transform, vertices[indices[tri + 2] if indexed else tri + 2])
		_add_face(a, b, c)
		tri += 3


func _to_city(transform: Transform3D, point: Vector3) -> Vector3:
	var world := transform * point
	return Vector3(world.x * map_scale + map_offset.x, world.y * map_scale + map_offset.y, world.z * map_scale + map_offset.z)


func _add_face(a: Vector3, b: Vector3, c: Vector3) -> void:
	var normal := (b - a).cross(c - a)
	var normal_length := normal.length()
	if normal_length < 1e-6:
		return
	normal /= normal_length
	# Only vertical faces are walls; awnings, ramps and roof edges must not fence
	# the pavement off.
	if absf(normal.y) > 0.5:
		return
	var min_y := minf(a.y, minf(b.y, c.y))
	var max_y := maxf(a.y, maxf(b.y, c.y))
	if max_y - min_y < MIN_FACE_HEIGHT:
		return
	# A vertical face projects onto a line in XZ; real projected area means a ramp
	# or a sloped roof.
	var area2 := absf((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z))
	if area2 > MAX_PROJECTED_AREA2:
		return
	var longest := -1.0
	var first := a
	var second := b
	var pairs := [[a, b], [b, c], [c, a]]
	for pair in pairs:
		var span: float = Vector2(pair[1].x - pair[0].x, pair[1].z - pair[0].z).length()
		if span > longest:
			longest = span
			first = pair[0]
			second = pair[1]
	if longest < MIN_FACE_LENGTH:
		return
	var nx := 0.0
	var nz := 0.0
	if absf(normal.x) >= absf(normal.z):
		nx = signf(normal.x) if signf(normal.x) != 0.0 else 1.0
	else:
		nz = signf(normal.z) if signf(normal.z) != 0.0 else 1.0
	_add_wall_line(first.x, first.z, second.x, second.z, nx, nz, min_y, max_y)
	faces += 1


func _add_wall_line(x1: float, z1: float, x2: float, z2: float, nx: float, nz: float, min_y: float, max_y: float) -> void:
	var length := Vector2(x2 - x1, z2 - z1).length()
	var steps := maxi(1, int(ceil(length / 0.1)))
	for step in steps + 1:
		var t := float(step) / float(steps)
		var x := x1 + (x2 - x1) * t
		var z := z1 + (z2 - z1) * t
		_add_cell(int(floor(x / CELL_SIZE)), int(floor(z / CELL_SIZE)), min_y, max_y)
		# One cell behind the facade keeps oblique walls solid without fattening
		# the hitbox towards the pavement in front of it.
		_add_cell(int(floor((x - nx * 0.1) / CELL_SIZE)), int(floor((z - nz * 0.1) / CELL_SIZE)), min_y, max_y)


func _add_cell(cx: int, cz: int, min_y: float, max_y: float) -> void:
	var key := (cx + KEY_OFFSET) * KEY_STRIDE + (cz + KEY_OFFSET)
	var cell: Vector2 = cells.get(key, Vector2(INF, -INF))
	if min_y < cell.x:
		cell.x = min_y
	if max_y > cell.y:
		cell.y = max_y
	cells[key] = cell


func _prune_low_cells() -> void:
	var low := 0
	for key in cells.keys():
		var cell: Vector2 = cells[key]
		if cell.y - cell.x >= MIN_CELL_HEIGHT:
			continue
		cells.erase(key)
		low += 1
	print("Dropped %d kerb-height cells, kept %d" % [low, cells.size()])


func _write_payload(path: String) -> bool:
	var rows := {}
	for key in cells.keys():
		var cell: Vector2 = cells[key]
		if not is_finite(cell.x) or not is_finite(cell.y):
			continue
		var cx := int(key / KEY_STRIDE) - KEY_OFFSET
		var cz := int(key % KEY_STRIDE) - KEY_OFFSET
		var row: Array = rows.get(cz, [])
		row.append(Vector3(cx, cell.x, cell.y))
		rows[cz] = row
	var runs: Array[PackedInt32Array] = []
	var cell_total := 0
	var row_keys := rows.keys()
	row_keys.sort()
	for cz in row_keys:
		var row: Array = rows[cz]
		row.sort_custom(func(left, right): return left.x < right.x)
		var run_cx := 0
		var run_len := 0
		var run_min := 0.0
		var run_max := 0.0
		for entry in row:
			var cx := int(entry.x)
			if run_len > 0 and cx == run_cx + run_len and run_len < 65535 \
					and absf(entry.y - run_min) <= RUN_HEIGHT_TOLERANCE \
					and absf(entry.z - run_max) <= RUN_HEIGHT_TOLERANCE:
				run_len += 1
				continue
			if run_len > 0:
				runs.append(PackedInt32Array([cz, run_cx, run_len, clampi(roundi(run_min * 100.0), -32768, 32767), clampi(roundi(run_max * 100.0), -32768, 32767)]))
				cell_total += run_len
			run_cx = cx
			run_len = 1
			run_min = entry.y
			run_max = entry.z
		if run_len > 0:
			runs.append(PackedInt32Array([cz, run_cx, run_len, clampi(roundi(run_min * 100.0), -32768, 32767), clampi(roundi(run_max * 100.0), -32768, 32767)]))
			cell_total += run_len
	if runs.size() == 0:
		printerr("No wall cells were baked")
		return false
	var payload := PackedByteArray()
	payload.resize(36 + runs.size() * 10)
	payload.encode_u32(0, 0x31424854) # "THB1" little endian
	payload.encode_u32(4, runs.size())
	payload.encode_float(8, CELL_SIZE)
	payload.encode_float(12, map_scale)
	payload.encode_float(16, map_offset.x)
	payload.encode_float(20, map_offset.y)
	payload.encode_float(24, map_offset.z)
	payload.encode_u32(28, cells.size())
	payload.encode_u32(32, faces)
	var cursor := 36
	for run in runs:
		payload.encode_s16(cursor, run[0])
		payload.encode_s16(cursor + 2, run[1])
		payload.encode_u16(cursor + 4, run[2])
		payload.encode_s16(cursor + 6, run[3])
		payload.encode_s16(cursor + 8, run[4])
		cursor += 10
	var encoded := Marshalls.raw_to_base64(payload)
	var script := "// Generated by tools/hitbox-bake (Godot %s) from the city GLB. Do not edit.\n" % Engine.get_version_info().string
	script += "window.CITY_HITBOXES = {version:1,cell:%s,scale:%s,offset:[%s,%s,%s],cells:%d,runs:%d,faces:%d,payload:\"%s\"};\n" % [
		String.num(CELL_SIZE), String.num(map_scale, 9),
		String.num(map_offset.x, 6), String.num(map_offset.y, 6), String.num(map_offset.z, 6),
		cell_total, runs.size(), faces, encoded
	]
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		printerr("Could not write %s: %s" % [path, FileAccess.get_open_error()])
		return false
	file.store_string(script)
	file.close()
	print("Baked %d cells into %d runs, %d payload bytes, %d base64 chars" % [cells.size(), runs.size(), payload.size(), encoded.length()])
	return true


func _transform_aabb(transform: Transform3D, box: AABB) -> AABB:
	var result := AABB(transform * box.position, Vector3.ZERO)
	for corner in 8:
		var point := box.position + Vector3(
			box.size.x if (corner & 1) != 0 else 0.0,
			box.size.y if (corner & 2) != 0 else 0.0,
			box.size.z if (corner & 4) != 0 else 0.0)
		result = result.expand(transform * point)
	return result


func _print_materials() -> void:
	var names := materials.keys()
	names.sort()
	print("Surfaces by material:")
	for name in names:
		var stats: Array = materials[name]
		print("  %-28s surfaces %4d triangles %8d" % ["<unnamed>" if String(name).is_empty() else name, stats[0], stats[1]])
