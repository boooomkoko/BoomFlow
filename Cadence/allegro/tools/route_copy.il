; ============================================================================
; BoomFlow Cross-Board Route Copy Engine (Allegro SKILL Bridge Side)
; File: Cadence/allegro/tools/route_copy.il
; Compatibility: Cadence Allegro PCB Editor SPB 16.6 - 25.1 (Pure ASCII)
;
; Architecture:
;   - boomflow_RouteCopy_ExportContext(outFile includeRefTracks):
;       Streams board metadata, stackup, nets, diff pairs, via padstacks,
;       placed components + pin tables, current selection summary, and optional
;       reference tracks to an ASCII JSON file (zero IPC truncation).
;   - boomflow_RouteCopy_Extract(outFile mode filterCsv includeGndVias gndRadiusMm skipFillets):
;       Extracts lossless Route-IR (clines with native lines & arcs, vias,
;       optional nearby GND return-path vias, diff pairs, stackup, padstacks,
;       and related component pin anchors) in high-precision mm (%.6f).
;   - boomflow_RouteCopy_Commit(planIlFile):
;       Loads Rust-generated S-expression commit plan (.il) containing exact
;       target-UU geometry, executes inside axlDBTransactionStart + axlDBCloak,
;       creates vias then native axlPath* clines, records DBIDs for 1-click Undo.
;   - boomflow_RouteCopy_Undo():
;       Deletes all live DBIDs created by the last commit on this design.
;   - boomflow_RouteCopy_FocusBbox(minXmm minYmm maxXmm maxYmm):
;       Zooms Allegro viewport to target region in mm.
; ============================================================================

