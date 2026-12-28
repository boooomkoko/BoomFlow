; ============================================================================
; BoomFlow 2.5D DC IR Drop & Via Current Extractor for Cadence Allegro
; File: Cadence/allegro/tools/dc_ir.il
;
; Strictly pure ASCII strings for full Cadence SPB 16.6 - 25.1 compatibility.
; Features:
;   - Read complete live board stackup (17.2+ axlXSectionGet + 16.6 fallback)
;   - Rank candidate power/ground nets by name heuristics, copper area, via & pin counts
;   - Stream exact net geometry (board outline, etched copper polygons with holes/voids,
;     clines/arcs, vias with start/end layer & drill/pad size, component pins) to JSON file
;   - Spotlight focus & zoom on hotspot coordinates or overloaded vias in Allegro
; ============================================================================

unless(boundp('boomflow_dcir_state)
	defvar(boomflow_dcir_state ncons(nil))
)

procedure( boomflow_dcir_fn_p(sym)
	if(sym && getd(sym) then t else nil)
)

procedure( boomflow_dcir_esc(str)
let((out ch i n s)
	s = cond(
		(stringp(str) str)
		(str == nil "")
		(t sprintf(nil "%L" str))
	)
	out = ""
	n = strlen(s)
	for(i 1 n
		ch = substring(s i 1)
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

procedure( boomflow_dcir_jstr(str)
	strcat("\"" boomflow_dcir_esc(str) "\"")
)

procedure( boomflow_dcir_jbool(val)
	if(val then "true" else "false")
)

procedure( boomflow_dcir_wstr(port str)
	fprintf(port "\"%s\"" boomflow_dcir_esc(str))
)

procedure( boomflow_dcir_fmt(val)
let((fv)
	fv = if(numberp(val) then float(val) else 0.0)
	if(abs(fv) < 1e-6 then "0" else sprintf(nil "%.4f" fv))
)
)

procedure( boomflow_dcir_get_units_info()
let((uPair uName acc mmPerUu uuPerMm)
	uPair = car(errset(axlDBGetDesignUnits() nil))
	uName = if(listp(uPair) && stringp(car(uPair)) then lowerCase(car(uPair)) else "mils")
	acc = if(listp(uPair) && numberp(cadr(uPair)) then round(cadr(uPair)) else 2)
	mmPerUu = cond(
		(uName == "millimeters" 1.0)
		(uName == "mils" 0.0254)
		(uName == "microns" 0.001)
		(uName == "inches" 25.4)
		(uName == "centimeters" 10.0)
		(t 0.0254)
	)
	uuPerMm = 1.0 / mmPerUu
	list(uName acc mmPerUu uuPerMm)
)
)

procedure( boomflow_dcir_parse_num(val fallback)
let((parts tok parsed)
	cond(
		(numberp(val) float(val))
		(stringp(val)
			parts = parseString(val " \t\r\n")
			tok = if(parts then car(parts) else "")
			parsed = errset(atof(tok) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		)
		(t float(fallback))
	)
)
)

procedure( boomflow_dcir_parse_thk_mm(val uInfo)
let((low num mmPerUu)
	mmPerUu = caddr(uInfo)
	cond(
		(numberp(val) float(val) * mmPerUu)
		(stringp(val)
			low = lowerCase(val)
			num = boomflow_dcir_parse_num(val 0.0)
			cond(
				(rexMatchp("mil" low) num * 0.0254)
				(rexMatchp("mm" low) num)
				(rexMatchp("um" low) || rexMatchp("micron" low) num * 0.001)
				(rexMatchp("inch" low) || rexMatchp("in$" low) num * 25.4)
				(rexMatchp("oz" low) num * 0.035)
				(t num * mmPerUu)
			)
		)
		(t 0.0)
	)
)
)

procedure( boomflow_dcir_strip_etch_prefix(layerStr)
let((u parts)
	if(!stringp(layerStr) then
		""
	else
		u = upperCase(layerStr)
		parts = parseString(u "/")
		if(length(parts) >= 2 then cadr(parts) else u)
	)
)
)

; Read full stackup conductive layers with Z positions (top = 0 downwards, or bottom-up normalized)
; Returns list of disembodied property lists:
;   ->index (0-based top to bottom), ->name, ->thicknessMm, ->zMm, ->dielectricBelowMm, ->isPlane, ->isNegative, ->estimatedThickness
procedure( boomflow_dcir_read_copper_layers(uInfo)
let((modern xsList legacyList rawRows copperRows zCursor idx pendingDiel)
	modern = boomflow_dcir_fn_p('axlXSectionGet)
	rawRows = nil
	xsList = if(modern then car(errset(axlXSectionGet(nil 'all) nil)) else nil)
	if(listp(xsList) && length(xsList) > 0 then
		foreach(x xsList
			let((nm lt thk isNeg)
				nm = if(stringp(x->name) then x->name else "")
				lt = upperCase(if(stringp(x->layerType) then x->layerType else ""))
				thk = boomflow_dcir_parse_thk_mm(x->thickness uInfo)
				isNeg = if(x->negativeArtwork then t else nil)
				rawRows = cons(list(nm lt thk isNeg) rawRows)
			)
		)
		rawRows = reverse(rawRows)
	else
		legacyList = car(errset(axlGetXSection() nil))
		foreach(row or(legacyList nil)
			when(listp(row) && length(row) >= 7
				let((nm lt thk isNeg)
					nm = if(stringp(nth(0 row)) then nth(0 row) else "")
					lt = upperCase(if(stringp(nth(1 row)) then nth(1 row) else ""))
					thk = boomflow_dcir_parse_thk_mm(nth(3 row) uInfo)
					isNeg = if(nth(7 row) then t else nil)
					rawRows = cons(list(nm lt thk isNeg) rawRows)
				)
			)
		)
		rawRows = reverse(rawRows)
	)

	; Fallback if cross-section is empty: inspect ETCH subclasses directly
	unless(rawRows
		let((subs)
			subs = car(errset(axlGetParam("paramLayerGroup:ETCH")->groupMembers nil))
			foreach(sub or(subs nil)
				rawRows = cons(list(sub "CONDUCTOR" 0.035 nil) rawRows)
				rawRows = cons(list("" "DIELECTRIC" 0.25 nil) rawRows)
			)
			rawRows = reverse(rawRows)
		)
	)

	; Accumulate conductive layers and dielectric gap between consecutive conductive layers
	copperRows = nil
	zCursor = 0.0
	idx = 0
	pendingDiel = 0.0
	foreach(r rawRows
		let((nm lt thk isNeg isCond estThk item prevItem)
			nm = nth(0 r)
			lt = nth(1 r)
			thk = float(nth(2 r))
			isNeg = nth(3 r)
			isCond = or(lt == "CONDUCTOR" lt == "PLANE" (nm != "" && (nindex(lt "CONDUCTOR") || nindex(lt "PLANE"))))
			if(isCond && nm != "" then
				estThk = nil
				when(thk <= 0.0005
					thk = 0.035
					estThk = t
				)
				when(copperRows
					prevItem = car(copperRows)
					prevItem->dielectricBelowMm = if(pendingDiel > 0.005 then pendingDiel else 0.2)
					zCursor = zCursor + prevItem->dielectricBelowMm
				)
				item = ncons(nil)
				item->index = idx
				item->name = upperCase(nm)
				item->thicknessMm = thk
				item->zMm = zCursor + thk * 0.5
				item->dielectricBelowMm = 0.0
				item->isPlane = (lt == "PLANE")
				item->isNegative = isNeg
				item->estimatedThickness = estThk
				zCursor = zCursor + thk
				pendingDiel = 0.0
				copperRows = cons(item copperRows)
				idx = idx + 1
			else
				when(copperRows
					when(thk > 0.0
						pendingDiel = pendingDiel + thk
					)
				)
			)
		)
	)
	reverse(copperRows)
)
)

; Extract board outline bbox (minX minY maxX maxY) in mm without depending on layer visibility
procedure( boomflow_dcir_get_board_bbox_mm(mmPerUu)
let((d minX minY maxX maxY found)
	found = nil
	minX = 0.0 minY = 0.0 maxX = 100.0 maxY = 100.0
	d = car(errset(axlDBGetDesign() nil))
	when(d
		; 1. Prefer official axlDBGetShapes on DESIGN_OUTLINE / OUTLINE (ignores visibility)
		when(boomflow_dcir_fn_p('axlDBGetShapes)
			foreach(lyr list("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE")
				unless(found
					let((shps)
						shps = car(errset(axlDBGetShapes(lyr) nil))
						foreach(o or(shps nil)
							let((bb)
								bb = car(errset(o->bBox nil))
								when(listp(bb) && listp(car(bb)) && listp(cadr(bb)) &&
								     numberp(caar(bb)) && numberp(cadar(bb)) && numberp(caadr(bb)) && numberp(cadadr(bb))
									let((x1 y1 x2 y2)
										x1 = float(caar(bb)) * mmPerUu
										y1 = float(cadar(bb)) * mmPerUu
										x2 = float(caadr(bb)) * mmPerUu
										y2 = float(cadadr(bb)) * mmPerUu
										if(!found then
											minX = x1 minY = y1 maxX = x2 maxY = y2
											found = t
										else
											when(x1 < minX minX = x1)
											when(y1 < minY minY = y1)
											when(x2 > maxX maxX = x2)
											when(y2 > maxY maxY = y2)
										)
									)
								)
							)
						)
					)
				)
			)
		)
		; 2. Fallback to component extents + 2mm margin (never meters-wide workspace d->bBox)
		unless(found
			foreach(comp or(car(errset(d->components nil)) nil)
				let((sym bb)
					sym = car(errset(comp->symbol nil))
					bb = when(sym car(errset(sym->bBox nil)))
					when(listp(bb) && listp(car(bb)) && listp(cadr(bb)) &&
					     numberp(caar(bb)) && numberp(cadar(bb)) && numberp(caadr(bb)) && numberp(cadadr(bb))
						let((x1 y1 x2 y2)
							x1 = float(caar(bb)) * mmPerUu
							y1 = float(cadar(bb)) * mmPerUu
							x2 = float(caadr(bb)) * mmPerUu
							y2 = float(cadadr(bb)) * mmPerUu
							if(!found then
								minX = x1 minY = y1 maxX = x2 maxY = y2
								found = t
							else
								when(x1 < minX minX = x1)
								when(y1 < minY minY = y1)
								when(x2 > maxX maxX = x2)
								when(y2 > maxY maxY = y2)
							)
						)
					)
				)
			)
			when(found
				minX = minX - 2.0 minY = minY - 2.0 maxX = maxX + 2.0 maxY = maxY + 2.0
			)
		)
	)
	list(minX minY maxX maxY)
)
)

procedure( boomflow_dcir_has_prefix(str prefixes)
let((hit)
	hit = nil
	when(stringp(str) && str != ""
		foreach(p prefixes
			when(!hit && nindex(str p) == 1
				hit = t
			)
		)
	)
	hit
)
)

procedure( boomflow_dcir_has_substr(str tokens)
let((hit)
	hit = nil
	when(stringp(str) && str != ""
		foreach(tok tokens
			when(!hit && nindex(str tok)
				hit = t
			)
		)
	)
	hit
)
)

procedure( boomflow_dcir_is_ground_name(netName)
let((u)
	u = upperCase(or(netName ""))
	or(
		u == "GND"
		u == "AGND"
		u == "DGND"
		u == "PGND"
		u == "SGND"
		u == "VSS"
		u == "AVSS"
		u == "DVSS"
		boomflow_dcir_has_prefix(u '("GND_" "AGND_" "DGND_" "PGND_" "VSS_" "GND-"))
	)
)
)

; Score whether a net looks like a power or ground rail
procedure( boomflow_dcir_score_net(netName shapeCnt viaCnt pinCnt areaMm2)
let((u score isGnd)
	u = upperCase(or(netName ""))
	score = 0
	isGnd = boomflow_dcir_is_ground_name(u)
	cond(
		(isGnd
			score = score + 50)
		(boomflow_dcir_has_prefix(u '("VDD" "VCC" "VBAT" "VBUS" "VIN" "VOUT" "VSYS" "VPP" "VTT" "VPWR" "PWR" "POWER" "PVDD" "AVDD" "DVDD" "IOVDD" "VCORE" "+3" "+5" "+12" "+24" "+1" "+2" "+V" "P3V3" "P5V" "P12V" "P1V"))
			score = score + 145)
		(boomflow_dcir_has_substr(u '("3V3" "5V0" "5V" "12V" "24V" "1V8" "1V2" "1V5" "1V0" "0V9" "0V8" "2V5" "2V8" "3.3V" "1.8V" "1.2V" "0.9V"))
			score = score + 125)
		(boomflow_dcir_has_substr(u '("VCC" "VDD" "PWR" "BAT" "BUS" "RAIL" "SUPPLY"))
			score = score + 100)
	)
	when(shapeCnt > 0 score = score + 25 + min(shapeCnt * 3 30))
	when(viaCnt >= 4 score = score + min(viaCnt 30))
	when(pinCnt >= 4 score = score + min(pinCnt 20))
	when(areaMm2 > 10.0 score = score + 15)
	when(areaMm2 > 100.0 score = score + 20)
	score
)
)

; -- Entry 1: Get Live Context (Stackup + Ranked Power Nets) -----------------

procedure( boomflow_dcir_get_context(outPath)
prog((d port uInfo uName acc mmPerUu dsnName dsnPath ver layers bboxMm
      netItems firstItem)
	unless(stringp(outPath) && outPath != ""
		return("{\"ok\":false,\"error\":\"Output path is empty\"}")
	)
	d = car(errset(axlDBGetDesign() nil))
	unless(d
		return("{\"ok\":false,\"error\":\"No active Allegro design is open\"}")
	)

	uInfo = boomflow_dcir_get_units_info()
	uName = car(uInfo)
	acc = cadr(uInfo)
	mmPerUu = caddr(uInfo)
	dsnName = or(car(errset(axlCurrentDesign() nil)) d->name "unnamed.brd")
	dsnPath = or(car(errset(axlGetDrawingName() nil)) "")
	ver = or(car(errset(axlVersion('fullVersion) nil)) car(errset(axlVersion('tVersion) nil)) "Allegro")
	layers = boomflow_dcir_read_copper_layers(uInfo)
	bboxMm = boomflow_dcir_get_board_bbox_mm(mmPerUu)

	netItems = nil
	foreach(net or(d->nets nil)
		when(net && stringp(net->name) && net->name != ""
			let((nm shpCnt viaCnt pinCnt clineCnt areaMm2 score isGnd)
				nm = net->name
				shpCnt = 0
				viaCnt = 0
				pinCnt = 0
				clineCnt = 0
				areaMm2 = 0.0
				foreach(br or(net->branches nil)
					foreach(ch or(br->children nil)
						cond(
							(ch->objType == "shape"
								shpCnt = shpCnt + 1
								let((bb)
									bb = ch->bBox
									when(listp(bb) && listp(car(bb)) && listp(cadr(bb))
										areaMm2 = areaMm2 + abs(float(caadr(bb)) - float(caar(bb))) * abs(float(cadadr(bb)) - float(cadar(bb))) * mmPerUu * mmPerUu * 0.6
									)
								)
							)
							(ch->objType == "via"
								viaCnt = viaCnt + 1
							)
							(ch->objType == "pin"
								pinCnt = pinCnt + 1
							)
							(ch->objType == "path"
								clineCnt = clineCnt + 1
							)
						)
					)
				)
				when(pinCnt >= 2 && (shpCnt > 0 || clineCnt > 0 || viaCnt > 0)
					let((unconn)
						unconn = car(errset(net->unconnected nil))
						unless(fixp(unconn) unconn = 0)
						score = boomflow_dcir_score_net(nm shpCnt viaCnt pinCnt areaMm2)
						when(unconn == 0 score = score + 12)
						isGnd = boomflow_dcir_is_ground_name(nm)
						netItems = cons(list(score nm shpCnt viaCnt pinCnt clineCnt areaMm2 isGnd unconn) netItems)
					)
				)
			)
		)
	)

	; Sort descending by score
	netItems = sort(netItems lambda((a b) greaterp(car(a) car(b))))

	port = outfile(outPath "w")
	unless(port
		return("{\"ok\":false,\"error\":\"Cannot open output path for DC IR context\"}")
	)
	fprintf(port "{\"ok\":true,\"designName\":")
	boomflow_dcir_wstr(port dsnName)
	fprintf(port ",\"designPath\":")
	boomflow_dcir_wstr(port dsnPath)
	fprintf(port ",\"units\":")
	boomflow_dcir_wstr(port uName)
	fprintf(port ",\"accuracy\":%d,\"allegroVersion\":" acc)
	boomflow_dcir_wstr(port ver)
	fprintf(port ",\"boardBboxMm\":[%s,%s,%s,%s],\"layers\":["
		boomflow_dcir_fmt(nth(0 bboxMm))
		boomflow_dcir_fmt(nth(1 bboxMm))
		boomflow_dcir_fmt(nth(2 bboxMm))
		boomflow_dcir_fmt(nth(3 bboxMm))
	)
	firstItem = t
	foreach(l layers
		unless(firstItem fprintf(port ","))
		firstItem = nil
		fprintf(port "{\"index\":%d,\"name\":" l->index)
		boomflow_dcir_wstr(port l->name)
		fprintf(port ",\"thicknessMm\":%s,\"zMm\":%s,\"dielectricBelowMm\":%s,\"isPlane\":%s,\"isNegative\":%s,\"estimatedThickness\":%s}"
			boomflow_dcir_fmt(l->thicknessMm)
			boomflow_dcir_fmt(l->zMm)
			boomflow_dcir_fmt(l->dielectricBelowMm)
			boomflow_dcir_jbool(l->isPlane)
			boomflow_dcir_jbool(l->isNegative)
			boomflow_dcir_jbool(l->estimatedThickness)
		)
	)
	fprintf(port "],\"nets\":[")
	firstItem = t
	let((cnt)
		cnt = 0
		foreach(n netItems
			when(cnt < 250
				unless(firstItem fprintf(port ","))
				firstItem = nil
				fprintf(port "{\"name\":")
				boomflow_dcir_wstr(port nth(1 n))
				fprintf(port ",\"score\":%d,\"shapeCount\":%d,\"viaCount\":%d,\"pinCount\":%d,\"clineCount\":%d,\"copperAreaMm2\":%s,\"isGround\":%s,\"unconnectedCount\":%d}"
					nth(0 n)
					nth(2 n)
					nth(3 n)
					nth(4 n)
					nth(5 n)
					boomflow_dcir_fmt(nth(6 n))
					boomflow_dcir_jbool(nth(7 n))
					nth(8 n)
				)
				cnt = cnt + 1
			)
		)
	)
	fprintf(port "]}\n")
	close(port)

	return(strcat("{\"ok\":true,\"path\":" boomflow_dcir_jstr(outPath) "}"))
)
)

; -- Geometry Discretization Helpers -----------------------------------------

; Exact O(N) discretization of Allegro shape/void segments (handles lines, arcs with true
; center/radius/isClockwise, and full circles for round antipad voids with zero distortion).
procedure( boomflow_dcir_segs_to_ring_pts(segments mmPerUu)
let((pts prevX prevY)
	pts = nil
	prevX = nil
	prevY = nil
	foreach(seg or(segments nil)
		cond(
			(seg->objType == "arc" && seg->xy
				let((cx cy r isCirc cw se p1 p2 x1 y1 x2 y2 a1 a2 steps k ang px py)
					cx = float(car(seg->xy)) * mmPerUu
					cy = float(cadr(seg->xy)) * mmPerUu
					r = float(or(seg->radius 0.0)) * mmPerUu
					isCirc = seg->isCircle
					cw = seg->isClockwise
					if(isCirc then
						when(r > 1e-4
							steps = 16
							for(k 0 steps - 1
								ang = (float(k) / float(steps)) * 6.28318530718
								px = cx + r * cos(ang)
								py = cy + r * sin(ang)
								pts = cons(list(px py) pts)
							)
							prevX = cx + r
							prevY = cy
						)
					else
						se = seg->startEnd
						when(listp(se) && length(se) >= 2
							p1 = car(se)
							p2 = cadr(se)
							x1 = float(car(p1)) * mmPerUu
							y1 = float(cadr(p1)) * mmPerUu
							x2 = float(car(p2)) * mmPerUu
							y2 = float(cadr(p2)) * mmPerUu
							when(r <= 1e-4
								r = sqrt((x1 - cx) * (x1 - cx) + (y1 - cy) * (y1 - cy))
							)
							when(!prevX || abs(x1 - prevX) > 0.005 || abs(y1 - prevY) > 0.005
								pts = cons(list(x1 y1) pts)
							)
							if(r > 1e-4 then
								a1 = atan2(y1 - cy x1 - cx)
								a2 = atan2(y2 - cy x2 - cx)
								if(cw then
									when(a2 >= a1 a2 = a2 - 6.28318530718)
								else
									when(a2 <= a1 a2 = a2 + 6.28318530718)
								)
								steps = max(2 min(14 round(abs(a2 - a1) / 0.42)))
								for(k 1 steps
									ang = a1 + (a2 - a1) * (float(k) / float(steps))
									px = if(k == steps then x2 else cx + r * cos(ang))
									py = if(k == steps then y2 else cy + r * sin(ang))
									pts = cons(list(px py) pts)
								)
							else
								pts = cons(list(x2 y2) pts)
							)
							prevX = x2
							prevY = y2
						)
					)
				)
			)
			(seg->objType == "line" && seg->startEnd
				let((se p1 p2 x1 y1 x2 y2)
					se = seg->startEnd
					when(listp(se) && length(se) >= 2
						p1 = car(se)
						p2 = cadr(se)
						x1 = float(car(p1)) * mmPerUu
						y1 = float(cadr(p1)) * mmPerUu
						x2 = float(car(p2)) * mmPerUu
						y2 = float(cadr(p2)) * mmPerUu
						when(!prevX || abs(x1 - prevX) > 0.005 || abs(y1 - prevY) > 0.005
							pts = cons(list(x1 y1) pts)
						)
						pts = cons(list(x2 y2) pts)
						prevX = x2
						prevY = y2
					)
				)
			)
		)
	)
	reverse(pts)
)
)

; Pure-vertex fallback for axlPolyFromDB (never misinterprets Allegro radius field as AutoCAD bulge)
procedure( boomflow_dcir_poly_ring_pts(verts mmPerUu)
let((pts)
	pts = nil
	foreach(v or(verts nil)
		cond(
			(listp(v) && listp(car(v)) && numberp(caar(v)) && numberp(cadar(v))
				pts = cons(list(float(caar(v)) * mmPerUu float(cadar(v)) * mmPerUu) pts)
			)
			(listp(v) && numberp(car(v)) && numberp(cadr(v))
				pts = cons(list(float(car(v)) * mmPerUu float(cadr(v)) * mmPerUu) pts)
			)
		)
	)
	reverse(pts)
)
)

procedure( boomflow_dcir_write_ring(port pts)
let((firstPt)
	fprintf(port "[")
	firstPt = t
	foreach(p pts
		unless(firstPt fprintf(port ","))
		firstPt = nil
		fprintf(port "[%s,%s]" boomflow_dcir_fmt(car(p)) boomflow_dcir_fmt(cadr(p)))
	)
	fprintf(port "]")
)
)

procedure( boomflow_dcir_pad_figure_to_pts(pad mmPerUu)
let((fig segs nSeg idx seg ep x2 y2 ac ax ay cw prevSeg prevEp x1 y1 r a1 a2 steps k ang pts px py)
	pts = nil
	fig = when(pad car(errset(pad->figure nil)))
	segs = when(fig car(errset(axlPathGetPathSegs(car(fig)) nil)))
	when(listp(segs) && length(segs) >= 3
		nSeg = length(segs)
		idx = 0
		foreach(seg segs
			idx = idx + 1
			ep = or(car(errset(axlPathSegGetEndPoint(seg) nil)) seg->_endPoint)
			when(listp(ep) && numberp(car(ep)) && numberp(cadr(ep))
				x2 = float(car(ep)) * mmPerUu
				y2 = float(cadr(ep)) * mmPerUu
				ac = or(car(errset(axlPathSegGetArcCenter(seg) nil)) seg->_arcCenter)
				if(listp(ac) && numberp(car(ac)) && numberp(cadr(ac)) then
					prevSeg = if(idx == 1 then nthelem(nSeg segs) else nthelem(idx - 1 segs))
					prevEp = or(car(errset(axlPathSegGetEndPoint(prevSeg) nil)) prevSeg->_endPoint)
					if(listp(prevEp) && numberp(car(prevEp)) && numberp(cadr(prevEp)) then
						x1 = float(car(prevEp)) * mmPerUu
						y1 = float(cadr(prevEp)) * mmPerUu
						ax = float(car(ac)) * mmPerUu
						ay = float(cadr(ac)) * mmPerUu
						r = sqrt((x1 - ax) * (x1 - ax) + (y1 - ay) * (y1 - ay))
						if(r > 1e-4 then
							cw = or(seg->_arcClockwise car(errset(axlPathSegGetArcClockwise(seg) nil)))
							a1 = atan2(y1 - ay x1 - ax)
							a2 = atan2(y2 - ay x2 - ax)
							if(cw then
								when(a2 >= a1 a2 = a2 - 6.28318530718)
							else
								when(a2 <= a1 a2 = a2 + 6.28318530718)
							)
							steps = max(2 min(12 round(abs(a2 - a1) / 0.35)))
							for(k 1 steps
								ang = a1 + (a2 - a1) * (float(k) / float(steps))
								px = if(k == steps then x2 else ax + r * cos(ang))
								py = if(k == steps then y2 else ay + r * sin(ang))
								pts = cons(list(px py) pts)
							)
						else
							pts = cons(list(x2 y2) pts)
						)
					else
						pts = cons(list(x2 y2) pts)
					)
				else
					pts = cons(list(x2 y2) pts)
				)
			)
		)
	)
	reverse(pts)
)
)

procedure( boomflow_dcir_get_pad_info_mm(obj layerStr mmPerUu fallbackMm)
let((pad bb w h figName shapeStr outlinePts)
	w = fallbackMm
	h = fallbackMm
	shapeStr = "rect"
	outlinePts = nil
	pad = car(errset(axlDBGetPad(obj layerStr "REGULAR") nil))
	when(pad
		figName = upperCase(or(pad->figureName "RECTANGLE"))
		when(pad->bBox
			bb = pad->bBox
			when(listp(bb) && listp(car(bb)) && listp(cadr(bb))
				let((bw bh)
					bw = abs(float(caadr(bb)) - float(caar(bb))) * mmPerUu
					bh = abs(float(cadadr(bb)) - float(cadar(bb))) * mmPerUu
					when(bw > 0.01 && bh > 0.01
						w = bw
						h = bh
					)
				)
			)
		)
		cond(
			(figName == "NULL"
				shapeStr = "null"
				w = 0.0
				h = 0.0
			)
			(figName == "CIRCLE" || figName == "DONUT"
				shapeStr = "circle"
			)
			(figName == "OBLONG" || figName == "OBLONG_X" || figName == "OBLONG_Y"
				shapeStr = "oblong"
				outlinePts = boomflow_dcir_pad_figure_to_pts(pad mmPerUu)
				when(length(outlinePts) >= 4 shapeStr = "polygon")
			)
			(figName == "OCTAGON"
				shapeStr = "octagon"
				outlinePts = boomflow_dcir_pad_figure_to_pts(pad mmPerUu)
				when(length(outlinePts) >= 4 shapeStr = "polygon")
			)
			(figName == "ROUNDED_RECTANGLE" || figName == "CHAMFERED_RECTANGLE"
				shapeStr = "rounded_rect"
				outlinePts = boomflow_dcir_pad_figure_to_pts(pad mmPerUu)
				when(length(outlinePts) >= 4 shapeStr = "polygon")
			)
			(figName == "SHAPE"
				shapeStr = "rounded_rect"
				outlinePts = boomflow_dcir_pad_figure_to_pts(pad mmPerUu)
				when(length(outlinePts) >= 3 shapeStr = "polygon")
			)
			(t
				shapeStr = "rect"
				outlinePts = boomflow_dcir_pad_figure_to_pts(pad mmPerUu)
				when(length(outlinePts) >= 3 shapeStr = "polygon")
			)
		)
	)
	list(w h shapeStr outlinePts)
)
)

procedure( boomflow_dcir_extract_comp_value(comp)
let((val)
	val = ""
	when(comp
		val = or(
			car(errset(comp->compdef->prop->VALUE nil))
			car(errset(comp->prop->VALUE nil))
			car(errset(comp->compdef->prop->PART_NUMBER nil))
			""
		)
		unless(stringp(val)
			val = if(val then sprintf(nil "%L" val) else "")
		)
	)
	val
)
)

procedure( boomflow_dcir_find_layer_idx(layerStr layerMap defaultIdx)
let((sub idx)
	sub = boomflow_dcir_strip_etch_prefix(layerStr)
	idx = layerMap[sub]
	if(fixp(idx) then idx else defaultIdx)
)
)

; -- Entry 2: Extract Full 2.5D Geometry for a Single Net --------------------

procedure( boomflow_dcir_extract_net(netName outPath)
prog((d targetNet port uInfo mmPerUu dsnName dsnPath layers layerMap maxLayerIdx
      bboxMm firstItem shapeCount traceCount viaCount pinCount)
	unless(stringp(netName) && netName != ""
		return("{\"ok\":false,\"error\":\"Net name is empty\"}")
	)
	unless(stringp(outPath) && outPath != ""
		return("{\"ok\":false,\"error\":\"Output path is empty\"}")
	)
	d = car(errset(axlDBGetDesign() nil))
	unless(d
		return("{\"ok\":false,\"error\":\"No active Allegro design is open\"}")
	)

	targetNet = car(errset(axlDBFindByName('net netName) nil))
	unless(targetNet
		foreach(n or(d->nets nil)
			when(!targetNet && stringp(n->name) && upperCase(n->name) == upperCase(netName)
				targetNet = n
			)
		)
	)
	unless(targetNet
		return(strcat("{\"ok\":false,\"error\":\"Net not found: " boomflow_dcir_esc(netName) "\"}"))
	)

	uInfo = boomflow_dcir_get_units_info()
	mmPerUu = caddr(uInfo)
	dsnName = or(car(errset(axlCurrentDesign() nil)) d->name "unnamed.brd")
	dsnPath = or(car(errset(axlGetDrawingName() nil)) "")
	layers = boomflow_dcir_read_copper_layers(uInfo)
	bboxMm = boomflow_dcir_get_board_bbox_mm(mmPerUu)

	layerMap = makeTable("bfDcirLayerIdx" nil)
	maxLayerIdx = max(0 length(layers) - 1)
	foreach(l layers
		layerMap[upperCase(l->name)] = l->index
	)

	port = outfile(outPath "w")
	unless(port
		return("{\"ok\":false,\"error\":\"Cannot open output path for net geometry\"}")
	)

	fprintf(port "{\"ok\":true,\"designName\":")
	boomflow_dcir_wstr(port dsnName)
	fprintf(port ",\"designPath\":")
	boomflow_dcir_wstr(port dsnPath)
	fprintf(port ",\"netName\":")
	boomflow_dcir_wstr(port targetNet->name)
	fprintf(port ",\"boardBboxMm\":[%s,%s,%s,%s],\"layers\":["
		boomflow_dcir_fmt(nth(0 bboxMm))
		boomflow_dcir_fmt(nth(1 bboxMm))
		boomflow_dcir_fmt(nth(2 bboxMm))
		boomflow_dcir_fmt(nth(3 bboxMm))
	)
	firstItem = t
	foreach(l layers
		unless(firstItem fprintf(port ","))
		firstItem = nil
		fprintf(port "{\"index\":%d,\"name\":" l->index)
		boomflow_dcir_wstr(port l->name)
		fprintf(port ",\"thicknessMm\":%s,\"zMm\":%s,\"dielectricBelowMm\":%s,\"isPlane\":%s,\"isNegative\":%s,\"estimatedThickness\":%s}"
			boomflow_dcir_fmt(l->thicknessMm)
			boomflow_dcir_fmt(l->zMm)
			boomflow_dcir_fmt(l->dielectricBelowMm)
			boomflow_dcir_jbool(l->isPlane)
			boomflow_dcir_jbool(l->isNegative)
			boomflow_dcir_jbool(l->estimatedThickness)
		)
	)

	; 1. Stream Copper Shapes (exact segments + voids directly from Allegro DB; poly fallback)
	fprintf(port "],\"shapes\":[")
	firstItem = t
	shapeCount = 0
	foreach(br or(targetNet->branches nil)
		foreach(ch or(br->children nil)
			when(ch->objType == "shape" && stringp(ch->layer) && rexMatchp("^ETCH/" upperCase(ch->layer))
				let((lIdx outerPts voids firstHole segs)
					lIdx = boomflow_dcir_find_layer_idx(ch->layer layerMap 0)
					segs = car(errset(ch->segments nil))
					if(listp(segs) && length(segs) > 0 then
						outerPts = boomflow_dcir_segs_to_ring_pts(segs mmPerUu)
						when(length(outerPts) >= 3
							unless(firstItem fprintf(port ","))
							firstItem = nil
							fprintf(port "{\"layerIndex\":%d,\"outer\":" lIdx)
							boomflow_dcir_write_ring(port outerPts)
							fprintf(port ",\"holes\":[")
							voids = or(car(errset(ch->voids nil)) nil)
							firstHole = t
							foreach(vd voids
								let((vSegs hPts)
									vSegs = car(errset(vd->segments nil))
									hPts = boomflow_dcir_segs_to_ring_pts(vSegs mmPerUu)
									when(length(hPts) >= 3
										unless(firstHole fprintf(port ","))
										firstHole = nil
										boomflow_dcir_write_ring(port hPts)
									)
								)
							)
							fprintf(port "]}")
							shapeCount = shapeCount + 1
						)
					else
						let((polys)
							polys = car(errset(axlPolyFromDB(ch) nil))
							foreach(poly or(polys nil)
								let((pOuter holes fHole)
									pOuter = boomflow_dcir_poly_ring_pts(poly->vertices mmPerUu)
									when(length(pOuter) >= 3
										unless(firstItem fprintf(port ","))
										firstItem = nil
										fprintf(port "{\"layerIndex\":%d,\"outer\":" lIdx)
										boomflow_dcir_write_ring(port pOuter)
										fprintf(port ",\"holes\":[")
										holes = or(poly->holes nil)
										fHole = t
										foreach(h holes
											let((hPts)
												hPts = boomflow_dcir_poly_ring_pts(h->vertices mmPerUu)
												when(length(hPts) >= 3
													unless(fHole fprintf(port ","))
													fHole = nil
													boomflow_dcir_write_ring(port hPts)
												)
											)
										)
										fprintf(port "]}")
										shapeCount = shapeCount + 1
									)
								)
							)
						)
					)
				)
			)
		)
	)

	; 2. Stream Traces (Cline line & arc segments)
	fprintf(port "],\"traces\":[")
	firstItem = t
	traceCount = 0
	foreach(br or(targetNet->branches nil)
		foreach(ch or(br->children nil)
			when(ch->objType == "path"
				foreach(seg or(ch->segments nil)
					when(seg && stringp(seg->layer) && rexMatchp("^ETCH/" upperCase(seg->layer))
						let((lIdx wMm se p1 p2 x1 y1 x2 y2)
							lIdx = boomflow_dcir_find_layer_idx(seg->layer layerMap 0)
							wMm = max(0.05 float(or(seg->width 0.0)) * mmPerUu)
							se = seg->startEnd
							when(listp(se) && length(se) >= 2
								p1 = car(se)
								p2 = cadr(se)
								x1 = float(car(p1)) * mmPerUu
								y1 = float(cadr(p1)) * mmPerUu
								x2 = float(car(p2)) * mmPerUu
								y2 = float(cadr(p2)) * mmPerUu
								if(seg->objType == "arc" && seg->xy then
									let((cx cy r a1 a2 cw steps k ang px py prevX prevY)
										cx = float(car(seg->xy)) * mmPerUu
										cy = float(cadr(seg->xy)) * mmPerUu
										r = float(or(seg->radius 0.0)) * mmPerUu
										cw = seg->isClockwise
										a1 = atan2(y1 - cy x1 - cx)
										a2 = atan2(y2 - cy x2 - cx)
										if(cw then
											when(a2 >= a1 a2 = a2 - 6.28318530718)
										else
											when(a2 <= a1 a2 = a2 + 6.28318530718)
										)
										steps = max(3 min(16 round(abs(a2 - a1) / 0.35)))
										prevX = x1
										prevY = y1
										for(k 1 steps
											ang = a1 + (a2 - a1) * (float(k) / float(steps))
											px = if(k == steps then x2 else cx + r * cos(ang))
											py = if(k == steps then y2 else cy + r * sin(ang))
											unless(firstItem fprintf(port ","))
											firstItem = nil
											fprintf(port "{\"layerIndex\":%d,\"x1\":%s,\"y1\":%s,\"x2\":%s,\"y2\":%s,\"widthMm\":%s}"
												lIdx
												boomflow_dcir_fmt(prevX)
												boomflow_dcir_fmt(prevY)
												boomflow_dcir_fmt(px)
												boomflow_dcir_fmt(py)
												boomflow_dcir_fmt(wMm)
											)
											prevX = px
											prevY = py
											traceCount = traceCount + 1
										)
									)
								else
									unless(firstItem fprintf(port ","))
									firstItem = nil
									fprintf(port "{\"layerIndex\":%d,\"x1\":%s,\"y1\":%s,\"x2\":%s,\"y2\":%s,\"widthMm\":%s}"
										lIdx
										boomflow_dcir_fmt(x1)
										boomflow_dcir_fmt(y1)
										boomflow_dcir_fmt(x2)
										boomflow_dcir_fmt(y2)
										boomflow_dcir_fmt(wMm)
									)
									traceCount = traceCount + 1
								)
							)
						)
					)
				)
			)
		)
	)

	; 3. Stream Vias
	fprintf(port "],\"vias\":[")
	firstItem = t
	viaCount = 0
	foreach(br or(targetNet->branches nil)
		foreach(ch or(br->children nil)
			when(ch->objType == "via" && ch->xy
				let((vx vy se sIdx eIdx drillMm estDrill padSz padMm vName)
					vx = float(car(ch->xy)) * mmPerUu
					vy = float(cadr(ch->xy)) * mmPerUu
					se = car(errset(ch->startEnd nil))
					sIdx = if(listp(se) && stringp(car(se)) then boomflow_dcir_find_layer_idx(car(se) layerMap 0) else 0)
					eIdx = if(listp(se) && stringp(cadr(se)) then boomflow_dcir_find_layer_idx(cadr(se) layerMap maxLayerIdx) else maxLayerIdx)
					when(sIdx > eIdx
						let((tmp) tmp = sIdx sIdx = eIdx eIdx = tmp)
					)
					drillMm = 0.0
					estDrill = nil
					let((rawDrill)
						rawDrill = car(errset(ch->definition->drillDiameter nil))
						unless(numberp(rawDrill) && rawDrill > 0.0
							rawDrill = car(errset(ch->drillSize nil))
						)
						if(numberp(rawDrill) && rawDrill > 0.0 then
							drillMm = float(rawDrill) * mmPerUu
						else
							drillMm = 0.3
							estDrill = t
						)
					)
					let((sLyrObj sLyrName pInfo)
						sLyrObj = nth(sIdx layers)
						sLyrName = if(sLyrObj then sLyrObj->name else "TOP")
						pInfo = boomflow_dcir_get_pad_info_mm(ch strcat("ETCH/" sLyrName) mmPerUu max(drillMm + 0.16 0.22))
						padSz = list(nth(0 pInfo) nth(1 pInfo))
					)
					padMm = max(car(padSz) cadr(padSz))
					when(padMm < drillMm + 0.02
						padMm = drillMm + 0.16
					)
					vName = or(car(errset(ch->name nil)) sprintf(nil "VIA_%d" viaCount + 1))
					unless(firstItem fprintf(port ","))
					firstItem = nil
					fprintf(port "{\"id\":\"V%d\",\"padstack\":" viaCount + 1)
					boomflow_dcir_wstr(port vName)
					fprintf(port ",\"xMm\":%s,\"yMm\":%s,\"drillMm\":%s,\"padMm\":%s,\"startLayer\":%d,\"endLayer\":%d,\"estimatedDrill\":%s}"
						boomflow_dcir_fmt(vx)
						boomflow_dcir_fmt(vy)
						boomflow_dcir_fmt(drillMm)
						boomflow_dcir_fmt(padMm)
						sIdx
						eIdx
						boomflow_dcir_jbool(estDrill)
					)
					viaCount = viaCount + 1
				)
			)
		)
	)

	; 4. Stream Pins (grouped on Rust side by refdes; exports true pad figure & outline)
	fprintf(port "],\"pins\":[")
	firstItem = t
	pinCount = 0
	foreach(br or(targetNet->branches nil)
		foreach(ch or(br->children nil)
			when(ch->objType == "pin" && ch->xy
				let((px py comp refdes compVal pkgName pinNum isThru sIdx eIdx pInfo wMm hMm pShape pOutline rotDeg)
					px = float(car(ch->xy)) * mmPerUu
					py = float(cadr(ch->xy)) * mmPerUu
					comp = car(errset(ch->component nil))
					refdes = or(car(errset(comp->name nil)) "UNASSIGNED")
					compVal = boomflow_dcir_extract_comp_value(comp)
					pkgName = or(car(errset(comp->symbol->name nil)) "")
					pinNum = or(car(errset(ch->number nil)) "")
					unless(stringp(pinNum) pinNum = sprintf(nil "%L" pinNum))
					rotDeg = float(or(car(errset(ch->rotation nil)) 0.0))
					isThru = if(car(errset(ch->isThrough nil)) then t else nil)
					if(isThru then
						sIdx = 0
						eIdx = maxLayerIdx
					else
						let((se isMir)
							se = car(errset(ch->startEnd nil))
							if(listp(se) && stringp(car(se)) then
								sIdx = boomflow_dcir_find_layer_idx(car(se) layerMap 0)
								eIdx = sIdx
							else
								isMir = car(errset(comp->symbol->isMirrored nil))
								sIdx = if(isMir then maxLayerIdx else 0)
								eIdx = sIdx
							)
						)
					)
					let((pLyrObj pLyrName)
						pLyrObj = nth(sIdx layers)
						pLyrName = if(pLyrObj then pLyrObj->name else "TOP")
						pInfo = boomflow_dcir_get_pad_info_mm(ch strcat("ETCH/" pLyrName) mmPerUu 0.5)
					)
					wMm = nth(0 pInfo)
					hMm = nth(1 pInfo)
					pShape = nth(2 pInfo)
					pOutline = nth(3 pInfo)
					when(pShape == "null"
						wMm = 0.25
						hMm = 0.25
						pShape = "circle"
					)
					unless(firstItem fprintf(port ","))
					firstItem = nil
					fprintf(port "{\"refdes\":")
					boomflow_dcir_wstr(port refdes)
					fprintf(port ",\"pinNumber\":")
					boomflow_dcir_wstr(port pinNum)
					fprintf(port ",\"compValue\":")
					boomflow_dcir_wstr(port compVal)
					fprintf(port ",\"packageName\":")
					boomflow_dcir_wstr(port pkgName)
					fprintf(port ",\"xMm\":%s,\"yMm\":%s,\"widthMm\":%s,\"heightMm\":%s,\"startLayer\":%d,\"endLayer\":%d,\"isThrough\":%s,\"shape\":"
						boomflow_dcir_fmt(px)
						boomflow_dcir_fmt(py)
						boomflow_dcir_fmt(wMm)
						boomflow_dcir_fmt(hMm)
						sIdx
						eIdx
						boomflow_dcir_jbool(isThru)
					)
					boomflow_dcir_wstr(port pShape)
					fprintf(port ",\"rotationDeg\":%s" boomflow_dcir_fmt(rotDeg))
					when(listp(pOutline) && length(pOutline) >= 3
						fprintf(port ",\"outline\":")
						boomflow_dcir_write_ring(port pOutline)
					)
					fprintf(port "}")
					pinCount = pinCount + 1
				)
			)
		)
	)

	fprintf(port "],\"counts\":{\"shapes\":%d,\"traces\":%d,\"vias\":%d,\"pins\":%d}}\n"
		shapeCount traceCount viaCount pinCount
	)
	close(port)

	return(strcat("{\"ok\":true,\"path\":" boomflow_dcir_jstr(outPath) "}"))
)
)

; -- Entry 3: Spotlight Focus & Zoom in Allegro ------------------------------

procedure( boomflow_dcir_focus_point(xMm yMm layerName zoomRadiusMm spotlightDim)
prog((d uInfo uuPerMm x y rad box lyrPath)
	d = car(errset(axlDBGetDesign() nil))
	unless(d
		return("{\"ok\":false,\"error\":\"No active Allegro design is open\"}")
	)
	uInfo = boomflow_dcir_get_units_info()
	uuPerMm = cadddr(uInfo)
	x = float(xMm) * uuPerMm
	y = float(yMm) * uuPerMm
	rad = max(1.5 float(or(zoomRadiusMm 6.0))) * uuPerMm
	box = list(list(x - rad y - rad) list(x + rad y + rad))

	when(stringp(layerName) && layerName != ""
		lyrPath = strcat("ETCH/" upperCase(layerName))
		when(car(errset(axlIsLayer(lyrPath) nil))
			errset(axlVisibleLayer(lyrPath t) nil)
			errset(axlVisibleLayer(strcat("VIA CLASS/" upperCase(layerName)) t) nil)
			errset(axlVisibleLayer(strcat("PIN/" upperCase(layerName)) t) nil)
			errset(axlVisibleUpdate(t) nil)
		)
	)

	when(spotlightDim && boomflow_dcir_fn_p('axlSetVariable)
		errset(axlSetVariable("shadow_mode" t) nil)
	)

	; Highlight nearby vias/pins/shapes within small search box
	errset(axlDehighlightObject(nil t) nil)
	let((pickRad pickBox hits)
		pickRad = max(0.6 float(or(zoomRadiusMm 4.0)) * 0.15) * uuPerMm
		pickBox = list(list(x - pickRad y - pickRad) list(x + pickRad y + pickRad))
		axlClearSelSet()
		axlSetFindFilter(?enabled list("noall" "vias" "pins" "shapes" "clines") ?onButtons list("noall" "vias" "pins" "shapes" "clines"))
		axlAddSelectBox(pickBox)
		hits = axlGetSelSet()
		axlClearSelSet()
		when(hits
			boomflow_dcir_state->lastHl = hits
			errset(axlHighlightObject(hits nil) nil)
		)
	)

	errset(axlWindowBoxSet(box) nil)
	errset(axlFlushDisplay() nil)
	return("{\"ok\":true}")
)
)

procedure( boomflow_dcir_clear_highlight()
	errset(axlDehighlightObject(nil t) nil)
	boomflow_dcir_state->lastHl = nil
	errset(axlFlushDisplay() nil)
	"{\"ok\":true}"
)
