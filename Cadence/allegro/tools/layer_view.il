; ============================================================================
; BoomFlow Allegro Quick Layer & Visibility Engine
; File: Cadence/allegro/tools/layer_view.il
;
; Strictly pure ASCII strings for full Cadence SPB 16.6 - 25.1 compatibility.
; Features:
;   - Live stackup reader (real RGB swatches, SIGNAL/PLANE, negative plane flag)
;   - Live artwork film reader & 1-click film apply / overlay / slide stepping
;   - Single-roundtrip hotkey action executor (works even before UI opens)
;   - Native axlVisibleGet / axlVisibleSet multi-step Undo / Redo history stack
;   - Solo layer focus with optional adjacent Reference Plane & optional Active Layer sync
;   - Shadow Mode dimming (Dim non-active + custom colors)
; ============================================================================

unless(boundp('boomflow_lv_state)
	defvar(boomflow_lv_state ncons(nil))
)

; -- JSON & Primitive Helpers ------------------------------------------------

procedure( boomflow_lv_json_escape(str)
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

procedure( boomflow_lv_json_str(str)
	sprintf(nil "\"%s\"" boomflow_lv_json_escape(str))
)

procedure( boomflow_lv_json_bool(val)
	if(val then "true" else "false")
)

procedure( boomflow_lv_to_bool(val)
	cond(
		(val == t t)
		(val == nil nil)
		(numberp(val) val != 0)
		(stringp(val) member(lowerCase(val) '("t" "true" "1" "yes" "on")) != nil)
		(t nil)
	)
)

procedure( boomflow_lv_to_int(val fallback)
let((parsed)
	cond(
		(fixp(val) val)
		(numberp(val) round(val))
		(stringp(val)
			parsed = errset(atoi(val) nil)
			if(parsed && numberp(car(parsed)) then round(car(parsed)) else fallback)
		)
		(t fallback)
	)
)
)

procedure( boomflow_lv_clamp_int(n minV maxV)
	when(n < minV n = minV)
	when(n > maxV n = maxV)
	n
)

procedure( boomflow_lv_rgb_hex(colorIdx)
let((rgb r g b)
	rgb = if(fixp(colorIdx) && colorIdx > 0 then car(errset(axlColorGet(colorIdx) nil)) else nil)
	if(listp(rgb) && length(rgb) >= 3 && numberp(car(rgb)) then
		r = boomflow_lv_clamp_int(boomflow_lv_to_int(car(rgb) 128) 0 255)
		g = boomflow_lv_clamp_int(boomflow_lv_to_int(cadr(rgb) 128) 0 255)
		b = boomflow_lv_clamp_int(boomflow_lv_to_int(caddr(rgb) 128) 0 255)
		upperCase(sprintf(nil "#%02x%02x%02x" r g b))
	else
		"#888888"
	)
)
)

procedure( boomflow_lv_json_err(msg)
	strcat("{\"ok\":false,\"error\":" boomflow_lv_json_str(msg) "}")
)

procedure( boomflow_lv_layer_visible(layerPath)
let((p)
	if(stringp(layerPath) && car(errset(axlIsLayer(layerPath) nil)) then
		p = car(errset(axlLayerGet(layerPath) nil))
		if(p && p->visible then t else nil)
	else
		nil
	)
)
)

procedure( boomflow_lv_layer_color_hex(layerPath fallback)
let((p)
	p = if(stringp(layerPath) then car(errset(axlLayerGet(layerPath) nil)) else nil)
	if(p && fixp(p->color) && p->color > 0 then
		boomflow_lv_rgb_hex(p->color)
	else
		if(stringp(fallback) then fallback else "#888888")
	)
)
)

procedure( boomflow_lv_set_layer_safe(layerPath vis)
	when(stringp(layerPath) && car(errset(axlIsLayer(layerPath) nil))
		errset(axlVisibleLayer(layerPath if(vis then t else nil)) nil)
	)
)

procedure( boomflow_lv_any_visible(layerList)
prog((found)
	found = nil
	foreach(lp layerList
		when(boomflow_lv_layer_visible(lp)
			found = t
			return(t)
		)
	)
	return(found)
)
)

procedure( boomflow_lv_first_color_hex(layerList fallback)
prog((p)
	foreach(lp layerList
		p = car(errset(axlLayerGet(lp) nil))
		when(p && fixp(p->color) && p->color > 0
			return(boomflow_lv_rgb_hex(p->color))
		)
	)
	return(if(stringp(fallback) then fallback else "#888888"))
)
)

; -- Board & Stackup Introspection -------------------------------------------

procedure( boomflow_lv_design_key()
let((cur dsn path name)
	cur = car(errset(axlCurrentDesign() nil))
	path = car(errset(axlGetDrawingName() nil))
	dsn = car(errset(axlDBGetDesign() nil))
	name = cond(
		(stringp(path) && path != "" path)
		(stringp(cur) && cur != "" cur)
		(dsn && stringp(dsn->name) dsn->name)
		(t "")
	)
	name
)
)

procedure( boomflow_lv_reset_if_board_changed()
let((curKey)
	curKey = boomflow_lv_design_key()
	when(boomflow_lv_state->designKey != curKey
		boomflow_lv_state->designKey = curKey
		boomflow_lv_state->undoStack = nil
		boomflow_lv_state->redoStack = nil
		boomflow_lv_state->currentLayerIdx = 0
		boomflow_lv_state->currentFilmName = ""
		boomflow_lv_state->lastActionLabel = ""
	)
)
)

procedure( boomflow_lv_push_undo()
let((snap stack)
	boomflow_lv_reset_if_board_changed()
	snap = car(errset(axlVisibleGet() nil))
	when(snap
		stack = cons(snap boomflow_lv_state->undoStack)
		when(length(stack) > 15
			stack = reverse(cdr(reverse(stack)))
		)
		boomflow_lv_state->undoStack = stack
		boomflow_lv_state->redoStack = nil
	)
)
)

procedure( boomflow_lv_get_etch_members()
let((grp members)
	grp = car(errset(axlGetParam("paramLayerGroup:ETCH") nil))
	members = if(grp && listp(grp->groupMembers) then grp->groupMembers else nil)
	members
)
)

procedure( boomflow_lv_layer_is_plane(subName)
let((p xs typ xsTyp up)
	p = car(errset(axlGetParam(strcat("paramLayerGroup:ETCH/paramLayer:" subName)) nil))
	xs = car(errset(axlXSectionGet(nil subName) nil))
	typ = if(p && stringp(p->type) then upperCase(p->type) else "")
	xsTyp = if(xs && stringp(xs->layerType) then upperCase(xs->layerType) else "")
	up = upperCase(subName)
	cond(
		(typ == "PLANE" || xsTyp == "PLANE" t)
		(xs && xs->negative t)
		(rexMatchp("^GND" up) || rexMatchp("^PWR" up) || rexMatchp("^POWER" up) || rexMatchp("^VCC" up) || rexMatchp("^VDD" up) || rexMatchp("^PGND" up) || rexMatchp("^AGND" up) || rexMatchp("^DGND" up) || rexMatchp("PLANE" up) || rexMatchp("_GND" up) || rexMatchp("_PWR" up) || rexMatchp("_POWER" up) t)
		(t nil)
	)
)
)

procedure( boomflow_lv_layer_is_negative(subName)
let((xs)
	xs = car(errset(axlXSectionGet(nil subName) nil))
	if(xs && xs->negative then t else nil)
)
)

procedure( boomflow_lv_outline_layers()
let((res)
	res = nil
	foreach(cand '("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE" "BOARD GEOMETRY/CUTOUT")
		when(car(errset(axlIsLayer(cand) nil))
			res = append1(res cand)
		)
	)
	res
)
)

procedure( boomflow_lv_process_layers(kind side)
let((s)
	s = upperCase(side)
	cond(
		(kind == "silk"
			list(
				strcat("PACKAGE GEOMETRY/SILKSCREEN_" s)
				strcat("BOARD GEOMETRY/SILKSCREEN_" s)
				strcat("REF DES/SILKSCREEN_" s)
			)
		)
		(kind == "soldermask"
			list(
				strcat("PIN/SOLDERMASK_" s)
				strcat("PACKAGE GEOMETRY/SOLDERMASK_" s)
				strcat("BOARD GEOMETRY/SOLDERMASK_" s)
				strcat("VIA CLASS/SOLDERMASK_" s)
			)
		)
		(kind == "pastemask"
			list(
				strcat("PIN/PASTEMASK_" s)
				strcat("PACKAGE GEOMETRY/PASTEMASK_" s)
				strcat("BOARD GEOMETRY/PASTEMASK_" s)
			)
		)
		(kind == "assembly"
			list(
				strcat("PACKAGE GEOMETRY/ASSEMBLY_" s)
				strcat("REF DES/ASSEMBLY_" s)
				strcat("BOARD GEOMETRY/ASSEMBLY_" s)
			)
		)
		(kind == "placeBound"
			list(strcat("PACKAGE GEOMETRY/PLACE_BOUND_" s))
		)
		(t nil)
	)
)
)

procedure( boomflow_lv_keepout_layers(members)
let((res)
	res = list(
		"ROUTE KEEPOUT/ALL"
		"VIA KEEPOUT/ALL"
		"PACKAGE KEEPOUT/ALL"
		"PACKAGE KEEPOUT/TOP"
		"PACKAGE KEEPOUT/BOTTOM"
	)
	if(listp(members) && length(members) > 0 then
		foreach(m members
			res = append1(res strcat("ROUTE KEEPOUT/" m))
			res = append1(res strcat("VIA KEEPOUT/" m))
		)
	else
		res = append(res list(
			"ROUTE KEEPOUT/TOP"
			"ROUTE KEEPOUT/BOTTOM"
			"VIA KEEPOUT/TOP"
			"VIA KEEPOUT/BOTTOM"
		))
	)
	res
)
)

procedure( boomflow_lv_conductive_visible(subName)
	and(stringp(subName)
		boomflow_lv_any_visible(list(
			strcat("ETCH/" subName)
			strcat("PIN/" subName)
			strcat("VIA CLASS/" subName)
		))
	)
)

procedure( boomflow_lv_visible_conductive_layers(members)
let((res)
	res = nil
	foreach(m members
		when(boomflow_lv_conductive_visible(m)
			res = append1(res m)
		)
	)
	res
)
)

procedure( boomflow_lv_side_has_process_visible(side)
prog((found)
	found = nil
	foreach(kind '("silk" "soldermask" "pastemask" "assembly" "placeBound")
		when(boomflow_lv_any_visible(boomflow_lv_process_layers(kind side))
			found = t
			return(t)
		)
	)
	return(found)
)
)

procedure( boomflow_lv_active_side_scope(members)
prog((cnt topName botName topVis botVis anyInnerVis i topProc botProc)
	cnt = length(members)
	when(cnt == 0
		return("BOTH")
	)
	topName = nth(0 members)
	botName = if(cnt > 1 then nth(cnt - 1 members) else nil)
	topVis = boomflow_lv_conductive_visible(topName)
	botVis = if(botName then boomflow_lv_conductive_visible(botName) else nil)

	when(topVis && !botVis
		return("TOP")
	)
	when(botVis && !topVis
		return("BOTTOM")
	)
	when(topVis && botVis
		return("BOTH")
	)

	; Neither outer conductive layer is visible: keep inner-layer overlays dual-sided.
	anyInnerVis = nil
	i = 0
	foreach(m members
		when(i > 0 && i < cnt - 1 && boomflow_lv_conductive_visible(m)
			anyInnerVis = t
		)
		i = i + 1
	)
	when(anyInnerVis
		return("BOTH")
	)

	; No conductive layer visible (e.g. viewing a single-sided Artwork film):
	; infer side from currently visible TOP/BOTTOM process layers.
	topProc = boomflow_lv_side_has_process_visible("TOP")
	botProc = boomflow_lv_side_has_process_visible("BOTTOM")
	when(topProc && !botProc
		return("TOP")
	)
	when(botProc && !topProc
		return("BOTTOM")
	)
	return("BOTH")
)
)

procedure( boomflow_lv_process_layers_for_scope(kind scope)
	cond(
		(scope == "TOP" boomflow_lv_process_layers(kind "TOP"))
		(scope == "BOTTOM" boomflow_lv_process_layers(kind "BOTTOM"))
		(t append(boomflow_lv_process_layers(kind "TOP") boomflow_lv_process_layers(kind "BOTTOM")))
	)
)

procedure( boomflow_lv_toggle_process_overlay(kind members baseLabel)
let((allPaths scope targetPaths label)
	allPaths = append(boomflow_lv_process_layers(kind "TOP") boomflow_lv_process_layers(kind "BOTTOM"))
	if(boomflow_lv_any_visible(allPaths) then
		boomflow_LV_ToggleLayers(buildString(allPaths "|") "off" strcat(baseLabel " OFF"))
	else
		scope = boomflow_lv_active_side_scope(members)
		targetPaths = boomflow_lv_process_layers_for_scope(kind scope)
		label = cond(
			(scope == "TOP" strcat(baseLabel " TOP"))
			(scope == "BOTTOM" strcat(baseLabel " BOTTOM"))
			(t baseLabel)
		)
		boomflow_LV_ToggleLayers(buildString(targetPaths "|") "on" label)
	)
)
)

procedure( boomflow_lv_toggle_keepout_overlay(members)
let((allPaths visMembers scope targetPaths label)
	allPaths = boomflow_lv_keepout_layers(members)
	if(boomflow_lv_any_visible(allPaths) then
		boomflow_LV_ToggleLayers(buildString(allPaths "|") "off" "Keepout OFF")
	else
		visMembers = boomflow_lv_visible_conductive_layers(members)
		scope = boomflow_lv_active_side_scope(members)
		targetPaths = list(
			"ROUTE KEEPOUT/ALL"
			"VIA KEEPOUT/ALL"
			"PACKAGE KEEPOUT/ALL"
		)
		if(visMembers then
			foreach(m visMembers
				targetPaths = append1(targetPaths strcat("ROUTE KEEPOUT/" m))
				targetPaths = append1(targetPaths strcat("VIA KEEPOUT/" m))
			)
			cond(
				(scope == "TOP"
					targetPaths = append1(targetPaths "PACKAGE KEEPOUT/TOP")
				)
				(scope == "BOTTOM"
					targetPaths = append1(targetPaths "PACKAGE KEEPOUT/BOTTOM")
				)
				(t
					when(length(members) > 0 && boomflow_lv_conductive_visible(nth(0 members))
						targetPaths = append1(targetPaths "PACKAGE KEEPOUT/TOP")
					)
					when(length(members) > 1 && boomflow_lv_conductive_visible(nth(length(members) - 1 members))
						targetPaths = append1(targetPaths "PACKAGE KEEPOUT/BOTTOM")
					)
				)
			)
		else
			cond(
				(scope == "TOP"
					targetPaths = append(targetPaths list("ROUTE KEEPOUT/TOP" "VIA KEEPOUT/TOP" "PACKAGE KEEPOUT/TOP"))
				)
				(scope == "BOTTOM"
					targetPaths = append(targetPaths list("ROUTE KEEPOUT/BOTTOM" "VIA KEEPOUT/BOTTOM" "PACKAGE KEEPOUT/BOTTOM"))
				)
				(t
					targetPaths = allPaths
				)
			)
		)
		label = cond(
			(scope == "TOP" "Keepout TOP")
			(scope == "BOTTOM" "Keepout BOTTOM")
			(t "Keepout")
		)
		boomflow_LV_ToggleLayers(buildString(targetPaths "|") "on" label)
	)
)
)

procedure( boomflow_lv_toggle_drc_overlay(members)
let((allPaths visMembers targetPaths)
	allPaths = list("DRC ERROR CLASS/ALL")
	foreach(m members
		allPaths = cons(strcat("DRC ERROR CLASS/" m) allPaths)
	)
	if(boomflow_lv_any_visible(allPaths) then
		boomflow_LV_ToggleLayers(buildString(allPaths "|") "off" "DRC OFF")
	else
		visMembers = boomflow_lv_visible_conductive_layers(members)
		if(visMembers then
			targetPaths = list("DRC ERROR CLASS/ALL")
			foreach(m visMembers
				targetPaths = append1(targetPaths strcat("DRC ERROR CLASS/" m))
			)
			boomflow_LV_ToggleLayers(buildString(targetPaths "|") "on" "DRC")
		else
			boomflow_LV_ToggleLayers(buildString(allPaths "|") "on" "DRC")
		)
	)
)
)

procedure( boomflow_lv_managed_subclass_groups()
	list(
		"BOARD GEOMETRY"
		"PACKAGE GEOMETRY"
		"ROUTE KEEPIN"
		"ROUTE KEEPOUT"
		"VIA KEEPOUT"
		"PACKAGE KEEPIN"
		"PACKAGE KEEPOUT"
		"ANTI ETCH"
		"CONSTRAINT REGION"
		"MANUFACTURING"
		"DRAWING FORMAT"
		"BOUNDARY"
	)
)

procedure( boomflow_lv_find_adjacent_plane_idx(members targetIdx)
prog((cnt nextIdx prevIdx)
	cnt = length(members)
	nextIdx = targetIdx + 1
	prevIdx = targetIdx - 1
	when(nextIdx < cnt && boomflow_lv_layer_is_plane(nth(nextIdx members))
		return(nextIdx)
	)
	when(prevIdx >= 0 && boomflow_lv_layer_is_plane(nth(prevIdx members))
		return(prevIdx)
	)
	return(-1)
)
)

procedure( boomflow_lv_signal_indices(members)
let((res idx)
	res = nil
	idx = 0
	foreach(m members
		unless(boomflow_lv_layer_is_plane(m)
			res = append1(res idx)
		)
		idx = idx + 1
	)
	res
)
)

procedure( boomflow_lv_show_conductive_layer(subName includeDrc includeAnti)
	boomflow_lv_set_layer_safe(strcat("ETCH/" subName) t)
	boomflow_lv_set_layer_safe(strcat("PIN/" subName) t)
	boomflow_lv_set_layer_safe(strcat("VIA CLASS/" subName) t)
	when(includeDrc
		boomflow_lv_set_layer_safe(strcat("DRC ERROR CLASS/" subName) t)
	)
	when(includeAnti
		boomflow_lv_set_layer_safe(strcat("ANTI ETCH/" subName) t)
	)
)

procedure( boomflow_lv_solo_index(members idx includeRef syncActive)
prog((cnt targetName refIdx refName label)
	cnt = length(members)
	when(cnt == 0 || idx < 0 || idx >= cnt
		return(nil)
	)
	targetName = nth(idx members)
	boomflow_lv_push_undo()
	errset(axlVisibleDesign(nil) nil)

	; Keep board outline and route keepin visible for spatial context
	foreach(ol boomflow_lv_outline_layers()
		boomflow_lv_set_layer_safe(ol t)
	)
	boomflow_lv_set_layer_safe("ROUTE KEEPIN/ALL" t)
	boomflow_lv_set_layer_safe("DRC ERROR CLASS/ALL" t)

	; Show target layer (Etch, Pin, Via, DRC, and Anti-Etch if negative plane)
	boomflow_lv_show_conductive_layer(targetName t boomflow_lv_layer_is_negative(targetName))

	; For outer TOP/BOTTOM layers, keep package silkscreen outline lightly visible
	when(idx == 0
		boomflow_lv_set_layer_safe("PACKAGE GEOMETRY/SILKSCREEN_TOP" t)
	)
	when(idx == cnt - 1 && cnt > 1
		boomflow_lv_set_layer_safe("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" t)
	)

	label = sprintf(nil "L%d %s" idx + 1 targetName)

	; Optional adjacent reference plane pairing for high-speed signal layers
	when(includeRef && !boomflow_lv_layer_is_plane(targetName)
		refIdx = boomflow_lv_find_adjacent_plane_idx(members idx)
		when(refIdx >= 0
			refName = nth(refIdx members)
			boomflow_lv_show_conductive_layer(refName nil boomflow_lv_layer_is_negative(refName))
			label = strcat(label " + " refName)
		)
	)

	; Optional Active Working Layer sync (default OFF unless user enables)
	when(syncActive
		errset(axlSetActiveLayer(strcat("ETCH/" targetName)) nil)
	)

	boomflow_lv_state->currentLayerIdx = idx
	boomflow_lv_state->currentFilmName = ""
	boomflow_lv_state->lastActionLabel = label
	errset(axlVisibleUpdate(t) nil)
	return(t)
)
)

; -- Context JSON Serializer -------------------------------------------------

procedure( boomflow_LV_GetContext()
prog((dsn designName designPath unitsPair designUnits members idx
      activeLayer activeEtch activeParts shadowMode
      layerJsonParts filmJsonParts subJsonParts
      artParam filmNames fParam fMembers fNeg fMemberJson
      isPlane isNeg cHex drcHex eVis pVis vVis dVis
      silkTop silkBot smTop smBot pmTop pmBot asmTop asmBot pbTop pbBot
      silkHex smHex pmHex asmHex pbHex
      allSilkOn allMaskOn allPlaceOn allKoOn allDrcOn outlineOn
      drcLayers allLayersSeen)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_lv_json_err("NO_DESIGN_OPEN"))
	)

	boomflow_lv_reset_if_board_changed()

	designName = or(car(errset(axlCurrentDesign() nil)) "")
	when(!stringp(designName) || designName == ""
		designName = if(stringp(dsn->name) then dsn->name else "")
	)
	designPath = or(car(errset(axlGetDrawingName() nil)) designName)
	unitsPair = car(errset(axlDBGetDesignUnits() nil))
	designUnits = if(listp(unitsPair) && stringp(car(unitsPair)) then lowerCase(car(unitsPair)) else "mils")

	activeLayer = or(car(errset(axlGetActiveLayer() nil)) "")
	activeEtch = ""
	when(stringp(activeLayer) && activeLayer != ""
		activeParts = parseString(activeLayer "/")
		when(length(activeParts) >= 2 && upperCase(car(activeParts)) == "ETCH"
			activeEtch = cadr(activeParts)
		)
	)

	shadowMode = if(car(errset(axlColorShadowGet('mode) nil)) then t else nil)

	; 1. Conductive Stackup Layers
	members = boomflow_lv_get_etch_members()
	layerJsonParts = nil
	drcLayers = list("DRC ERROR CLASS/ALL")
	idx = 0
	foreach(sub members
		isPlane = boomflow_lv_layer_is_plane(sub)
		isNeg = boomflow_lv_layer_is_negative(sub)
		cHex = boomflow_lv_layer_color_hex(strcat("ETCH/" sub) "#888888")
		drcHex = boomflow_lv_layer_color_hex(strcat("DRC ERROR CLASS/" sub) "#EF4444")
		eVis = boomflow_lv_layer_visible(strcat("ETCH/" sub))
		pVis = boomflow_lv_layer_visible(strcat("PIN/" sub))
		vVis = boomflow_lv_layer_visible(strcat("VIA CLASS/" sub))
		dVis = boomflow_lv_layer_visible(strcat("DRC ERROR CLASS/" sub))
		drcLayers = cons(strcat("DRC ERROR CLASS/" sub) drcLayers)

		layerJsonParts = append1(layerJsonParts strcat(
			"{"
			"\"index\":" sprintf(nil "%d" idx) ","
			"\"name\":" boomflow_lv_json_str(sub) ","
			"\"isPlane\":" boomflow_lv_json_bool(isPlane) ","
			"\"isNegative\":" boomflow_lv_json_bool(isNeg) ","
			"\"colorHex\":" boomflow_lv_json_str(cHex) ","
			"\"drcColorHex\":" boomflow_lv_json_str(drcHex) ","
			"\"etch\":" boomflow_lv_json_bool(eVis) ","
			"\"pin\":" boomflow_lv_json_bool(pVis) ","
			"\"via\":" boomflow_lv_json_bool(vVis) ","
			"\"drc\":" boomflow_lv_json_bool(dVis)
			"}"
		))
		idx = idx + 1
	)

	; 2. Artwork Films
	filmJsonParts = nil
	artParam = car(errset(axlGetParam("artwork") nil))
	filmNames = if(artParam && listp(artParam->groupMembers) then artParam->groupMembers else nil)
	foreach(fname filmNames
		fParam = car(errset(axlGetParam(strcat("artwork:" fname)) nil))
		fMembers = if(fParam && listp(fParam->groupMembers) then fParam->groupMembers else nil)
		fNeg = if(fParam && fParam->negative then t else nil)
		fMemberJson = nil
		foreach(ml fMembers
			when(stringp(ml)
				fMemberJson = append1(fMemberJson boomflow_lv_json_str(ml))
			)
		)
		filmJsonParts = append1(filmJsonParts strcat(
			"{"
			"\"name\":" boomflow_lv_json_str(fname) ","
			"\"isNegative\":" boomflow_lv_json_bool(fNeg) ","
			"\"layerCount\":" sprintf(nil "%d" length(fMemberJson)) ","
			"\"layers\":[" buildString(fMemberJson ",") "]"
			"}"
		))
	)

	; 3. Compact Top/Bottom Process Matrix
	silkTop = boomflow_lv_any_visible(boomflow_lv_process_layers("silk" "TOP"))
	silkBot = boomflow_lv_any_visible(boomflow_lv_process_layers("silk" "BOTTOM"))
	silkHex = boomflow_lv_first_color_hex(boomflow_lv_process_layers("silk" "TOP") "#E5E7EB")

	smTop = boomflow_lv_any_visible(boomflow_lv_process_layers("soldermask" "TOP"))
	smBot = boomflow_lv_any_visible(boomflow_lv_process_layers("soldermask" "BOTTOM"))
	smHex = boomflow_lv_first_color_hex(boomflow_lv_process_layers("soldermask" "TOP") "#86EFAC")

	pmTop = boomflow_lv_any_visible(boomflow_lv_process_layers("pastemask" "TOP"))
	pmBot = boomflow_lv_any_visible(boomflow_lv_process_layers("pastemask" "BOTTOM"))
	pmHex = boomflow_lv_first_color_hex(boomflow_lv_process_layers("pastemask" "TOP") "#C4B5FD")

	asmTop = boomflow_lv_any_visible(boomflow_lv_process_layers("assembly" "TOP"))
	asmBot = boomflow_lv_any_visible(boomflow_lv_process_layers("assembly" "BOTTOM"))
	asmHex = boomflow_lv_first_color_hex(boomflow_lv_process_layers("assembly" "TOP") "#93C5FD")

	pbTop = boomflow_lv_any_visible(boomflow_lv_process_layers("placeBound" "TOP"))
	pbBot = boomflow_lv_any_visible(boomflow_lv_process_layers("placeBound" "BOTTOM"))
	pbHex = boomflow_lv_first_color_hex(boomflow_lv_process_layers("placeBound" "TOP") "#67E8F9")

	; 4. Sticky Overlay States
	allSilkOn = silkTop || silkBot
	allMaskOn = smTop || smBot
	allPlaceOn = pbTop || pbBot
	allKoOn = boomflow_lv_any_visible(boomflow_lv_keepout_layers(members))
	allDrcOn = boomflow_lv_any_visible(drcLayers)
	outlineOn = boomflow_lv_any_visible(boomflow_lv_outline_layers())

	; 5. Searchable Non-Etch Subclasses (capped cleanly)
	subJsonParts = nil
	foreach(grpName boomflow_lv_managed_subclass_groups()
		let((subs path vis hex)
			subs = car(errset(axlSubclasses(grpName) nil))
			when(listp(subs)
				foreach(subName subs
					when(stringp(subName)
						path = strcat(grpName "/" subName)
						vis = boomflow_lv_layer_visible(path)
						hex = boomflow_lv_layer_color_hex(path "#888888")
						subJsonParts = append1(subJsonParts strcat(
							"{"
							"\"path\":" boomflow_lv_json_str(path) ","
							"\"visible\":" boomflow_lv_json_bool(vis) ","
							"\"colorHex\":" boomflow_lv_json_str(hex)
							"}"
						))
					)
				)
			)
		)
	)

	return(strcat(
		"{"
		"\"ok\":true,"
		"\"designName\":" boomflow_lv_json_str(designName) ","
		"\"designPath\":" boomflow_lv_json_str(designPath) ","
		"\"designUnits\":" boomflow_lv_json_str(designUnits) ","
		"\"layerCount\":" sprintf(nil "%d" length(members)) ","
		"\"activeLayer\":" boomflow_lv_json_str(activeLayer) ","
		"\"activeEtch\":" boomflow_lv_json_str(activeEtch) ","
		"\"shadowMode\":" boomflow_lv_json_bool(shadowMode) ","
		"\"undoDepth\":" sprintf(nil "%d" length(boomflow_lv_state->undoStack)) ","
		"\"redoDepth\":" sprintf(nil "%d" length(boomflow_lv_state->redoStack)) ","
		"\"currentLayerIndex\":" sprintf(nil "%d" boomflow_lv_to_int(boomflow_lv_state->currentLayerIdx -1)) ","
		"\"currentFilmName\":" boomflow_lv_json_str(or(boomflow_lv_state->currentFilmName "")) ","
		"\"lastActionLabel\":" boomflow_lv_json_str(or(boomflow_lv_state->lastActionLabel "")) ","
		"\"layers\":[" buildString(layerJsonParts ",") "],"
		"\"films\":[" buildString(filmJsonParts ",") "],"
		"\"processMatrix\":{"
			"\"silk\":{\"top\":" boomflow_lv_json_bool(silkTop) ",\"bottom\":" boomflow_lv_json_bool(silkBot) ",\"colorHex\":" boomflow_lv_json_str(silkHex) "},"
			"\"soldermask\":{\"top\":" boomflow_lv_json_bool(smTop) ",\"bottom\":" boomflow_lv_json_bool(smBot) ",\"colorHex\":" boomflow_lv_json_str(smHex) "},"
			"\"pastemask\":{\"top\":" boomflow_lv_json_bool(pmTop) ",\"bottom\":" boomflow_lv_json_bool(pmBot) ",\"colorHex\":" boomflow_lv_json_str(pmHex) "},"
			"\"assembly\":{\"top\":" boomflow_lv_json_bool(asmTop) ",\"bottom\":" boomflow_lv_json_bool(asmBot) ",\"colorHex\":" boomflow_lv_json_str(asmHex) "},"
			"\"placeBound\":{\"top\":" boomflow_lv_json_bool(pbTop) ",\"bottom\":" boomflow_lv_json_bool(pbBot) ",\"colorHex\":" boomflow_lv_json_str(pbHex) "}"
		"},"
		"\"overlays\":{"
			"\"silk\":" boomflow_lv_json_bool(allSilkOn) ","
			"\"mask\":" boomflow_lv_json_bool(allMaskOn) ","
			"\"place\":" boomflow_lv_json_bool(allPlaceOn) ","
			"\"keepout\":" boomflow_lv_json_bool(allKoOn) ","
			"\"drc\":" boomflow_lv_json_bool(allDrcOn) ","
			"\"outline\":" boomflow_lv_json_bool(outlineOn)
		"},"
		"\"subclasses\":[" buildString(subJsonParts ",") "]"
		"}"
	))
)
)

; -- Layer Toggle Batch ------------------------------------------------------

procedure( boomflow_LV_ToggleLayers(layersPipe targetMode label)
prog((dsn paths mode desired)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn return(boomflow_lv_json_err("NO_DESIGN_OPEN")))

	paths = if(stringp(layersPipe) && layersPipe != "" then parseString(layersPipe "|") else nil)
	unless(paths return(boomflow_LV_GetContext()))

	mode = lowerCase(if(stringp(targetMode) then targetMode else "toggle"))
	desired = cond(
		(mode == "on" t)
		(mode == "off" nil)
		(t !boomflow_lv_any_visible(paths))
	)

	boomflow_lv_push_undo()
	foreach(lp paths
		boomflow_lv_set_layer_safe(lp desired)
	)
	boomflow_lv_state->currentFilmName = ""
	boomflow_lv_state->lastActionLabel = if(stringp(label) && label != "" then label else if(desired then "ON" else "OFF"))
	errset(axlVisibleUpdate(t) nil)
	return(boomflow_LV_GetContext())
)
)

; -- Apply or Overlay Artwork Film -------------------------------------------

procedure( boomflow_LV_ApplyFilm(filmName overlayFlag)
prog((dsn overlay fParam fMembers)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn return(boomflow_lv_json_err("NO_DESIGN_OPEN")))

	unless(stringp(filmName) && filmName != ""
		return(boomflow_lv_json_err("INVALID_FILM_NAME"))
	)
	overlay = boomflow_lv_to_bool(overlayFlag)
	fParam = car(errset(axlGetParam(strcat("artwork:" filmName)) nil))
	fMembers = if(fParam && listp(fParam->groupMembers) then fParam->groupMembers else nil)
	unless(fMembers
		return(boomflow_lv_json_err("FILM_NOT_FOUND"))
	)

	boomflow_lv_push_undo()
	unless(overlay
		errset(axlVisibleDesign(nil) nil)
		boomflow_lv_state->currentFilmName = filmName
		boomflow_lv_state->lastActionLabel = strcat("Film: " filmName)
	)
	when(overlay
		boomflow_lv_state->lastActionLabel = strcat("+" filmName)
	)
	foreach(ml fMembers
		when(stringp(ml)
			boomflow_lv_set_layer_safe(ml t)
		)
	)
	errset(axlVisibleUpdate(t) nil)
	return(boomflow_LV_GetContext())
)
)

; -- Unified Single-Roundtrip Action Executor (UI + Persistent Hotkeys) ------

procedure( boomflow_LV_ExecuteAction(action includeRefFlag syncActiveFlag signalOnlyFlag)
prog((dsn members cnt sigIndices act incRef syncAct sigOnly
      idx curIdx nextIdx pos targetIdx
      topName botName artParam filmNames fIdx curFilm nextFilm
      curSnap prevSnap nextSnap curMode)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn return(boomflow_lv_json_err("NO_DESIGN_OPEN")))

	boomflow_lv_reset_if_board_changed()
	members = boomflow_lv_get_etch_members()
	cnt = length(members)
	act = lowerCase(if(stringp(action) then action else ""))
	incRef = boomflow_lv_to_bool(includeRefFlag)
	syncAct = boomflow_lv_to_bool(syncActiveFlag)
	sigOnly = boomflow_lv_to_bool(signalOnlyFlag)

	; 1. History Undo / Redo (native axlVisibleGet/Set)
	when(act == "history:undo"
		when(boomflow_lv_state->undoStack
			curSnap = car(errset(axlVisibleGet() nil))
			prevSnap = car(boomflow_lv_state->undoStack)
			boomflow_lv_state->undoStack = cdr(boomflow_lv_state->undoStack)
			when(curSnap
				boomflow_lv_state->redoStack = cons(curSnap boomflow_lv_state->redoStack)
			)
			errset(axlVisibleSet(prevSnap) nil)
			boomflow_lv_state->lastActionLabel = "Undo"
			errset(axlVisibleUpdate(t) nil)
		)
		return(boomflow_LV_GetContext())
	)

	when(act == "history:redo"
		when(boomflow_lv_state->redoStack
			curSnap = car(errset(axlVisibleGet() nil))
			nextSnap = car(boomflow_lv_state->redoStack)
			boomflow_lv_state->redoStack = cdr(boomflow_lv_state->redoStack)
			when(curSnap
				boomflow_lv_state->undoStack = cons(curSnap boomflow_lv_state->undoStack)
			)
			errset(axlVisibleSet(nextSnap) nil)
			boomflow_lv_state->lastActionLabel = "Redo"
			errset(axlVisibleUpdate(t) nil)
		)
		return(boomflow_LV_GetContext())
	)

	; 2. Shadow Dimming
	when(act == "shadow:toggle" || act == "shadow:on" || act == "shadow:off"
		curMode = if(car(errset(axlColorShadowGet('mode) nil)) then t else nil)
		let((wantOn)
			wantOn = cond(
				(act == "shadow:on" t)
				(act == "shadow:off" nil)
				(t !curMode)
			)
			errset(axlColorShadowSet('mode wantOn) nil)
			when(wantOn
				errset(axlColorShadowSet('activeLayer nil) nil)
				errset(axlColorShadowSet('customColor t) nil)
				errset(axlColorShadowSet('percent 35) nil)
			)
			boomflow_lv_state->lastActionLabel = if(wantOn then "Shadow ON" else "Shadow OFF")
			errset(axlVisibleUpdate(t) nil)
		)
		return(boomflow_LV_GetContext())
	)

	; 3. Direct Layer Solo (layer:bot or layer:0..31)
	when(act == "layer:bot"
		when(cnt > 0
			boomflow_lv_solo_index(members cnt - 1 incRef syncAct)
		)
		return(boomflow_LV_GetContext())
	)

	when(rexMatchp("^layer:[0-9]+$" act)
		idx = boomflow_lv_to_int(substring(act 7 strlen(act) - 6) -1)
		when(idx >= 0 && cnt > 0
			if(sigOnly then
				sigIndices = boomflow_lv_signal_indices(members)
				if(idx < length(sigIndices) then
					targetIdx = nth(idx sigIndices)
					boomflow_lv_solo_index(members targetIdx incRef syncAct)
				)
			else
				when(idx < cnt
					boomflow_lv_solo_index(members idx incRef syncAct)
				)
			)
		)
		return(boomflow_LV_GetContext())
	)

	; 4. Step Previous / Next Layer
	when(act == "step:prev" || act == "step:next"
		when(cnt > 0
			curIdx = boomflow_lv_to_int(boomflow_lv_state->currentLayerIdx 0)
			if(sigOnly then
				sigIndices = boomflow_lv_signal_indices(members)
				when(length(sigIndices) > 0
					pos = 0
					let((i found)
						i = 0
						found = nil
						foreach(si sigIndices
							when(si == curIdx
								pos = i
								found = t
							)
							i = i + 1
						)
						if(found then
							pos = if(act == "step:next" then mod(pos + 1 length(sigIndices)) else mod(pos - 1 + length(sigIndices) length(sigIndices)))
						else
							pos = 0
						)
						boomflow_lv_solo_index(members nth(pos sigIndices) incRef syncAct)
					)
				)
			else
				nextIdx = if(act == "step:next" then mod(curIdx + 1 cnt) else mod(curIdx - 1 + cnt cnt))
				boomflow_lv_solo_index(members nextIdx incRef syncAct)
			)
		)
		return(boomflow_LV_GetContext())
	)

	; 5. Artwork Film Slide Stepping (film:prev / film:next)
	when(act == "film:prev" || act == "film:next"
		artParam = car(errset(axlGetParam("artwork") nil))
		filmNames = if(artParam && listp(artParam->groupMembers) then artParam->groupMembers else nil)
		when(length(filmNames) > 0
			curFilm = or(boomflow_lv_state->currentFilmName "")
			fIdx = -1
			let((i)
				i = 0
				foreach(fn filmNames
					when(fn == curFilm fIdx = i)
					i = i + 1
				)
			)
			if(fIdx < 0 then
				fIdx = if(act == "film:next" then 0 else length(filmNames) - 1)
			else
				fIdx = if(act == "film:next" then mod(fIdx + 1 length(filmNames)) else mod(fIdx - 1 + length(filmNames) length(filmNames)))
			)
			nextFilm = nth(fIdx filmNames)
			return(boomflow_LV_ApplyFilm(nextFilm nil))
		)
		return(boomflow_LV_GetContext())
	)

	; 6. Quick Presets
	topName = if(cnt > 0 then nth(0 members) else "TOP")
	botName = if(cnt > 0 then nth(cnt - 1 members) else "BOTTOM")

	when(act == "preset:top"
		boomflow_lv_solo_index(members 0 incRef syncAct)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:bot"
		when(cnt > 0 boomflow_lv_solo_index(members cnt - 1 incRef syncAct))
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:swap"
		when(cnt > 1
			curIdx = boomflow_lv_to_int(boomflow_lv_state->currentLayerIdx 0)
			if(curIdx == 0 then
				boomflow_lv_solo_index(members cnt - 1 incRef syncAct)
			else
				boomflow_lv_solo_index(members 0 incRef syncAct)
			)
		)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:both"
		boomflow_lv_push_undo()
		errset(axlVisibleDesign(nil) nil)
		foreach(ol boomflow_lv_outline_layers() boomflow_lv_set_layer_safe(ol t))
		boomflow_lv_set_layer_safe("ROUTE KEEPIN/ALL" t)
		boomflow_lv_set_layer_safe("DRC ERROR CLASS/ALL" t)
		boomflow_lv_show_conductive_layer(topName t nil)
		when(cnt > 1 boomflow_lv_show_conductive_layer(botName t nil))
		boomflow_lv_set_layer_safe("PACKAGE GEOMETRY/SILKSCREEN_TOP" t)
		boomflow_lv_set_layer_safe("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" t)
		boomflow_lv_state->currentFilmName = ""
		boomflow_lv_state->lastActionLabel = "Top + Bottom"
		errset(axlVisibleUpdate(t) nil)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:all_etch"
		boomflow_lv_push_undo()
		errset(axlVisibleDesign(nil) nil)
		foreach(ol boomflow_lv_outline_layers() boomflow_lv_set_layer_safe(ol t))
		boomflow_lv_set_layer_safe("ROUTE KEEPIN/ALL" t)
		boomflow_lv_set_layer_safe("DRC ERROR CLASS/ALL" t)
		foreach(m members
			boomflow_lv_show_conductive_layer(m t nil)
		)
		boomflow_lv_state->currentFilmName = ""
		boomflow_lv_state->lastActionLabel = "All Conductors"
		errset(axlVisibleUpdate(t) nil)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:global_on"
		boomflow_lv_push_undo()
		; Safe global show: enable all real PCB design layers explicitly instead of raw
		; axlVisibleDesign(t), which enables internal system/boundary/3D classes that can
		; crash Allegro 17.2 OpenGL redraw on dense multi-layer boards.
		foreach(ol boomflow_lv_outline_layers() boomflow_lv_set_layer_safe(ol t))
		boomflow_lv_set_layer_safe("BOARD GEOMETRY/DIMENSION" t)
		boomflow_lv_set_layer_safe("ROUTE KEEPIN/ALL" t)
		boomflow_lv_set_layer_safe("PACKAGE KEEPIN/ALL" t)
		boomflow_lv_set_layer_safe("DRC ERROR CLASS/ALL" t)
		foreach(m members
			boomflow_lv_show_conductive_layer(m t nil)
		)
		foreach(kind '("silk" "soldermask" "pastemask" "assembly" "placeBound")
			foreach(lp boomflow_lv_process_layers(kind "TOP") boomflow_lv_set_layer_safe(lp t))
			foreach(lp boomflow_lv_process_layers(kind "BOTTOM") boomflow_lv_set_layer_safe(lp t))
		)
		foreach(ko boomflow_lv_keepout_layers(members) boomflow_lv_set_layer_safe(ko t))
		boomflow_lv_state->currentFilmName = ""
		boomflow_lv_state->lastActionLabel = "Global ON"
		errset(axlVisibleUpdate(t) nil)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:global_off"
		boomflow_lv_push_undo()
		errset(axlVisibleDesign(nil) nil)
		foreach(ol boomflow_lv_outline_layers() boomflow_lv_set_layer_safe(ol t))
		boomflow_lv_state->currentFilmName = ""
		boomflow_lv_state->lastActionLabel = "Global OFF"
		errset(axlVisibleUpdate(t) nil)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:place_top" || act == "preset:place_bot"
		let((s pinSub)
			s = if(act == "preset:place_top" then "TOP" else "BOTTOM")
			pinSub = if(act == "preset:place_top" then topName else botName)
			boomflow_lv_push_undo()
			errset(axlVisibleDesign(nil) nil)
			foreach(ol boomflow_lv_outline_layers() boomflow_lv_set_layer_safe(ol t))
			boomflow_lv_set_layer_safe(strcat("PIN/" pinSub) t)
			boomflow_lv_set_layer_safe(strcat("VIA CLASS/" pinSub) t)
			foreach(lp boomflow_lv_process_layers("silk" s) boomflow_lv_set_layer_safe(lp t))
			foreach(lp boomflow_lv_process_layers("placeBound" s) boomflow_lv_set_layer_safe(lp t))
			boomflow_lv_set_layer_safe("PACKAGE KEEPIN/ALL" t)
			boomflow_lv_set_layer_safe("PACKAGE KEEPOUT/ALL" t)
			boomflow_lv_set_layer_safe(strcat("PACKAGE KEEPOUT/" s) t)
			boomflow_lv_state->currentFilmName = ""
			boomflow_lv_state->lastActionLabel = strcat("Place " s)
			errset(axlVisibleUpdate(t) nil)
		)
		return(boomflow_LV_GetContext())
	)
	when(act == "preset:silk_top" || act == "preset:silk_bot"
		let((s pinSub)
			s = if(act == "preset:silk_top" then "TOP" else "BOTTOM")
			pinSub = if(act == "preset:silk_top" then topName else botName)
			boomflow_lv_push_undo()
			errset(axlVisibleDesign(nil) nil)
			foreach(ol boomflow_lv_outline_layers() boomflow_lv_set_layer_safe(ol t))
			boomflow_lv_set_layer_safe(strcat("PIN/" pinSub) t)
			boomflow_lv_set_layer_safe(strcat("VIA CLASS/" pinSub) t)
			boomflow_lv_set_layer_safe(strcat("PIN/SOLDERMASK_" s) t)
			foreach(lp boomflow_lv_process_layers("silk" s) boomflow_lv_set_layer_safe(lp t))
			boomflow_lv_state->currentFilmName = ""
			boomflow_lv_state->lastActionLabel = strcat("Silk " s)
			errset(axlVisibleUpdate(t) nil)
		)
		return(boomflow_LV_GetContext())
	)

	; 7. Sticky Overlays (side-aware: follow currently displayed TOP/BOTTOM side)
	when(act == "overlay:silk"
		return(boomflow_lv_toggle_process_overlay("silk" members "Silkscreen"))
	)
	when(act == "overlay:mask"
		return(boomflow_lv_toggle_process_overlay("soldermask" members "Soldermask"))
	)
	when(act == "overlay:place"
		return(boomflow_lv_toggle_process_overlay("placeBound" members "PlaceBound"))
	)
	when(act == "overlay:keepout"
		return(boomflow_lv_toggle_keepout_overlay(members))
	)
	when(act == "overlay:drc"
		return(boomflow_lv_toggle_drc_overlay(members))
	)
	when(act == "overlay:outline"
		return(boomflow_LV_ToggleLayers(buildString(boomflow_lv_outline_layers() "|") "toggle" "Outline"))
	)
	when(act == "overlay:rats_on"
		errset(axlShell("rats all") nil)
		boomflow_lv_state->lastActionLabel = "Rats ON"
		return(boomflow_LV_GetContext())
	)
	when(act == "overlay:rats_off"
		errset(axlShell("unrats all") nil)
		boomflow_lv_state->lastActionLabel = "Rats OFF"
		return(boomflow_LV_GetContext())
	)

	return(boomflow_lv_json_err(strcat("UNKNOWN_ACTION:" act)))
)
)

; -- Cross-Board Snapshot Capture & Apply ------------------------------------

procedure( boomflow_LV_CaptureSnapshot()
prog((dsn members idx idxParts extraParts)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn return(boomflow_lv_json_err("NO_DESIGN_OPEN")))

	members = boomflow_lv_get_etch_members()
	idxParts = nil
	idx = 0
	foreach(m members
		when(boomflow_lv_layer_visible(strcat("ETCH/" m))
			idxParts = append1(idxParts sprintf(nil "%d" idx))
		)
		idx = idx + 1
	)

	extraParts = nil
	foreach(grpName append(boomflow_lv_managed_subclass_groups() '("REF DES"))
		let((subs path)
			subs = car(errset(axlSubclasses(grpName) nil))
			when(listp(subs)
				foreach(subName subs
					when(stringp(subName)
						path = strcat(grpName "/" subName)
						when(boomflow_lv_layer_visible(path)
							extraParts = append1(extraParts boomflow_lv_json_str(path))
						)
					)
				)
			)
		)
	)

	return(strcat(
		"{\"ok\":true,"
		"\"layerIndices\":[" buildString(idxParts ",") "],"
		"\"extraLayers\":[" buildString(extraParts ",") "]"
		"}"
	))
)
)

procedure( boomflow_LV_ApplySnapshot(layerIndicesCsv extraLayersPipe syncActiveFlag label)
prog((dsn members cnt idxTokens extraTokens syncAct firstApplied)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn return(boomflow_lv_json_err("NO_DESIGN_OPEN")))

	members = boomflow_lv_get_etch_members()
	cnt = length(members)
	syncAct = boomflow_lv_to_bool(syncActiveFlag)
	idxTokens = if(stringp(layerIndicesCsv) && layerIndicesCsv != "" then parseString(layerIndicesCsv ",") else nil)
	extraTokens = if(stringp(extraLayersPipe) && extraLayersPipe != "" then parseString(extraLayersPipe "|") else nil)

	boomflow_lv_push_undo()
	errset(axlVisibleDesign(nil) nil)

	firstApplied = nil
	foreach(tok idxTokens
		let((i subName)
			i = boomflow_lv_to_int(tok -1)
			when(i >= 0 && i < cnt
				subName = nth(i members)
				boomflow_lv_show_conductive_layer(subName t boomflow_lv_layer_is_negative(subName))
				unless(firstApplied firstApplied = subName)
			)
		)
	)
	foreach(lp extraTokens
		boomflow_lv_set_layer_safe(lp t)
	)
	when(syncAct && firstApplied
		errset(axlSetActiveLayer(strcat("ETCH/" firstApplied)) nil)
	)
	boomflow_lv_state->currentFilmName = ""
	boomflow_lv_state->lastActionLabel = if(stringp(label) && label != "" then label else "Snapshot")
	errset(axlVisibleUpdate(t) nil)
	return(boomflow_LV_GetContext())
)
)

; -- Lightweight Live Env Key Profile (Zero-Timer Hotkey Compatibility) ------
; Returns current conductive layer count plus live Allegro funckeys and alias
; keys so BoomFlow's WH_KEYBOARD_LL hook can distinguish single-key funckeys
; from multi-key command prefixes (e.g. g5/g10/ix) and avoid conflicting with
; user env Ctrl+1..9 (~1..~9) or routing shortcuts.

procedure( boomflow_lv_trim_cmd_preview(cmd)
let((s)
	s = if(stringp(cmd) then cmd else "")
	when(strlen(s) > 64
		s = substring(s 1 64)
	)
	s
)
)

procedure( boomflow_LV_GetEnvKeyProfile()
prog((members fkTable fkNames aliasNames fkParts aliasParts aliasItemParts val)
	members = boomflow_lv_get_etch_members()
	fkTable = makeTable("bf_lv_env_fk" nil)
	fkParts = nil
	fkNames = if(getd('axlGetFunckey) then car(errset(axlGetFunckey(nil) nil)) else nil)
	foreach(k fkNames
		when(stringp(k) && k != ""
			fkTable[k] = t
			val = car(errset(axlGetFunckey(k) nil))
			when(stringp(val)
				fkParts = append1(fkParts strcat(
					"{\"key\":" boomflow_lv_json_str(k)
					",\"cmd\":" boomflow_lv_json_str(boomflow_lv_trim_cmd_preview(val))
					"}"
				))
			)
		)
	)

	aliasParts = nil
	aliasItemParts = nil
	aliasNames = if(getd('axlGetAlias) then car(errset(axlGetAlias(nil) nil)) else nil)
	foreach(k aliasNames
		when(stringp(k) && k != "" && !fkTable[k]
			aliasParts = append1(aliasParts boomflow_lv_json_str(k))
			val = car(errset(axlGetAlias(k) nil))
			when(stringp(val) && val != ""
				aliasItemParts = append1(aliasItemParts strcat(
					"{\"key\":" boomflow_lv_json_str(k)
					",\"cmd\":" boomflow_lv_json_str(boomflow_lv_trim_cmd_preview(val))
					"}"
				))
			)
		)
	)

	return(strcat(
		"{\"ok\":true,"
		"\"layerCount\":" sprintf(nil "%d" length(members)) ","
		"\"funckeys\":[" buildString(fkParts ",") "],"
		"\"aliases\":[" buildString(aliasParts ",") "],"
		"\"aliasItems\":[" buildString(aliasItemParts ",") "]"
		"}"
	))
)
)