unless(boundp('boomflow_rc_state)
	defvar(boomflow_rc_state ncons(nil))
)

; -- JSON & Primitive Helpers (Pure ASCII) -----------------------------------

procedure( boomflow_rc_json_escape(str)
let((out ch len)
	if(!stringp(str) then
		""
	else
		if(!nindex(str "\\") && !nindex(str "\"") && !nindex(str "\n") && !nindex(str "\r") && !nindex(str "\t") then
			str
		else
			out = '()
			len = strlen(str)
			for(i 1 len
				ch = substring(str i 1)
				cond(
					(ch == "\\" out = cons("\\\\" out))
					(ch == "\"" out = cons("\\\"" out))
					(ch == "\n" out = cons("\\n" out))
					(ch == "\r" out = cons("\\r" out))
					(ch == "\t" out = cons("\\t" out))
					(t out = cons(ch out))
				)
			)
			buildString(reverse(out) "")
		)
	)
)
)

procedure( boomflow_rc_json_str(str)
	sprintf(nil "\"%s\"" boomflow_rc_json_escape(if(stringp(str) then str else "")))
)

procedure( boomflow_rc_json_bool(val)
	if(val then "true" else "false")
)

procedure( boomflow_rc_json_err(msg)
	strcat("{\"ok\":false,\"error\":" boomflow_rc_json_str(msg) "}")
)

procedure( boomflow_rc_w_str(port str)
	fprintf(port "\"%s\"" boomflow_rc_json_escape(if(stringp(str) then str else "")))
)

procedure( boomflow_rc_w_f6(port val)
let((v)
	v = if(numberp(val) then float(val) else 0.0)
	when(abs(v) < 0.0000005
		v = 0.0
	)
	fprintf(port "%.6f" v)
)
)

procedure( boomflow_rc_w_f4(port val)
let((v)
	v = if(numberp(val) then float(val) else 0.0)
	when(abs(v) < 0.00005
		v = 0.0
	)
	fprintf(port "%.4f" v)
)
)

procedure( boomflow_rc_bool(val)
	cond(
		(val == t t)
		(val == nil nil)
		(numberp(val) val != 0)
		(stringp(val) member(lowerCase(val) '("t" "true" "1" "yes" "on")) != nil)
		(t nil)
	)
)

procedure( boomflow_rc_num(val fallback)
let((parsed)
	cond(
		(numberp(val) float(val))
		(stringp(val)
			parsed = errset(atof(val) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		)
		(t float(fallback))
	)
)
)

procedure( boomflow_rc_trim(str)
let((s len i j)
	if(!stringp(str) then
		""
	else
		s = str
		len = strlen(s)
		i = 1
		while(i <= len && member(substring(s i 1) '(" " "\t" "\r" "\n"))
			i++
		)
		j = len
		while(j >= i && member(substring(s j 1) '(" " "\t" "\r" "\n"))
			j--
		)
		if(i > j then "" else substring(s i (j - i + 1)))
	)
)
)

procedure( boomflow_rc_suspend_app_mode()
let((prev res)
	prev = nil
	when(getd('axlUIAppMode)
		res = errset(axlUIAppMode('mode) nil)
		when(res && stringp(car(res)) && car(res) != ""
			prev = car(res)
			errset(axlUIAppMode('none) nil)
		)
	)
	prev
)
)

procedure( boomflow_rc_restore_app_mode(prev)
	when(prev && stringp(prev) && prev != "" && getd('axlUIAppMode)
		errset(axlUIAppMode('set prev) nil)
	)
	t
)

procedure( boomflow_rc_save_find_filter()
	list(
		car(errset(axlGetSelSet() nil))
		car(errset(axlGetFindFilter(nil) nil))
		car(errset(axlGetFindFilter(t) nil))
	)
)

procedure( boomflow_rc_restore_find_filter(saved)
	when(listp(saved) && length(saved) >= 3
		errset(axlClearSelSet() nil)
		errset(axlSetFindFilter(
			?enabled cons("noall" or(cadr(saved) '()))
			?onButtons cons("noall" or(caddr(saved) '()))
		) nil)
		when(car(saved)
			errset(axlSingleSelectObject(car(saved)) nil)
		)
	)
	t
)

procedure( boomflow_rc_point_p(xy)
	listp(xy) && numberp(car(xy)) && numberp(cadr(xy))
)

procedure( boomflow_rc_bbox_p(bbox)
	listp(bbox) && boomflow_rc_point_p(car(bbox)) && boomflow_rc_point_p(cadr(bbox))
)

procedure( boomflow_rc_design_key()
let((cur path dsn)
	cur = car(errset(axlCurrentDesign() nil))
	path = car(errset(axlGetDrawingName() nil))
	dsn = car(errset(axlDBGetDesign() nil))
	cond(
		(stringp(path) && path != "" path)
		(stringp(cur) && cur != "" cur)
		(dsn && stringp(dsn->name) dsn->name)
		(t "")
	)
)
)

procedure( boomflow_rc_mm_per_uu()
let((u uname)
	u = car(errset(axlDBGetDesignUnits() nil))
	uname = if(listp(u) && stringp(car(u)) then lowerCase(car(u)) else "mils")
	cond(
		(uname == "millimeters" 1.0)
		(uname == "mils" 0.0254)
		(uname == "inches" 25.4)
		(uname == "microns" 0.001)
		(uname == "centimeters" 10.0)
		(t 0.0254)
	)
)
)

procedure( boomflow_rc_is_etch_layer_p(layerPath)
let((up)
	if(!stringp(layerPath) then
		nil
	else
		up = upperCase(layerPath)
		strncmp(up "ETCH/" 5) == 0 || strncmp(up "CONDUCTOR/" 10) == 0
	)
)
)

procedure( boomflow_rc_is_etch_cline_p(obj)
let((firstSeg)
	if(!obj then
		nil
	else
		cond(
			(obj->objType == "cline" t)
			(obj->objType == "path" && listp(obj->segments) && obj->segments
				firstSeg = car(obj->segments)
				or(
					boomflow_rc_is_etch_layer_p(obj->layer)
					(firstSeg && boomflow_rc_is_etch_layer_p(firstSeg->layer))
					(obj->net != nil)
				)
			)
			(t nil)
		)
	)
)
)

procedure( boomflow_rc_strip_etch_prefix(layerPath)
let((up)
	if(!stringp(layerPath) then
		""
	else
		up = upperCase(layerPath)
		cond(
			(strncmp(up "ETCH/" 5) == 0 substring(layerPath 6))
			(strncmp(up "CONDUCTOR/" 10) == 0 substring(layerPath 11))
			(t layerPath)
		)
	)
)
)

procedure( boomflow_rc_rgb_hex(colorIdx)
let((rgb r g b)
	rgb = if(fixp(colorIdx) && colorIdx > 0 then car(errset(axlColorGet(colorIdx) nil)) else nil)
	if(listp(rgb) && length(rgb) >= 3 && numberp(car(rgb)) then
		r = max(0 min(255 round(float(car(rgb)))))
		g = max(0 min(255 round(float(cadr(rgb)))))
		b = max(0 min(255 round(float(caddr(rgb)))))
		upperCase(sprintf(nil "#%02x%02x%02x" r g b))
	else
		"#888888"
	)
)
)

procedure( boomflow_rc_layer_color_hex(layerPath)
let((p)
	p = if(stringp(layerPath) then car(errset(axlLayerGet(layerPath) nil)) else nil)
	if(p && fixp(p->color) && p->color > 0 then
		boomflow_rc_rgb_hex(p->color)
	else
		"#38BDF8"
	)
)
)

procedure( boomflow_rc_get_etch_members()
let((grp members)
	grp = car(errset(axlGetParam("paramLayerGroup:ETCH") nil))
	members = if(grp && listp(grp->groupMembers) then grp->groupMembers else nil)
	members
)
)

procedure( boomflow_rc_layer_is_plane(subName)
let((p xs typ xsTyp up)
	p = car(errset(axlGetParam(strcat("paramLayerGroup:ETCH/paramLayer:" subName)) nil))
	xs = car(errset(axlXSectionGet(nil subName) nil))
	typ = if(p && stringp(p->type) then upperCase(p->type) else "")
	xsTyp = if(xs && stringp(xs->layerType) then upperCase(xs->layerType) else "")
	up = upperCase(subName)
	cond(
		(typ == "PLANE" || xsTyp == "PLANE" t)
		(xs && xs->negative t)
		(rexMatchp("^GND" up) || rexMatchp("^PWR" up) || rexMatchp("^POWER" up) || rexMatchp("^VCC" up) || rexMatchp("^VDD" up) || rexMatchp("PLANE" up) || rexMatchp("_GND" up) || rexMatchp("_PWR" up) t)
		(t nil)
	)
)
)

procedure( boomflow_rc_layer_is_negative(subName)
let((xs)
	xs = car(errset(axlXSectionGet(nil subName) nil))
	if(xs && xs->negative then t else nil)
)
)

procedure( boomflow_rc_board_bbox_mm(dsn mmPerUu)
let((vis savedFF outlineObjs bb minX minY maxX maxY hasBb ext)
	hasBb = nil
	vis = car(errset(axlVisibleGet() nil))
	savedFF = boomflow_rc_save_find_filter()
	errset(progn(
		axlClearSelSet()
		axlVisibleDesign(nil)
		foreach(lyr '("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE")
			when(car(errset(axlIsLayer(lyr) nil))
				errset(axlVisibleLayer(lyr t) nil)
			)
		)
		axlSetFindFilter(?enabled '("NOALL" "SHAPES" "LINES") ?onButtons '("NOALL" "SHAPES" "LINES"))
		axlAddSelectAll()
		outlineObjs = axlGetSelSet()
		axlClearSelSet()
		t
	) nil)
	when(vis errset(axlVisibleSet(vis) nil))
	boomflow_rc_restore_find_filter(savedFF)
	foreach(o outlineObjs
		bb = o->bBox
		when(boomflow_rc_bbox_p(bb)
			if(!hasBb then
				minX = float(caar(bb))
				minY = float(cadar(bb))
				maxX = float(caadr(bb))
				maxY = float(cadadr(bb))
				hasBb = t
			else
				minX = min(minX float(caar(bb)))
				minY = min(minY float(cadar(bb)))
				maxX = max(maxX float(caadr(bb)))
				maxY = max(maxY float(cadadr(bb)))
			)
		)
	)
	unless(hasBb
		ext = car(errset(axlDBGetExtents(dsn nil) nil))
		if(boomflow_rc_bbox_p(ext) then
			minX = float(caar(ext))
			minY = float(cadar(ext))
			maxX = float(caadr(ext))
			maxY = float(cadadr(ext))
			hasBb = t
		else
			minX = 0.0
			minY = 0.0
			maxX = 100.0 / mmPerUu
			maxY = 100.0 / mmPerUu
		)
	)
	list(minX * mmPerUu minY * mmPerUu maxX * mmPerUu maxY * mmPerUu)
)
)

; -- Padstack Introspection --------------------------------------------------

procedure( boomflow_rc_pad_outer_uu(pad)
let((bb w h sz)
	cond(
		(pad && boomflow_rc_bbox_p(pad->bBox)
			bb = pad->bBox
			w = abs(float(caadr(bb)) - float(caar(bb)))
			h = abs(float(cadadr(bb)) - float(cadar(bb)))
			max(w h)
		)
		(pad && listp(pad->figureSize) && numberp(car(pad->figureSize))
			sz = pad->figureSize
			if(numberp(cadr(sz)) then max(float(car(sz)) float(cadr(sz))) else float(car(sz)))
		)
		(t 0.0)
	)
)
)

procedure( boomflow_rc_inspect_padstack(psName etchMembers mmPerUu startLayerHint endLayerHint)
let((ps drillUu padUu topLayer botLayer startL endL isThru pads p lyr)
	topLayer = if(etchMembers then car(etchMembers) else "TOP")
	botLayer = if(etchMembers then car(last(etchMembers)) else "BOTTOM")
	drillUu = 0.0
	padUu = 0.0
	startL = if(stringp(startLayerHint) && startLayerHint != "" then boomflow_rc_strip_etch_prefix(startLayerHint) else topLayer)
	endL = if(stringp(endLayerHint) && endLayerHint != "" then boomflow_rc_strip_etch_prefix(endLayerHint) else botLayer)
	ps = car(errset(axlLoadPadstack(psName) nil))
	when(ps
		when(numberp(ps->drillDiameter)
			drillUu = float(ps->drillDiameter)
		)
		when(listp(ps->startEnd) && stringp(car(ps->startEnd)) && stringp(cadr(ps->startEnd))
			unless(stringp(startLayerHint) && startLayerHint != ""
				startL = boomflow_rc_strip_etch_prefix(car(ps->startEnd))
			)
			unless(stringp(endLayerHint) && endLayerHint != ""
				endL = boomflow_rc_strip_etch_prefix(cadr(ps->startEnd))
			)
		)
		pads = ps->pads
		when(listp(pads)
			foreach(p pads
				when(p && p->type == 'REGULAR
					lyr = if(stringp(p->layer) then upperCase(p->layer) else "")
					when(strncmp(lyr "ETCH/" 5) == 0 || lyr == "BEGIN LAYER" || lyr == "END LAYER" || lyr == "DEFAULT INTERNAL"
						padUu = max(padUu boomflow_rc_pad_outer_uu(p))
					)
				)
			)
		)
	)
	when(padUu <= 0.0 && drillUu > 0.0
		padUu = drillUu * 1.6
	)
	isThru = (upperCase(startL) == upperCase(topLayer) && upperCase(endL) == upperCase(botLayer)) || (upperCase(startL) == upperCase(botLayer) && upperCase(endL) == upperCase(topLayer))
	list(nil
		'name psName
		'drillMm drillUu * mmPerUu
		'padMm padUu * mmPerUu
		'startLayer startL
		'endLayer endL
		'isThrough isThru
	)
)
)

procedure( boomflow_rc_collect_diff_pairs(dsn)
let((res seen dpList nets dpName n1 n2)
	res = nil
	seen = makeTable('rc_dp_seen nil)
	dpList = car(errset(dsn->diffpair nil))
	when(listp(dpList)
		foreach(dp dpList
			dpName = if(dp && stringp(dp->name) then dp->name else "")
			nets = car(errset(dp->nets nil))
			n1 = nil
			n2 = nil
			if(listp(nets) && length(nets) >= 2 then
				n1 = car(nets)->name
				n2 = cadr(nets)->name
			else
				when(car(errset(dp->primary nil))
					n1 = dp->primary->name
				)
				when(car(errset(dp->secondary nil))
					n2 = dp->secondary->name
				)
			)
			when(stringp(n1) && stringp(n2) && n1 != "" && n2 != ""
				unless(seen[dpName]
					seen[dpName] = t
					res = cons(list(dpName n1 n2) res)
				)
			)
		)
	)
	; Fallback: check net->diffpair property if dsn->diffpair was empty
	when(!res && listp(dsn->nets)
		let((byDp)
			byDp = makeTable('rc_dp_by_name nil)
			foreach(net dsn->nets
				when(net && stringp(net->name) && net->name != ""
					let((dpObj key)
						dpObj = car(errset(net->diffpair nil))
						when(dpObj
							key = cond(
								(stringp(dpObj) dpObj)
								(dpObj->name dpObj->name)
								(t nil)
							)
							when(stringp(key) && key != ""
								byDp[key] = cons(net->name byDp[key])
							)
						)
					)
				)
			)
			foreach(key byDp
				let((pairNets)
					pairNets = reverse(byDp[key])
					when(length(pairNets) >= 2
						res = cons(list(key car(pairNets) cadr(pairNets)) res)
					)
				)
			)
		)
	)
	reverse(res)
)
)

procedure( boomflow_rc_is_gnd_net(netName)
let((up)
	if(!stringp(netName) || netName == "" then
		nil
	else
		up = upperCase(netName)
		or(
			up == "GND"
			up == "VSS"
			up == "DGND"
			up == "AGND"
			up == "PGND"
			rexMatchp("^GND[^A-Z0-9]" up)
			rexMatchp("[^A-Z0-9]GND$" up)
			rexMatchp("[^A-Z0-9]GND[^A-Z0-9]" up)
			rexMatchp("^GND[0-9]" up)
			rexMatchp("^VSS" up)
			rexMatchp("_GND" up)
			rexMatchp("GND_" up)
		)
	)
)
)

procedure( boomflow_rc_find_commit_objects(tag)
let((vis savedFF allObjs matched)
	matched = nil
	when(stringp(tag) && tag != ""
		vis = car(errset(axlVisibleGet() nil))
		savedFF = boomflow_rc_save_find_filter()
		errset(progn(
			axlClearSelSet()
			axlVisibleDesign(nil)
			errset(axlVisibleLayer("ETCH" t) nil)
			errset(axlVisibleLayer("VIA CLASS" t) nil)
			axlSetFindFilter(?enabled '("NOALL" "CLINES" "VIAS") ?onButtons '("NOALL" "CLINES" "VIAS"))
			axlAddSelectAll()
			allObjs = axlGetSelSet()
			axlClearSelSet()
			foreach(o or(allObjs nil)
				when(o && car(errset(o->prop->BOOMFLOW_RC_COMMIT nil)) == tag
					matched = cons(o matched)
				)
			)
			t
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		boomflow_rc_restore_find_filter(savedFF)
	)
	matched
)
)

procedure( boomflow_rc_has_live_undo()
let((curKey)
	curKey = boomflow_rc_design_key()
	if(boomflow_rc_state->lastCommitDesignKey == curKey && stringp(boomflow_rc_state->lastCommitTag) && boomflow_rc_state->lastCommitTag != "" then
		t
	else
		nil
	)
)
)

; -- JSON Writers for Shared Sections ----------------------------------------

procedure( boomflow_rc_write_stackup_json(port etchMembers)
let((idx first)
	fprintf(port "[")
	idx = 0
	first = t
	foreach(sub etchMembers
		unless(first fprintf(port ","))
		first = nil
		fprintf(port "{\"index\":%d,\"name\":" idx)
		boomflow_rc_w_str(port sub)
		fprintf(port ",\"subclass\":")
		boomflow_rc_w_str(port strcat("ETCH/" sub))
		fprintf(port ",\"isPlane\":%s,\"isNegative\":%s,\"colorHex\":"
			boomflow_rc_json_bool(boomflow_rc_layer_is_plane(sub))
			boomflow_rc_json_bool(boomflow_rc_layer_is_negative(sub))
		)
		boomflow_rc_w_str(port boomflow_rc_layer_color_hex(strcat("ETCH/" sub)))
		fprintf(port "}")
		idx++
	)
	fprintf(port "]")
)
)

procedure( boomflow_rc_write_diffpairs_json(port diffPairs)
let((first)
	fprintf(port "[")
	first = t
	foreach(dp diffPairs
		unless(first fprintf(port ","))
		first = nil
		fprintf(port "{\"name\":")
		boomflow_rc_w_str(port car(dp))
		fprintf(port ",\"primary\":")
		boomflow_rc_w_str(port cadr(dp))
		fprintf(port ",\"secondary\":")
		boomflow_rc_w_str(port caddr(dp))
		fprintf(port "}")
	)
	fprintf(port "]")
)
)

procedure( boomflow_rc_write_padstacks_json(port padList)
let((first)
	fprintf(port "[")
	first = t
	foreach(info padList
		unless(first fprintf(port ","))
		first = nil
		fprintf(port "{\"name\":")
		boomflow_rc_w_str(port get(info 'name))
		fprintf(port ",\"drillMm\":")
		boomflow_rc_w_f4(port get(info 'drillMm))
		fprintf(port ",\"padMm\":")
		boomflow_rc_w_f4(port get(info 'padMm))
		fprintf(port ",\"startLayer\":")
		boomflow_rc_w_str(port get(info 'startLayer))
		fprintf(port ",\"endLayer\":")
		boomflow_rc_w_str(port get(info 'endLayer))
		fprintf(port ",\"isThrough\":%s,\"usedCount\":%d}"
			boomflow_rc_json_bool(get(info 'isThrough))
			if(fixp(get(info 'usedCount)) then get(info 'usedCount) else 0)
		)
	)
	fprintf(port "]")
)
)

procedure( boomflow_rc_write_component_json(port comp mmPerUu)
let((sym refdes pkg xy rot mir bb pins firstPin pxy pnet pbb psz pthru)
	sym = comp->symbol
	refdes = if(stringp(comp->name) then comp->name else "")
	pkg = if(sym && stringp(sym->name) then sym->name else "")
	xy = if(sym && boomflow_rc_point_p(sym->xy) then sym->xy else list(0.0 0.0))
	rot = if(sym && numberp(sym->rotation) then float(sym->rotation) else 0.0)
	mir = if(sym && sym->isMirrored then t else nil)
	bb = if(sym && boomflow_rc_bbox_p(sym->bBox) then sym->bBox else list(xy xy))
	pins = if(sym && listp(sym->pins) then sym->pins else nil)

	fprintf(port "{\"refdes\":")
	boomflow_rc_w_str(port refdes)
	fprintf(port ",\"package\":")
	boomflow_rc_w_str(port pkg)
	fprintf(port ",\"xyMm\":[")
	boomflow_rc_w_f6(port float(car(xy)) * mmPerUu)
	fprintf(port ",")
	boomflow_rc_w_f6(port float(cadr(xy)) * mmPerUu)
	fprintf(port "],\"rotation\":")
	boomflow_rc_w_f4(port rot)
	fprintf(port ",\"isMirrored\":%s,\"bboxMm\":[" boomflow_rc_json_bool(mir))
	boomflow_rc_w_f4(port float(caar(bb)) * mmPerUu)
	fprintf(port ",")
	boomflow_rc_w_f4(port float(cadar(bb)) * mmPerUu)
	fprintf(port ",")
	boomflow_rc_w_f4(port float(caadr(bb)) * mmPerUu)
	fprintf(port ",")
	boomflow_rc_w_f4(port float(cadadr(bb)) * mmPerUu)
	fprintf(port "],\"pins\":[")
	firstPin = t
	foreach(pin pins
		when(pin && boomflow_rc_point_p(pin->xy)
			pxy = pin->xy
			pnet = if(pin->net && stringp(pin->net->name) then pin->net->name else "")
			pbb = pin->bBox
			psz = if(boomflow_rc_bbox_p(pbb) then
				max(abs(float(caadr(pbb)) - float(caar(pbb))) abs(float(cadadr(pbb)) - float(cadar(pbb)))) * mmPerUu
			else
				0.3
			)
			pthru = if(pin->isThrough then t else nil)
			unless(firstPin fprintf(port ","))
			firstPin = nil
			fprintf(port "{\"number\":")
			boomflow_rc_w_str(port if(stringp(pin->number) then pin->number else ""))
			fprintf(port ",\"xyMm\":[")
			boomflow_rc_w_f6(port float(car(pxy)) * mmPerUu)
			fprintf(port ",")
			boomflow_rc_w_f6(port float(cadr(pxy)) * mmPerUu)
			fprintf(port "],\"net\":")
			boomflow_rc_w_str(port pnet)
			fprintf(port ",\"sizeMm\":")
			boomflow_rc_w_f4(port psz)
			fprintf(port ",\"isThrough\":%s}" boomflow_rc_json_bool(pthru))
		)
	)
	fprintf(port "]}")
)
)

; -- Entry 1: Export Board Context (Source or Target) ------------------------

procedure( boomflow_RouteCopy_ExportContext(outFile @optional includeRefTracks)
prog((dsn u uname acc mmPerUu uuPerMm ver dname dpath etchMembers boardBb
      viaCounts viaStartEnd padNames padInfos csetVias ps
      sel selClines selSegs selVias selNetTbl selNets
      layerIdxTbl port first compList refCount maxRefSegs incRef)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_rc_json_err("No active Allegro PCB design found."))
	)
	unless(stringp(outFile) && outFile != ""
		return(boomflow_rc_json_err("Missing output file path."))
	)
	incRef = boomflow_rc_bool(includeRefTracks)
	u = car(errset(axlDBGetDesignUnits() nil))
	uname = if(listp(u) && stringp(car(u)) then car(u) else "mils")
	acc = if(listp(u) && fixp(cadr(u)) then cadr(u) else 2)
	mmPerUu = boomflow_rc_mm_per_uu()
	uuPerMm = 1.0 / mmPerUu
	ver = sprintf(nil "%L" car(errset(axlVersion('version) nil)))
	dname = or(car(errset(axlCurrentDesign() nil)) dsn->name "")
	dpath = or(car(errset(axlGetDrawingName() nil)) "")
	etchMembers = boomflow_rc_get_etch_members()
	boardBb = boomflow_rc_board_bbox_mm(dsn mmPerUu)

	layerIdxTbl = makeTable('rc_layer_idx nil)
	let((idx)
		idx = 0
		foreach(sub etchMembers
			layerIdxTbl[upperCase(sub)] = idx
			idx++
		)
	)

	; Collect via padstack usage & design available via padstacks
	viaCounts = makeTable('rc_via_counts 0)
	viaStartEnd = makeTable('rc_via_se nil)
	padNames = nil
	foreach(net dsn->nets
		when(net && listp(net->branches)
			foreach(br net->branches
				when(br && listp(br->children)
					foreach(ch br->children
						when(ch && ch->objType == "via" && stringp(ch->name) && ch->name != ""
							when(viaCounts[ch->name] == 0
								padNames = cons(ch->name padNames)
							)
							viaCounts[ch->name] = viaCounts[ch->name] + 1
							when(!viaStartEnd[ch->name] && listp(ch->startEnd) && length(ch->startEnd) >= 2
								viaStartEnd[ch->name] = ch->startEnd
							)
						)
					)
				)
			)
		)
	)
	; Also include vias configured in Default physical constraint set
	let((pCset)
		pCset = car(errset(axlCnsDesignViaList() nil))
		when(listp(pCset)
			foreach(vn pCset
				when(stringp(vn) && vn != "" && !member(vn padNames)
					padNames = cons(vn padNames)
				)
			)
		)
	)
	; Fallback: include padstacks from dsn->padstacks whose name contains VIA
	when(listp(dsn->padstacks)
		foreach(psObj dsn->padstacks
			when(psObj && stringp(psObj->name) && psObj->name != ""
				when(!member(psObj->name padNames) && rexMatchp("VIA" upperCase(psObj->name))
					padNames = cons(psObj->name padNames)
				)
			)
		)
	)
	padNames = sort(padNames 'alphalessp)
	padInfos = nil
	foreach(pn padNames
		let((se sHint eHint info)
			se = viaStartEnd[pn]
			sHint = if(listp(se) then car(se) else nil)
			eHint = if(listp(se) then cadr(se) else nil)
			info = boomflow_rc_inspect_padstack(pn etchMembers mmPerUu sHint eHint)
			putprop(info viaCounts[pn] 'usedCount)
			padInfos = cons(info padInfos)
		)
	)
	padInfos = reverse(padInfos)

	; Current selection summary (non-destructive)
	sel = car(errset(axlGetSelSet() nil))
	selClines = 0
	selSegs = 0
	selVias = 0
	selNetTbl = makeTable('rc_sel_nets nil)
	selNets = nil
	foreach(o sel
		when(o
			cond(
				(boomflow_rc_is_etch_cline_p(o)
					selClines++
					when(listp(o->segments)
						selSegs = selSegs + length(o->segments)
					)
					when(o->net && stringp(o->net->name) && o->net->name != "" && !selNetTbl[o->net->name]
						selNetTbl[o->net->name] = t
						selNets = cons(o->net->name selNets)
					)
				)
				((o->objType == "line" || o->objType == "arc") && boomflow_rc_is_etch_layer_p(o->layer)
					selSegs++
					when(o->net && stringp(o->net->name) && o->net->name != "" && !selNetTbl[o->net->name]
						selNetTbl[o->net->name] = t
						selNets = cons(o->net->name selNets)
					)
				)
				(o->objType == "via"
					selVias++
					when(o->net && stringp(o->net->name) && o->net->name != "" && !selNetTbl[o->net->name]
						selNetTbl[o->net->name] = t
						selNets = cons(o->net->name selNets)
					)
				)
			)
		)
	)
	selNets = sort(selNets 'alphalessp)

	port = outfile(outFile "w")
	unless(port
		return(boomflow_rc_json_err(strcat("Cannot open output file: " outFile)))
	)

	fprintf(port "{\"ok\":true,\"designName\":")
	boomflow_rc_w_str(port dname)
	fprintf(port ",\"designPath\":")
	boomflow_rc_w_str(port dpath)
	fprintf(port ",\"units\":")
	boomflow_rc_w_str(port uname)
	fprintf(port ",\"accuracy\":%d,\"mmPerUu\":%.8f,\"uuPerMm\":%.8f,\"allegroVersion\":" acc mmPerUu uuPerMm)
	boomflow_rc_w_str(port ver)
	fprintf(port ",\"hasUndo\":%s,\"boardBboxMm\":[" boomflow_rc_json_bool(boomflow_rc_has_live_undo()))
	boomflow_rc_w_f4(port car(boardBb))
	fprintf(port ",")
	boomflow_rc_w_f4(port cadr(boardBb))
	fprintf(port ",")
	boomflow_rc_w_f4(port caddr(boardBb))
	fprintf(port ",")
	boomflow_rc_w_f4(port cadddr(boardBb))
	fprintf(port "],\"stackup\":")
	boomflow_rc_write_stackup_json(port etchMembers)

	; Nets
	fprintf(port ",\"nets\":[")
	first = t
	let((netNames)
		netNames = nil
		foreach(n dsn->nets
			when(n && stringp(n->name) && n->name != ""
				netNames = cons(n->name netNames)
			)
		)
		netNames = sort(netNames 'alphalessp)
		foreach(nn netNames
			unless(first fprintf(port ","))
			first = nil
			boomflow_rc_w_str(port nn)
		)
	)
	fprintf(port "],\"diffPairs\":")
	boomflow_rc_write_diffpairs_json(port boomflow_rc_collect_diff_pairs(dsn))

	fprintf(port ",\"padstacks\":")
	boomflow_rc_write_padstacks_json(port padInfos)

	; Placed components with pins
	fprintf(port ",\"components\":[")
	first = t
	foreach(comp dsn->components
		when(comp && comp->symbol && stringp(comp->name) && comp->name != ""
			unless(first fprintf(port ","))
			first = nil
			boomflow_rc_write_component_json(port comp mmPerUu)
		)
	)
	fprintf(port "]")

	; Selection summary
	fprintf(port ",\"selection\":{\"clineCount\":%d,\"segCount\":%d,\"viaCount\":%d,\"netCount\":%d,\"netNames\":["
		selClines selSegs selVias length(selNets))
	first = t
	foreach(sn selNets
		unless(first fprintf(port ","))
		first = nil
		boomflow_rc_w_str(port sn)
	)
	fprintf(port "]}")

	; Optional compact reference tracks for target 2D canvas background
	fprintf(port ",\"refTracks\":[")
	when(incRef
		first = t
		refCount = 0
		maxRefSegs = 24000
		foreach(net dsn->nets
			when(refCount < maxRefSegs && net && listp(net->branches)
				foreach(br net->branches
					when(refCount < maxRefSegs && br && listp(br->children)
						foreach(ch br->children
							when(refCount < maxRefSegs && ch && ch->objType == "path" && listp(ch->segments)
								foreach(seg ch->segments
									when(refCount < maxRefSegs && seg && !seg->isFillet && listp(seg->startEnd) && length(seg->startEnd) >= 2
										let((lyr sub lIdx p1 p2 w)
											lyr = if(stringp(seg->layer) then seg->layer else "")
											sub = upperCase(boomflow_rc_strip_etch_prefix(lyr))
											lIdx = layerIdxTbl[sub]
											p1 = car(seg->startEnd)
											p2 = cadr(seg->startEnd)
											w = if(numberp(seg->width) then float(seg->width) * mmPerUu else 0.1)
											when(fixp(lIdx) && boomflow_rc_point_p(p1) && boomflow_rc_point_p(p2)
												unless(first fprintf(port ","))
												first = nil
												fprintf(port "[%d," lIdx)
												boomflow_rc_w_f4(port float(car(p1)) * mmPerUu)
												fprintf(port ",")
												boomflow_rc_w_f4(port float(cadr(p1)) * mmPerUu)
												fprintf(port ",")
												boomflow_rc_w_f4(port float(car(p2)) * mmPerUu)
												fprintf(port ",")
												boomflow_rc_w_f4(port float(cadr(p2)) * mmPerUu)
												fprintf(port ",")
												boomflow_rc_w_f4(port w)
												fprintf(port "]")
												refCount++
											)
										)
									)
								)
							)
						)
					)
				)
			)
		)
	)
	fprintf(port "]}\n")
	close(port)

	return(strcat("{\"ok\":true,\"outFile\":" boomflow_rc_json_str(outFile) "}"))
)
)

; -- Entry 2: Extract Source Route-IR ----------------------------------------

procedure( boomflow_rc_match_patterns(name patterns)
prog((up)
	up = upperCase(name)
	foreach(pat patterns
		when(pat != ""
			when(rexMatchp(pat up)
				return(t)
			)
		)
	)
	return(nil)
)
)

procedure( boomflow_rc_glob_to_regex(globStr)
let((out len i ch)
	out = "^"
	len = strlen(globStr)
	for(i 1 len
		ch = substring(globStr i 1)
		cond(
			(ch == "*" out = strcat(out ".*"))
			(ch == "?" out = strcat(out "."))
			(member(ch '("." "+" "^" "$" "(" ")" "[" "]" "{" "}" "|" "\\"))
				out = strcat(out "\\" ch)
			)
			(t out = strcat(out ch))
		)
	)
	strcat(out "$")
)
)

procedure( boomflow_rc_write_seg_json(port seg mmPerUu)
let((se p1 p2 w isArc ctr rad cw)
	se = seg->startEnd
	p1 = car(se)
	p2 = cadr(se)
	w = if(numberp(seg->width) then float(seg->width) * mmPerUu else 0.1)
	isArc = if(seg->isArc || seg->objType == "arc" then t else nil)
	if(isArc && boomflow_rc_point_p(seg->xy) then
		ctr = seg->xy
		rad = if(numberp(seg->radius) && seg->radius > 0.0 then float(seg->radius) * mmPerUu else
			sqrt((float(car(p1)) - float(car(ctr))) ** 2 + (float(cadr(p1)) - float(cadr(ctr))) ** 2) * mmPerUu
		)
		cw = if(seg->isClockwise then t else nil)
		fprintf(port "{\"kind\":\"arc\",\"startMm\":[")
		boomflow_rc_w_f6(port float(car(p1)) * mmPerUu)
		fprintf(port ",")
		boomflow_rc_w_f6(port float(cadr(p1)) * mmPerUu)
		fprintf(port "],\"endMm\":[")
		boomflow_rc_w_f6(port float(car(p2)) * mmPerUu)
		fprintf(port ",")
		boomflow_rc_w_f6(port float(cadr(p2)) * mmPerUu)
		fprintf(port "],\"centerMm\":[")
		boomflow_rc_w_f6(port float(car(ctr)) * mmPerUu)
		fprintf(port ",")
		boomflow_rc_w_f6(port float(cadr(ctr)) * mmPerUu)
		fprintf(port "],\"radiusMm\":")
		boomflow_rc_w_f6(port rad)
		fprintf(port ",\"isClockwise\":%s,\"widthMm\":" boomflow_rc_json_bool(cw))
		boomflow_rc_w_f6(port w)
		fprintf(port "}")
	else
		fprintf(port "{\"kind\":\"line\",\"startMm\":[")
		boomflow_rc_w_f6(port float(car(p1)) * mmPerUu)
		fprintf(port ",")
		boomflow_rc_w_f6(port float(cadr(p1)) * mmPerUu)
		fprintf(port "],\"endMm\":[")
		boomflow_rc_w_f6(port float(car(p2)) * mmPerUu)
		fprintf(port ",")
		boomflow_rc_w_f6(port float(cadr(p2)) * mmPerUu)
		fprintf(port "],\"widthMm\":")
		boomflow_rc_w_f6(port w)
		fprintf(port "}")
	)
)
)

procedure( boomflow_RouteCopy_Extract(outFile mode filterCsv includeGndVias gndRadiusMm skipFillets)
prog((dsn u uname mmPerUu etchMembers dname dpath
      incGnd gndRad skipFil
      clineList segOnlyList viaList seenCline seenVia seenSeg
      rawFilters regexFilters targetNetSet
      gndVias autoGndCount
      minX minY maxX maxY hasBb
      padNameTbl padInfos usedNetTbl
      port first clineCount segCount viaCount)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_rc_json_err("No active source Allegro PCB design found."))
	)
	unless(stringp(outFile) && outFile != ""
		return(boomflow_rc_json_err("Missing output file path."))
	)

	u = car(errset(axlDBGetDesignUnits() nil))
	uname = if(listp(u) && stringp(car(u)) then car(u) else "mils")
	mmPerUu = boomflow_rc_mm_per_uu()
	etchMembers = boomflow_rc_get_etch_members()
	dname = or(car(errset(axlCurrentDesign() nil)) dsn->name "")
	dpath = or(car(errset(axlGetDrawingName() nil)) "")
	incGnd = boomflow_rc_bool(includeGndVias)
	gndRad = max(0.0 boomflow_rc_num(gndRadiusMm 0.8))
	skipFil = boomflow_rc_bool(skipFillets)

	seenCline = makeTable('rc_seen_cline nil)
	seenVia = makeTable('rc_seen_via nil)
	seenSeg = makeTable('rc_seen_seg nil)
	clineList = nil
	segOnlyList = nil
	viaList = nil

	mode = lowerCase(if(stringp(mode) then mode else "selection"))

	cond(
		(mode == "selection" || mode == "pick"
			let((sel prevAppMode savedFF didInteractive)
				sel = car(errset(axlGetSelSet() nil))
				didInteractive = nil
				when(mode == "pick" || !sel
					didInteractive = t
					prevAppMode = boomflow_rc_suspend_app_mode()
					savedFF = boomflow_rc_save_find_filter()
					errset(progn(
						axlClearSelSet()
						axlSetFindFilter(
							?enabled '("noall" "CLINES" "CLINESEGS" "VIAS" "BRANCHES" "NETS")
							?onButtons '("noall" "CLINES" "VIAS")
						)
						axlMsgPut("BoomFlow Route Copy: Drag a box or click clines/vias in Source Allegro (release mouse to extract, Esc to cancel).")
						axlSelect(?prompt "BoomFlow Route Copy: Drag a box or click clines/vias to copy (Esc to cancel)")
						sel = car(errset(axlGetSelSet() nil))
						t
					) nil)
				)
				foreach(o or(sel nil)
					when(o
						cond(
							(boomflow_rc_is_etch_cline_p(o)
								unless(seenCline[o]
									seenCline[o] = t
									clineList = cons(o clineList)
								)
							)
							((o->objType == "line" || o->objType == "arc") && boomflow_rc_is_etch_layer_p(o->layer)
								unless(seenSeg[o]
									seenSeg[o] = t
									segOnlyList = cons(o segOnlyList)
								)
							)
							(o->objType == "via"
								unless(seenVia[o]
									seenVia[o] = t
									viaList = cons(list(o nil) viaList)
								)
							)
							(o->objType == "branch"
								when(listp(o->children)
									foreach(ch o->children
										cond(
											(boomflow_rc_is_etch_cline_p(ch) && !seenCline[ch]
												seenCline[ch] = t
												clineList = cons(ch clineList)
											)
											(ch->objType == "via" && !seenVia[ch]
												seenVia[ch] = t
												viaList = cons(list(ch nil) viaList)
											)
										)
									)
								)
							)
							(o->objType == "net"
								when(listp(o->branches)
									foreach(br o->branches
										when(br && listp(br->children)
											foreach(ch br->children
												cond(
													(boomflow_rc_is_etch_cline_p(ch) && !seenCline[ch]
														seenCline[ch] = t
														clineList = cons(ch clineList)
													)
													(ch->objType == "via" && !seenVia[ch]
														seenVia[ch] = t
														viaList = cons(list(ch nil) viaList)
													)
												)
											)
										)
									)
								)
							)
						)
					)
				)
				when(didInteractive
					errset(axlClearSelSet() nil)
					boomflow_rc_restore_find_filter(savedFF)
					boomflow_rc_restore_app_mode(prevAppMode)
				)
			)
		)
		(mode == "nets"
			rawFilters = if(stringp(filterCsv) then parseString(filterCsv ",;\n\r") else nil)
			regexFilters = nil
			foreach(rf rawFilters
				let((tr)
					tr = boomflow_rc_trim(rf)
					when(tr != ""
						regexFilters = cons(boomflow_rc_glob_to_regex(upperCase(tr)) regexFilters)
					)
				)
			)
			unless(regexFilters
				return(boomflow_rc_json_err("No net filter patterns specified."))
			)
			foreach(net dsn->nets
				when(net && stringp(net->name) && boomflow_rc_match_patterns(net->name regexFilters)
					when(listp(net->branches)
						foreach(br net->branches
							when(br && listp(br->children)
								foreach(ch br->children
									cond(
										((ch->objType == "path" || ch->objType == "cline") && listp(ch->segments) && !seenCline[ch]
											seenCline[ch] = t
											clineList = cons(ch clineList)
										)
										(ch->objType == "via" && !seenVia[ch]
											seenVia[ch] = t
											viaList = cons(list(ch nil) viaList)
										)
									)
								)
							)
						)
					)
				)
			)
		)
		(mode == "component"
			rawFilters = if(stringp(filterCsv) then parseString(filterCsv ",;\n\r ") else nil)
			targetNetSet = makeTable('rc_comp_nets nil)
			foreach(rf rawFilters
				let((ref comp sym)
					ref = upperCase(boomflow_rc_trim(rf))
					when(ref != ""
						comp = car(errset(axlDBFindByName('component ref) nil))
						when(comp && comp->symbol && listp(comp->symbol->pins)
							foreach(pin comp->symbol->pins
								when(pin && pin->net && stringp(pin->net->name) && pin->net->name != ""
									unless(boomflow_rc_is_gnd_net(pin->net->name)
										targetNetSet[pin->net->name] = t
									)
								)
							)
						)
					)
				)
			)
			foreach(net dsn->nets
				when(net && stringp(net->name) && targetNetSet[net->name] && listp(net->branches)
					foreach(br net->branches
						when(br && listp(br->children)
							foreach(ch br->children
								cond(
									((ch->objType == "path" || ch->objType == "cline") && listp(ch->segments) && !seenCline[ch]
										seenCline[ch] = t
										clineList = cons(ch clineList)
									)
									(ch->objType == "via" && !seenVia[ch]
										seenVia[ch] = t
										viaList = cons(list(ch nil) viaList)
									)
								)
							)
						)
					)
				)
			)
		)
		(t
			return(boomflow_rc_json_err(strcat("Unknown extract mode: " mode)))
		)
	)

	; Filter out segOnly items whose parent cline is already collected
	let((filteredSegs)
		filteredSegs = nil
		foreach(sg segOnlyList
			unless(sg->parent && seenCline[sg->parent]
				filteredSegs = cons(sg filteredSegs)
			)
		)
		segOnlyList = reverse(filteredSegs)
	)
	clineList = reverse(clineList)
	viaList = reverse(viaList)

	when(!clineList && !segOnlyList && !viaList
		return(boomflow_rc_json_err("No clines or vias selected. In Box-Pick mode, drag a box in the Source Allegro window and right-click Done."))
	)

	; Optional: automatically grab surrounding GND return-path vias near signal vias
	autoGndCount = 0
	when(incGnd && gndRad > 0.0 && viaList
		let((sigViaPts radUu radSq vMinX vMinY vMaxX vMaxY hasSig)
			sigViaPts = nil
			hasSig = nil
			radUu = gndRad / mmPerUu
			radSq = radUu * radUu
			foreach(item viaList
				let((v nname pxy vx vy)
					v = car(item)
					nname = if(v->net && stringp(v->net->name) then v->net->name else "")
					pxy = v->xy
					when(boomflow_rc_point_p(pxy) && !boomflow_rc_is_gnd_net(nname)
						vx = float(car(pxy))
						vy = float(cadr(pxy))
						sigViaPts = cons(list(vx vy) sigViaPts)
						if(!hasSig then
							vMinX = vx - radUu
							vMinY = vy - radUu
							vMaxX = vx + radUu
							vMaxY = vy + radUu
							hasSig = t
						else
							vMinX = min(vMinX vx - radUu)
							vMinY = min(vMinY vy - radUu)
							vMaxX = max(vMaxX vx + radUu)
							vMaxY = max(vMaxY vy + radUu)
						)
					)
				)
			)
			when(hasSig
				foreach(net dsn->nets
					when(net && stringp(net->name) && boomflow_rc_is_gnd_net(net->name) && listp(net->branches)
						foreach(br net->branches
							when(br && listp(br->children)
								foreach(ch br->children
									when(ch && ch->objType == "via" && !seenVia[ch] && boomflow_rc_point_p(ch->xy)
										let((gx gy matched)
											gx = float(car(ch->xy))
											gy = float(cadr(ch->xy))
											when(gx >= vMinX && gx <= vMaxX && gy >= vMinY && gy <= vMaxY
												matched = nil
												foreach(sp sigViaPts
													when(!matched
														let((dx dy)
															dx = gx - car(sp)
															dy = gy - cadr(sp)
															when(dx * dx + dy * dy <= radSq
																matched = t
															)
														)
													)
												)
												when(matched
													seenVia[ch] = t
													viaList = append1(viaList list(ch t))
													autoGndCount++
												)
											)
										)
									)
								)
							)
						)
					)
				)
			)
		)
	)

	; Build normalized cline groups (group by (clineDbId, layer) so multi-layer clines split cleanly per layer)
	hasBb = nil
	padNameTbl = makeTable('rc_ext_pads nil)
	usedNetTbl = makeTable('rc_ext_nets nil)
	padInfos = nil

	port = outfile(outFile "w")
	unless(port
		return(boomflow_rc_json_err(strcat("Cannot open extract output file: " outFile)))
	)

	fprintf(port "{\"ok\":true,\"version\":1,\"sourceDesignName\":")
	boomflow_rc_w_str(port dname)
	fprintf(port ",\"sourceDesignPath\":")
	boomflow_rc_w_str(port dpath)
	fprintf(port ",\"sourceUnits\":")
	boomflow_rc_w_str(port uname)
	fprintf(port ",\"autoGndViaCount\":%d,\"stackup\":" autoGndCount)
	boomflow_rc_write_stackup_json(port etchMembers)
	fprintf(port ",\"diffPairs\":")
	boomflow_rc_write_diffpairs_json(port boomflow_rc_collect_diff_pairs(dsn))

	; Write clines
	fprintf(port ",\"clines\":[")
	first = t
	clineCount = 0
	segCount = 0

	; Helper inline emission for cline objects
	foreach(cl clineList
		let((netName isFixed segsByLayer lyrOrder segs)
			netName = if(cl->net && stringp(cl->net->name) then cl->net->name else "")
			when(netName != "" usedNetTbl[netName] = t)
			isFixed = if(car(errset(axlDBIsFixed(cl) nil)) then t else nil)
			segsByLayer = makeTable('rc_seg_by_lyr nil)
			lyrOrder = nil
			foreach(seg cl->segments
				when(seg && !(skipFil && (seg->isFillet || seg->objType == "fillet"))
					when(listp(seg->startEnd) && length(seg->startEnd) >= 2 && boomflow_rc_point_p(car(seg->startEnd)) && boomflow_rc_point_p(cadr(seg->startEnd))
						let((lyr p1 p2 x1 y1 x2 y2)
							lyr = boomflow_rc_strip_etch_prefix(if(stringp(seg->layer) then seg->layer else ""))
							when(lyr != ""
								unless(segsByLayer[lyr]
									lyrOrder = append1(lyrOrder lyr)
								)
								segsByLayer[lyr] = append1(segsByLayer[lyr] seg)
								p1 = car(seg->startEnd)
								p2 = cadr(seg->startEnd)
								x1 = float(car(p1)) * mmPerUu
								y1 = float(cadr(p1)) * mmPerUu
								x2 = float(car(p2)) * mmPerUu
								y2 = float(cadr(p2)) * mmPerUu
								if(!hasBb then
									minX = min(x1 x2)
									minY = min(y1 y2)
									maxX = max(x1 x2)
									maxY = max(y1 y2)
									hasBb = t
								else
									minX = min(minX min(x1 x2))
									minY = min(minY min(y1 y2))
									maxX = max(maxX max(x1 x2))
									maxY = max(maxY max(y1 y2))
								)
							)
						)
					)
				)
			)
			foreach(lyr lyrOrder
				segs = segsByLayer[lyr]
				when(segs
					unless(first fprintf(port ","))
					first = nil
					clineCount++
					fprintf(port "{\"id\":%d,\"net\":", clineCount)
					boomflow_rc_w_str(port netName)
					fprintf(port ",\"layer\":")
					boomflow_rc_w_str(port lyr)
					fprintf(port ",\"isFixed\":%s,\"segments\":[" boomflow_rc_json_bool(isFixed))
					let((firstSeg)
						firstSeg = t
						foreach(s segs
							unless(firstSeg fprintf(port ","))
							firstSeg = nil
							boomflow_rc_write_seg_json(port s mmPerUu)
							segCount++
						)
					)
					fprintf(port "]}")
				)
			)
		)
	)

	; Also emit individually selected cline segments
	foreach(seg segOnlyList
		when(seg && !(skipFil && (seg->isFillet || seg->objType == "fillet"))
			when(listp(seg->startEnd) && length(seg->startEnd) >= 2 && boomflow_rc_point_p(car(seg->startEnd)) && boomflow_rc_point_p(cadr(seg->startEnd))
				let((lyr netName isFixed p1 p2 x1 y1 x2 y2)
					lyr = boomflow_rc_strip_etch_prefix(if(stringp(seg->layer) then seg->layer else ""))
					netName = if(seg->net && stringp(seg->net->name) then seg->net->name else "")
					when(netName != "" usedNetTbl[netName] = t)
					isFixed = if(car(errset(axlDBIsFixed(seg) nil)) then t else nil)
					when(lyr != ""
						p1 = car(seg->startEnd)
						p2 = cadr(seg->startEnd)
						x1 = float(car(p1)) * mmPerUu
						y1 = float(cadr(p1)) * mmPerUu
						x2 = float(car(p2)) * mmPerUu
						y2 = float(cadr(p2)) * mmPerUu
						if(!hasBb then
							minX = min(x1 x2)
							minY = min(y1 y2)
							maxX = max(x1 x2)
							maxY = max(y1 y2)
							hasBb = t
						else
							minX = min(minX min(x1 x2))
							minY = min(minY min(y1 y2))
							maxX = max(maxX max(x1 x2))
							maxY = max(maxY max(y1 y2))
						)
						unless(first fprintf(port ","))
						first = nil
						clineCount++
						segCount++
						fprintf(port "{\"id\":%d,\"net\":", clineCount)
						boomflow_rc_w_str(port netName)
						fprintf(port ",\"layer\":")
						boomflow_rc_w_str(port lyr)
						fprintf(port ",\"isFixed\":%s,\"segments\":[" boomflow_rc_json_bool(isFixed))
						boomflow_rc_write_seg_json(port seg mmPerUu)
						fprintf(port "]}")
					)
				)
			)
		)
	)
	fprintf(port "]")

	; Write vias
	fprintf(port ",\"vias\":[")
	first = t
	viaCount = 0
	foreach(item viaList
		let((v isAutoGnd pxy vx vy vname nname se sL eL isFixed info)
			v = car(item)
			isAutoGnd = cadr(item)
			pxy = v->xy
			when(boomflow_rc_point_p(pxy)
				vx = float(car(pxy)) * mmPerUu
				vy = float(cadr(pxy)) * mmPerUu
				vname = if(stringp(v->name) then v->name else "")
				nname = if(v->net && stringp(v->net->name) then v->net->name else "")
				when(nname != "" usedNetTbl[nname] = t)
				se = v->startEnd
				sL = if(listp(se) && stringp(car(se)) then boomflow_rc_strip_etch_prefix(car(se)) else (if(etchMembers then car(etchMembers) else "TOP")))
				eL = if(listp(se) && stringp(cadr(se)) then boomflow_rc_strip_etch_prefix(cadr(se)) else (if(etchMembers then car(last(etchMembers)) else "BOTTOM")))
				isFixed = if(car(errset(axlDBIsFixed(v) nil)) then t else nil)
				unless(padNameTbl[vname]
					info = boomflow_rc_inspect_padstack(vname etchMembers mmPerUu sL eL)
					putprop(info 0 'usedCount)
					padNameTbl[vname] = info
					padInfos = cons(info padInfos)
				)
				info = padNameTbl[vname]
				putprop(info (get(info 'usedCount) + 1) 'usedCount)

				if(!hasBb then
					minX = vx
					minY = vy
					maxX = vx
					maxY = vy
					hasBb = t
				else
					minX = min(minX vx)
					minY = min(minY vy)
					maxX = max(maxX vx)
					maxY = max(maxY vy)
				)

				unless(first fprintf(port ","))
				first = nil
				viaCount++
				fprintf(port "{\"id\":%d,\"xyMm\":[", viaCount)
				boomflow_rc_w_f6(port vx)
				fprintf(port ",")
				boomflow_rc_w_f6(port vy)
				fprintf(port "],\"padstack\":")
				boomflow_rc_w_str(port vname)
				fprintf(port ",\"net\":")
				boomflow_rc_w_str(port nname)
				fprintf(port ",\"startLayer\":")
				boomflow_rc_w_str(port sL)
				fprintf(port ",\"endLayer\":")
				boomflow_rc_w_str(port eL)
				fprintf(port ",\"isThrough\":%s,\"drillMm\":" boomflow_rc_json_bool(get(info 'isThrough)))
				boomflow_rc_w_f4(port get(info 'drillMm))
				fprintf(port ",\"padMm\":")
				boomflow_rc_w_f4(port get(info 'padMm))
				fprintf(port ",\"isFixed\":%s,\"isAutoGnd\":%s}"
					boomflow_rc_json_bool(isFixed)
					boomflow_rc_json_bool(isAutoGnd)
				)
			)
		)
	)
	fprintf(port "]")

	; Write referenced padstacks
	fprintf(port ",\"padstacks\":")
	boomflow_rc_write_padstacks_json(port reverse(padInfos))

	; Write bboxMm
	unless(hasBb
		minX = 0.0
		minY = 0.0
		maxX = 0.0
		maxY = 0.0
	)
	fprintf(port ",\"bboxMm\":[")
	boomflow_rc_w_f6(port minX)
	fprintf(port ",")
	boomflow_rc_w_f6(port minY)
	fprintf(port ",")
	boomflow_rc_w_f6(port maxX)
	fprintf(port ",")
	boomflow_rc_w_f6(port maxY)
	fprintf(port "],\"stats\":{\"clineCount\":%d,\"segCount\":%d,\"viaCount\":%d}}\n"
		clineCount segCount viaCount
	)
	close(port)

	return(strcat(
		"{\"ok\":true,\"outFile\":" boomflow_rc_json_str(outFile)
		",\"clineCount\":" sprintf(nil "%d" clineCount)
		",\"segCount\":" sprintf(nil "%d" segCount)
		",\"viaCount\":" sprintf(nil "%d" viaCount)
		",\"autoGndViaCount\":" sprintf(nil "%d" autoGndCount)
		"}"
	))
)
)

; -- Entry 3: Transactional Commit on Target Board ---------------------------

procedure( boomflow_rc_collect_dbids(obj outList)
	cond(
		(obj == nil outList)
		(listp(obj)
			foreach(it obj
				outList = boomflow_rc_collect_dbids(it outList)
			)
			outList
		)
		(car(errset(obj->objType nil))
			cons(obj outList)
		)
		(t outList)
	)
)

procedure( boomflow_rc_pt_close_p(p1 p2 eps)
	abs(float(car(p1)) - float(car(p2))) <= eps && abs(float(cadr(p1)) - float(cadr(p2))) <= eps
)

procedure( boomflow_rc_unwrap_created(res)
	cond(
		(!res nil)
		(car(errset(res->objType nil)) list(res))
		(listp(res) boomflow_rc_collect_dbids(car(res) nil))
		(t nil)
	)
)

procedure( boomflow_rc_flush_path(pathObj etchLayer netName keepFixed isFixed createdRef failRef ctx)
let((res dbids props commitTag)
	res = nil
	commitTag = if(ctx then ctx->commitTag else nil)
	props = nil
	when(stringp(commitTag) && commitTag != ""
		props = list("BOOMFLOW_RC_COMMIT" commitTag)
	)
	when(keepFixed && isFixed
		props = append(props list("FIXED" t))
	)
	if(stringp(netName) && netName != "" then
		if(props then
			res = car(errset(axlDBCreatePath(pathObj etchLayer netName nil props) nil))
			dbids = boomflow_rc_unwrap_created(res)
			unless(dbids
				res = car(errset(axlDBCreatePath(pathObj etchLayer netName) nil))
				dbids = boomflow_rc_unwrap_created(res)
			)
		else
			res = car(errset(axlDBCreatePath(pathObj etchLayer netName) nil))
			dbids = boomflow_rc_unwrap_created(res)
		)
	else
		; Dummy net cline on etch layer (nil netName creates clean etch cline without warnings)
		if(props then
			res = car(errset(axlDBCreatePath(pathObj etchLayer nil nil props) nil))
			dbids = boomflow_rc_unwrap_created(res)
			unless(dbids
				res = car(errset(axlDBCreatePath(pathObj etchLayer nil) nil))
				dbids = boomflow_rc_unwrap_created(res)
			)
		else
			res = car(errset(axlDBCreatePath(pathObj etchLayer nil) nil))
			dbids = boomflow_rc_unwrap_created(res)
		)
	)
	if(dbids then
		putprop(createdRef (get(createdRef 'clines) + 1) 'clines)
		t
	else
		putprop(failRef (get(failRef 'clines) + 1) 'clines)
		when(ctx && length(ctx->warnings) < 20
			ctx->warnings = cons(sprintf(nil "Cline failed on %s (net=%s)" etchLayer or(netName "")) ctx->warnings)
		)
		nil
	)
)
)

procedure( boomflow_rc_bbox_intersects_obj(obj bb)
let((obb)
	obb = car(errset(obj->bBox nil))
	if(boomflow_rc_bbox_p(obb) then
		!(float(caadr(obb)) < float(caar(bb)) ||
		  float(caar(obb)) > float(caadr(bb)) ||
		  float(cadadr(obb)) < float(cadar(bb)) ||
		  float(cadar(obb)) > float(cadadr(bb)))
	else
		let((xy)
			xy = car(errset(obj->xy nil))
			if(boomflow_rc_point_p(xy) then
				float(car(xy)) >= float(caar(bb)) &&
				float(car(xy)) <= float(caadr(bb)) &&
				float(cadr(xy)) >= float(cadar(bb)) &&
				float(cadr(xy)) <= float(cadadr(bb))
			else
				nil
			)
		)
	)
)
)

procedure( boomflow_rc_cloak_commit_runner()
let((ctx clearNets clearBb clines vias keepFixed validNetTbl eps createdRef failRef deletedOld warnings)
	ctx = boomflow_rc_state->pendingCommit
	clearNets = ctx->clearNets
	clearBb = ctx->clearBb
	clines = ctx->clines
	vias = ctx->vias
	keepFixed = ctx->keepFixed
	validNetTbl = ctx->validNetTbl
	eps = ctx->eps
	createdRef = ctx->createdRef
	failRef = ctx->failRef
	deletedOld = 0
	warnings = nil

	; 1. Optional cleanup of existing target routes on mapped nets
	when(listp(clearNets) && clearNets
		let((toDel)
			toDel = nil
			foreach(cn clearNets
				let((netObj)
					netObj = car(errset(axlDBFindByName('net cn) nil))
					when(netObj && listp(netObj->branches)
						foreach(br netObj->branches
							when(br && listp(br->children)
								foreach(ch br->children
									when(ch && (ch->objType == "path" || ch->objType == "cline" || ch->objType == "via")
										when(!boomflow_rc_bbox_p(clearBb) || boomflow_rc_bbox_intersects_obj(ch clearBb)
											toDel = cons(ch toDel)
										)
									)
								)
							)
						)
					)
				)
			)
			when(toDel
				deletedOld = length(toDel)
				errset(axlDeleteObject(toDel) nil)
			)
		)
	)

	; 2. Create VIAS first so clines immediately bond electrically
	foreach(vSpec vias
		let((vNet vPad vx vy vFixed netArg res dbids commitTag)
			commitTag = ctx->commitTag
			vNet = nth(0 vSpec)
			vPad = nth(1 vSpec)
			vx = float(nth(2 vSpec))
			vy = float(nth(3 vSpec))
			vFixed = nth(4 vSpec)
			netArg = if(stringp(vNet) && vNet != "" && validNetTbl[vNet] then vNet else nil)
			res = car(errset(axlDBCreateVia(vPad list(vx vy) netArg) nil))
			dbids = boomflow_rc_unwrap_created(res)
			if(dbids then
				foreach(d dbids
					when(stringp(commitTag) && commitTag != ""
						errset(axlDBAddProp(d list("BOOMFLOW_RC_COMMIT" commitTag)) nil)
					)
					when(keepFixed && vFixed
						errset(axlDBAddProp(d list("FIXED" t)) nil)
					)
				)
				putprop(createdRef (get(createdRef 'vias) + 1) 'vias)
			else
				putprop(failRef (get(failRef 'vias) + 1) 'vias)
				when(length(warnings) < 20
					warnings = cons(sprintf(nil "Via failed: %s @ (%.3f, %.3f)" vPad vx vy) warnings)
				)
			)
		)
	)

	; 3. Create native CLINES (lines + circular arcs via axlPath*)
	foreach(cSpec clines
		let((cNet cSub cFixed segs etchLayer netArg curPath curPt tinyEps)
			cNet = nth(0 cSpec)
			cSub = nth(1 cSpec)
			cFixed = nth(2 cSpec)
			segs = nth(3 cSpec)
			etchLayer = strcat("ETCH/" cSub)
			netArg = if(stringp(cNet) && cNet != "" && validNetTbl[cNet] then cNet else "")
			curPath = nil
			curPt = nil
			tinyEps = 0.0002 / boomflow_rc_mm_per_uu()
			foreach(sg segs
				let((kind x1 y1 x2 y2 w p1 p2 nextPath)
					kind = nth(0 sg)
					x1 = float(nth(1 sg))
					y1 = float(nth(2 sg))
					x2 = float(nth(3 sg))
					y2 = float(nth(4 sg))
					p1 = list(x1 y1)
					p2 = list(x2 y2)
					unless(boomflow_rc_pt_close_p(p1 p2 tinyEps)
						if(kind == 'arc then
							let((cx cy cw)
								cx = float(nth(5 sg))
								cy = float(nth(6 sg))
								cw = if(nth(7 sg) then t else nil)
								w = float(nth(8 sg))
								when(curPath && (!curPt || !boomflow_rc_pt_close_p(curPt p1 eps))
									boomflow_rc_flush_path(curPath etchLayer netArg keepFixed cFixed createdRef failRef ctx)
									curPath = nil
								)
								unless(curPath
									curPath = car(errset(axlPathStart(list(p1)) nil))
								)
								when(curPath
									nextPath = car(errset(axlPathArcCenter(curPath w p2 cw list(cx cy)) nil))
									unless(nextPath
										nextPath = car(errset(axlPathLine(curPath w p2) nil))
									)
									when(nextPath
										curPath = nextPath
										curPt = p2
										putprop(createdRef (get(createdRef 'segs) + 1) 'segs)
									)
								)
							)
						else
							w = float(nth(5 sg))
							when(curPath && (!curPt || !boomflow_rc_pt_close_p(curPt p1 eps))
								boomflow_rc_flush_path(curPath etchLayer netArg keepFixed cFixed createdRef failRef ctx)
								curPath = nil
							)
							unless(curPath
								curPath = car(errset(axlPathStart(list(p1)) nil))
							)
							when(curPath
								nextPath = car(errset(axlPathLine(curPath w p2) nil))
								when(nextPath
									curPath = nextPath
									curPt = p2
									putprop(createdRef (get(createdRef 'segs) + 1) 'segs)
								)
							)
						)
					)
				)
			)
			when(curPath
				boomflow_rc_flush_path(curPath etchLayer netArg keepFixed cFixed createdRef failRef ctx)
			)
		)
	)
	ctx->deletedOld = deletedOld
	ctx->warnings = append(warnings ctx->warnings)
	t
)
)

procedure( boomflow_rc_cloak_undo_runner()
let((liveIds)
	liveIds = boomflow_rc_state->pendingUndoIds
	when(listp(liveIds) && liveIds
		axlDeleteObject(liveIds)
	)
	t
)
)

procedure( boomflow_RouteCopy_Commit(planIlFile)
prog((dsn plan mark clearNets clearBb clines vias selectCreated keepFixed
      createdRef failRef deletedOld eps warnings validNetTbl ctx
      createdClines createdSegs createdVias failedClines failedVias)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_rc_json_err("No active target Allegro PCB design found."))
	)
	unless(stringp(planIlFile) && isFile(planIlFile)
		return(boomflow_rc_json_err("Commit plan file not found."))
	)

	boomflow_rc_plan = nil
	unless(car(errset(load(planIlFile) nil)) && boomflow_rc_plan
		return(boomflow_rc_json_err("Failed to load commit plan data file."))
	)
	plan = boomflow_rc_plan
	boomflow_rc_plan = nil

	clearNets = get(plan 'clearNets)
	clearBb = get(plan 'clearBbox)
	clines = get(plan 'clines)
	vias = get(plan 'vias)
	selectCreated = get(plan 'selectCreated)
	keepFixed = get(plan 'keepFixed)

	; Pre-index existing target nets
	validNetTbl = makeTable('rc_valid_nets nil)
	foreach(n dsn->nets
		when(n && stringp(n->name) && n->name != ""
			validNetTbl[n->name] = t
		)
	)

	eps = 0.003 / boomflow_rc_mm_per_uu()
	createdRef = ncons(nil)
	putprop(createdRef nil 'ids)
	putprop(createdRef 0 'clines)
	putprop(createdRef 0 'segs)
	putprop(createdRef 0 'vias)
	failRef = ncons(nil)
	putprop(failRef 0 'clines)
	putprop(failRef 0 'vias)

	; Ensure commit ownership property exists (survives axlDBCloak DBID refresh)
	unless(car(errset(axlDBGetPropDictEntry("BOOMFLOW_RC_COMMIT") nil))
		errset(axlDBCreatePropDictEntry("BOOMFLOW_RC_COMMIT" "string" t) nil)
	)
	boomflow_rc_state->commitSeq = if(fixp(boomflow_rc_state->commitSeq) then boomflow_rc_state->commitSeq + 1 else 1)

	ctx = ncons(nil)
	ctx->commitTag = sprintf(nil "RC_%d_%d" boomflow_rc_state->commitSeq or(car(errset(stringToTime(getCurrentTime()) nil)) 0))
	ctx->clearNets = clearNets
	ctx->clearBb = clearBb
	ctx->clines = clines
	ctx->vias = vias
	ctx->keepFixed = keepFixed
	ctx->validNetTbl = validNetTbl
	ctx->eps = eps
	ctx->createdRef = createdRef
	ctx->failRef = failRef
	ctx->deletedOld = 0
	ctx->warnings = nil
	boomflow_rc_state->pendingCommit = ctx

	mark = axlDBTransactionStart()
	let((runRes)
		runRes = errset(
			if(getd('axlDBCloak) then
				axlDBCloak('boomflow_rc_cloak_commit_runner() '(shape))
			else
				boomflow_rc_cloak_commit_runner()
			)
			t
		)
		boomflow_rc_state->pendingCommit = nil
		unless(runRes
			axlDBTransactionRollback(mark)
			return(boomflow_rc_json_err("Allegro transaction failed during commit; rolled back safely."))
		)
	)

	axlDBTransactionCommit(mark)
	deletedOld = ctx->deletedOld
	warnings = ctx->warnings
	boomflow_rc_state->lastCommitDesignKey = boomflow_rc_design_key()
	boomflow_rc_state->lastCommitTag = ctx->commitTag

	errset(axlDBRefreshId(nil) nil)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	when(selectCreated
		let((liveIds)
			liveIds = boomflow_rc_find_commit_objects(ctx->commitTag)
			when(liveIds
				errset(axlHighlightObject(liveIds t) nil)
				errset(axlFlushDisplay() nil)
			)
		)
	)

	createdClines = get(createdRef 'clines)
	createdSegs = get(createdRef 'segs)
	createdVias = get(createdRef 'vias)
	failedClines = get(failRef 'clines)
	failedVias = get(failRef 'vias)

	let((warnJson firstW)
		warnJson = "["
		firstW = t
		foreach(w reverse(warnings)
			unless(firstW warnJson = strcat(warnJson ","))
			firstW = nil
			warnJson = strcat(warnJson boomflow_rc_json_str(w))
		)
		warnJson = strcat(warnJson "]")
		return(sprintf(nil
			"{\"ok\":true,\"createdClines\":%d,\"createdSegs\":%d,\"createdVias\":%d,\"failedClines\":%d,\"failedVias\":%d,\"deletedOld\":%d,\"hasUndo\":%s,\"warnings\":%s}"
			createdClines createdSegs createdVias failedClines failedVias deletedOld
			boomflow_rc_json_bool(boomflow_rc_has_live_undo())
			warnJson
		))
	)
)
)

; -- Entry 4: 1-Click Undo Last Commit ---------------------------------------

procedure( boomflow_RouteCopy_Undo()
prog((curKey tag liveIds mark removed)
	curKey = boomflow_rc_design_key()
	tag = boomflow_rc_state->lastCommitTag
	unless(boomflow_rc_state->lastCommitDesignKey == curKey && stringp(tag) && tag != ""
		return(boomflow_rc_json_err("No previous route copy commit found for the active target board."))
	)
	liveIds = boomflow_rc_find_commit_objects(tag)
	unless(liveIds
		boomflow_rc_state->lastCommitTag = nil
		return("{\"ok\":true,\"removedCount\":0,\"hasUndo\":false}")
	)
	removed = length(liveIds)
	boomflow_rc_state->pendingUndoIds = liveIds
	mark = axlDBTransactionStart()
	let((runRes)
		runRes = errset(
			if(getd('axlDBCloak) then
				axlDBCloak('boomflow_rc_cloak_undo_runner() '(shape))
			else
				boomflow_rc_cloak_undo_runner()
			)
			t
		)
		boomflow_rc_state->pendingUndoIds = nil
		unless(runRes
			axlDBTransactionRollback(mark)
			return(boomflow_rc_json_err("Undo failed; rolled back."))
		)
	)
	axlDBTransactionCommit(mark)
	boomflow_rc_state->lastCommitTag = nil
	errset(axlClearSelSet() nil)
	errset(axlDBRefreshId(nil) nil)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	return(sprintf(nil "{\"ok\":true,\"removedCount\":%d,\"hasUndo\":false}" removed))
)
)

; -- Entry 5: Focus Viewport on Region (mm) ----------------------------------

procedure( boomflow_RouteCopy_FocusBbox(minXmm minYmm maxXmm maxYmm)
let((uuPerMm x1 y1 x2 y2 pad)
	uuPerMm = 1.0 / boomflow_rc_mm_per_uu()
	x1 = boomflow_rc_num(minXmm 0.0) * uuPerMm
	y1 = boomflow_rc_num(minYmm 0.0) * uuPerMm
	x2 = boomflow_rc_num(maxXmm 0.0) * uuPerMm
	y2 = boomflow_rc_num(maxYmm 0.0) * uuPerMm
	pad = max(abs(x2 - x1) abs(y2 - y1)) * 0.15
	when(pad <= 0.0
		pad = 5.0 * uuPerMm
	)
	errset(axlWindowBoxSet(list(list(x1 - pad y1 - pad) list(x2 + pad y2 + pad))) nil)
	errset(axlFlushDisplay() nil)
	"{\"ok\":true}"
)
)
