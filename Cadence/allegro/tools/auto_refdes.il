; ============================================================================
; BoomFlow Fast Auto RefDes Silkscreen Placement Engine (SKILL Bridge Side)
; File: Cadence/allegro/tools/auto_refdes.il
; Compatibility: Cadence Allegro PCB Editor SPB 16.6 - 25.1 (Pure ASCII)
;
; Architecture:
;   - Single-pass streaming JSON board exporter (symbols, textBlocks, outlines,
;     cutouts, soldermask pads, tented/untented vias, package silkscreen, drills)
;   - Interactive symbol picker (AppMode-safe) for User Select mode
;   - Single-transaction transactional batch applier (axlDBTransaction* +
;     axlDBCloak) with built-in rollback snapshot (Undo Last Apply)
;   - Unit-safe TextBlock configuration via axlMKSConvert (zero metric bugs)
;   - Focus/highlight navigation + EDA365-style RefDes-to-Component guide lines
; ============================================================================

unless(boundp('boomflow_autorefdes_state)
	defvar(boomflow_autorefdes_state ncons(nil))
)

; -- JSON & Primitive Helpers -------------------------------------------------

procedure( boomflow_ar_json_escape(str)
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

procedure( boomflow_ar_json_str(str)
	sprintf(nil "\"%s\"" boomflow_ar_json_escape(if(stringp(str) then str else "")))
)

procedure( boomflow_ar_json_bool(val)
	if(val then "true" else "false")
)

procedure( boomflow_ar_json_err(msg)
	strcat("{\"ok\":false,\"error\":" boomflow_ar_json_str(msg) "}")
)

procedure( boomflow_ar_trim(str)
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

procedure( boomflow_ar_to_bool(val fallback)
let((s)
	cond(
		(val == t t)
		(val == nil fallback)
		(numberp(val) val != 0)
		(stringp(val)
			s = lowerCase(boomflow_ar_trim(val))
			cond(
				(member(s '("1" "t" "true" "yes" "on")) t)
				(member(s '("0" "nil" "false" "no" "off")) nil)
				(t fallback)
			)
		)
		(t fallback)
	)
)
)

procedure( boomflow_ar_point_p(pt)
	and(listp(pt) length(pt) >= 2 numberp(car(pt)) numberp(cadr(pt)))
)

procedure( boomflow_ar_bbox_p(bb)
	and(listp(bb) length(bb) >= 2 boomflow_ar_point_p(car(bb)) boomflow_ar_point_p(cadr(bb)))
)

procedure( boomflow_ar_bbox_merge(b1 b2)
	cond(
		(!boomflow_ar_bbox_p(b1) b2)
		(!boomflow_ar_bbox_p(b2) b1)
		(t
			list(
				list(min(float(caar(b1)) float(caar(b2))) min(float(cadar(b1)) float(cadar(b2))))
				list(max(float(caadr(b1)) float(caadr(b2))) max(float(cadadr(b1)) float(cadadr(b2))))
			)
		)
	)
)

procedure( boomflow_ar_bbox_center(bb)
	if(boomflow_ar_bbox_p(bb) then
		list(
			(float(caar(bb)) + float(caadr(bb))) / 2.0
			(float(cadar(bb)) + float(cadadr(bb))) / 2.0
		)
	else
		nil
	)
)

procedure( boomflow_ar_dist(p1 p2)
let((dx dy)
	dx = float(car(p1)) - float(car(p2))
	dy = float(cadr(p1)) - float(cadr(p2))
	sqrt(dx * dx + dy * dy)
)
)

procedure( boomflow_ar_mil_to_uu(valMil)
let((k)
	k = car(errset(axlMKSConvert(1.0 "mils") nil))
	if(numberp(k) && k > 0.0 then float(valMil) * float(k) else float(valMil))
)
)

procedure( boomflow_ar_mm_to_uu(valMm)
let((k)
	k = car(errset(axlMKSConvert(1.0 "millimeters") nil))
	if(numberp(k) && k > 0.0 then float(valMm) * float(k) else float(valMm) * 39.37007874)
)
)

procedure( boomflow_ar_layer_exists(layerName)
	and(stringp(layerName) strlen(layerName) > 0 car(errset(axlIsLayer(layerName) nil)) != nil)
)

procedure( boomflow_ar_suspend_app_mode()
let((prev res)
	prev = nil
	when(getd('axlUIAppMode)
		res = errset(axlUIAppMode('mode) t)
		when(res && stringp(car(res)) && car(res) != ""
			prev = car(res)
			errset(axlUIAppMode('none) t)
		)
	)
	prev
)
)

procedure( boomflow_ar_restore_app_mode(prev)
	when(prev && stringp(prev) && prev != "" && getd('axlUIAppMode)
		errset(axlUIAppMode('set prev) t)
	)
	t
)

procedure( boomflow_ar_save_find_filter()
	list(
		car(errset(axlGetSelSet() nil))
		car(errset(axlGetFindFilter(nil) nil))
		car(errset(axlGetFindFilter(t) nil))
	)
)

procedure( boomflow_ar_restore_find_filter(saved)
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

; Convert pad local bbox ((lx ly) (rx ry)) + offset into board coords around pin/via xy.
; NOTE: Verified live on Allegro 17.2: axlDBGetPad(pin/via layer "REGULAR") ALREADY returns
; padObj->bBox and padObj->offset pre-rotated and pre-mirrored to board orientation!
; Applying pin rotation or mirroring a second time rotates 90/270 deg pads sideways.
procedure( boomflow_ar_pad_world_bbox(padObj xy rotDeg isMirrored)
prog((bb off offX offY lx ly rx ry cx cy)
	rotDeg
	isMirrored
	unless(padObj && boomflow_ar_point_p(xy)
		return(nil)
	)
	unless(car(errset(padObj->figure nil)) && nequal(car(errset(padObj->figureName nil)) "NULL")
		return(nil)
	)
	bb = car(errset(padObj->bBox nil))
	unless(boomflow_ar_bbox_p(bb)
		return(nil)
	)
	lx = float(caar(bb))
	ly = float(cadar(bb))
	rx = float(caadr(bb))
	ry = float(cadadr(bb))
	when(abs(rx - lx) <= 1e-6 && abs(ry - ly) <= 1e-6
		return(nil)
	)
	off = car(errset(padObj->offset nil))
	offX = if(boomflow_ar_point_p(off) then float(car(off)) else 0.0)
	offY = if(boomflow_ar_point_p(off) then float(cadr(off)) else 0.0)
	cx = float(car(xy)) + offX
	cy = float(cadr(xy)) + offY
	return(list(list(cx + min(lx rx) cy + min(ly ry)) list(cx + max(lx rx) cy + max(ly ry))))
)
)

; Compute symbol bounding boxes: (bodyBox silkBox pinBox assyBox)
; Priority for bodyBox: PLACE_BOUND > DFA_BOUND > PACKAGE SILKSCREEN > pins > sym->bBox
; assyBox: exact non-text union of PACKAGE GEOMETRY/ASSEMBLY_<side> (or nil if absent)
procedure( boomflow_ar_symbol_boxes(sym)
let((side pbLayer dfaLayer silkLayer assyLayer pbBox dfaBox silkBox assyBox pinBox ch oType lyr uLyr bb bodyBox)
	side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")
	pbLayer = strcat("PACKAGE GEOMETRY/PLACE_BOUND_" side)
	dfaLayer = strcat("PACKAGE GEOMETRY/DFA_BOUND_" side)
	silkLayer = strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
	assyLayer = strcat("PACKAGE GEOMETRY/ASSEMBLY_" side)
	pbBox = nil
	dfaBox = nil
	silkBox = nil
	assyBox = nil
	pinBox = nil
	foreach(ch or(car(errset(sym->children nil)) nil)
		oType = car(errset(ch->objType nil))
		lyr = car(errset(ch->layer nil))
		when(stringp(lyr)
			uLyr = upperCase(lyr)
			bb = car(errset(ch->bBox nil))
			when(boomflow_ar_bbox_p(bb)
				cond(
					(uLyr == pbLayer && oType == "shape"
						pbBox = boomflow_ar_bbox_merge(pbBox bb)
					)
					(uLyr == dfaLayer && oType == "shape"
						dfaBox = boomflow_ar_bbox_merge(dfaBox bb)
					)
					(uLyr == silkLayer && oType != "text"
						silkBox = boomflow_ar_bbox_merge(silkBox bb)
					)
					(uLyr == assyLayer && oType != "text"
						assyBox = boomflow_ar_bbox_merge(assyBox bb)
					)
				)
			)
		)
	)
	foreach(pin or(car(errset(sym->pins nil)) nil)
		bb = car(errset(pin->bBox nil))
		when(boomflow_ar_bbox_p(bb)
			pinBox = boomflow_ar_bbox_merge(pinBox bb)
		)
	)
	bodyBox = or(pbBox dfaBox silkBox pinBox car(errset(sym->bBox nil)))
	; Expand bodyBox slightly if pinBox extends beyond PLACE_BOUND? Keep both separately
	; so Rust solver knows exact PLACE_BOUND, pins union, AND exact ASSEMBLY outline!
	list(bodyBox or(silkBox bodyBox) or(pinBox bodyBox) assyBox)
)
)

; Extract closed polygon vertex lists from outline or cutout layers
procedure( boomflow_ar_extract_layer_polys(layerList)
let((polysList lyr shapes shp polyList poly verts pts v pt vis savedFF lines)
	polysList = '()
	foreach(lyr layerList
		when(boomflow_ar_layer_exists(lyr) && !polysList
			shapes = car(errset(axlDBGetShapes(lyr) nil))
			foreach(shp or(shapes nil)
				polyList = car(errset(axlPolyFromDB(shp) nil))
				foreach(poly or(polyList nil)
					when(poly && numberp(car(errset(poly->area nil))) && greaterp(poly->area 0.0)
						verts = car(errset(poly->vertices nil))
						pts = '()
						foreach(v or(verts nil)
							pt = if(listp(v) && boomflow_ar_point_p(car(v)) then car(v) else v)
							when(boomflow_ar_point_p(pt)
								pts = cons(list(float(car(pt)) float(cadr(pt))) pts)
							)
						)
						when(length(pts) >= 3
							polysList = cons(reverse(pts) polysList)
						)
					)
				)
			)
		)
	)
	; Fallback for legacy BOARD GEOMETRY/OUTLINE drawn as LINES instead of SHAPE
	unless(polysList
		vis = car(errset(axlVisibleGet() nil))
		savedFF = boomflow_ar_save_find_filter()
		errset(progn(
			axlVisibleDesign(nil)
			foreach(lyr layerList
				when(boomflow_ar_layer_exists(lyr)
					axlVisibleLayer(lyr t)
				)
			)
			axlClearSelSet()
			axlSetFindFilter(?enabled '("noall" "LINES") ?onButtons '("noall" "LINES"))
			axlAddSelectAll()
			lines = axlGetSelSet()
			axlClearSelSet()
			foreach(ln or(lines nil)
				polyList = car(errset(axlPolyFromDB(ln) nil))
				foreach(poly or(polyList nil)
					when(poly && numberp(car(errset(poly->area nil))) && greaterp(poly->area 0.0)
						verts = car(errset(poly->vertices nil))
						pts = '()
						foreach(v or(verts nil)
							pt = if(listp(v) && boomflow_ar_point_p(car(v)) then car(v) else v)
							when(boomflow_ar_point_p(pt)
								pts = cons(list(float(car(pt)) float(cadr(pt))) pts)
							)
						)
						when(length(pts) >= 3
							polysList = cons(reverse(pts) polysList)
						)
					)
				)
			)
			t
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		boomflow_ar_restore_find_filter(savedFF)
	)
	reverse(polysList)
)
)

; Collect non-RefDes silkscreen lines/texts on BOARD GEOMETRY/SILKSCREEN_*
procedure( boomflow_ar_collect_board_silk(sideStr)
let((lyr vis savedFF sel objs lineBoxes textBoxes bb oType)
	lyr = strcat("BOARD GEOMETRY/SILKSCREEN_" sideStr)
	lineBoxes = '()
	textBoxes = '()
	when(boomflow_ar_layer_exists(lyr)
		vis = car(errset(axlVisibleGet() nil))
		savedFF = boomflow_ar_save_find_filter()
		errset(progn(
			axlVisibleDesign(nil)
			axlVisibleLayer(lyr t)
			axlClearSelSet()
			axlSetFindFilter(?enabled '("noall" "LINES" "SHAPES" "TEXT") ?onButtons '("noall" "LINES" "SHAPES" "TEXT"))
			axlAddSelectAll()
			sel = axlGetSelSet()
			axlClearSelSet()
			foreach(obj or(sel nil)
				oType = car(errset(obj->objType nil))
				bb = car(errset(obj->bBox nil))
				when(boomflow_ar_bbox_p(bb)
					if(oType == "text" then
						textBoxes = cons(bb textBoxes)
					else
						; For multi-segment paths, export individual segment boxes for tighter avoidance
						if(oType == "path" && car(errset(obj->segments nil)) then
							foreach(seg obj->segments
								let((sbb)
									sbb = car(errset(seg->bBox nil))
									when(boomflow_ar_bbox_p(sbb)
										lineBoxes = cons(sbb lineBoxes)
									)
								)
							)
						else
							lineBoxes = cons(bb lineBoxes)
						)
					)
				)
			)
			t
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		boomflow_ar_restore_find_filter(savedFF)
	)
	list(reverse(lineBoxes) reverse(textBoxes))
)
)

; Write a 4-element bbox array [lx,ly,rx,ry] to port
procedure( boomflow_ar_write_box4(port bb)
	fprintf(port "[%.3f,%.3f,%.3f,%.3f]"
		float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)))
)

; ============================================================================
; Public Entrypoint 1: Export Compact Board Geometry Snapshot to JSON File
; ============================================================================

procedure( boomflow_AutoRefDes_ExportBoard(outFile @optional scopeMode)
prog((dsn unitsInfo unitsStr acc uuPerMil uuPerMm etchGroup etchLayers topEtch botEtch
      port dsnName dsnPath dsnExtents outlines cutouts maxTB tbIdx tbParam tbCount
      syms symIdx sType ref side sxy srot isFixed boxes bodyBox silkBox pinBox assyBox pCount compClass
      topPinMasks botPinMasks topViaMasks botViaMasks topSmShapes botSmShapes
      topSilkLines botSilkLines topFixedTexts botFixedTexts drills
      topBoardSilk botBoardSilk
      firstItem symCount obstCount
      selSet selTbl scopeNorm)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	unless(stringp(outFile) && strlen(outFile) > 0
		return(boomflow_ar_json_err("Invalid output file path."))
	)

	unitsInfo = or(car(errset(axlDBGetDesignUnits() nil)) '("mils" 2))
	unitsStr = if(stringp(car(unitsInfo)) then car(unitsInfo) else "mils")
	acc = if(numberp(cadr(unitsInfo)) then fix(cadr(unitsInfo)) else 2)
	uuPerMil = boomflow_ar_mil_to_uu(1.0)
	uuPerMm = boomflow_ar_mm_to_uu(1.0)
	dsnName = or(car(errset(axlCurrentDesign() nil)) "unknown")
	dsnPath = or(car(errset(axlGetDrawingName() nil)) dsnName)
	dsnExtents = car(errset(dsn->bBox nil))

	; Identify outer conductive layer names for blind/buried via filtering
	etchGroup = car(errset(axlGetParam("paramLayerGroup:ETCH") nil))
	etchLayers = or(when(etchGroup etchGroup->groupMembers) '("TOP" "BOTTOM"))
	topEtch = upperCase(or(car(etchLayers) "TOP"))
	botEtch = upperCase(or(car(last(etchLayers)) "BOTTOM"))

	; Optional selected-symbols filter
	scopeNorm = lowerCase(boomflow_ar_trim(if(stringp(scopeMode) then scopeMode else "all")))
	selTbl = nil
	when(scopeNorm == "selected"
		selTbl = makeTable("arSelSyms" nil)
		selSet = car(errset(axlGetSelSet() nil))
		foreach(obj or(selSet nil)
			when(car(errset(obj->objType nil)) == "symbol"
				let((r)
					r = boomflow_ar_trim(or(car(errset(obj->refdes nil)) ""))
					when(strlen(r) > 0 selTbl[r] = t)
				)
			)
		)
	)

	; Extract board outlines & cutouts
	outlines = boomflow_ar_extract_layer_polys('("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE"))
	cutouts = boomflow_ar_extract_layer_polys('("BOARD GEOMETRY/CUTOUT"))

	; Initialize obstacle buckets
	topPinMasks = '()
	botPinMasks = '()
	topViaMasks = '()
	botViaMasks = '()
	topSmShapes = '()
	botSmShapes = '()
	topSilkLines = '()
	botSilkLines = '()
	topFixedTexts = '()
	botFixedTexts = '()
	drills = '()

	port = outfile(outFile "w")
	unless(port
		return(boomflow_ar_json_err(strcat("Cannot open export file for writing: " outFile)))
	)

	fprintf(port "{\"design\":{")
	fprintf(port "\"designName\":%s," boomflow_ar_json_str(dsnName))
	fprintf(port "\"designPath\":%s," boomflow_ar_json_str(dsnPath))
	fprintf(port "\"units\":%s," boomflow_ar_json_str(unitsStr))
	fprintf(port "\"accuracy\":%d," acc)
	fprintf(port "\"uuPerMil\":%.6f," uuPerMil)
	fprintf(port "\"uuPerMm\":%.6f," uuPerMm)
	fprintf(port "\"extents\":")
	if(boomflow_ar_bbox_p(dsnExtents) then
		boomflow_ar_write_box4(port dsnExtents)
	else
		fprintf(port "null")
	)
	fprintf(port "},")

	; Outlines
	fprintf(port "\"outlines\":[")
	firstItem = t
	foreach(poly outlines
		unless(firstItem fprintf(port ","))
		firstItem = nil
		fprintf(port "[")
		let((fpt)
			fpt = t
			foreach(pt poly
				unless(fpt fprintf(port ","))
				fpt = nil
				fprintf(port "[%.3f,%.3f]" float(car(pt)) float(cadr(pt)))
			)
		)
		fprintf(port "]")
	)
	fprintf(port "],")

	; Cutouts
	fprintf(port "\"cutouts\":[")
	firstItem = t
	foreach(poly cutouts
		unless(firstItem fprintf(port ","))
		firstItem = nil
		fprintf(port "[")
		let((fpt)
			fpt = t
			foreach(pt poly
				unless(fpt fprintf(port ","))
				fpt = nil
				fprintf(port "[%.3f,%.3f]" float(car(pt)) float(cadr(pt)))
			)
		)
		fprintf(port "]")
	)
	fprintf(port "],")

	; TextBlocks (support up to 128 blocks so newly created TextBlocks appear)
	maxTB = car(errset(axlDBControl('maxTextBlock) nil))
	unless(numberp(maxTB) && maxTB > 0 maxTB = 64)
	when(maxTB < 64 maxTB = 64)
	when(maxTB > 128 maxTB = 128)
	fprintf(port "\"textBlocks\":[")
	firstItem = t
	tbCount = 0
	for(tbIdx 1 maxTB
		tbParam = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbIdx)) nil))
		when(tbParam && numberp(tbParam->height) && tbParam->height > 0.0 && numberp(tbParam->width) && tbParam->width > 0.0
			unless(firstItem fprintf(port ","))
			firstItem = nil
			tbCount++
			fprintf(port "{\"id\":%d,\"width\":%.4f,\"height\":%.4f,\"charSpace\":%.4f,\"photoWidth\":%.4f,\"lineSpace\":%.4f}"
				tbIdx
				float(tbParam->width)
				float(tbParam->height)
				float(or(tbParam->charSpace 0.0))
				float(or(tbParam->photoWidth 0.0))
				float(or(tbParam->lineSpace 0.0))
			)
		)
	)
	fprintf(port "],")

	; Symbols & symbol-owned obstacles (pins, package silkscreen, mechanical drills)
	syms = or(car(errset(dsn->symbols nil)) nil)
	fprintf(port "\"symbols\":[")
	firstItem = t
	symIdx = 0
	symCount = 0
	foreach(sym syms
		when(sym
			sType = upperCase(sprintf(nil "%s" or(car(errset(sym->type nil)) "")))
			ref = boomflow_ar_trim(or(car(errset(sym->refdes nil)) ""))
			side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")

			; Collect all pins from EVERY symbol (including mechanical mounting holes & fiducials!)
			foreach(pin or(car(errset(sym->pins nil)) nil)
				let((pxy prot pmir isThru pbb smTop smBot smTopBox smBotBox drillDia halfD)
					pxy = car(errset(pin->xy nil))
					prot = float(or(car(errset(pin->rotation nil)) 0.0))
					pmir = car(errset(pin->isMirrored nil))
					isThru = car(errset(pin->isThrough nil))
					pbb = car(errset(pin->bBox nil))

					; Drill hole obstacle (for NPTH / PTH mounting holes & through-hole pins)
					when(isThru && boomflow_ar_point_p(pxy)
						drillDia = car(errset(pin->definition->drillDiameter nil))
						when(numberp(drillDia) && drillDia > 0.0
							halfD = float(drillDia) / 2.0
							drills = cons(list(list(car(pxy) - halfD cadr(pxy) - halfD) list(car(pxy) + halfD cadr(pxy) + halfD)) drills)
						)
					)

					; TOP soldermask pad
					smTop = car(errset(axlDBGetPad(pin "PIN/SOLDERMASK_TOP" "REGULAR") nil))
					smTopBox = boomflow_ar_pad_world_bbox(smTop pxy prot pmir)
					if(smTopBox then
						topPinMasks = cons(list(smTopBox 1 if(isThru then 1 else 0) if(sType == "PACKAGE" && strlen(ref) > 0 then symIdx else -1)) topPinMasks)
					else
						; Fallback: copper pad on TOP if pin is on TOP or through-hole
						when((isThru || side == "TOP") && boomflow_ar_bbox_p(pbb)
							topPinMasks = cons(list(pbb 0 if(isThru then 1 else 0) if(sType == "PACKAGE" && strlen(ref) > 0 then symIdx else -1)) topPinMasks)
						)
					)

					; BOTTOM soldermask pad
					smBot = car(errset(axlDBGetPad(pin "PIN/SOLDERMASK_BOTTOM" "REGULAR") nil))
					smBotBox = boomflow_ar_pad_world_bbox(smBot pxy prot pmir)
					if(smBotBox then
						botPinMasks = cons(list(smBotBox 1 if(isThru then 1 else 0) if(sType == "PACKAGE" && strlen(ref) > 0 then symIdx else -1)) botPinMasks)
					else
						when((isThru || side == "BOTTOM") && boomflow_ar_bbox_p(pbb)
							botPinMasks = cons(list(pbb 0 if(isThru then 1 else 0) if(sType == "PACKAGE" && strlen(ref) > 0 then symIdx else -1)) botPinMasks)
						)
					)
				)
			)

			; Collect package silkscreen & non-refdes text & soldermask shapes from children
			foreach(ch or(car(errset(sym->children nil)) nil)
				let((oType lyr uLyr bb ownIdx)
					oType = car(errset(ch->objType nil))
					lyr = car(errset(ch->layer nil))
					ownIdx = if(sType == "PACKAGE" && strlen(ref) > 0 then symIdx else -1)
					when(stringp(lyr)
						uLyr = upperCase(lyr)
						bb = car(errset(ch->bBox nil))
						cond(
							(uLyr == "PACKAGE GEOMETRY/SILKSCREEN_TOP"
								if(oType == "text" then
									when(boomflow_ar_bbox_p(bb) topFixedTexts = cons(bb topFixedTexts))
								else
									if(oType == "path" && car(errset(ch->segments nil)) then
										foreach(seg ch->segments
											let((sbb)
												sbb = car(errset(seg->bBox nil))
												when(boomflow_ar_bbox_p(sbb) topSilkLines = cons(list(sbb ownIdx) topSilkLines))
											)
										)
									else
										when(boomflow_ar_bbox_p(bb) topSilkLines = cons(list(bb ownIdx) topSilkLines))
									)
								)
							)
							(uLyr == "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM"
								if(oType == "text" then
									when(boomflow_ar_bbox_p(bb) botFixedTexts = cons(bb botFixedTexts))
								else
									if(oType == "path" && car(errset(ch->segments nil)) then
										foreach(seg ch->segments
											let((sbb)
												sbb = car(errset(seg->bBox nil))
												when(boomflow_ar_bbox_p(sbb) botSilkLines = cons(list(sbb ownIdx) botSilkLines))
											)
										)
									else
										when(boomflow_ar_bbox_p(bb) botSilkLines = cons(list(bb ownIdx) botSilkLines))
									)
								)
							)
							(uLyr == "PACKAGE GEOMETRY/SOLDERMASK_TOP" && boomflow_ar_bbox_p(bb)
								topSmShapes = cons(bb topSmShapes)
							)
							(uLyr == "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM" && boomflow_ar_bbox_p(bb)
								botSmShapes = cons(bb botSmShapes)
							)
						)
					)
				)
			)

			; Emit PACKAGE symbol record
			when(sType == "PACKAGE" && strlen(ref) > 0
				sxy = or(car(errset(sym->xy nil)) '(0.0 0.0))
				srot = float(or(car(errset(sym->rotation nil)) 0.0))
				isFixed = car(errset(axlDBIsFixed(sym) nil)) != nil
				boxes = boomflow_ar_symbol_boxes(sym)
				bodyBox = nth(0 boxes)
				silkBox = nth(1 boxes)
				pinBox = nth(2 boxes)
				assyBox = nth(3 boxes)
				pCount = length(or(car(errset(sym->pins nil)) nil))
				compClass = upperCase(or(car(errset(sym->component->class nil)) ""))

				unless(firstItem fprintf(port ","))
				firstItem = nil
				fprintf(port "{\"idx\":%d,\"refdes\":%s,\"symName\":%s,\"side\":%s,\"x\":%.3f,\"y\":%.3f,\"rotation\":%.2f,\"isFixed\":%s,\"pinCount\":%d,\"compClass\":%s,\"selected\":%s,"
					symIdx
					boomflow_ar_json_str(ref)
					boomflow_ar_json_str(or(car(errset(sym->name nil)) ""))
					boomflow_ar_json_str(side)
					float(car(sxy))
					float(cadr(sxy))
					srot
					boomflow_ar_json_bool(isFixed)
					pCount
					boomflow_ar_json_str(compClass)
					boomflow_ar_json_bool(if(selTbl then selTbl[ref] != nil else t))
				)
				fprintf(port "\"bodyBox\":")
				if(boomflow_ar_bbox_p(bodyBox) then boomflow_ar_write_box4(port bodyBox) else fprintf(port "[%.3f,%.3f,%.3f,%.3f]" float(car(sxy)) float(cadr(sxy)) float(car(sxy)) float(cadr(sxy))))
				fprintf(port ",\"silkBox\":")
				if(boomflow_ar_bbox_p(silkBox) then boomflow_ar_write_box4(port silkBox) else fprintf(port "[%.3f,%.3f,%.3f,%.3f]" float(car(sxy)) float(cadr(sxy)) float(car(sxy)) float(cadr(sxy))))
				fprintf(port ",\"pinBox\":")
				if(boomflow_ar_bbox_p(pinBox) then boomflow_ar_write_box4(port pinBox) else fprintf(port "[%.3f,%.3f,%.3f,%.3f]" float(car(sxy)) float(cadr(sxy)) float(car(sxy)) float(cadr(sxy))))
				fprintf(port ",\"assyBox\":")
				if(boomflow_ar_bbox_p(assyBox) then boomflow_ar_write_box4(port assyBox) else fprintf(port "null"))

				; Attached RefDes texts (Silkscreen + Assembly)
				fprintf(port ",\"refTexts\":[")
				let((fTxt ch lyr uLyr txy trot tmir tjust ttb tbb tfixObj tfix)
					fTxt = t
					foreach(ch or(car(errset(sym->children nil)) nil)
						when(car(errset(ch->objType nil)) == "text"
							lyr = or(car(errset(ch->layer nil)) "")
							uLyr = upperCase(lyr)
							when(member(uLyr '("REF DES/SILKSCREEN_TOP" "REF DES/SILKSCREEN_BOTTOM" "REF DES/ASSEMBLY_TOP" "REF DES/ASSEMBLY_BOTTOM"))
								txy = or(car(errset(ch->xy nil)) sxy)
								trot = float(or(car(errset(ch->rotation nil)) 0.0))
								tmir = car(errset(ch->isMirrored nil)) != nil
								tjust = upperCase(or(car(errset(ch->justify nil)) "LEFT"))
								ttb = atoi(sprintf(nil "%s" or(car(errset(ch->textBlock nil)) "1")))
								tbb = car(errset(ch->bBox nil))
								tfixObj = car(errset(axlDBIsFixed(ch) nil))
								tfix = and(tfixObj tfixObj == ch)
								unless(fTxt fprintf(port ","))
								fTxt = nil
								fprintf(port "{\"layer\":%s,\"text\":%s,\"x\":%.3f,\"y\":%.3f,\"rotation\":%.2f,\"mirrored\":%s,\"justify\":%s,\"textBlock\":%d,\"isFixed\":%s,\"box\":"
									boomflow_ar_json_str(uLyr)
									boomflow_ar_json_str(or(car(errset(ch->text nil)) ref))
									float(car(txy))
									float(cadr(txy))
									trot
									boomflow_ar_json_bool(tmir)
									boomflow_ar_json_str(tjust)
									ttb
									boomflow_ar_json_bool(tfix)
								)
								if(boomflow_ar_bbox_p(tbb) then
									boomflow_ar_write_box4(port tbb)
								else
									fprintf(port "[%.3f,%.3f,%.3f,%.3f]" float(car(txy)) float(cadr(txy)) float(car(txy)) float(cadr(txy)))
								)
								fprintf(port "}")
							)
						)
					)
				)
				fprintf(port "]}")
				symIdx++
				symCount++
			)
		)
	)
	fprintf(port "],")

	; Collect Vias across all nets (with accurate tented/untented & outer-layer span detection!)
	foreach(net or(car(errset(dsn->nets nil)) nil)
		foreach(br or(car(errset(net->branches nil)) nil)
			foreach(ch or(car(errset(br->children nil)) nil)
				when(car(errset(ch->objType nil)) == "via"
					let((vxy vbb se sLyr eLyr touchesTop touchesBot smTop smBot smTopBox smBotBox)
						vxy = car(errset(ch->xy nil))
						vbb = car(errset(ch->bBox nil))
						se = car(errset(ch->startEnd nil))
						touchesTop = t
						touchesBot = t
						when(listp(se) && length(se) >= 2 && stringp(car(se)) && stringp(cadr(se))
							sLyr = upperCase(car(last(parseString(car(se) "/"))))
							eLyr = upperCase(car(last(parseString(cadr(se) "/"))))
							touchesTop = (sLyr == topEtch || eLyr == topEtch)
							touchesBot = (sLyr == botEtch || eLyr == botEtch)
						)
						when(touchesTop && boomflow_ar_bbox_p(vbb)
							smTop = car(errset(axlDBGetPad(ch "VIA CLASS/SOLDERMASK_TOP" "REGULAR") nil))
							smTopBox = boomflow_ar_pad_world_bbox(smTop vxy 0.0 nil)
							if(smTopBox then
								topViaMasks = cons(list(smTopBox 1) topViaMasks)
							else
								topViaMasks = cons(list(vbb 0) topViaMasks)
							)
						)
						when(touchesBot && boomflow_ar_bbox_p(vbb)
							smBot = car(errset(axlDBGetPad(ch "VIA CLASS/SOLDERMASK_BOTTOM" "REGULAR") nil))
							smBotBox = boomflow_ar_pad_world_bbox(smBot vxy 0.0 nil)
							if(smBotBox then
								botViaMasks = cons(list(smBotBox 1) botViaMasks)
							else
								botViaMasks = cons(list(vbb 0) botViaMasks)
							)
						)
					)
				)
			)
		)
	)

	; Board Geometry soldermask shapes
	when(boomflow_ar_layer_exists("BOARD GEOMETRY/SOLDERMASK_TOP")
		foreach(shp or(car(errset(axlDBGetShapes("BOARD GEOMETRY/SOLDERMASK_TOP") nil)) nil)
			let((bb)
				bb = car(errset(shp->bBox nil))
				when(boomflow_ar_bbox_p(bb) topSmShapes = cons(bb topSmShapes))
			)
		)
	)
	when(boomflow_ar_layer_exists("BOARD GEOMETRY/SOLDERMASK_BOTTOM")
		foreach(shp or(car(errset(axlDBGetShapes("BOARD GEOMETRY/SOLDERMASK_BOTTOM") nil)) nil)
			let((bb)
				bb = car(errset(shp->bBox nil))
				when(boomflow_ar_bbox_p(bb) botSmShapes = cons(bb botSmShapes))
			)
		)
	)

	; Board Geometry silkscreen lines & fixed texts
	topBoardSilk = boomflow_ar_collect_board_silk("TOP")
	foreach(bb car(topBoardSilk)
		topSilkLines = cons(list(bb -1) topSilkLines)
	)
	foreach(bb cadr(topBoardSilk)
		topFixedTexts = cons(bb topFixedTexts)
	)
	botBoardSilk = boomflow_ar_collect_board_silk("BOTTOM")
	foreach(bb car(botBoardSilk)
		botSilkLines = cons(list(bb -1) botSilkLines)
	)
	foreach(bb cadr(botBoardSilk)
		botFixedTexts = cons(bb botFixedTexts)
	)

	; Emit Obstacles JSON
	fprintf(port "\"obstacles\":{\"top\":{")
	fprintf(port "\"pinMasks\":[")
	firstItem = t
	foreach(it topPinMasks
		unless(firstItem fprintf(port ","))
		firstItem = nil
		let((bb)
			bb = car(it)
			fprintf(port "[%.3f,%.3f,%.3f,%.3f,%d,%d,%d]"
				float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb))
				nth(1 it) nth(2 it) nth(3 it))
		)
	)
	fprintf(port "],\"viaMasks\":[")
	firstItem = t
	foreach(it topViaMasks
		unless(firstItem fprintf(port ","))
		firstItem = nil
		let((bb)
			bb = car(it)
			fprintf(port "[%.3f,%.3f,%.3f,%.3f,%d]"
				float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)) nth(1 it))
		)
	)
	fprintf(port "],\"smShapes\":[")
	firstItem = t
	foreach(bb topSmShapes
		unless(firstItem fprintf(port ","))
		firstItem = nil
		boomflow_ar_write_box4(port bb)
	)
	fprintf(port "],\"silkLines\":[")
	firstItem = t
	foreach(it topSilkLines
		unless(firstItem fprintf(port ","))
		firstItem = nil
		let((bb)
			bb = car(it)
			fprintf(port "[%.3f,%.3f,%.3f,%.3f,%d]"
				float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)) nth(1 it))
		)
	)
	fprintf(port "],\"fixedTexts\":[")
	firstItem = t
	foreach(bb topFixedTexts
		unless(firstItem fprintf(port ","))
		firstItem = nil
		boomflow_ar_write_box4(port bb)
	)
	fprintf(port "]},\"bottom\":{")
	fprintf(port "\"pinMasks\":[")
	firstItem = t
	foreach(it botPinMasks
		unless(firstItem fprintf(port ","))
		firstItem = nil
		let((bb)
			bb = car(it)
			fprintf(port "[%.3f,%.3f,%.3f,%.3f,%d,%d,%d]"
				float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb))
				nth(1 it) nth(2 it) nth(3 it))
		)
	)
	fprintf(port "],\"viaMasks\":[")
	firstItem = t
	foreach(it botViaMasks
		unless(firstItem fprintf(port ","))
		firstItem = nil
		let((bb)
			bb = car(it)
			fprintf(port "[%.3f,%.3f,%.3f,%.3f,%d]"
				float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)) nth(1 it))
		)
	)
	fprintf(port "],\"smShapes\":[")
	firstItem = t
	foreach(bb botSmShapes
		unless(firstItem fprintf(port ","))
		firstItem = nil
		boomflow_ar_write_box4(port bb)
	)
	fprintf(port "],\"silkLines\":[")
	firstItem = t
	foreach(it botSilkLines
		unless(firstItem fprintf(port ","))
		firstItem = nil
		let((bb)
			bb = car(it)
			fprintf(port "[%.3f,%.3f,%.3f,%.3f,%d]"
				float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)) nth(1 it))
		)
	)
	fprintf(port "],\"fixedTexts\":[")
	firstItem = t
	foreach(bb botFixedTexts
		unless(firstItem fprintf(port ","))
		firstItem = nil
		boomflow_ar_write_box4(port bb)
	)
	fprintf(port "]},\"drills\":[")
	firstItem = t
	foreach(bb drills
		unless(firstItem fprintf(port ","))
		firstItem = nil
		boomflow_ar_write_box4(port bb)
	)
	fprintf(port "]}}")
	close(port)

	obstCount = length(topPinMasks) + length(botPinMasks) + length(topViaMasks) + length(botViaMasks) +
		length(topSmShapes) + length(botSmShapes) + length(topSilkLines) + length(botSilkLines) +
		length(topFixedTexts) + length(botFixedTexts) + length(drills)

	return(sprintf(nil
		"{\"ok\":true,\"designName\":%s,\"units\":%s,\"symbolCount\":%d,\"textBlockCount\":%d,\"obstacleCount\":%d,\"hasUndo\":%s,\"hasSavedView\":%s}"
		boomflow_ar_json_str(dsnName)
		boomflow_ar_json_str(unitsStr)
		symCount
		tbCount
		obstCount
		boomflow_ar_json_bool(boomflow_autorefdes_state->lastBackup != nil && boomflow_autorefdes_state->lastDesignName == dsnName)
		boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
	))
)
)

; ============================================================================
; Public Entrypoint 2: Interactive Symbol Picker (User Select)
; ============================================================================

procedure( boomflow_AutoRefDes_PickSymbols()
prog((dsn prevAppMode savedFF sel refs seen ref sType parts)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	prevAppMode = boomflow_ar_suspend_app_mode()
	savedFF = boomflow_ar_save_find_filter()
	refs = '()
	seen = makeTable("arPickSeen" nil)

	errset(progn(
		axlClearSelSet()
		axlSetFindFilter(?enabled '("noall" "SYMBOLS") ?onButtons '("noall" "SYMBOLS"))
		axlMsgPut("BoomFlow Auto RefDes: Select symbols (click or drag box), right-click Done to confirm.")
		axlSelect(?prompt "Select components for Auto RefDes placement (right-click Done when finished)")
		sel = axlGetSelSet()
		foreach(obj or(sel nil)
			when(car(errset(obj->objType nil)) == "symbol"
				sType = upperCase(sprintf(nil "%s" or(car(errset(obj->type nil)) "")))
				ref = boomflow_ar_trim(or(car(errset(obj->refdes nil)) ""))
				when(sType == "PACKAGE" && strlen(ref) > 0 && !seen[ref]
					seen[ref] = t
					refs = cons(ref refs)
				)
			)
		)
		axlClearSelSet()
		t
	) nil)

	boomflow_ar_restore_find_filter(savedFF)
	boomflow_ar_restore_app_mode(prevAppMode)

	refs = reverse(refs)
	parts = '()
	foreach(r refs
		parts = cons(boomflow_ar_json_str(r) parts)
	)
	return(strcat(
		"{\"ok\":true,\"count\":" sprintf(nil "%d" length(refs))
		",\"refdesList\":[" buildString(reverse(parts) ",") "]}"
	))
)
)

; ============================================================================
; Public Entrypoint 3: Transactional Apply Plan (with Undo Snapshot)
; ============================================================================

procedure( boomflow_ar_unfix_list(obj)
let((fixedObjs fx)
	fixedObjs = '()
	when(obj && car(errset(obj->objType nil))
		while((fx = car(errset(axlDBIsFixed(obj) nil))) != nil
			when(car(errset(axlDBDeleteProp(fx "FIXED") nil))
				fixedObjs = cons(fx fixedObjs)
			)
		)
	)
	fixedObjs
)
)

procedure( boomflow_ar_refix_list(fixedObjs)
	foreach(fx or(fixedObjs nil)
		when(fx && car(errset(fx->objType nil))
			errset(axlDBAddProp(fx '("FIXED" t)) nil)
		)
	)
	t
)

; Find attached text on exact layer under symbol
procedure( boomflow_ar_find_sym_ref_text(sym targetLayerUpper)
prog((ch lyr)
	foreach(ch or(car(errset(sym->children nil)) nil)
		when(car(errset(ch->objType nil)) == "text"
			lyr = upperCase(or(car(errset(ch->layer nil)) ""))
			when(lyr == targetLayerUpper
				return(ch)
			)
		)
	)
	return(nil)
)
)

; Save initial layer visibility & zoom box once for 1-click Restore View
procedure( boomflow_ar_save_vis_once()
	unless(boomflow_autorefdes_state->savedVis
		boomflow_autorefdes_state->savedVis = car(errset(axlVisibleGet() nil))
		boomflow_autorefdes_state->savedWinBox = car(errset(axlWindowBoxGet() nil))
	)
	t
)

; Keep Allegro view clean: hide Assembly RefDes when modifying Silkscreen (and vice versa)
procedure( boomflow_ar_sync_layer_vis(touchedSilkTop touchedSilkBot touchedAssyTop touchedAssyBot)
	cond(
		((touchedSilkTop || touchedSilkBot) && !touchedAssyTop && !touchedAssyBot
			boomflow_ar_save_vis_once()
			errset(axlVisibleLayer("REF DES/ASSEMBLY_TOP" nil) nil)
			errset(axlVisibleLayer("REF DES/ASSEMBLY_BOTTOM" nil) nil)
			when(touchedSilkTop errset(axlVisibleLayer("REF DES/SILKSCREEN_TOP" t) nil))
			when(touchedSilkBot errset(axlVisibleLayer("REF DES/SILKSCREEN_BOTTOM" t) nil))
		)
		((touchedAssyTop || touchedAssyBot) && !touchedSilkTop && !touchedSilkBot
			boomflow_ar_save_vis_once()
			errset(axlVisibleLayer("REF DES/SILKSCREEN_TOP" nil) nil)
			errset(axlVisibleLayer("REF DES/SILKSCREEN_BOTTOM" nil) nil)
			when(touchedAssyTop errset(axlVisibleLayer("REF DES/ASSEMBLY_TOP" t) nil))
			when(touchedAssyBot errset(axlVisibleLayer("REF DES/ASSEMBLY_BOTTOM" t) nil))
		)
	)
	t
)

; Parse a TextBlock ID returned by Allegro (string or number) into positive integer
procedure( boomflow_ar_parse_tb_id(rawVal)
let((id)
	id = nil
	cond(
		(fixp(rawVal) id = rawVal)
		(numberp(rawVal) id = fix(rawVal))
		(stringp(rawVal) id = atoi(boomflow_ar_trim(rawVal)))
	)
	if(fixp(id) && id > 0 then id else nil)
)
)

; Collect an exact hash table of every TextBlock ID referenced by ANY text in the design
; (symbols, board geometry, drawing formats, hidden layers) so recycling unused slots is 100% safe.
; MUST be called outside axlDBCloak.
procedure( boomflow_ar_collect_used_tb_tbl(dsn)
let((usedTbl vis savedFF sel ch sym tbId)
	usedTbl = makeTable("arUsedTb" 0)
	when(dsn
		vis = car(errset(axlVisibleGet() nil))
		savedFF = boomflow_ar_save_find_filter()
		errset(progn(
			axlVisibleDesign(t)
			axlClearSelSet()
			axlSetFindFilter(?enabled '("NOALL" "TEXT") ?onButtons '("NOALL" "TEXT"))
			axlAddSelectAll()
			sel = axlGetSelSet()
			axlClearSelSet()
			foreach(ch or(sel nil)
				tbId = boomflow_ar_parse_tb_id(car(errset(ch->textBlock nil)))
				when(tbId
					usedTbl[tbId] = usedTbl[tbId] + 1
				)
			)
			t
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		boomflow_ar_restore_find_filter(savedFF)

		; Belt-and-suspenders direct DB walk in case any symbol/board text was not selectable
		foreach(sym or(car(errset(dsn->symbols nil)) nil)
			foreach(ch or(car(errset(sym->children nil)) nil)
				when(car(errset(ch->objType nil)) == "text"
					tbId = boomflow_ar_parse_tb_id(car(errset(ch->textBlock nil)))
					when(tbId
						usedTbl[tbId] = usedTbl[tbId] + 1
					)
				)
			)
		)
		foreach(ch or(car(errset(dsn->text nil)) nil)
			when(car(errset(ch->objType nil)) == "text"
				tbId = boomflow_ar_parse_tb_id(car(errset(ch->textBlock nil)))
				when(tbId
					usedTbl[tbId] = usedTbl[tbId] + 1
				)
			)
		)
	)
	usedTbl
)
)

; Find an existing TextBlock matching dimensions within tolerance (mils), create a new one,
; or safely recycle an unused TextBlock slot when Allegro's 64-slot table is full.
; Returns list(tbIdInt createdOrRecycledBool restoreBackupOrNil) or nil
procedure( boomflow_ar_find_or_create_tb(wMil hMil csMil pwMil lsMil @optional usedTbTbl)
prog((maxTB prevMax newMax uuPerMil unitsInfo acc stepMil tol tbIdx p tw th tcs tpw tmplId
      wUu hUu csUu pwUu lsUu createdRaw createdId restoreEntry)
	uuPerMil = boomflow_ar_mil_to_uu(1.0)
	when(uuPerMil <= 0.0 uuPerMil = 1.0)
	unitsInfo = car(errset(axlDBGetDesignUnits() nil))
	acc = if(listp(unitsInfo) && numberp(cadr(unitsInfo)) then fix(cadr(unitsInfo)) else 2)
	stepMil = if(acc >= 0 then (expt(10.0 -acc) / uuPerMil) else 0.01)
	tol = max(0.15 (stepMil * 0.65))

	prevMax = car(errset(axlDBControl('maxTextBlock) nil))
	unless(numberp(prevMax) && prevMax > 0 prevMax = 64)
	maxTB = prevMax
	when(maxTB < 64 maxTB = 64)
	when(maxTB > 128 maxTB = 128)

	tmplId = 1
	for(tbIdx 1 maxTB
		p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbIdx)) nil))
		when(p && numberp(p->width) && p->width > 0.0 && numberp(p->height) && p->height > 0.0
			when(tmplId == 1 tmplId = tbIdx)
			tw = float(p->width) / uuPerMil
			th = float(p->height) / uuPerMil
			tcs = float(or(p->charSpace 0.0)) / uuPerMil
			tpw = float(or(p->photoWidth 0.0)) / uuPerMil
			when(abs(tw - wMil) <= tol && abs(th - hMil) <= tol && abs(tcs - csMil) <= tol && abs(tpw - pwMil) <= tol
				when(usedTbTbl usedTbTbl[tbIdx] = usedTbTbl[tbIdx] + 1)
				return(list(tbIdx nil nil))
			)
		)
	)

	wUu = boomflow_ar_mil_to_uu(wMil)
	hUu = boomflow_ar_mil_to_uu(hMil)
	csUu = boomflow_ar_mil_to_uu(csMil)
	pwUu = boomflow_ar_mil_to_uu(pwMil)
	lsUu = boomflow_ar_mil_to_uu(lsMil)

	; Try native append creation first (succeeds when maxTextBlock < 64)
	when(getd('axlDBTextBlockCreate)
		createdRaw = car(errset(axlDBTextBlockCreate(tmplId
			?width wUu
			?height hUu
			?charSpace csUu
			?photoWidth pwUu
			?lineSpace lsUu
		) nil))
		createdId = boomflow_ar_parse_tb_id(createdRaw)
		unless(createdId
			; Some Allegro releases return t; accept new maxTB ONLY when table actually grew
			newMax = car(errset(axlDBControl('maxTextBlock) nil))
			when(numberp(newMax) && newMax > prevMax
				p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" newMax)) nil))
				when(p && numberp(p->height) && abs(float(p->height) / uuPerMil - hMil) <= max(0.25 (stepMil * 0.80))
					createdId = newMax
				)
			)
		)
		when(createdId
			when(usedTbTbl usedTbTbl[createdId] = usedTbTbl[createdId] + 1)
			return(list(createdId t nil))
		)
	)

	; Fallback when Allegro's 64-slot TextBlock table is full:
	; safely recycle the highest-numbered UNUSED slot (preferring 64..17 before factory 16..1)
	; and record a RESTORE_TB backup entry so 1-click Undo restores its original dimensions.
	when(usedTbTbl
		tbIdx = prevMax
		while(tbIdx >= 1
			when(usedTbTbl[tbIdx] == 0
				p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbIdx)) nil))
				when(p
					restoreEntry = list(
						"RESTORE_TB"
						tbIdx
						float(or(p->width 0.0))
						float(or(p->height 0.0))
						float(or(p->charSpace 0.0))
						float(or(p->photoWidth 0.0))
						float(or(p->lineSpace 0.0))
					)
					p->width = wUu
					p->height = hUu
					p->charSpace = csUu
					p->photoWidth = pwUu
					p->lineSpace = lsUu
					when(car(errset(axlSetParam(p) nil))
						usedTbTbl[tbIdx] = 1
						return(list(tbIdx t restoreEntry))
					)
				)
			)
			tbIdx--
		)
	)
	return(nil)
)
)

; Internal batch runner executed inside axlDBCloak + transaction
procedure( boomflow_ar_execute_ops(ops symTbl @optional usedTbTbl)
let((op kind tbId p wVal hVal csVal pwVal lsVal ensured slotKey tbSlotTbl tbLookup
     resolvedTbId resolvedTbStr createdTb tbFailedCnt
     ref lyr x y rot mir just tbStr createMiss allowFix
     sym oldTxt fixedSym fixedTxt orient created changed backupList
     applied createdCnt removedCnt skippedFixed failed
     touchedSilkTop touchedSilkBot touchedAssyTop touchedAssyBot)
	backupList = '()
	applied = 0
	createdCnt = 0
	removedCnt = 0
	skippedFixed = 0
	failed = 0
	tbFailedCnt = 0
	resolvedTbId = nil
	resolvedTbStr = nil
	createdTb = nil
	tbSlotTbl = makeTable("arTbSlots" nil)
	touchedSilkTop = nil
	touchedSilkBot = nil
	touchedAssyTop = nil
	touchedAssyBot = nil

	foreach(op ops
		kind = car(op)
		cond(
			; Auto-match, create, or recycle clean TextBlock: ("TB_ENSURE" slotKey wMil hMil csMil pwMil lsMil)
			(kind == "TB_ENSURE"
				slotKey = upperCase(or(nth(1 op) "AUTO"))
				ensured = boomflow_ar_find_or_create_tb(
					float(nth(2 op))
					float(nth(3 op))
					float(nth(4 op))
					float(nth(5 op))
					float(nth(6 op))
					usedTbTbl
				)
				if(ensured then
					resolvedTbId = car(ensured)
					resolvedTbStr = sprintf(nil "%d" resolvedTbId)
					tbSlotTbl[slotKey] = resolvedTbStr
					when(cadr(ensured) createdTb = t)
					when(caddr(ensured)
						backupList = cons(caddr(ensured) backupList)
					)
				else
					tbFailedCnt++
				)
			)
			; TextBlock overwrite op: ("TB" id wMil hMil csMil pwMil lsMil)
			(kind == "TB"
				tbId = nth(1 op)
				p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbId)) nil))
				when(p
					; Record original TextBlock parameters (raw UU) for full Undo
					backupList = cons(list(
						"RESTORE_TB"
						tbId
						float(or(p->width 0.0))
						float(or(p->height 0.0))
						float(or(p->charSpace 0.0))
						float(or(p->photoWidth 0.0))
						float(or(p->lineSpace 0.0))
					) backupList)
					wVal = boomflow_ar_mil_to_uu(nth(2 op))
					hVal = boomflow_ar_mil_to_uu(nth(3 op))
					csVal = boomflow_ar_mil_to_uu(nth(4 op))
					pwVal = boomflow_ar_mil_to_uu(nth(5 op))
					lsVal = boomflow_ar_mil_to_uu(nth(6 op))
					p->width = wVal
					p->height = hVal
					p->charSpace = csVal
					p->photoWidth = pwVal
					p->lineSpace = lsVal
					errset(axlSetParam(p) nil)
					resolvedTbId = tbId
					resolvedTbStr = sprintf(nil "%d" tbId)
					tbSlotTbl["AUTO"] = resolvedTbStr
				)
			)
			; Font-only in-place update op: ("FONT" ref layer tbStr allowFix)
			(kind == "FONT"
				ref = nth(1 op)
				lyr = upperCase(nth(2 op))
				tbStr = nth(3 op)
				tbLookup = tbSlotTbl[upperCase(tbStr)]
				when(tbLookup
					tbStr = tbLookup
				)
				when(upperCase(tbStr) == "AUTO" && resolvedTbStr
					tbStr = resolvedTbStr
				)
				allowFix = nth(4 op)
				cond(
					(lyr == "REF DES/SILKSCREEN_TOP" touchedSilkTop = t)
					(lyr == "REF DES/SILKSCREEN_BOTTOM" touchedSilkBot = t)
					(lyr == "REF DES/ASSEMBLY_TOP" touchedAssyTop = t)
					(lyr == "REF DES/ASSEMBLY_BOTTOM" touchedAssyBot = t)
				)
				sym = symTbl[ref]
				if(!sym || strncmp(upperCase(tbStr) "AUTO" 4) == 0 then
					failed++
				else
					oldTxt = boomflow_ar_find_sym_ref_text(sym lyr)
					if(!oldTxt then
						failed++
					else
						let((isFixSym fixTxtObj isFixTxt oxy orot omir ojust otb otxt curTb)
							isFixSym = car(errset(axlDBIsFixed(sym) nil)) != nil
							fixTxtObj = car(errset(axlDBIsFixed(oldTxt) nil))
							isFixTxt = and(fixTxtObj fixTxtObj == oldTxt)
							if(isFixTxt && !allowFix then
								skippedFixed++
							else
								fixedSym = if(isFixSym then boomflow_ar_unfix_list(sym) else nil)
								fixedTxt = if(isFixTxt then boomflow_ar_unfix_list(oldTxt) else nil)
								oxy = or(car(errset(oldTxt->xy nil)) '(0.0 0.0))
								orot = float(or(car(errset(oldTxt->rotation nil)) 0.0))
								omir = car(errset(oldTxt->isMirrored nil)) != nil
								ojust = upperCase(or(car(errset(oldTxt->justify nil)) "LEFT"))
								otb = sprintf(nil "%s" or(car(errset(oldTxt->textBlock nil)) tbStr))
								otxt = or(car(errset(oldTxt->text nil)) ref)
								backupList = cons(list("RESTORE" ref lyr otxt float(car(oxy)) float(cadr(oxy)) orot omir ojust otb) backupList)

								changed = nil
								when(getd('axlDBChangeText)
									changed = car(errset(axlDBChangeText(oldTxt nil tbStr) nil))
									curTb = sprintf(nil "%s" or(car(errset(oldTxt->textBlock nil)) ""))
									unless(curTb == tbStr
										changed = nil
									)
								)
								if(changed then
									applied++
								else
									orient = car(errset(make_axlTextOrientation(
										?textBlock tbStr
										?rotation orot
										?mirrored omir
										?justify ojust
									) nil))
									created = when(orient
										car(errset(axlDBCreateText(otxt oxy orient lyr sym) nil))
									)
									if(created && car(created) then
										errset(axlDeleteObject(oldTxt) nil)
										applied++
									else
										failed++
									)
								)
								when(fixedTxt boomflow_ar_refix_list(fixedTxt))
								when(fixedSym boomflow_ar_refix_list(fixedSym))
							)
						)
					)
				)
			)
			; Remove silkscreen-only RefDes op (Assembly preserved, 1-click Undo ready): ("REMOVE" ref layer allowFix)
			(kind == "REMOVE"
				ref = nth(1 op)
				lyr = upperCase(nth(2 op))
				allowFix = nth(3 op)
				if(lyr == "REF DES/SILKSCREEN_TOP" || lyr == "REF DES/SILKSCREEN_BOTTOM" then
					if(lyr == "REF DES/SILKSCREEN_TOP" then touchedSilkTop = t else touchedSilkBot = t)
					sym = symTbl[ref]
					if(!sym then
						failed++
					else
						oldTxt = boomflow_ar_find_sym_ref_text(sym lyr)
						when(oldTxt
							let((isFixSym fixTxtObj isFixTxt oxy orot omir ojust otb otxt)
								isFixSym = car(errset(axlDBIsFixed(sym) nil)) != nil
								fixTxtObj = car(errset(axlDBIsFixed(oldTxt) nil))
								isFixTxt = and(fixTxtObj fixTxtObj == oldTxt)
								if(isFixTxt && !allowFix then
									skippedFixed++
								else
									fixedSym = if(isFixSym then boomflow_ar_unfix_list(sym) else nil)
									fixedTxt = if(isFixTxt then boomflow_ar_unfix_list(oldTxt) else nil)
									oxy = or(car(errset(oldTxt->xy nil)) '(0.0 0.0))
									orot = float(or(car(errset(oldTxt->rotation nil)) 0.0))
									omir = car(errset(oldTxt->isMirrored nil)) != nil
									ojust = upperCase(or(car(errset(oldTxt->justify nil)) "LEFT"))
									otb = sprintf(nil "%s" or(car(errset(oldTxt->textBlock nil)) "1"))
									otxt = or(car(errset(oldTxt->text nil)) ref)
									backupList = cons(list("RESTORE" ref lyr otxt float(car(oxy)) float(cadr(oxy)) orot omir ojust otb) backupList)
									if(car(errset(axlDeleteObject(oldTxt) nil)) then
										removedCnt++
									else
										failed++
									)
									when(fixedSym boomflow_ar_refix_list(fixedSym))
								)
							)
						)
					)
				else
					failed++
				)
			)
			; RefDes placement op: ("MOVE" ref layer x y rot mir just tbStr createMiss allowFix)
			(kind == "MOVE"
				ref = nth(1 op)
				lyr = upperCase(nth(2 op))
				x = float(nth(3 op))
				y = float(nth(4 op))
				rot = float(nth(5 op))
				mir = nth(6 op)
				just = nth(7 op)
				tbStr = nth(8 op)
				tbLookup = tbSlotTbl[upperCase(tbStr)]
				when(tbLookup
					tbStr = tbLookup
				)
				when(upperCase(tbStr) == "AUTO" && resolvedTbStr
					tbStr = resolvedTbStr
				)
				createMiss = nth(9 op)
				allowFix = nth(10 op)
				cond(
					(lyr == "REF DES/SILKSCREEN_TOP" touchedSilkTop = t)
					(lyr == "REF DES/SILKSCREEN_BOTTOM" touchedSilkBot = t)
					(lyr == "REF DES/ASSEMBLY_TOP" touchedAssyTop = t)
					(lyr == "REF DES/ASSEMBLY_BOTTOM" touchedAssyBot = t)
				)
				sym = symTbl[ref]
				if(!sym || strncmp(upperCase(tbStr) "AUTO" 4) == 0 then
					failed++
				else
					oldTxt = boomflow_ar_find_sym_ref_text(sym lyr)
					if(!oldTxt && !createMiss then
						failed++
					else
						let((isFixSym fixTxtObj isFixTxt)
							isFixSym = car(errset(axlDBIsFixed(sym) nil)) != nil
							fixTxtObj = when(oldTxt car(errset(axlDBIsFixed(oldTxt) nil)))
							isFixTxt = and(fixTxtObj fixTxtObj == oldTxt)
							if(isFixTxt && !allowFix then
								skippedFixed++
							else
								fixedSym = if(isFixSym then boomflow_ar_unfix_list(sym) else nil)
								fixedTxt = if(isFixTxt then boomflow_ar_unfix_list(oldTxt) else nil)
								; Record backup entry BEFORE mutation
								if(oldTxt then
									let((oxy orot omir ojust otb otxt)
										oxy = or(car(errset(oldTxt->xy nil)) list(x y))
										orot = float(or(car(errset(oldTxt->rotation nil)) 0.0))
										omir = car(errset(oldTxt->isMirrored nil)) != nil
										ojust = upperCase(or(car(errset(oldTxt->justify nil)) "LEFT"))
										otb = sprintf(nil "%s" or(car(errset(oldTxt->textBlock nil)) tbStr))
										otxt = or(car(errset(oldTxt->text nil)) ref)
										backupList = cons(list("RESTORE" ref lyr otxt float(car(oxy)) float(cadr(oxy)) orot omir ojust otb) backupList)
									)
								else
									backupList = cons(list("DELETE" ref lyr) backupList)
								)

								orient = car(errset(make_axlTextOrientation(
									?textBlock tbStr
									?rotation rot
									?mirrored mir
									?justify just
								) nil))
								created = when(orient
									car(errset(axlDBCreateText(
										if(oldTxt then or(car(errset(oldTxt->text nil)) ref) else ref)
										list(x y)
										orient
										lyr
										sym
									) nil))
								)
								if(created && car(created) then
									when(oldTxt
										errset(axlDeleteObject(oldTxt) nil)
									)
									if(oldTxt then applied++ else createdCnt++)
								else
									failed++
								)
								when(fixedTxt boomflow_ar_refix_list(fixedTxt))
								when(fixedSym boomflow_ar_refix_list(fixedSym))
							)
						)
					)
				)
			)
		)
	)
	list(
		applied
		createdCnt
		skippedFixed
		failed
		reverse(backupList)
		resolvedTbId
		createdTb
		list(touchedSilkTop touchedSilkBot touchedAssyTop touchedAssyBot)
		removedCnt
		tbFailedCnt
	)
)
)

procedure( boomflow_AutoRefDes_ApplyPlan(planFile)
prog((dsn dsnName port line parts kind ops hasEnsure usedTbTbl symTbl sym sType ref mark attempt res
      applied createdCnt removedCnt skippedFixed failed tbFailedCnt backupList resolvedTbId createdTb touchedFlags resolvedTbJson)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	unless(stringp(planFile) && isFile(planFile)
		return(boomflow_ar_json_err("Placement plan file not found."))
	)
	dsnName = or(car(errset(axlCurrentDesign() nil)) "unknown")

	; Parse pure-data pipe-delimited plan file
	ops = '()
	port = infile(planFile)
	unless(port
		return(boomflow_ar_json_err("Cannot open placement plan file."))
	)
	while(gets(line port)
		line = boomflow_ar_trim(line)
		when(strlen(line) > 0 && substring(line 1 1) != "#"
			parts = parseString(line "|")
			kind = upperCase(or(car(parts) ""))
			cond(
				(kind == "TB_ENSURE" && length(parts) >= 7
					ops = cons(list(
						"TB_ENSURE"
						upperCase(nth(1 parts))
						atof(nth(2 parts))
						atof(nth(3 parts))
						atof(nth(4 parts))
						atof(nth(5 parts))
						atof(nth(6 parts))
					) ops)
				)
				(kind == "TB_ENSURE" && length(parts) >= 6
					ops = cons(list(
						"TB_ENSURE"
						"AUTO"
						atof(nth(1 parts))
						atof(nth(2 parts))
						atof(nth(3 parts))
						atof(nth(4 parts))
						atof(nth(5 parts))
					) ops)
				)
				(kind == "TB" && length(parts) >= 7
					ops = cons(list(
						"TB"
						atoi(nth(1 parts))
						atof(nth(2 parts))
						atof(nth(3 parts))
						atof(nth(4 parts))
						atof(nth(5 parts))
						atof(nth(6 parts))
					) ops)
				)
				(kind == "FONT" && length(parts) >= 5
					ops = cons(list(
						"FONT"
						nth(1 parts)
						nth(2 parts)
						nth(3 parts)
						equal(nth(4 parts) "1")
					) ops)
				)
				(kind == "REMOVE" && length(parts) >= 4
					ops = cons(list(
						"REMOVE"
						nth(1 parts)
						nth(2 parts)
						equal(nth(3 parts) "1")
					) ops)
				)
				(kind == "MOVE" && length(parts) >= 11
					ops = cons(list(
						"MOVE"
						nth(1 parts)
						nth(2 parts)
						atof(nth(3 parts))
						atof(nth(4 parts))
						atof(nth(5 parts))
						equal(nth(6 parts) "1")
						upperCase(nth(7 parts))
						nth(8 parts)
						equal(nth(9 parts) "1")
						equal(nth(10 parts) "1")
					) ops)
				)
			)
		)
	)
	close(port)
	ops = reverse(ops)

	when(null(ops)
		return("{\"ok\":true,\"appliedCount\":0,\"createdCount\":0,\"removedCount\":0,\"skippedFixed\":0,\"failedCount\":0,\"resolvedTextBlock\":null,\"createdTextBlock\":false,\"canUndo\":false,\"hasSavedView\":false}")
	)

	; Build O(1) lookup table of PACKAGE symbols by refdes
	symTbl = makeTable("arSymTbl" nil)
	foreach(sym or(car(errset(dsn->symbols nil)) nil)
		when(sym
			sType = upperCase(sprintf(nil "%s" or(car(errset(sym->type nil)) "")))
			ref = boomflow_ar_trim(or(car(errset(sym->refdes nil)) ""))
			when(sType == "PACKAGE" && strlen(ref) > 0
				symTbl[ref] = sym
			)
		)
	)

	; Collect exact used TextBlock map OUTSIDE axlDBCloak whenever TB_ENSURE ops exist,
	; so full 64-slot Allegro designs can safely recycle unused slots without touching active text.
	hasEnsure = nil
	foreach(op ops
		when(car(op) == "TB_ENSURE" hasEnsure = t)
	)
	usedTbTbl = if(hasEnsure then boomflow_ar_collect_used_tb_tbl(dsn) else nil)

	; Single-transaction atomic execution
	mark = nil
	res = nil
	attempt = errset(progn(
		mark = axlDBTransactionStart()
		unless(mark error("BoomFlow AutoRefDes: failed to start DB transaction\n"))
		boomflow_autorefdes_state->tmpOps = ops
		boomflow_autorefdes_state->tmpSymTbl = symTbl
		boomflow_autorefdes_state->tmpUsedTbTbl = usedTbTbl
		boomflow_autorefdes_state->tmpRes = nil
		if(getd('axlDBCloak) then
			axlDBCloak('boomflow_ar_cloak_apply_runner() nil)
			res = boomflow_autorefdes_state->tmpRes
		else
			res = boomflow_ar_execute_ops(ops symTbl usedTbTbl)
		)
		boomflow_autorefdes_state->tmpOps = nil
		boomflow_autorefdes_state->tmpSymTbl = nil
		boomflow_autorefdes_state->tmpUsedTbTbl = nil
		boomflow_autorefdes_state->tmpRes = nil
		unless(axlDBTransactionCommit(mark)
			error("BoomFlow AutoRefDes: transaction commit failed\n")
		)
		mark = nil
		t
	) t)

	unless(attempt && res
		when(mark errset(axlDBTransactionRollback(mark) nil))
		boomflow_autorefdes_state->tmpOps = nil
		boomflow_autorefdes_state->tmpSymTbl = nil
		boomflow_autorefdes_state->tmpUsedTbTbl = nil
		boomflow_autorefdes_state->tmpRes = nil
		return(boomflow_ar_json_err("Failed to apply RefDes placements; transaction rolled back."))
	)

	applied = nth(0 res)
	createdCnt = nth(1 res)
	skippedFixed = nth(2 res)
	failed = nth(3 res)
	backupList = nth(4 res)
	resolvedTbId = nth(5 res)
	createdTb = nth(6 res)
	touchedFlags = nth(7 res)
	removedCnt = or(nth(8 res) 0)
	tbFailedCnt = or(nth(9 res) 0)

	when(applied == 0 && createdCnt == 0 && removedCnt == 0 && tbFailedCnt > 0
		return(boomflow_ar_json_err("All 64 Allegro TextBlock slots are actively in use; open TextBlock Manager to compact unused blocks or choose an existing TextBlock."))
	)

	when(backupList
		boomflow_autorefdes_state->lastBackup = backupList
		boomflow_autorefdes_state->lastDesignName = dsnName
	)

	; Hide Assembly RefDes when modifying Silkscreen (and vice versa)
	when(touchedFlags
		boomflow_ar_sync_layer_vis(
			nth(0 touchedFlags)
			nth(1 touchedFlags)
			nth(2 touchedFlags)
			nth(3 touchedFlags)
		)
	)

	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	axlMsgPut("BoomFlow Auto RefDes: updated %d, restored %d, omitted %d, skipped fixed %d." applied createdCnt removedCnt skippedFixed)

	resolvedTbJson = if(fixp(resolvedTbId) then sprintf(nil "%d" resolvedTbId) else "null")
	return(sprintf(nil
		"{\"ok\":true,\"appliedCount\":%d,\"createdCount\":%d,\"removedCount\":%d,\"skippedFixed\":%d,\"failedCount\":%d,\"resolvedTextBlock\":%s,\"createdTextBlock\":%s,\"canUndo\":%s,\"hasSavedView\":%s}"
		applied
		createdCnt
		removedCnt
		skippedFixed
		failed
		resolvedTbJson
		boomflow_ar_json_bool(createdTb)
		boomflow_ar_json_bool(backupList != nil)
		boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
	))
)
)

procedure( boomflow_ar_cloak_apply_runner()
	boomflow_autorefdes_state->tmpRes = boomflow_ar_execute_ops(
		boomflow_autorefdes_state->tmpOps
		boomflow_autorefdes_state->tmpSymTbl
		boomflow_autorefdes_state->tmpUsedTbTbl
	)
	t
)

; ============================================================================
; Public Entrypoint 4: Undo Last Apply (Single Transaction Rollback)
; ============================================================================

procedure( boomflow_ar_execute_undo(backupList symTbl)
let((entry kind tbId p ref lyr sym curTxt fixedSym fixedTxt orient created restored deleted)
	restored = 0
	deleted = 0
	foreach(entry backupList
		kind = car(entry)
		cond(
			(kind == "RESTORE_TB"
				tbId = nth(1 entry)
				p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbId)) nil))
				when(p
					p->width = float(nth(2 entry))
					p->height = float(nth(3 entry))
					p->charSpace = float(nth(4 entry))
					p->photoWidth = float(nth(5 entry))
					p->lineSpace = float(nth(6 entry))
					errset(axlSetParam(p) nil)
				)
			)
			(t
				ref = nth(1 entry)
				lyr = upperCase(nth(2 entry))
				sym = symTbl[ref]
				when(sym
					curTxt = boomflow_ar_find_sym_ref_text(sym lyr)
					fixedSym = boomflow_ar_unfix_list(sym)
					fixedTxt = when(curTxt boomflow_ar_unfix_list(curTxt))
					cond(
						(kind == "RESTORE"
							orient = car(errset(make_axlTextOrientation(
								?textBlock nth(9 entry)
								?rotation float(nth(6 entry))
								?mirrored nth(7 entry)
								?justify nth(8 entry)
							) nil))
							created = when(orient
								car(errset(axlDBCreateText(
									nth(3 entry)
									list(float(nth(4 entry)) float(nth(5 entry)))
									orient
									lyr
									sym
								) nil))
							)
							when(created && car(created)
								when(curTxt errset(axlDeleteObject(curTxt) nil))
								restored++
							)
						)
						(kind == "DELETE"
							when(curTxt
								errset(axlDeleteObject(curTxt) nil)
								deleted++
							)
						)
					)
					when(fixedTxt boomflow_ar_refix_list(fixedTxt))
					when(fixedSym boomflow_ar_refix_list(fixedSym))
				)
			)
		)
	)
	list(restored deleted)
)
)

procedure( boomflow_ar_cloak_undo_runner()
	boomflow_autorefdes_state->tmpUndoRes = boomflow_ar_execute_undo(
		boomflow_autorefdes_state->tmpUndoBackup
		boomflow_autorefdes_state->tmpUndoSymTbl
	)
	t
)

procedure( boomflow_AutoRefDes_UndoLast()
prog((dsn dsnName backupList symTbl sym sType ref mark attempt res restored deleted)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	dsnName = or(car(errset(axlCurrentDesign() nil)) "unknown")
	backupList = boomflow_autorefdes_state->lastBackup
	unless(backupList
		return(boomflow_ar_json_err("No recent Auto RefDes placement to undo."))
	)
	unless(boomflow_autorefdes_state->lastDesignName == dsnName
		return(boomflow_ar_json_err("Last Auto RefDes undo snapshot belongs to another design."))
	)

	symTbl = makeTable("arUndoSymTbl" nil)
	foreach(sym or(car(errset(dsn->symbols nil)) nil)
		when(sym
			sType = upperCase(sprintf(nil "%s" or(car(errset(sym->type nil)) "")))
			ref = boomflow_ar_trim(or(car(errset(sym->refdes nil)) ""))
			when(sType == "PACKAGE" && strlen(ref) > 0
				symTbl[ref] = sym
			)
		)
	)

	mark = nil
	res = nil
	attempt = errset(progn(
		mark = axlDBTransactionStart()
		unless(mark error("BoomFlow AutoRefDes: undo transaction start failed\n"))
		boomflow_autorefdes_state->tmpUndoBackup = backupList
		boomflow_autorefdes_state->tmpUndoSymTbl = symTbl
		boomflow_autorefdes_state->tmpUndoRes = nil
		if(getd('axlDBCloak) then
			axlDBCloak('boomflow_ar_cloak_undo_runner() nil)
			res = boomflow_autorefdes_state->tmpUndoRes
		else
			res = boomflow_ar_execute_undo(backupList symTbl)
		)
		boomflow_autorefdes_state->tmpUndoBackup = nil
		boomflow_autorefdes_state->tmpUndoSymTbl = nil
		boomflow_autorefdes_state->tmpUndoRes = nil
		unless(axlDBTransactionCommit(mark)
			error("BoomFlow AutoRefDes: undo commit failed\n")
		)
		mark = nil
		t
	) t)

	unless(attempt && res
		when(mark errset(axlDBTransactionRollback(mark) nil))
		boomflow_autorefdes_state->tmpUndoBackup = nil
		boomflow_autorefdes_state->tmpUndoSymTbl = nil
		boomflow_autorefdes_state->tmpUndoRes = nil
		return(boomflow_ar_json_err("Undo failed; transaction rolled back."))
	)

	restored = nth(0 res)
	deleted = nth(1 res)
	boomflow_autorefdes_state->lastBackup = nil
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	axlMsgPut("BoomFlow Auto RefDes: restored %d RefDes (removed %d newly created)." restored deleted)
	return(sprintf(nil
		"{\"ok\":true,\"restoredCount\":%d,\"deletedCreatedCount\":%d,\"canUndo\":false}"
		restored deleted
	))
)
)

; ============================================================================
; Public Entrypoint 5: Focus Component & RefDes in Allegro
; ============================================================================

procedure( boomflow_AutoRefDes_Focus(refdesStr sideStr xVal yVal autoSwitchLayer @optional (targetLayerStr "SILK"))
prog((dsn targetRef side isAssy sym foundSym txt lyr pad wBox)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	targetRef = boomflow_ar_trim(if(stringp(refdesStr) then refdesStr else ""))
	side = upperCase(boomflow_ar_trim(if(stringp(sideStr) then sideStr else "TOP")))
	isAssy = and(stringp(targetLayerStr) index(upperCase(targetLayerStr) "ASSEMBLY") != nil)

	; Save initial visibility once for restore
	boomflow_ar_save_vis_once()

	when(boomflow_ar_to_bool(autoSwitchLayer t)
		errset(progn(
			axlVisibleDesign(nil)
			axlVisibleLayer("BOARD GEOMETRY/DESIGN_OUTLINE" t)
			axlVisibleLayer("BOARD GEOMETRY/OUTLINE" t)
			if(isAssy then
				if(side == "BOTTOM" then
					axlVisibleLayer("PIN/BOTTOM" t)
					axlVisibleLayer("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" t)
					axlVisibleLayer("PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM" t)
					axlVisibleLayer("REF DES/ASSEMBLY_BOTTOM" t)
				else
					axlVisibleLayer("PIN/TOP" t)
					axlVisibleLayer("PACKAGE GEOMETRY/ASSEMBLY_TOP" t)
					axlVisibleLayer("PACKAGE GEOMETRY/PLACE_BOUND_TOP" t)
					axlVisibleLayer("REF DES/ASSEMBLY_TOP" t)
				)
			else
				; Silkscreen mode: clean view without Vias or PLACE_BOUND (NEVER show Assembly RefDes)
				if(side == "BOTTOM" then
					axlVisibleLayer("PIN/BOTTOM" t)
					axlVisibleLayer("PIN/SOLDERMASK_BOTTOM" t)
					axlVisibleLayer("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" t)
					axlVisibleLayer("BOARD GEOMETRY/SILKSCREEN_BOTTOM" t)
					axlVisibleLayer("REF DES/SILKSCREEN_BOTTOM" t)
				else
					axlVisibleLayer("PIN/TOP" t)
					axlVisibleLayer("PIN/SOLDERMASK_TOP" t)
					axlVisibleLayer("PACKAGE GEOMETRY/SILKSCREEN_TOP" t)
					axlVisibleLayer("BOARD GEOMETRY/SILKSCREEN_TOP" t)
					axlVisibleLayer("REF DES/SILKSCREEN_TOP" t)
				)
			)
			when(boomflow_ar_layer_exists("BOARD GEOMETRY/BF_AUTOREF_LINK")
				when(boomflow_autorefdes_state->linkSide && boomflow_autorefdes_state->linkSide != "OFF"
					axlVisibleLayer("BOARD GEOMETRY/BF_AUTOREF_LINK" t)
				)
			)
			t
		) nil)
	)

	; Clear old highlights and highlight target symbol + refdes
	errset(axlClearDynamics() nil)
	when(boomflow_autorefdes_state->highlightedRef
		errset(axlDehighlightObject(axlDBGetDesign()->symbols) nil)
	)

	foundSym = nil
	when(strlen(targetRef) > 0
		foreach(sym or(car(errset(dsn->symbols nil)) nil)
			when(!foundSym && sym && boomflow_ar_trim(or(car(errset(sym->refdes nil)) "")) == targetRef
				foundSym = sym
			)
		)
	)
	when(foundSym
		errset(axlHighlightObject(foundSym t) nil)
		boomflow_autorefdes_state->highlightedRef = targetRef
		lyr = strcat(if(isAssy then "REF DES/ASSEMBLY_" else "REF DES/SILKSCREEN_") side)
		txt = boomflow_ar_find_sym_ref_text(foundSym lyr)
		when(txt errset(axlHighlightObject(txt t) nil))
	)

	pad = boomflow_ar_mil_to_uu(260.0)
	if(numberp(xVal) && numberp(yVal) then
		wBox = list(list(float(xVal) - pad float(yVal) - pad) list(float(xVal) + pad float(yVal) + pad))
		errset(axlWindowBoxSet(wBox) nil)
	else
		when(foundSym && boomflow_ar_bbox_p(foundSym->bBox)
			errset(axlZoomToDbid(foundSym t) nil)
		)
	)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	return(sprintf(nil
		"{\"ok\":true,\"found\":%s,\"hasSavedView\":%s}"
		boomflow_ar_json_bool(foundSym != nil)
		boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
	))
)
)

; ============================================================================
; Public Entrypoint 6: RefDes-to-Component Guide Links Overlay + Clear
; ============================================================================

procedure( boomflow_ar_delete_link_lines()
let((cnt overlayLayer vis savedFF sel)
	cnt = 0
	overlayLayer = "BOARD GEOMETRY/BF_AUTOREF_LINK"
	when(boomflow_ar_layer_exists(overlayLayer)
		vis = car(errset(axlVisibleGet() nil))
		savedFF = boomflow_ar_save_find_filter()
		errset(progn(
			axlVisibleDesign(nil)
			axlVisibleLayer(overlayLayer t)
			axlClearSelSet()
			axlSetFindFilter(?enabled '("noall" "LINES" "LINESEGS") ?onButtons '("noall" "LINES" "LINESEGS"))
			axlAddSelectAll()
			sel = axlGetSelSet()
			axlClearSelSet()
			when(sel
				cnt = length(sel)
				axlDeleteObject(sel)
			)
			t
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		boomflow_ar_restore_find_filter(savedFF)
	)
	boomflow_autorefdes_state->linkSide = "OFF"
	cnt
)
)

procedure( boomflow_AutoRefDes_ToggleLinks(sideStr)
prog((dsn side overlayLayer cnt wUU wantTop wantBot sym sType ref boxes symCtr ch lyr uLyr txtCtr)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	side = upperCase(boomflow_ar_trim(if(stringp(sideStr) then sideStr else "OFF")))
	boomflow_ar_delete_link_lines()

	when(side == "OFF" || side == "" || side == "NONE"
		errset(axlVisibleUpdate(t) nil)
		errset(axlFlushDisplay() nil)
		return("{\"ok\":true,\"side\":\"OFF\",\"linkCount\":0}")
	)

	wantTop = (side == "TOP" || side == "BOTH")
	wantBot = (side == "BOTTOM" || side == "BOTH")
	boomflow_ar_sync_layer_vis(wantTop wantBot nil nil)
	overlayLayer = "BOARD GEOMETRY/BF_AUTOREF_LINK"
	unless(boomflow_ar_layer_exists(overlayLayer)
		errset(axlLayerCreateNonConductor(overlayLayer) nil)
	)
	errset(axlVisibleLayer(overlayLayer t) nil)

	cnt = 0
	wUU = boomflow_ar_mil_to_uu(2.0)
	foreach(sym or(car(errset(dsn->symbols nil)) nil)
		when(sym
			sType = upperCase(sprintf(nil "%s" or(car(errset(sym->type nil)) "")))
			ref = boomflow_ar_trim(or(car(errset(sym->refdes nil)) ""))
			when(sType == "PACKAGE" && strlen(ref) > 0
				boxes = boomflow_ar_symbol_boxes(sym)
				symCtr = or(boomflow_ar_bbox_center(nth(0 boxes)) car(errset(sym->xy nil)))
				when(boomflow_ar_point_p(symCtr)
					foreach(ch or(car(errset(sym->children nil)) nil)
						when(car(errset(ch->objType nil)) == "text"
							lyr = or(car(errset(ch->layer nil)) "")
							uLyr = upperCase(lyr)
							when((wantTop && uLyr == "REF DES/SILKSCREEN_TOP") ||
							     (wantBot && uLyr == "REF DES/SILKSCREEN_BOTTOM")
								txtCtr = or(boomflow_ar_bbox_center(car(errset(ch->bBox nil))) car(errset(ch->xy nil)))
								when(boomflow_ar_point_p(txtCtr) && boomflow_ar_dist(symCtr txtCtr) > boomflow_ar_mil_to_uu(1.0)
									when(car(errset(axlDBCreateLine(list(symCtr txtCtr) wUU overlayLayer) nil))
										cnt++
									)
								)
							)
						)
					)
				)
			)
		)
	)
	boomflow_autorefdes_state->linkSide = side
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	return(sprintf(nil "{\"ok\":true,\"side\":%s,\"linkCount\":%d}" boomflow_ar_json_str(side) cnt))
)
)

; Safely toggle a layer only if it exists in the active board
procedure( boomflow_ar_vis_layer_safe(layerName flag)
	when(boomflow_ar_layer_exists(layerName)
		errset(axlVisibleLayer(layerName flag) nil)
	)
	t
)

; Public Entrypoint 6B: Sync Allegro Layer Visibility to Active Preset / Target Layer
; targetLayerKey: "silk_top" | "silk_bottom" | "silk_both" | "assy_top" | "assy_bottom" | "assy_both"
procedure( boomflow_AutoRefDes_SyncLayerView(targetLayerKey)
prog((dsn key isAssy wantTop wantBot etchGroup etchLayers topEtch botEtch sidePairs pair side etchSide)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	key = lowerCase(boomflow_ar_trim(if(stringp(targetLayerKey) then targetLayerKey else "silk_top")))
	isAssy = (strncmp(key "assy_" 5) == 0)
	wantTop = (key == "silk_top" || key == "silk_both" || key == "assy_top" || key == "assy_both")
	wantBot = (key == "silk_bottom" || key == "silk_both" || key == "assy_bottom" || key == "assy_both")
	unless(wantTop || wantBot
		wantTop = t
		key = if(isAssy then "assy_top" else "silk_top")
	)

	; Resolve outer conductive layer names (handles renamed TOP/BOTTOM etch subclasses)
	etchGroup = car(errset(axlGetParam("paramLayerGroup:ETCH") nil))
	etchLayers = or(when(etchGroup etchGroup->groupMembers) '("TOP" "BOTTOM"))
	topEtch = upperCase(or(car(etchLayers) "TOP"))
	botEtch = upperCase(or(car(last(etchLayers)) "BOTTOM"))

	; Save initial visibility once so 1-click Restore View returns exact original state
	boomflow_ar_save_vis_once()

	sidePairs = '()
	when(wantTop sidePairs = cons(list("TOP" topEtch) sidePairs))
	when(wantBot sidePairs = cons(list("BOTTOM" botEtch) sidePairs))
	sidePairs = reverse(sidePairs)

	errset(progn(
		axlVisibleDesign(nil)
		; Board outline & cutouts for spatial context
		boomflow_ar_vis_layer_safe("BOARD GEOMETRY/DESIGN_OUTLINE" t)
		boomflow_ar_vis_layer_safe("BOARD GEOMETRY/OUTLINE" t)
		boomflow_ar_vis_layer_safe("BOARD GEOMETRY/CUTOUT" t)

		foreach(pair sidePairs
			side = car(pair)
			etchSide = cadr(pair)
			if(isAssy then
				; Optimal Assembly Drawing View (ADT / ADB)
				boomflow_ar_vis_layer_safe(strcat("REF DES/ASSEMBLY_" side) t)
				boomflow_ar_vis_layer_safe(strcat("PACKAGE GEOMETRY/ASSEMBLY_" side) t)
				boomflow_ar_vis_layer_safe(strcat("BOARD GEOMETRY/ASSEMBLY_" side) t)
				boomflow_ar_vis_layer_safe(strcat("PACKAGE GEOMETRY/PLACE_BOUND_" side) t)
				boomflow_ar_vis_layer_safe(strcat("PIN/" etchSide) t)
			else
				; Clean Silkscreen Placement View (Silk + Pads/Soldermask + Outline; no Vias or PLACE_BOUND)
				boomflow_ar_vis_layer_safe(strcat("REF DES/SILKSCREEN_" side) t)
				boomflow_ar_vis_layer_safe(strcat("PACKAGE GEOMETRY/SILKSCREEN_" side) t)
				boomflow_ar_vis_layer_safe(strcat("BOARD GEOMETRY/SILKSCREEN_" side) t)
				boomflow_ar_vis_layer_safe(strcat("PIN/" etchSide) t)
				boomflow_ar_vis_layer_safe(strcat("PIN/SOLDERMASK_" side) t)
				boomflow_ar_vis_layer_safe(strcat("PACKAGE GEOMETRY/SOLDERMASK_" side) t)
				boomflow_ar_vis_layer_safe(strcat("BOARD GEOMETRY/SOLDERMASK_" side) t)
			)
		)

		; Keep guide link overlay visible if currently enabled in Silkscreen mode
		when(!isAssy && boomflow_autorefdes_state->linkSide && boomflow_autorefdes_state->linkSide != "OFF"
			boomflow_ar_vis_layer_safe("BOARD GEOMETRY/BF_AUTOREF_LINK" t)
		)
		t
	) nil)

	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	return(sprintf(nil
		"{\"ok\":true,\"targetLayer\":%s,\"hasSavedView\":%s}"
		boomflow_ar_json_str(key)
		boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
	))
)
)

procedure( boomflow_AutoRefDes_ClearOverlay(restoreViewFlag)
let((removed restored)
	removed = boomflow_ar_delete_link_lines()
	when(boomflow_autorefdes_state->highlightedRef
		errset(axlDehighlightObject(axlDBGetDesign()->symbols) nil)
		boomflow_autorefdes_state->highlightedRef = nil
	)
	restored = nil
	when(boomflow_ar_to_bool(restoreViewFlag nil) && boomflow_autorefdes_state->savedVis
		errset(axlVisibleSet(boomflow_autorefdes_state->savedVis) nil)
		when(boomflow_autorefdes_state->savedWinBox
			errset(axlWindowBoxSet(boomflow_autorefdes_state->savedWinBox) nil)
		)
		boomflow_autorefdes_state->savedVis = nil
		boomflow_autorefdes_state->savedWinBox = nil
		restored = t
	)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	sprintf(nil
		"{\"ok\":true,\"removedLinks\":%d,\"restoredView\":%s,\"hasSavedView\":%s}"
		removed
		boomflow_ar_json_bool(restored)
		boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
	)
)
)

; ============================================================================
; Public Entrypoint 7: Create or Update Board TextBlock (Unit-Safe)
; ============================================================================

procedure( boomflow_AutoRefDes_UpsertTextBlock(tbId wMil hMil csMil pwMil lsMil)
prog((dsn targetId wVal hVal csVal pwVal lsVal usedTbTbl prevMax newMax tbIdx mark attempt p createdRaw createdId isCreated)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	targetId = if(numberp(tbId) then fix(tbId) else 0)
	wVal = boomflow_ar_mil_to_uu(float(wMil))
	hVal = boomflow_ar_mil_to_uu(float(hMil))
	csVal = boomflow_ar_mil_to_uu(float(csMil))
	pwVal = boomflow_ar_mil_to_uu(float(pwMil))
	lsVal = boomflow_ar_mil_to_uu(float(lsMil))
	when(wVal <= 0.0 || hVal <= 0.0
		return(boomflow_ar_json_err("TextBlock width and height must be positive."))
	)

	usedTbTbl = if(targetId <= 0 then boomflow_ar_collect_used_tb_tbl(dsn) else nil)
	prevMax = or(car(errset(axlDBControl('maxTextBlock) nil)) 64)

	createdId = nil
	isCreated = nil
	mark = nil
	attempt = errset(progn(
		mark = axlDBTransactionStart()
		unless(mark error("BoomFlow AutoRefDes: failed to start TextBlock transaction\n"))
		if(targetId <= 0 then
			when(getd('axlDBTextBlockCreate)
				createdRaw = car(errset(axlDBTextBlockCreate(1
					?width wVal
					?height hVal
					?charSpace csVal
					?photoWidth pwVal
					?lineSpace lsVal
				) nil))
				createdId = boomflow_ar_parse_tb_id(createdRaw)
				unless(createdId
					newMax = car(errset(axlDBControl('maxTextBlock) nil))
					when(numberp(newMax) && newMax > prevMax
						createdId = newMax
					)
				)
			)
			; Recycle highest unused TextBlock slot if Allegro's 64-slot table is full
			unless(createdId
				tbIdx = prevMax
				while(tbIdx >= 1 && !createdId
					when(usedTbTbl && usedTbTbl[tbIdx] == 0
						p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbIdx)) nil))
						when(p
							p->width = wVal
							p->height = hVal
							p->charSpace = csVal
							p->photoWidth = pwVal
							p->lineSpace = lsVal
							when(car(errset(axlSetParam(p) nil))
								createdId = tbIdx
							)
						)
					)
					tbIdx--
				)
			)
			unless(fixp(createdId) && createdId > 0
				error("BoomFlow AutoRefDes: all 64 TextBlock slots are in use.\n")
			)
			isCreated = t
		else
			p = axlGetParam(sprintf(nil "paramTextBlock:%d" targetId))
			unless(p
				error(sprintf(nil "BoomFlow AutoRefDes: TextBlock #%d does not exist.\n" targetId))
			)
			p->width = wVal
			p->height = hVal
			p->charSpace = csVal
			p->photoWidth = pwVal
			p->lineSpace = lsVal
			axlSetParam(p)
			createdId = targetId
			isCreated = nil
		)
		unless(axlDBTransactionCommit(mark)
			error("BoomFlow AutoRefDes: TextBlock transaction commit failed\n")
		)
		mark = nil
		t
	) t)

	unless(attempt && createdId
		when(mark errset(axlDBTransactionRollback(mark) nil))
		return(boomflow_ar_json_err("Failed to save TextBlock parameters in Allegro (all 64 TextBlocks may be in use)."))
	)

	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	axlMsgPut("BoomFlow Auto RefDes: %s TextBlock #%d (%.1fx%.1f / PW %.1f mil)."
		if(isCreated then "created" else "updated")
		createdId float(wMil) float(hMil) float(pwMil))

	return(sprintf(nil
		"{\"ok\":true,\"id\":%d,\"created\":%s}"
		createdId
		boomflow_ar_json_bool(isCreated)
	))
)
)

; ============================================================================
; Public Entrypoint 8: Compact Unused Board TextBlocks
; ============================================================================

procedure( boomflow_AutoRefDes_CompactTextBlocks()
prog((dsn beforeCnt afterCnt removed mark attempt)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	unless(getd('axlDBTextBlockCompact)
		return(boomflow_ar_json_err("axlDBTextBlockCompact is not available in this Allegro version."))
	)

	beforeCnt = or(car(errset(axlDBControl('maxTextBlock) nil)) 0)
	mark = nil
	attempt = errset(progn(
		mark = axlDBTransactionStart()
		unless(mark error("BoomFlow AutoRefDes: failed to start compact transaction\n"))
		axlDBTextBlockCompact(t)
		unless(axlDBTransactionCommit(mark)
			error("BoomFlow AutoRefDes: compact transaction commit failed\n")
		)
		mark = nil
		t
	) t)

	unless(attempt
		when(mark errset(axlDBTransactionRollback(mark) nil))
		return(boomflow_ar_json_err("Failed to compact unused TextBlocks."))
	)

	afterCnt = or(car(errset(axlDBControl('maxTextBlock) nil)) beforeCnt)
	removed = max(0 (beforeCnt - afterCnt))
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	axlMsgPut("BoomFlow Auto RefDes: compacted unused TextBlocks (%d -> %d)." beforeCnt afterCnt)

	return(sprintf(nil "{\"ok\":true,\"removedCount\":%d}" removed))
)
)

; ============================================================================
; Section 9: DianLuJL-Style Native Allegro RefDes Placement Engine
;   - DljlChangeLayer: switch visibility & detect unit/textBlocks/recommended
;   - DljlAutoPlace:   Center ("center") or 4-Side Polygon Collision ("around")
;   - DljlLocatePlace: zoom to RefDes + interactive rubberband drag & 'r' rotate
;   - DljlUpdateUnplaced: auto-prune RefDes manually moved outside symbol body
;   - DljlOpenTextSetup / DljlExit: native "define text" & clean exit
; ============================================================================

procedure( boomflow_ar_dljl_resolve_layer(layerSel)
let((sel dsn silkCnt assyCnt valPrefix sym ch lyr uLyr)
	sel = boomflow_ar_trim(if(stringp(layerSel) then layerSel else "Ref_Silk_Top"))
	case(sel
		("Ref_Silk_Top" "REF DES/SILKSCREEN_TOP")
		("Ref_Silk_Bot" "REF DES/SILKSCREEN_BOTTOM")
		("Ref_Ass_Top" "REF DES/ASSEMBLY_TOP")
		("Ref_Ass_Bot" "REF DES/ASSEMBLY_BOTTOM")
		(("Value_Top" "Value_Bot")
			dsn = car(errset(axlDBGetDesign() nil))
			silkCnt = 0
			assyCnt = 0
			when(dsn
				foreach(sym or(car(errset(dsn->symbols nil)) nil)
					foreach(ch or(car(errset(sym->children nil)) nil)
						lyr = car(errset(ch->layer nil))
						when(stringp(lyr)
							uLyr = upperCase(lyr)
							cond(
								(strncmp(uLyr "COMPONENT VALUE/SILKSCREEN_" 27) == 0 silkCnt++)
								(strncmp(uLyr "COMPONENT VALUE/ASSEMBLY_" 25) == 0 assyCnt++)
							)
						)
					)
				)
			)
			valPrefix = if(silkCnt >= assyCnt then "COMPONENT VALUE/SILKSCREEN_" else "COMPONENT VALUE/ASSEMBLY_")
			if(sel == "Value_Bot" then strcat(valPrefix "BOTTOM") else strcat(valPrefix "TOP"))
		)
		(t "REF DES/SILKSCREEN_TOP")
	)
)
)

procedure( boomflow_ar_dljl_layer_side(silkLayer)
let((parts)
	parts = parseString(upperCase(if(stringp(silkLayer) then silkLayer else "")) "_")
	if(member("BOTTOM" parts) then "BOTTOM" else "TOP")
)
)

; Exact DianLuJL layer visibility switch (saves initial visibility once for Restore View)
procedure( boomflow_ar_dljl_apply_vis(silkLayer)
let((side baseLayers lyr)
	boomflow_ar_save_vis_once()
	side = boomflow_ar_dljl_layer_side(silkLayer)
	errset(progn(
		axlVisibleDesign(nil)
		when(boomflow_ar_layer_exists(silkLayer)
			axlVisibleLayer(silkLayer t)
		)
		baseLayers = list(
			"BOARD GEOMETRY/SILKSCREEN_"
			"PIN/"
			"PIN/SOLDERMASK_"
			"PACKAGE GEOMETRY/SILKSCREEN_"
			"PACKAGE GEOMETRY/SOLDERMASK_"
		)
		foreach(base baseLayers
			lyr = strcat(base side)
			when(boomflow_ar_layer_exists(lyr)
				axlVisibleLayer(lyr t)
			)
		)
		when(boomflow_ar_layer_exists("BOARD GEOMETRY/OUTLINE")
			axlVisibleLayer("BOARD GEOMETRY/OUTLINE" t)
		)
		t
	) nil)
	errset(axlVisibleUpdate(t) nil)
	t
)
)

; Collect TextBlock metadata + usage counts + most common TextBlock on target layer
procedure( boomflow_ar_dljl_collect_tb_info(silkLayer)
let((dsn uTarget cntTbl sym ch oType lyr tbId totalCnt maxTB tbIdx p
     uuPerMil wUu hUu csUu pwUu lsUu wMil hMil csMil pwMil lsMil
     bestId bestCnt tbJsonList recJson)
	dsn = car(errset(axlDBGetDesign() nil))
	uTarget = upperCase(silkLayer)
	cntTbl = makeTable("arDljlTbCnt" 0)
	totalCnt = 0
	when(dsn
		foreach(sym or(car(errset(dsn->symbols nil)) nil)
			when(sym && stringp(car(errset(sym->refdes nil))) && strlen(boomflow_ar_trim(sym->refdes)) > 0
				foreach(ch or(car(errset(sym->children nil)) nil)
					when(car(errset(ch->objType nil)) == "text"
						lyr = upperCase(or(car(errset(ch->layer nil)) ""))
						when(lyr == uTarget
							totalCnt++
							tbId = boomflow_ar_parse_tb_id(car(errset(ch->textBlock nil)))
							when(tbId
								cntTbl[tbId] = cntTbl[tbId] + 1
							)
						)
					)
				)
			)
		)
	)

	maxTB = car(errset(axlDBControl('maxTextBlock) nil))
	unless(fixp(maxTB) && maxTB > 0 maxTB = 16)
	when(maxTB > 128 maxTB = 128)
	uuPerMil = boomflow_ar_mil_to_uu(1.0)
	when(uuPerMil <= 0.0 uuPerMil = 1.0)

	bestId = nil
	bestCnt = 0
	tbJsonList = '()
	for(tbIdx 1 maxTB
		p = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" tbIdx)) nil))
		when(p && numberp(p->width) && p->width > 0.0 && numberp(p->height) && p->height > 0.0
			wUu = float(p->width)
			hUu = float(p->height)
			csUu = float(or(p->charSpace 0.0))
			pwUu = float(or(p->photoWidth 0.0))
			lsUu = float(or(p->lineSpace 0.0))
			wMil = wUu / uuPerMil
			hMil = hUu / uuPerMil
			csMil = csUu / uuPerMil
			pwMil = pwUu / uuPerMil
			lsMil = lsUu / uuPerMil
			when(cntTbl[tbIdx] > bestCnt
				bestCnt = cntTbl[tbIdx]
				bestId = tbIdx
			)
			tbJsonList = cons(sprintf(nil
				"{\"id\":%d,\"widthUu\":%.4f,\"heightUu\":%.4f,\"charSpaceUu\":%.4f,\"photoWidthUu\":%.4f,\"lineSpaceUu\":%.4f,\"widthMil\":%.3f,\"heightMil\":%.3f,\"photoWidthMil\":%.3f,\"charSpaceMil\":%.3f,\"lineSpaceMil\":%.3f,\"refdesCount\":%d}"
				tbIdx wUu hUu csUu pwUu lsUu wMil hMil pwMil csMil lsMil cntTbl[tbIdx]
			) tbJsonList)
		)
	)
	recJson = if(fixp(bestId) then sprintf(nil "%d" bestId) else "null")
	list(
		maxTB
		totalCnt
		recJson
		strcat("[" buildString(reverse(tbJsonList) ",") "]")
	)
)
)

procedure( boomflow_AutoRefDes_DljlChangeLayer(layerSel)
prog((dsn dsnName sel silkLayer unitsInfo unitStr defaultGap tbInfo maxTB totalCnt recJson tbArrJson hasUndo)
	errset(axlFinishEnterFun() nil)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	dsnName = or(car(errset(axlCurrentDesign() nil)) "unknown")
	sel = boomflow_ar_trim(if(stringp(layerSel) then layerSel else "Ref_Silk_Top"))
	silkLayer = boomflow_ar_dljl_resolve_layer(sel)
	boomflow_ar_dljl_apply_vis(silkLayer)
	errset(axlFlushDisplay() nil)

	unitsInfo = car(errset(axlDBGetDesignUnits() nil))
	unitStr = if(listp(unitsInfo) && stringp(car(unitsInfo)) then car(unitsInfo) else "mils")
	when(unitStr == "millimeters"
		unitStr = "mm"
	)
	defaultGap = cond(
		(unitStr == "mils" 6.0)
		(unitStr == "mm" 0.15)
		(t boomflow_ar_mil_to_uu(6.0))
	)

	tbInfo = boomflow_ar_dljl_collect_tb_info(silkLayer)
	maxTB = nth(0 tbInfo)
	totalCnt = nth(1 tbInfo)
	recJson = nth(2 tbInfo)
	tbArrJson = nth(3 tbInfo)
	hasUndo = and(boomflow_autorefdes_state->lastBackup != nil boomflow_autorefdes_state->lastDesignName == dsnName)

	return(strcat(
		"{\"ok\":true"
		",\"designName\":" boomflow_ar_json_str(dsnName)
		",\"layerSel\":" boomflow_ar_json_str(sel)
		",\"silkLayer\":" boomflow_ar_json_str(silkLayer)
		",\"unit\":" boomflow_ar_json_str(unitStr)
		",\"defaultGap\":" sprintf(nil "%.4f" float(defaultGap))
		",\"maxTextBlock\":" sprintf(nil "%d" maxTB)
		",\"recommendedBlock\":" recJson
		",\"totalCount\":" sprintf(nil "%d" totalCnt)
		",\"hasUndo\":" boomflow_ar_json_bool(hasUndo)
		",\"hasSavedView\":" boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
		",\"textBlocks\":" tbArrJson
		"}"
	))
)
)

; Exact DianLuJL 4-side / center auto-placement with Undo backup & crash guards
procedure( boomflow_AutoRefDes_DljlAutoPlace(layerSel textBlockId udSel gapVal)
prog((dsn dsnName sel silkLayer tmpLayer useAround detarVal udFlag tbArg
      savedFF extentTbl symdef tt bbox ctr
      sels uTarget sym ch backupList oTxt oXy oRot oMir oJust oTb
      unplaced placedCnt skippedFixed piVal
      n0 symid symRot symMir trot blockId tbName textdb
      hVal pwVal wVal csVal txtLen symCtr movePt
      symExtent tPolys n1 n2 polyRes rot ang textHalfDeta distVal
      angRad trotRad textX textY ps shp offsetPoly deltaMove
      selBox hits hitObj hasCollision ag
      unplacedJson startTime elapsedMs)
	errset(axlFinishEnterFun() nil)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	dsnName = or(car(errset(axlCurrentDesign() nil)) "unknown")
	sel = boomflow_ar_trim(if(stringp(layerSel) then layerSel else "Ref_Silk_Top"))
	udFlag = boomflow_ar_to_bool(udSel nil)
	useAround = and(numberp(gapVal) float(gapVal) >= 0.0)
	detarVal = if(useAround then float(gapVal) else nil)
	tbArg = nil
	cond(
		(fixp(textBlockId) && textBlockId > 0 tbArg = sprintf(nil "%d" textBlockId))
		(numberp(textBlockId) && fix(textBlockId) > 0 tbArg = sprintf(nil "%d" fix(textBlockId)))
		(stringp(textBlockId) && strlen(boomflow_ar_trim(textBlockId)) > 0
			when(atoi(boomflow_ar_trim(textBlockId)) > 0
				tbArg = sprintf(nil "%d" atoi(boomflow_ar_trim(textBlockId)))
			)
		)
	)
	when(tbArg
		unless(car(errset(axlGetParam(strcat("paramTextBlock:" tbArg)) nil))
			return(boomflow_ar_json_err(sprintf(nil "TextBlock #%s does not exist in this design." tbArg)))
		)
	)

	startTime = car(errset(getCurrentTime() nil))
	piVal = 3.141592653589793
	tmpLayer = "BOARD GEOMETRY/BF_DIANLUJL"
	silkLayer = boomflow_ar_dljl_resolve_layer(sel)
	uTarget = upperCase(silkLayer)

	; Switch Allegro view identically to DianLuJL
	boomflow_ar_dljl_apply_vis(silkLayer)

	savedFF = boomflow_ar_save_find_filter()

	; Prepare temporary polygon collision layer
	unless(boomflow_ar_layer_exists(tmpLayer)
		errset(axlLayerCreateNonConductor(tmpLayer) nil)
	)
	when(useAround && boomflow_ar_layer_exists(tmpLayer)
		errset(axlVisibleLayer(tmpLayer t) nil)
		errset(axlDeleteByLayer(tmpLayer) nil)
	)

	; Precompute package symdef half-extents (right, top, left, bottom) in O(1) hash table
	extentTbl = makeTable("arDljlExt" nil)
	when(useAround
		foreach(symdef or(car(errset(dsn->symdefs nil)) nil)
			when(symdef && upperCase(sprintf(nil "%s" or(car(errset(symdef->type nil)) ""))) == "PACKAGE"
				tt = append(
					setof(x0 or(car(errset(symdef->children nil)) nil)
						and(stringp(car(errset(x0->layer nil))) upperCase(x0->layer) == "PACKAGE GEOMETRY/SILKSCREEN_TOP")
					)
					or(car(errset(symdef->pins nil)) nil)
				)
				bbox = when(tt car(errset(axlDBGetExtents(tt nil) nil)))
				unless(boomflow_ar_bbox_p(bbox)
					bbox = car(errset(symdef->bBox nil))
				)
				when(boomflow_ar_bbox_p(bbox)
					ctr = axlMXYMult(axlMXYAdd(car(bbox) cadr(bbox)) 0.5)
					extentTbl[symdef->name] = list(
						float(caadr(bbox)) - float(car(ctr))
						float(cadadr(bbox)) - float(cadr(ctr))
						float(car(ctr)) - float(caar(bbox))
						float(cadr(ctr)) - float(cadar(bbox))
					)
				)
			)
		)
	)

	; Collect all attached texts on silkLayer (exact DianLuJL filter)
	errset(progn(
		axlClearSelSet()
		axlSetFindFilter(?enabled '("NOALL" "TEXT") ?onButtons '("ALLTYPES"))
		axlAddSelectAll()
		sels = setof(x0 or(axlGetSelSet() nil)
			and(x0->parent x0->parent->refdes stringp(x0->layer) upperCase(x0->layer) == uTarget)
		)
		axlClearSelSet()
		t
	) nil)

	; Snapshot original states for BoomFlow 1-click Undo
	backupList = '()
	foreach(n0 or(sels nil)
		symid = n0->parent
		oTxt = or(car(errset(n0->text nil)) "")
		oXy = car(errset(n0->xy nil))
		oRot = float(or(car(errset(n0->rotation nil)) 0.0))
		oMir = car(errset(n0->isMirrored nil)) != nil
		oJust = upperCase(or(car(errset(n0->justify nil)) "LEFT"))
		oTb = sprintf(nil "%s" or(car(errset(n0->textBlock nil)) "1"))
		when(symid && stringp(symid->refdes) && boomflow_ar_point_p(oXy)
			backupList = cons(list(
				"RESTORE"
				boomflow_ar_trim(symid->refdes)
				uTarget
				oTxt
				float(car(oXy))
				float(cadr(oXy))
				oRot
				oMir
				oJust
				oTb
			) backupList)
		)
	)

	; Enable collision obstacle find filter (exact DianLuJL filter)
	when(useAround
		errset(axlSetFindFilter(?enabled '("NOALL" "PINS" "SHAPES" "LINESEGS") ?onButtons '("ALLTYPES")) nil)
	)

	unplaced = '()
	placedCnt = 0
	skippedFixed = 0

	; Main DianLuJL placement loop wrapped in errset so temp layer is ALWAYS cleaned up
	errset(progn(
		foreach(n0 or(sels nil)
			symid = n0->parent
			if(car(errset(axlDBIsFixed(n0) nil)) || car(errset(axlDBIsFixed(symid) nil)) then
				skippedFixed++
			else
				symRot = float(or(car(errset(symid->rotation nil)) 0.0))
				while(symRot < 0.0 symRot = symRot + 360.0)
				while(symRot >= 360.0 symRot = symRot - 360.0)
				symMir = car(errset(symid->isMirrored nil)) != nil

				; Readable rotation (exact DianLuJL rules)
				if(symMir then
					if(symRot < 45.0 || symRot >= 225.0 then
						trot = symRot
					else
						trot = symRot + 180.0
					)
				else
					if(symRot < 135.0 || symRot >= 315.0 then
						trot = symRot
					else
						trot = symRot + 180.0
					)
				)
				when(trot >= 360.0 trot = trot - 360.0)
				when(udFlag
					trot = 360.0 - trot
					when(trot >= 360.0 trot = trot - 360.0)
				)

				tbName = if(tbArg then tbArg else sprintf(nil "%s" or(car(errset(n0->textBlock nil)) "1")))
				blockId = car(errset(axlGetParam(strcat("paramTextBlock:" tbName)) nil))
				when(blockId
					hVal = float(or(blockId->height 0.0))
					pwVal = float(or(blockId->photoWidth 0.0))
					wVal = float(or(blockId->width 0.0))
					csVal = float(or(blockId->charSpace 0.0))
					trotRad = trot * piVal / 180.0

					textdb = make_axlTextOrientation(
						?textBlock blockId->name
						?rotation trot
						?mirrored symMir
						?justify "center"
					)
					errset(axlDBChangeText(n0 n0->text textdb) nil)
					axlDBRefreshId(n0)

					; Move text to exact component center
					symCtr = or(car(errset(axlDBAltOrigin('center symid) nil)) car(errset(symid->xy nil)))
					when(boomflow_ar_point_p(symCtr) && boomflow_ar_point_p(car(errset(n0->xy nil)))
						tt = axlMXYAdd(
							n0->xy
							list(((- hVal / 2.0) * sin(trotRad)) ((hVal / 2.0) * cos(trotRad)))
						)
						errset(axlTransformObject(n0 ?move axlMXYSub(symCtr tt)) nil)
						axlDBRefreshId(n0)

						if(!useAround then
							placedCnt++
						else
							symExtent = extentTbl[symid->name]
							unless(listp(symExtent) && length(symExtent) >= 4
								bbox = car(errset(symid->bBox nil))
								if(boomflow_ar_bbox_p(bbox) then
									symExtent = list(
										(float(caadr(bbox)) - float(caar(bbox))) / 2.0
										(float(cadadr(bbox)) - float(cadar(bbox))) / 2.0
										(float(caadr(bbox)) - float(caar(bbox))) / 2.0
										(float(cadadr(bbox)) - float(cadar(bbox))) / 2.0
									)
								else
									symExtent = list(0.0 0.0 0.0 0.0)
								)
							)

							; Convert live text vector strokes to polygons
							tPolys = nil
							foreach(n1 or(car(errset(axlText2Lines(n0) nil)) nil)
								foreach(n2 or(n1 nil)
									polyRes = car(errset(axlPolyFromDB(n2 ?endCapType 'ROUND ?line2poly t) nil))
									when(polyRes
										tPolys = append(tPolys polyRes)
									)
								)
							)
							when(tPolys && cdr(tPolys)
								polyRes = car(errset(axlPolyOperation(car(tPolys) cdr(tPolys) 'OR) nil))
								when(polyRes tPolys = polyRes)
							)

							ps = nil
							when(tPolys
								txtLen = strlen(or(n0->text ""))
								rot = 0
								while(rot <= 3 && !ps
									case(rot
										(0
											textHalfDeta = ((hVal + pwVal) / 2.0) + float(nth(1 symExtent))
											ang = 90.0
										)
										(1
											textHalfDeta = ((hVal + pwVal) / 2.0) + float(nth(3 symExtent))
											ang = 270.0
										)
										(2
											textHalfDeta = ((float(txtLen) * (csVal + wVal)) / 2.0) + float(nth(0 symExtent))
											ang = 0.0
										)
										(3
											textHalfDeta = ((float(txtLen) * (csVal + wVal)) / 2.0) + float(nth(2 symExtent))
											ang = 180.0
										)
									)
									distVal = textHalfDeta + detarVal
									angRad = (symRot + ang) * piVal / 180.0
									textX = float(car(symCtr)) + (distVal * cos(angRad)) + ((hVal * sin(trotRad)) / 2.0)
									textY = float(cadr(symCtr)) + (distVal * sin(angRad)) - ((hVal * cos(trotRad)) / 2.0)
									deltaMove = axlMXYSub(list(textX textY) n0->xy)

									ps = nil
									foreach(n1 tPolys
										offsetPoly = car(errset(axlPolyOffset(n1 deltaMove t) nil))
										when(offsetPoly
											shp = car(errset(car(axlDBCreateShape(offsetPoly t tmpLayer)) nil))
											when(shp
												ps = cons(shp ps)
											)
										)
									)
									axlDBRefreshId(nil)

									hasCollision = t
									when(ps
										selBox = car(errset(axlDBGetExtents(ps t) nil))
										when(boomflow_ar_bbox_p(selBox)
											axlClearSelSet()
											errset(axlSingleSelectBox(selBox) nil)
											errset(axlSubSelectObject(ps) nil)
											hits = axlGetSelSet()
											hasCollision = nil
											foreach(hitObj or(hits nil)
												unless(hasCollision
													foreach(x0 ps
														unless(hasCollision
															ag = car(errset(axlAirGap(x0 hitObj) nil))
															when(listp(ag) && numberp(caddr(ag)) && zerop(caddr(ag))
																hasCollision = t
															)
														)
													)
												)
											)
											axlClearSelSet()
										)
									)

									if(hasCollision then
										when(ps errset(axlDeleteObject(ps) nil))
										ps = nil
									else
										errset(axlTransformObject(n0 ?move deltaMove) nil)
										axlDBRefreshId(n0)
									)
									rot++
								)
							)

							if(ps then
								placedCnt++
							else
								unplaced = cons(boomflow_ar_trim(symid->refdes) unplaced)
							)
						)
					)
				)
			)
		)
		t
	) t)

	; Always clean up temporary shapes, selection, and find filter
	errset(axlClearSelSet() nil)
	errset(axlDBRefreshId(nil) nil)
	when(boomflow_ar_layer_exists(tmpLayer)
		errset(axlDeleteByLayer(tmpLayer) nil)
		errset(axlVisibleLayer(tmpLayer nil) nil)
	)
	boomflow_ar_restore_find_filter(savedFF)

	when(backupList
		boomflow_autorefdes_state->lastBackup = backupList
		boomflow_autorefdes_state->lastDesignName = dsnName
	)

	unplaced = if(unplaced && getd('axlStrcmpAlpNum) then sort(unplaced 'axlStrcmpAlpNum) else sort(unplaced nil))
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	elapsedMs = 0
	when(startTime && getd('compareTime)
		let((endTime secDiff)
			endTime = car(errset(getCurrentTime() nil))
			secDiff = when(endTime car(errset(compareTime(endTime startTime) nil)))
			when(numberp(secDiff) elapsedMs = max(0 fix(secDiff * 1000)))
		)
	)

	unplacedJson = '()
	foreach(r unplaced
		unplacedJson = cons(boomflow_ar_json_str(r) unplacedJson)
	)

	axlMsgPut("BoomFlow Auto RefDes (DianLuJL %s): %d placed, %d unplaced of %d."
		if(useAround then "around" else "center") placedCnt length(unplaced) length(sels))

	return(strcat(
		"{\"ok\":true"
		",\"layerSel\":" boomflow_ar_json_str(sel)
		",\"silkLayer\":" boomflow_ar_json_str(silkLayer)
		",\"mode\":" boomflow_ar_json_str(if(useAround then "around" else "center"))
		",\"totalCount\":" sprintf(nil "%d" length(sels))
		",\"placedCount\":" sprintf(nil "%d" placedCnt)
		",\"unplacedCount\":" sprintf(nil "%d" length(unplaced))
		",\"skippedFixed\":" sprintf(nil "%d" skippedFixed)
		",\"rate\":" boomflow_ar_json_str(sprintf(nil "%d/%d" length(unplaced) length(sels)))
		",\"unplaced\":[" buildString(reverse(unplacedJson) ",") "]"
		",\"durationMs\":" sprintf(nil "%d" elapsedMs)
		",\"canUndo\":" boomflow_ar_json_bool(backupList != nil)
		",\"hasSavedView\":" boomflow_ar_json_bool(boomflow_autorefdes_state->savedVis != nil)
		"}"
	))
)
)

; Helper bound to 'r' hotkey during interactive DianLuJL rubberband placement
procedure( boomflow_ar_dljl_rot90()
let((nextAng)
	nextAng = or(boomflow_autorefdes_state->dljlAngs 0) + 90
	when(nextAng >= 360 nextAng = nextAng - 360)
	boomflow_autorefdes_state->dljlAngs = nextAng
	errset(axlSetDynamicsRotation(nextAng) nil)
	t
)
)

; Interactive rubberband drag command ported directly from DianLuJL GTRefTool_Place
procedure( boomflow_ar_dljl_place_cmd()
let((tt fKeys aKeys popup selref zpoint n0 pxy prevFF)
	errset(axlCmdUnregister("boomflow_dljl_place") nil)
	errset(axlEndSkillMode() nil)
	prevFF = boomflow_ar_save_find_filter()
	fKeys = list(list("r" car(errset(axlGetFunckey("r") nil))))
	aKeys = list(list("r" car(errset(axlGetAlias("r") nil))))

	errset(progn(
		axlSetFunckey("r" "skill boomflow_ar_dljl_rot90()")
		popup = axlUIPopupDefine(nil list(list("Done" "axlFinishEnterFun()")))
		axlUIPopupSet(popup)
		axlSetFindFilter(?enabled '("NOALL" "TEXT") ?onButtons '("ALLTYPES"))

		while(axlSelect(?prompt "Select RefDes text to move (Press 'r' to rotate 90 deg, Right-click Done to exit)")
			axlUIPopupSet(popup)
			selref = axlGetSelSet()
			when(selref
				if(axlGetSelSetCount() > 1 then
					zpoint = axlEnterPoint()
				else
					zpoint = car(selref)->xy
				)
				when(boomflow_ar_point_p(zpoint)
					axlClearDynamics()
					axlDynamicsObject(selref zpoint)
					foreach(n0 selref
						pxy = car(errset(n0->parent->xy nil))
						when(boomflow_ar_point_p(pxy) && boomflow_ar_point_p(car(errset(n0->xy nil)))
							axlAddSimpleRbandDynamics(pxy "directline" ?origin (0:0) ?var_point axlMXYSub(n0->xy zpoint))
						)
					)
					axlEraseObject(selref)
					axlMsgPut("Click target placement point (Hotkey: 'r' rotate 90 deg, Right-click Done to exit)")
					boomflow_autorefdes_state->dljlAngs = 0
					tt = axlEnterPoint()
					when(boomflow_ar_point_p(tt)
						selref = axlTransformObject(
							axlGetSelSet()
							?move axlMXYSub(tt zpoint)
							?angle or(boomflow_autorefdes_state->dljlAngs 0)
							?origin zpoint
						)
					)
					axlDBRefreshId(nil)
					axlDrawObject(selref)
					axlDehighlightObject(selref)
					axlClearDynamics()
					axlClearSelSet()
				)
			)
		)
		t
	) nil)

	; Always restore user hotkeys, popup, and find filter cleanly
	errset(axlClearDynamics() nil)
	errset(axlClearSelSet() nil)
	errset(axlDBRefreshId(nil) nil)
	errset(axlUIPopupSet(nil) nil)
	foreach(n0 fKeys
		errset(axlSetFunckey(car(n0) cadr(n0)) nil)
	)
	foreach(n0 aKeys
		errset(axlSetAlias(car(n0) cadr(n0)) nil)
	)
	boomflow_ar_restore_find_filter(prevFF)
	t
)
)

; Zoom to RefDes component and launch non-blocking interactive rubberband placement
procedure( boomflow_AutoRefDes_DljlLocatePlace(refdesStr layerSel)
prog((dsn targetRef comp sym s)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	targetRef = boomflow_ar_trim(if(stringp(refdesStr) then refdesStr else ""))
	when(strlen(targetRef) == 0
		return(boomflow_ar_json_err("RefDes name is empty."))
	)

	comp = car(errset(axlDBFindByName('refdes targetRef) nil))
	sym = when(comp car(errset(comp->symbol nil)))
	unless(sym
		foreach(s or(car(errset(dsn->symbols nil)) nil)
			when(!sym && s && boomflow_ar_trim(or(car(errset(s->refdes nil)) "")) == targetRef
				sym = s
			)
		)
	)
	unless(sym
		return(sprintf(nil "{\"ok\":true,\"found\":false,\"refdes\":%s}" boomflow_ar_json_str(targetRef)))
	)

	when(boomflow_autorefdes_state->highlightedRef
		errset(axlDehighlightObject(dsn->symbols) nil)
	)
	errset(axlHighlightObject(sym t) nil)
	boomflow_autorefdes_state->highlightedRef = targetRef
	errset(axlZoomToDbid(sym t) nil)
	errset(axlFinishEnterFun() nil)
	errset(axlCmdRegister("boomflow_dljl_place" 'boomflow_ar_dljl_place_cmd ?cmdType "interactive") nil)
	if(getd('axlShellPost) then
		errset(axlShellPost("boomflow_dljl_place") nil)
	else
		errset(axlShell("boomflow_dljl_place") nil)
	)
	errset(axlFlushDisplay() nil)

	return(sprintf(nil
		"{\"ok\":true,\"found\":true,\"refdes\":%s,\"layerSel\":%s}"
		boomflow_ar_json_str(targetRef)
		boomflow_ar_json_str(if(stringp(layerSel) then layerSel else ""))
	))
)
)

; Auto-prune unplaced RefDes list after user manually drags texts outside component body
procedure( boomflow_AutoRefDes_DljlUpdateUnplaced(unplacedCsv layerSel)
prog((dsn sel silkLayer uTarget rawItems ref comp symid textid blockId
      tRot tBb tXy pw textBox0 textBBox
      visChildren txList tyList n1 bb symBBox olRes
      remaining removedCnt outParts)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_ar_json_err("No Allegro board design is currently open."))
	)
	sel = boomflow_ar_trim(if(stringp(layerSel) then layerSel else "Ref_Silk_Top"))
	silkLayer = boomflow_ar_dljl_resolve_layer(sel)
	uTarget = upperCase(silkLayer)

	rawItems = if(stringp(unplacedCsv) && strlen(boomflow_ar_trim(unplacedCsv)) > 0 then
		parseString(unplacedCsv ",;| \t\n\r")
	else
		'()
	)
	remaining = '()
	removedCnt = 0

	foreach(rawRef rawItems
		ref = boomflow_ar_trim(rawRef)
		when(strlen(ref) > 0
			comp = car(errset(axlDBFindByName('refdes ref) nil))
			symid = when(comp car(errset(comp->symbol nil)))
			textid = when(symid boomflow_ar_find_sym_ref_text(symid uTarget))
			blockId = when(textid car(errset(axlGetParam(strcat("paramTextBlock:" sprintf(nil "%s" textid->textBlock))) nil)))

			if(!(symid && textid && blockId) then
				remaining = cons(ref remaining)
			else
				tBb = car(errset(textid->bBox nil))
				tXy = car(errset(textid->xy nil))
				tRot = float(or(car(errset(textid->rotation nil)) 0.0))
				while(tRot < 0.0 tRot = tRot + 360.0)
				while(tRot >= 360.0 tRot = tRot - 360.0)
				pw = float(or(blockId->photoWidth 0.0))

				textBBox = tBb
				when(boomflow_ar_bbox_p(tBb) && boomflow_ar_point_p(tXy)
					cond(
						(abs(tRot - 0.0) < 0.5
							textBox0 = list(float(caar(tBb)) (float(cadr(tXy)) - (pw / 2.0)))
							textBBox = list(textBox0 cadr(tBb))
						)
						(abs(tRot - 90.0) < 0.5
							textBox0 = list((float(car(tXy)) + (pw / 2.0)) float(cadadr(tBb)))
							textBBox = list(car(tBb) textBox0)
						)
						(abs(tRot - 270.0) < 0.5
							textBox0 = list((float(car(tXy)) - (pw / 2.0)) float(cadar(tBb)))
							textBBox = list(textBox0 cadr(tBb))
						)
					)
				)

				; Compute visible symbol bbox (visible non-text children + pins)
				visChildren = setof(x0 or(car(errset(symid->children nil)) nil)
					and(
						stringp(car(errset(x0->layer nil)))
						car(errset(x0->objType nil)) != "text"
						car(errset(axlIsVisibleLayer(x0->layer) nil)) == t
					)
				)
				txList = '()
				tyList = '()
				foreach(n1 append(visChildren or(car(errset(symid->pins nil)) nil))
					bb = car(errset(n1->bBox nil))
					when(boomflow_ar_bbox_p(bb)
						txList = cons(float(caar(bb)) txList)
						txList = cons(float(caadr(bb)) txList)
						tyList = cons(float(cadar(bb)) tyList)
						tyList = cons(float(cadadr(bb)) tyList)
					)
				)
				if(txList && tyList && boomflow_ar_bbox_p(textBBox) then
					txList = sort(txList 'lessp)
					tyList = sort(tyList 'lessp)
					symBBox = list(
						list(car(txList) car(tyList))
						list(car(last(txList)) car(last(tyList)))
					)
					olRes = car(errset(axl_ol_ol2(textBBox symBBox) nil))
					if(setof(x0 textBBox !axlIsPointInsideBox(x0 symBBox)) &&
					   setof(x0 symBBox !axlIsPointInsideBox(x0 textBBox)) &&
					   listp(olRes) && length(olRes) >= 2 && nequal(car(olRes) cadr(olRes)) then
						removedCnt++
					else
						remaining = cons(ref remaining)
					)
				else
					remaining = cons(ref remaining)
				)
			)
		)
	)

	remaining = reverse(remaining)
	outParts = '()
	foreach(r remaining
		outParts = cons(boomflow_ar_json_str(r) outParts)
	)
	return(strcat(
		"{\"ok\":true"
		",\"unplaced\":[" buildString(reverse(outParts) ",") "]"
		",\"remainingCount\":" sprintf(nil "%d" length(remaining))
		",\"removedCount\":" sprintf(nil "%d" removedCnt)
		"}"
	))
)
)

procedure( boomflow_AutoRefDes_DljlOpenTextSetup()
	if(getd('axlShellPost) then
		errset(axlShellPost("define text") nil)
	else
		errset(axlShell("define text") nil)
	)
	"{\"ok\":true}"
)
)

procedure( boomflow_AutoRefDes_DljlExit()
	errset(axlFinishEnterFun() nil)
	"{\"ok\":true}"
)
)

t
