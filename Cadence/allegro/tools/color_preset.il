; ============================================================================
; BoomFlow PCB Color Preset & Reuse Tool
; File: Cadence/allegro/tools/color_preset.il
; Ported & hardened from legacy Color_Reuse_Pro SKILL script.
;
; Improvements over legacy script:
;   - Zero expiration time-bomb, zero global leaks (single boomflow_cp_state DPL)
;   - Zero temporary files (no ./temp.scr or ./ColorReuse.form in working dir)
;   - Nil-safe layer lookup wrapper (never crashes on missing optional subclasses)
;   - Supports >16 ETCH layers via modulo palette wrap-around
;   - Covers 17.2+ BOARD GEOMETRY/DESIGN_OUTLINE in addition to OUTLINE
;   - One-click session backup & restore (boomflow_ColorPreset_RestoreBackup)
;   - Capture & reuse custom board color schemes across designs
; ============================================================================

unless(boundp('boomflow_cp_state)
	defvar(boomflow_cp_state ncons(nil))
)

; ── Helpers ──────────────────────────────────────────────────────────────────

procedure( boomflow_cp_json_escape(str)
let((out ch)
	if(!stringp(str) then
		""
	else
		out = ""
		for(i 1 strlen(str)
			ch = substring(str i 1)
			cond(
				(ch == "\\" out = strcat(out "\\\\"))
				(ch == "\"" out = strcat(out "\\\""))
				(ch == "\n" out = strcat(out "\\n"))
				(ch == "\r" out = strcat(out "\\r"))
				(ch == "\t" out = strcat(out "\\t"))
				(t out = strcat(out ch))
			)
		)
		out
	)
)
)

procedure( boomflow_cp_json_str(str)
	sprintf(nil "\"%s\"" boomflow_cp_json_escape(str))
)

procedure( boomflow_cp_bool(val)
	cond(
		(val == t t)
		(val == nil nil)
		(numberp(val) val != 0)
		(stringp(val) member(lowerCase(val) '("t" "true" "1" "yes" "on")) != nil)
		(t nil)
	)
)

procedure( boomflow_cp_int(val fallback minV maxV)
let((n parsed)
	n = cond(
		(fixp(val) val)
		(numberp(val) round(val))
		(stringp(val)
			parsed = errset(atoi(val) nil)
			if(parsed && numberp(car(parsed)) then round(car(parsed)) else fallback)
		)
		(t fallback)
	)
	when(n < minV n = minV)
	when(n > maxV n = maxV)
	n
)
)

procedure( boomflow_cp_rgb_hex(colorIdx)
let((rgb r g b)
	rgb = if(fixp(colorIdx) && colorIdx > 0 then car(errset(axlColorGet(colorIdx) nil)) else nil)
	if(listp(rgb) && length(rgb) >= 3 && numberp(car(rgb)) then
		r = boomflow_cp_int(car(rgb) 128 0 255)
		g = boomflow_cp_int(cadr(rgb) 128 0 255)
		b = boomflow_cp_int(caddr(rgb) 128 0 255)
		upperCase(sprintf(nil "#%02x%02x%02x" r g b))
	else
		"#888888"
	)
)
)

procedure( boomflow_cp_net_pin_count(netDbid)
let((count)
	count = 0
	when(netDbid && netDbid->branches
		foreach(br netDbid->branches
			when(br && br->children
				foreach(child br->children
					when(child && child->objType == "pin"
						count = count + 1
					)
				)
			)
		)
	)
	count
)
)

procedure( boomflow_cp_collect_gnd_nets(design)
let((result)
	result = nil
	when(design && design->nets
		foreach(net design->nets
			when(net && stringp(net->name) && rexMatchp("GND" upperCase(net->name))
				when(boomflow_cp_net_pin_count(net) > 2
					result = cons(net result)
				)
			)
		)
	)
	result
)
)

procedure( boomflow_cp_set_layer_color(layerPath colorIdx)
let((param)
	if(stringp(layerPath) && fixp(colorIdx) && colorIdx > 0 then
		param = car(errset(axlLayerGet(layerPath) nil))
		if(param then
			param->color = colorIdx
			errset(axlLayerSet(param) nil)
			t
		else
			nil
		)
	else
		nil
	)
)
)

procedure( boomflow_cp_managed_groups()
	list(
		"ETCH"
		"PIN"
		"VIA CLASS"
		"ANTI ETCH"
		"DRC ERROR CLASS"
		"REF DES"
		"PACKAGE GEOMETRY"
		"BOARD GEOMETRY"
		"CONSTRAINT REGION"
		"ROUTE KEEPOUT"
		"VIA KEEPOUT"
		"PACKAGE KEEPOUT"
		"ROUTE KEEPIN"
		"PACKAGE KEEPIN"
		"MANUFACTURING"
		"DRAWING FORMAT"
		"BOUNDARY"
	)
)

procedure( boomflow_cp_save_backup()
let((design entries subs path param displayCtrl gndCustom paletteAll paletteBg)
	design = axlDBGetDesign()
	entries = nil
	foreach(grp boomflow_cp_managed_groups()
		subs = car(errset(axlSubclasses(grp) nil))
		foreach(sub subs
			path = strcat(grp "/" sub)
			param = car(errset(axlLayerGet(path) nil))
			when(param && fixp(param->color)
				entries = cons(list(path param->color) entries)
			)
		)
	)
	displayCtrl = list(
		list('tempColor car(errset(axlDBDisplayControl('tempColor) nil)))
		list('gridColor car(errset(axlDBDisplayControl('gridColor) nil)))
		list('ratsnestTTColor car(errset(axlDBDisplayControl('ratsnestTTColor) nil)))
		list('ratsnestBBColor car(errset(axlDBDisplayControl('ratsnestBBColor) nil)))
		list('ratsnestColor car(errset(axlDBDisplayControl('ratsnestColor) nil)))
		list('waiveDRCColor car(errset(axlDBDisplayControl('waiveDRCColor) nil)))
		list('holeColor car(errset(axlDBDisplayControl('holeColor) nil)))
		list('backdrillHoleColor car(errset(axlDBDisplayControl('backdrillHoleColor) nil)))
		list('transparencyGlobal car(errset(axlDBDisplayControl('transparencyGlobal) nil)))
		list('transparencyShape car(errset(axlDBDisplayControl('transparencyShape) nil)))
	)
	paletteAll = car(errset(axlColorGet('all) nil))
	paletteBg = car(errset(axlColorGet('background) nil))
	gndCustom = nil
	when(design
		foreach(net boomflow_cp_collect_gnd_nets(design)
			when(net && stringp(net->name)
				gndCustom = cons(list(net->name car(errset(axlIsCustomColored(net) nil))) gndCustom)
			)
		)
	)
	boomflow_cp_state->backupLayers = entries
	boomflow_cp_state->backupDisplay = displayCtrl
	boomflow_cp_state->backupPalette = paletteAll
	boomflow_cp_state->backupBg = paletteBg
	boomflow_cp_state->backupPaletteTouched = nil
	boomflow_cp_state->backupGndColors = gndCustom
	boomflow_cp_state->backupGndTouched = nil
	boomflow_cp_state->backupDesign = or(when(design design->name) "")
	length(entries)
)
)

; Returns 87-entry 192-palette index list verified against live Allegro axlColorGet(1..96).
; Index layout:
;   0: BOTTOM, 1: TOP, 2..15: INNER1..INNER14
;   16..19: PIN paste/solder (T/B), 20..23: VIA paste/solder (T/B), 24: ANTI ETCH/ALL
;   25..31: REF DES (ASSY T/B, SILK T/B, ..., OTH)
;   32..42: PACKAGE GEOMETRY (ASSY T/B, BOUND T/B, SILK T/B, PIN_NUM, PASTE T/B, SOLDER T/B)
;   43..51: BOARD GEOMETRY (44=ASSY_NOTES, 45=SILK_B, 46=OUTLINE/DESIGN_OUTLINE)
;   52..60: DRC ERROR CLASS, 61..67: CONSTRAINT REGION
;   68..71: ROUTE KEEPOUT, 72..75: VIA KEEPOUT, 76..78: PACKAGE KEEPOUT
;   79: PKG_KEEPIN, 80: RTE_KEEPIN, 81: PHOTOPLOT, 82..83: BRD_SM T/B, 84: THL, 85: ORIGIN, 86: PLANE
procedure( boomflow_cp_get_preset_table(presetId)
	case(lowerCase(if(stringp(presetId) then presetId else ""))
		; Altium Designer authentic dark theme: Red TOP (21), Blue BOTTOM (28), Yellow Silk (17), Magenta Outline (65)
		("ad"
			list( 28 21 22 25 47 43 39 46 36 40 48 60 23 30 53 42
			      50 34 31 30 50 34 31 30 38
			      50 34 17 22 50 34 50
			      50 34 62 75 17 22 82 50 34 31 30
			      50 50 22 65 34 34 50 34 34
			      33 33 57 57 57 57 39 39 33
			      34 34 34 34 34 34 34
			      21 28 65 48
			      34 34 34 34
			      34 34 34
			      65 65 50 31 30 82 17 50)
		)
		; KiCad 7/8/9 modern dark theme: Coral TOP (37), Cobalt BOTTOM (44), Cream Silk (71), Yellow Edge.Cuts (55)
		("kicad"
			list( 44 37 25 38 46 27 48 39 60 42 53 62 23 19 64 50
			      80 77 46 27 80 77 46 27 38
			      50 34 71 62 50 34 50
			      50 34 64 75 71 62 50 80 77 46 27
			      50 50 62 55 34 34 50 34 34
			      1 1 38 38 38 38 48 48 1
			      34 34 34 34 34 34 34
			      37 44 48 64
			      34 34 34 34
			      34 34 34
			      39 55 50 46 27 82 55 50)
		)
		; EasyEDA Pro / LCEDA theme: Red TOP (1), Sky-Blue BOTTOM (44), Yellow Silk (55), Magenta Outline (47)
		("lceda"
			list( 44 1 42 38 46 59 48 40 36 60 53 62 39 26 64 54
			      50 34 46 27 50 34 46 27 38
			      50 34 55 26 50 34 50
			      50 34 62 75 55 26 82 50 34 46 27
			      50 50 26 47 34 34 50 34 34
			      17 17 38 38 38 38 48 48 17
			      34 34 34 34 34 34 34
			      1 44 47 64
			      34 34 34 34
			      34 34 34
			      47 47 50 46 27 82 55 50)
		)
		; PADS Classic Green: Vivid Green TOP (41), Crimson BOTTOM (21), Crisp White Silk (82)
		("pads-green"
			list( 21 41 43 38 46 45 53 40 60 54 62 27 36 23 64 50
			      50 34 15 31 50 34 15 31 22
			      50 34 82 75 50 34 50
			      50 34 40 36 82 75 66 50 34 15 31
			      50 50 75 66 34 34 50 34 34
			      17 17 38 38 38 38 48 48 17
			      34 34 34 34 34 34 34
			      41 21 43 62
			      34 34 34 34
			      34 34 34
			      39 66 50 15 31 82 82 50)
		)
		; PADS Crimson: Crimson TOP (21), Vivid Green BOTTOM (41), Crisp White Silk (82)
		("pads-red"
			list( 41 21 43 36 46 45 53 40 60 54 62 27 38 23 64 50
			      50 34 15 31 50 34 15 31 22
			      50 34 82 54 50 34 50
			      50 34 36 40 82 54 66 50 34 15 31
			      50 50 54 39 34 34 50 34 34
			      17 17 38 38 38 38 48 48 17
			      34 34 34 34 34 34 34
			      21 41 43 62
			      34 34 34 34
			      34 34 34
			      39 39 50 15 31 82 82 50)
		)
		; Allegro Soft / Eye-care: Mint TOP (58), Sky-Blue BOTTOM (60), Soft Coral/Peach inner, low fatigue
		("allegro-soft"
			list( 60 58 53 54 62 56 75 71 64 77 73 70 80 74 68 50
			      66 34 78 75 66 34 78 75 54
			      66 34 82 67 66 34 50
			      66 34 74 76 82 67 66 66 34 78 75
			      50 50 67 71 34 34 50 34 34
			      37 37 54 54 54 54 64 64 37
			      34 34 34 34 34 34 34
			      58 60 71 64
			      34 34 34 34
			      34 34 34
			      71 71 66 78 75 82 71 50)
		)
		; Legacy KLJ preset alias (Red TOP=1, Green BOT=33)
		("klj"
			list( 33 1 10 47 53 48 10 73 18 16 49 67 10 18 6 10
			      34 16 3 3 66 66 66 66 22
			      33 33 82 50 9 24 24
			      65 65 82 45 50 50 16 15 65 91 82
			      45 7 33 22 17 17 17 17 17
			      17 17 17 17 17 17 17 17 17
			      17 17 17 17 17 17 17
			      33 33 43 91
			      17 17 17 17
			      17 17 17
			      30 22 33 22 20 1 33 65)
		)
		(t nil)
	)
)

procedure( boomflow_cp_default_gnd_color(presetId)
	if(lowerCase(if(stringp(presetId) then presetId else "")) == "klj" then 10 else 34)
)

; Build ordered ETCH list with BOTTOM at index 0, TOP at index 1, inner layers at 2..N
procedure( boomflow_cp_ordered_etch_layers()
let((raw inner ordered)
	raw = car(errset(axlSubclasses("ETCH") nil))
	ordered = nil
	inner = nil
	foreach(sub raw
		cond(
			(upperCase(sub) == "BOTTOM" nil)
			(upperCase(sub) == "TOP" nil)
			(t inner = cons(sub inner))
		)
	)
	inner = reverse(inner)
	when(member("BOTTOM" raw)
		ordered = cons("BOTTOM" ordered)
	)
	when(member("TOP" raw)
		ordered = cons("TOP" ordered)
	)
	ordered = append(reverse(ordered) inner)
	if(ordered then ordered else raw)
)
)

; ── Public Entry 1: Query Board Context ──────────────────────────────────────

procedure( boomflow_ColorPreset_GetContext()
prog((design designName etchLayers layerItems tGlobal tShape gndCount hasBackup)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)

	designName = or(design->name axlCurrentDesign() "unnamed.brd")
	etchLayers = car(errset(axlSubclasses("ETCH") nil))
	layerItems = nil
	foreach(sub etchLayers
		layerItems = cons(boomflow_cp_json_str(sub) layerItems)
	)
	layerItems = reverse(layerItems)

	tGlobal = boomflow_cp_int(car(errset(axlDBDisplayControl('transparencyGlobal) nil)) 179 0 255)
	tShape = boomflow_cp_int(car(errset(axlDBDisplayControl('transparencyShape) nil)) 77 0 255)
	gndCount = length(boomflow_cp_collect_gnd_nets(design))
	hasBackup = and(
		boomflow_cp_state->backupLayers != nil
		boomflow_cp_state->backupDesign == or(design->name "")
	)

	return(sprintf(nil
		"{\"ok\":true,\"designName\":%s,\"etchLayers\":[%s],\"layerCount\":%d,\"transparencyGlobal\":%d,\"transparencyShape\":%d,\"gndNetCount\":%d,\"hasBackup\":%s}"
		boomflow_cp_json_str(designName)
		buildString(layerItems ",")
		length(etchLayers)
		tGlobal
		tShape
		gndCount
		if(hasBackup then "true" else "false")
	))
)
)

; ── Public Entry 2: Apply Built-in Preset ────────────────────────────────────

procedure( boomflow_ColorPreset_Apply(presetId highlightGnd gndColorOverride globalAlpha shapeAlpha resetPalette)
prog((design colList etchOrdered idx updated doReset doGnd gndColor tGlobal tShape gndNets gndColored subs cVal)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)

	colList = boomflow_cp_get_preset_table(presetId)
	unless(colList
		return(sprintf(nil "{\"ok\":false,\"error\":\"Unknown color preset: %s\"}" boomflow_cp_json_escape(sprintf(nil "%L" presetId))))
	)

	; Always capture rollback backup of previous state before modifying colors
	boomflow_cp_save_backup()

	doReset = boomflow_cp_bool(resetPalette)
	doGnd = boomflow_cp_bool(highlightGnd)
	tGlobal = boomflow_cp_int(globalAlpha 179 0 255)
	tShape = boomflow_cp_int(shapeAlpha 77 0 255)
	gndColor = boomflow_cp_int(gndColorOverride boomflow_cp_default_gnd_color(presetId) 0 192)
	when(gndColor <= 0
		gndColor = boomflow_cp_default_gnd_color(presetId)
	)

	when(doReset
		errset(axlColorLoad(nil) nil)
		boomflow_cp_state->backupPaletteTouched = t
	)

	; Display controls
	; NOTE: Do NOT mutate 'fixedPattern (Color Dialog -> Display -> Fixed objects -> Pattern).
	; Legacy Color_Reuse_Pro set 'fixedPattern to 9 (45-deg cross-hatch), which turned FIXED
	; board outlines into dashed lines and FIXED silkscreen into stippled cross-hatch on
	; Allegro 17.4+ while remaining unrecoverable via layer color settings.
	errset(axlDBDisplayControl('tempColor 17) nil)
	errset(axlDBDisplayControl('gridColor 34) nil)
	errset(axlDBDisplayControl('ratsnestTTColor 9) nil)
	errset(axlDBDisplayControl('ratsnestBBColor 9) nil)
	errset(axlDBDisplayControl('ratsnestColor 9) nil)
	errset(axlDBDisplayControl('waiveDRCColor 8) nil)
	errset(axlDBDisplayControl('holeColor 34) nil)
	errset(axlDBDisplayControl('backdrillHoleColor 34) nil)
	errset(axlDBDisplayControl('transparencyGlobal tGlobal) nil)
	errset(axlDBDisplayControl('transparencyShape tShape) nil)

	; Optional GND net custom coloring (multi-pin GND* nets)
	gndColored = 0
	when(doGnd
		gndNets = boomflow_cp_collect_gnd_nets(design)
		when(gndNets
			errset(axlCustomColorObject(gndNets gndColor) nil)
			boomflow_cp_state->backupGndTouched = t
			gndColored = length(gndNets)
		)
	)

	updated = 0
	etchOrdered = boomflow_cp_ordered_etch_layers()

	; 1. ETCH, PIN, VIA CLASS, ANTI ETCH per copper layer (wrap modulo 16 for >16L boards)
	idx = 0
	foreach(sub etchOrdered
		cVal = nth(mod(idx 16) colList)
		when(boomflow_cp_set_layer_color(strcat("ETCH/" sub) cVal) updated = updated + 1)
		when(boomflow_cp_set_layer_color(strcat("PIN/" sub) cVal) updated = updated + 1)
		when(boomflow_cp_set_layer_color(strcat("VIA CLASS/" sub) cVal) updated = updated + 1)
		when(boomflow_cp_set_layer_color(strcat("ANTI ETCH/" sub) cVal) updated = updated + 1)
		when(boomflow_cp_set_layer_color(strcat("BOUNDARY/" sub) 33) updated = updated + 1)
		idx = idx + 1
	)

	; 2. PIN & VIA mask subclasses
	foreach(sub car(errset(axlSubclasses("PIN") nil))
		cVal = cond(
			(rexMatchp("PASTEMASK_TOP" sub) nth(16 colList))
			(rexMatchp("PASTEMASK_BOTTOM" sub) nth(17 colList))
			(rexMatchp("SOLDERMASK_TOP" sub) nth(18 colList))
			(rexMatchp("SOLDERMASK_BOTTOM" sub) nth(19 colList))
			(t nil)
		)
		when(cVal && boomflow_cp_set_layer_color(strcat("PIN/" sub) cVal) updated = updated + 1)
	)
	foreach(sub car(errset(axlSubclasses("VIA CLASS") nil))
		cVal = cond(
			(rexMatchp("PASTEMASK_TOP" sub) nth(20 colList))
			(rexMatchp("PASTEMASK_BOTTOM" sub) nth(21 colList))
			(rexMatchp("SOLDERMASK_TOP" sub) nth(22 colList))
			(rexMatchp("SOLDERMASK_BOTTOM" sub) nth(23 colList))
			(t nil)
		)
		when(cVal && boomflow_cp_set_layer_color(strcat("VIA CLASS/" sub) cVal) updated = updated + 1)
	)
	when(boomflow_cp_set_layer_color("ANTI ETCH/ALL" nth(24 colList)) updated = updated + 1)

	; 3. DRC ERROR CLASS
	foreach(sub car(errset(axlSubclasses("DRC ERROR CLASS") nil))
		cVal = cond(
			(rexMatchp("SOLDERMASK_TOP" sub) nth(54 colList))
			(rexMatchp("SOLDERMASK_BOTTOM" sub) nth(55 colList))
			(rexMatchp("PASTEMASK_TOP" sub) nth(56 colList))
			(rexMatchp("PASTEMASK_BOTTOM" sub) nth(57 colList))
			(rexMatchp("PACKAGE_TOP" sub) nth(58 colList))
			(rexMatchp("PACKAGE_BOTTOM" sub) nth(59 colList))
			(rexMatchp("TOP" sub) nth(52 colList))
			(rexMatchp("BOTTOM" sub) nth(53 colList))
			(t nth(60 colList))
		)
		when(boomflow_cp_set_layer_color(strcat("DRC ERROR CLASS/" sub) cVal) updated = updated + 1)
	)

	; 4. REF DES
	foreach(sub car(errset(axlSubclasses("REF DES") nil))
		cVal = cond(
			(rexMatchp("ASSEMBLY_TOP" sub) nth(25 colList))
			(rexMatchp("ASSEMBLY_BOTTOM" sub) nth(26 colList))
			(rexMatchp("SILKSCREEN_TOP" sub) nth(27 colList))
			(rexMatchp("SILKSCREEN_BOTTOM" sub) nth(28 colList))
			(t nth(31 colList))
		)
		when(boomflow_cp_set_layer_color(strcat("REF DES/" sub) cVal) updated = updated + 1)
	)

	; 5. PACKAGE GEOMETRY
	foreach(sub car(errset(axlSubclasses("PACKAGE GEOMETRY") nil))
		cVal = cond(
			(rexMatchp("ASSEMBLY_TOP" sub) nth(32 colList))
			(rexMatchp("ASSEMBLY_BOTTOM" sub) nth(33 colList))
			(rexMatchp("PLACE_BOUND_TOP" sub) nth(34 colList))
			(rexMatchp("PLACE_BOUND_BOTTOM" sub) nth(35 colList))
			(rexMatchp("SILKSCREEN_TOP" sub) nth(36 colList))
			(rexMatchp("SILKSCREEN_BOTTOM" sub) nth(37 colList))
			(rexMatchp("PIN_NUMBER" sub) nth(38 colList))
			(rexMatchp("PASTEMASK_TOP" sub) nth(39 colList))
			(rexMatchp("PASTEMASK_BOTTOM" sub) nth(40 colList))
			(rexMatchp("SOLDERMASK_TOP" sub) nth(41 colList))
			(rexMatchp("SOLDERMASK_BOTTOM" sub) nth(42 colList))
			(t nil)
		)
		when(cVal && boomflow_cp_set_layer_color(strcat("PACKAGE GEOMETRY/" sub) cVal) updated = updated + 1)
	)

	; 6. BOARD GEOMETRY (includes 17.2+ DESIGN_OUTLINE & CUTOUT)
	foreach(sub car(errset(axlSubclasses("BOARD GEOMETRY") nil))
		cVal = cond(
			(rexMatchp("ASSEMBLY_NOTES" sub) nth(44 colList))
			(rexMatchp("SILKSCREEN_TOP" sub) nth(27 colList))
			(rexMatchp("SILKSCREEN_BOTTOM" sub) nth(45 colList))
			(rexMatchp("SOLDERMASK_TOP" sub) nth(82 colList))
			(rexMatchp("SOLDERMASK_BOTTOM" sub) nth(83 colList))
			(rexMatchp("OUTLINE" sub) nth(46 colList))
			(rexMatchp("CUTOUT" sub) nth(46 colList))
			(t nil)
		)
		when(cVal && boomflow_cp_set_layer_color(strcat("BOARD GEOMETRY/" sub) cVal) updated = updated + 1)
	)

	; 7. CONSTRAINT REGION
	foreach(sub car(errset(axlSubclasses("CONSTRAINT REGION") nil))
		cVal = cond(
			(rexMatchp("TOP" sub) nth(61 colList))
			(rexMatchp("BOTTOM" sub) nth(62 colList))
			(rexMatchp("INNER_PLANE_LAYERS" sub) nth(63 colList))
			(rexMatchp("INNER_SIGNAL_LAYERS" sub) nth(64 colList))
			(rexMatchp("OUTER_LAYERS" sub) nth(65 colList))
			(rexMatchp("THROUGH_ALL" sub) nth(66 colList))
			(t nth(67 colList))
		)
		when(boomflow_cp_set_layer_color(strcat("CONSTRAINT REGION/" sub) cVal) updated = updated + 1)
	)

	; 8. KEEPOUT & KEEPIN
	foreach(sub car(errset(axlSubclasses("ROUTE KEEPOUT") nil))
		cVal = cond(
			(rexMatchp("TOP" sub) nth(68 colList))
			(rexMatchp("BOTTOM" sub) nth(69 colList))
			(rexMatchp("ALL" sub) nth(70 colList))
			(t nth(71 colList))
		)
		when(boomflow_cp_set_layer_color(strcat("ROUTE KEEPOUT/" sub) cVal) updated = updated + 1)
	)
	foreach(sub car(errset(axlSubclasses("VIA KEEPOUT") nil))
		cVal = cond(
			(rexMatchp("TOP" sub) nth(72 colList))
			(rexMatchp("BOTTOM" sub) nth(73 colList))
			(rexMatchp("ALL" sub) nth(74 colList))
			(t nth(75 colList))
		)
		when(boomflow_cp_set_layer_color(strcat("VIA KEEPOUT/" sub) cVal) updated = updated + 1)
	)
	foreach(sub car(errset(axlSubclasses("PACKAGE KEEPOUT") nil))
		cVal = cond(
			(rexMatchp("TOP" sub) nth(76 colList))
			(rexMatchp("BOTTOM" sub) nth(77 colList))
			(rexMatchp("ALL" sub) nth(78 colList))
			(t nil)
		)
		when(cVal && boomflow_cp_set_layer_color(strcat("PACKAGE KEEPOUT/" sub) cVal) updated = updated + 1)
	)
	when(boomflow_cp_set_layer_color("PACKAGE KEEPIN/ALL" nth(79 colList)) updated = updated + 1)
	when(boomflow_cp_set_layer_color("ROUTE KEEPIN/ALL" nth(80 colList)) updated = updated + 1)

	; 9. Other manufacturing & format layers
	when(boomflow_cp_set_layer_color("MANUFACTURING/PHOTOPLOT_OUTLINE" nth(81 colList)) updated = updated + 1)
	when(boomflow_cp_set_layer_color("DRAWING FORMAT/DRAWING_ORIGIN" nth(85 colList)) updated = updated + 1)
	subs = car(errset(axlSubclasses("MANUFACTURING") nil))
	foreach(sub subs
		when(rexMatchp("^NCLEGEND" upperCase(sub))
			when(boomflow_cp_set_layer_color(strcat("MANUFACTURING/" sub) 24) updated = updated + 1)
		)
	)

	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	return(sprintf(nil
		"{\"ok\":true,\"presetId\":%s,\"layersUpdated\":%d,\"gndNetsColored\":%d,\"hasBackup\":true}"
		boomflow_cp_json_str(presetId)
		updated
		gndColored
	))
)
)

; ── Public Entry 3: Restore Last Backup ──────────────────────────────────────

procedure( boomflow_ColorPreset_RestoreBackup()
prog((design restored netTbl net prevColor)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	unless(boomflow_cp_state->backupLayers && boomflow_cp_state->backupDesign == or(design->name "")
		return("{\"ok\":false,\"error\":\"No backup snapshot available for the current design.\"}")
	)

	when(boomflow_cp_state->backupPaletteTouched
		when(listp(boomflow_cp_state->backupPalette) && boomflow_cp_state->backupPalette
			errset(axlColorSet('all boomflow_cp_state->backupPalette) nil)
		)
		when(listp(boomflow_cp_state->backupBg) && length(boomflow_cp_state->backupBg) >= 3
			errset(axlColorSet('background boomflow_cp_state->backupBg) nil)
		)
	)

	restored = 0
	foreach(entry boomflow_cp_state->backupLayers
		when(boomflow_cp_set_layer_color(car(entry) cadr(entry))
			restored = restored + 1
		)
	)
	foreach(dc boomflow_cp_state->backupDisplay
		when(cadr(dc) != nil
			errset(axlDBDisplayControl(car(dc) cadr(dc)) nil)
		)
	)
	when(boomflow_cp_state->backupGndTouched && boomflow_cp_state->backupGndColors
		netTbl = makeTable("bfCpRestoreNets" nil)
		when(design->nets
			foreach(net design->nets
				when(net && stringp(net->name)
					netTbl[net->name] = net
				)
			)
		)
		foreach(gEntry boomflow_cp_state->backupGndColors
			net = netTbl[car(gEntry)]
			prevColor = cadr(gEntry)
			when(net
				if(fixp(prevColor) && prevColor > 0 then
					errset(axlCustomColorObject(net prevColor) nil)
				else
					errset(axlClearObjectCustomColor(net) nil)
				)
			)
		)
	)

	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	return(sprintf(nil "{\"ok\":true,\"layersRestored\":%d}" restored))
)
)

; ── Public Entry 4: Capture Current Board Colors as Reusable Scheme ──────────

procedure( boomflow_ColorPreset_CaptureBoard()
prog((design designName entryItems subs path param swatchList etchOrdered tGlobal tShape cTop cBot cIn1 cIn2 cSilk cOut)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)

	designName = or(design->name axlCurrentDesign() "unnamed.brd")
	entryItems = nil
	foreach(grp boomflow_cp_managed_groups()
		subs = car(errset(axlSubclasses(grp) nil))
		foreach(sub subs
			path = strcat(grp "/" sub)
			param = car(errset(axlLayerGet(path) nil))
			when(param && fixp(param->color) && param->color > 0
				entryItems = cons(sprintf(nil "%s=%d" path param->color) entryItems)
			)
		)
	)
	entryItems = reverse(entryItems)

	etchOrdered = boomflow_cp_ordered_etch_layers()
	cTop = car(errset(axlLayerGet("ETCH/TOP")->color nil))
	cBot = car(errset(axlLayerGet("ETCH/BOTTOM")->color nil))
	cIn1 = if(length(etchOrdered) >= 3 then car(errset(axlLayerGet(strcat("ETCH/" nth(2 etchOrdered)))->color nil)) else cTop)
	cIn2 = if(length(etchOrdered) >= 4 then car(errset(axlLayerGet(strcat("ETCH/" nth(3 etchOrdered)))->color nil)) else cBot)
	cSilk = car(errset(axlLayerGet("REF DES/SILKSCREEN_TOP")->color nil))
	cOut = or(
		when(car(errset(axlIsLayer("BOARD GEOMETRY/DESIGN_OUTLINE") nil))
			car(errset(axlLayerGet("BOARD GEOMETRY/DESIGN_OUTLINE")->color nil))
		)
		when(car(errset(axlIsLayer("BOARD GEOMETRY/OUTLINE") nil))
			car(errset(axlLayerGet("BOARD GEOMETRY/OUTLINE")->color nil))
		)
	)
	swatchList = list(
		boomflow_cp_json_str(boomflow_cp_rgb_hex(cTop))
		boomflow_cp_json_str(boomflow_cp_rgb_hex(cBot))
		boomflow_cp_json_str(boomflow_cp_rgb_hex(cIn1))
		boomflow_cp_json_str(boomflow_cp_rgb_hex(cIn2))
		boomflow_cp_json_str(boomflow_cp_rgb_hex(cSilk))
		boomflow_cp_json_str(boomflow_cp_rgb_hex(cOut))
	)

	tGlobal = boomflow_cp_int(car(errset(axlDBDisplayControl('transparencyGlobal) nil)) 179 0 255)
	tShape = boomflow_cp_int(car(errset(axlDBDisplayControl('transparencyShape) nil)) 77 0 255)

	return(sprintf(nil
		"{\"ok\":true,\"designName\":%s,\"layerCount\":%d,\"entries\":%s,\"swatches\":[%s],\"transparencyGlobal\":%d,\"transparencyShape\":%d}"
		boomflow_cp_json_str(designName)
		length(entryItems)
		boomflow_cp_json_str(buildString(entryItems "|"))
		buildString(swatchList ",")
		tGlobal
		tShape
	))
)
)

; ── Public Entry 5: Apply Custom Captured Color Scheme ───────────────────────

procedure( boomflow_ColorPreset_ApplyCustom(entriesStr globalAlpha shapeAlpha)
prog((design tokens parts layerPath cIdx updated tGlobal tShape)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	unless(stringp(entriesStr) && entriesStr != ""
		return("{\"ok\":false,\"error\":\"Custom color scheme has no layer entries.\"}")
	)

	boomflow_cp_save_backup()

	tGlobal = boomflow_cp_int(globalAlpha 179 0 255)
	tShape = boomflow_cp_int(shapeAlpha 77 0 255)
	errset(axlDBDisplayControl('transparencyGlobal tGlobal) nil)
	errset(axlDBDisplayControl('transparencyShape tShape) nil)

	updated = 0
	tokens = parseString(entriesStr "|")
	foreach(tok tokens
		parts = parseString(tok "=")
		when(length(parts) == 2
			layerPath = car(parts)
			cIdx = boomflow_cp_int(cadr(parts) 0 0 192)
			when(cIdx > 0 && boomflow_cp_set_layer_color(layerPath cIdx)
				updated = updated + 1
			)
		)
	)

	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	return(sprintf(nil
		"{\"ok\":true,\"layersUpdated\":%d,\"hasBackup\":true}"
		updated
	))
)
)
