; =============================================================================
; BoomFlow Community Plugin: zanford.panelize-wizard
; File: skill/panelize.il
; Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1 compatible.
; =============================================================================

procedure( zanford_panelize_wizard_arg(args key defaultVal)
let((val)
	if(tablep(args) then
		if(isCallable('bf_json_obj_get) then
			bf_json_obj_get(args key defaultVal)
		else
			val = args[key]
			if(val == nil || val == '__bf_json_missing__ then defaultVal else val)
		)
	else
		defaultVal
	)
)
)

procedure( zanford_panelize_wizard_bool(val fallback)
	cond(
		(val == t t)
		(val == 'bf_json_false nil)
		(val == nil fallback)
		(numberp(val) val != 0)
		(stringp(val)
			cond(
				(member(lowerCase(val) '("true" "1" "yes" "on")) t)
				(member(lowerCase(val) '("false" "0" "no" "off")) nil)
				(t fallback)
			)
		)
		(t fallback)
	)
)

procedure( zanford_panelize_wizard_float(val fallback minV maxV)
let((parsed res)
	res = cond(
		(floatp(val) val)
		(fixp(val) float(val))
		(stringp(val)
			parsed = errset(atof(val) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		)
		(t float(fallback))
	)
	when(res < float(minV) res = float(minV))
	when(res > float(maxV) res = float(maxV))
	res
)
)

procedure( zanford_panelize_wizard_mm_to_uu(valMm)
let((res)
	res = car(errset(axlMKS2UU(sprintf(nil "%.4f mm" float(valMm))) nil))
	if(numberp(res) then float(res) else float(valMm))
)
)

procedure( zanford_panelize_wizard_uu_to_mm(valUu)
let((oneMm)
	oneMm = zanford_panelize_wizard_mm_to_uu(1.0)
	if(oneMm > 0.0 then float(valUu) / oneMm else float(valUu))
)
)

procedure( zanford_panelize_wizard_outline_bbox()
prog((vis bb minX maxX minY maxY sels x1 y1 x2 y2)
	vis = car(errset(axlVisibleGet() nil))
	errset(axlVisibleDesign(nil) nil)
	errset(axlVisibleLayer("BOARD GEOMETRY/DESIGN_OUTLINE" t) nil)
	errset(axlVisibleLayer("BOARD GEOMETRY/OUTLINE" t) nil)
	errset(axlClearSelSet() nil)
	errset(axlSetFindFilter(?enabled '("NOALL" "SHAPES" "LINES" "LINESEGS") ?onButtons '("SHAPES" "LINES")) nil)
	errset(axlAddSelectAll() nil)
	sels = car(errset(axlGetSelSet() nil))
	errset(axlClearSelSet() nil)
	when(vis errset(axlVisibleSet(vis) nil))

	minX = nil
	foreach(o sels
		bb = car(errset(o->bBox nil))
		when(listp(bb) && listp(car(bb)) && listp(cadr(bb))
			x1 = float(caar(bb)) y1 = float(cadar(bb))
			x2 = float(caadr(bb)) y2 = float(cadadr(bb))
			if(!minX then
				minX = min(x1 x2) maxX = max(x1 x2)
				minY = min(y1 y2) maxY = max(y1 y2)
			else
				when(min(x1 x2) < minX minX = min(x1 x2))
				when(max(x1 x2) > maxX maxX = max(x1 x2))
				when(min(y1 y2) < minY minY = min(y1 y2))
				when(max(y1 y2) > maxY maxY = max(y1 y2))
			)
		)
	)
	if(minX then
		return(list(list(minX minY) list(maxX maxY)))
	else
		return(car(errset(axlExtentDB() nil)))
	)
)
)

procedure( zanford_panelize_wizard_rect(x1 y1 x2 y2 lineW layer)
let((cnt)
	cnt = 0
	when(car(errset(axlDBCreateLine(list(list(x1 y1) list(x2 y1)) lineW layer) nil)) cnt = cnt + 1)
	when(car(errset(axlDBCreateLine(list(list(x2 y1) list(x2 y2)) lineW layer) nil)) cnt = cnt + 1)
	when(car(errset(axlDBCreateLine(list(list(x2 y2) list(x1 y2)) lineW layer) nil)) cnt = cnt + 1)
	when(car(errset(axlDBCreateLine(list(list(x1 y2) list(x1 y1)) lineW layer) nil)) cnt = cnt + 1)
	cnt
)
)

procedure( zanford_panelize_wizard_circle(cx cy dia lineW layer)
let((r)
	r = 0.5 * float(dia)
	if(r > 0.0 then
		if(car(errset(axlDBCreateCircle(list(list(cx cy) r) lineW layer) nil)) then 1 else 0)
	else
		0
	)
)
)

procedure( zanford_panelize_wizard_run(args)
prog((dsn bb bx1 by1 bx2 by2 bw bh bwMm bhMm
      mode nCols nRows maxC maxR gx gy rt rb rl rr
      arrW arrH px1 py1 px2 py2 panelW panelH
      lineW guideLayer fidLayer c r cx1 cy1 cx2 cy2
      addFid fidDia addTool toolDia addVcut
      panelWMm panelHMm linesCreated circlesCreated)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(bf_err("NO_DESIGN_OPEN" "No active Allegro board design is open."))
	)

	bb = zanford_panelize_wizard_outline_bbox()
	unless(listp(bb) && listp(car(bb)) && listp(cadr(bb))
		return(bf_err("BOARD_OUTLINE_NOT_FOUND" "Could not detect board outline bounding box."))
	)

	bx1 = min(float(caar(bb)) float(caadr(bb)))
	bx2 = max(float(caar(bb)) float(caadr(bb)))
	by1 = min(float(cadar(bb)) float(cadadr(bb)))
	by2 = max(float(cadar(bb)) float(cadadr(bb)))
	bw = bx2 - bx1
	bh = by2 - by1
	when(bw <= 0.0 || bh <= 0.0
		return(bf_err("INVALID_BOARD_SIZE" "Detected board outline has zero width or height."))
	)

	mode = zanford_panelize_wizard_arg(args "mode" "generate")
	unless(stringp(mode) && mode != "" mode = "generate")
	nCols = max(1 round(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "cols" 2) 2.0 1.0 20.0)))
	nRows = max(1 round(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "rows" 2) 2.0 1.0 20.0)))
	maxC = nCols - 1
	maxR = nRows - 1

	gx = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "gapXMm" 0.0) 0.0 0.0 50.0))
	gy = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "gapYMm" 0.0) 0.0 0.0 50.0))
	rt = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "railTopMm" 5.0) 5.0 0.0 50.0))
	rb = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "railBottomMm" 5.0) 5.0 0.0 50.0))
	rl = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "railLeftMm" 0.0) 0.0 0.0 50.0))
	rr = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "railRightMm" 0.0) 0.0 0.0 50.0))

	addFid = zanford_panelize_wizard_bool(zanford_panelize_wizard_arg(args "addFiducials" t) t)
	fidDia = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "fiducialDiaMm" 1.0) 1.0 0.5 5.0))
	addTool = zanford_panelize_wizard_bool(zanford_panelize_wizard_arg(args "addToolingHoles" t) t)
	toolDia = zanford_panelize_wizard_mm_to_uu(zanford_panelize_wizard_float(zanford_panelize_wizard_arg(args "toolingDiaMm" 2.0) 2.0 1.0 8.0))
	addVcut = zanford_panelize_wizard_bool(zanford_panelize_wizard_arg(args "addVcut" t) t)

	arrW = float(nCols) * bw + float(maxC) * gx
	arrH = float(nRows) * bh + float(maxR) * gy
	px1 = bx1 - rl
	py1 = by1 - rb
	px2 = bx1 + arrW + rr
	py2 = by1 + arrH + rt
	panelW = px2 - px1
	panelH = py2 - py1
	bwMm = zanford_panelize_wizard_uu_to_mm(bw)
	bhMm = zanford_panelize_wizard_uu_to_mm(bh)
	panelWMm = zanford_panelize_wizard_uu_to_mm(panelW)
	panelHMm = zanford_panelize_wizard_uu_to_mm(panelH)

	if(mode == "preview" then
		return(bf_ok(strcat(
			"{\"summary\":{\"mode\":\"preview\""
			",\"singleBoardMm\":" sprintf(nil "\"%.2f x %.2f\"" bwMm bhMm)
			",\"array\":" sprintf(nil "\"%d x %d\"" nCols nRows)
			",\"panelSizeMm\":" sprintf(nil "\"%.2f x %.2f\"" panelWMm panelHMm)
			",\"linesCreated\":0,\"circlesCreated\":0}}"
		)))
	)

	lineW = zanford_panelize_wizard_mm_to_uu(0.15)
	guideLayer = "BOARD GEOMETRY/DIMENSION"
	unless(car(errset(axlIsLayer(guideLayer) nil))
		guideLayer = "BOARD GEOMETRY/OUTLINE"
	)
	fidLayer = "BOARD GEOMETRY/SILKSCREEN_TOP"
	unless(car(errset(axlIsLayer(fidLayer) nil))
		fidLayer = guideLayer
	)

	linesCreated = 0
	circlesCreated = 0

	linesCreated = linesCreated + zanford_panelize_wizard_rect(px1 py1 px2 py2 lineW guideLayer)
	for(c 0 maxC
		for(r 0 maxR
			when(isCallable('bf_should_cancel) && bf_should_cancel()
				return(bf_err("CANCELLED" "Panel frame generation cancelled by user."))
			)
			cx1 = bx1 + float(c) * (bw + gx)
			cy1 = by1 + float(r) * (bh + gy)
			cx2 = cx1 + bw
			cy2 = cy1 + bh
			linesCreated = linesCreated + zanford_panelize_wizard_rect(cx1 cy1 cx2 cy2 lineW guideLayer)
		)
	)

	when(addVcut
		let((ext vx vy vY1 vY2 vX1 vX2 gIdx needV)
			ext = zanford_panelize_wizard_mm_to_uu(3.0)
			vY1 = py1 - ext
			vY2 = py2 + ext
			vX1 = px1 - ext
			vX2 = px2 + ext
			for(c 0 nCols
				needV = (c == 0 && rl > 0.0) || (c == nCols && rr > 0.0) || (c > 0 && c < nCols && gx <= 0.001)
				when(needV
					gIdx = if(c > 0 then c - 1 else 0)
					vx = bx1 + float(c) * bw + float(gIdx) * gx
					when(car(errset(axlDBCreateLine(list(list(vx vY1) list(vx vY2)) lineW guideLayer) nil))
						linesCreated = linesCreated + 1
					)
				)
			)
			for(r 0 nRows
				needV = (r == 0 && rb > 0.0) || (r == nRows && rt > 0.0) || (r > 0 && r < nRows && gy <= 0.001)
				when(needV
					gIdx = if(r > 0 then r - 1 else 0)
					vy = by1 + float(r) * bh + float(gIdx) * gy
					when(car(errset(axlDBCreateLine(list(list(vX1 vy) list(vX2 vy)) lineW guideLayer) nil))
						linesCreated = linesCreated + 1
					)
				)
			)
		)
	)

	when(addFid && (rt > 0.0 || rb > 0.0 || rl > 0.0 || rr > 0.0)
		let((offX xL xR yB yT yMid)
			if(rt > 0.0 || rb > 0.0 then
				offX = min(zanford_panelize_wizard_mm_to_uu(5.0) 0.15 * panelW)
				xL = px1 + offX
				xR = px2 - offX
				if(rt > 0.0 && rb > 0.0 then
					yB = py1 + 0.5 * rb
					yT = py2 - 0.5 * rt
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL yB fidDia lineW fidLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xR yB fidDia lineW fidLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL yT fidDia lineW fidLayer)
				else
					yMid = if(rb > 0.0 then py1 + 0.5 * rb else py2 - 0.5 * rt)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL yMid fidDia lineW fidLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xR yMid fidDia lineW fidLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(px1 + 0.5 * panelW yMid fidDia lineW fidLayer)
				)
			else
				let((offY yB2 yT2 xL2)
					offY = min(zanford_panelize_wizard_mm_to_uu(5.0) 0.15 * panelH)
					yB2 = py1 + offY
					yT2 = py2 - offY
					xL2 = if(rl > 0.0 then px1 + 0.5 * rl else px2 - 0.5 * rr)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL2 yB2 fidDia lineW fidLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL2 yT2 fidDia lineW fidLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL2 py1 + 0.5 * panelH fidDia lineW fidLayer)
				)
			)
		)
	)

	when(addTool && (rt > 0.0 || rb > 0.0 || rl > 0.0 || rr > 0.0)
		let((offX xL xR yB yT)
			if(rt > 0.0 || rb > 0.0 then
				offX = min(zanford_panelize_wizard_mm_to_uu(3.5) 0.12 * panelW)
				xL = px1 + offX
				xR = px2 - offX
				when(rb > 0.0
					yB = py1 + 0.5 * rb
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL yB toolDia lineW guideLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xR yB toolDia lineW guideLayer)
				)
				when(rt > 0.0
					yT = py2 - 0.5 * rt
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL yT toolDia lineW guideLayer)
					circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xR yT toolDia lineW guideLayer)
				)
			else
				let((offY yB2 yT2 xL2 xR2)
					offY = min(zanford_panelize_wizard_mm_to_uu(3.5) 0.12 * panelH)
					yB2 = py1 + offY
					yT2 = py2 - offY
					when(rl > 0.0
						xL2 = px1 + 0.5 * rl
						circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL2 yB2 toolDia lineW guideLayer)
						circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xL2 yT2 toolDia lineW guideLayer)
					)
					when(rr > 0.0
						xR2 = px2 - 0.5 * rr
						circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xR2 yB2 toolDia lineW guideLayer)
						circlesCreated = circlesCreated + zanford_panelize_wizard_circle(xR2 yT2 toolDia lineW guideLayer)
					)
				)
			)
		)
	)

	errset(axlVisibleLayer(guideLayer t) nil)
	errset(axlVisibleLayer(fidLayer t) nil)
	errset(axlVisibleUpdate(t) nil)
	errset(axlZoomFit() nil)

	return(bf_ok(strcat(
		"{\"summary\":{\"mode\":\"generate\""
		",\"singleBoardMm\":" sprintf(nil "\"%.2f x %.2f\"" bwMm bhMm)
		",\"array\":" sprintf(nil "\"%d x %d\"" nCols nRows)
		",\"panelSizeMm\":" sprintf(nil "\"%.2f x %.2f\"" panelWMm panelHMm)
		",\"linesCreated\":" sprintf(nil "%d" linesCreated)
		",\"circlesCreated\":" sprintf(nil "%d" circlesCreated)
		",\"guideLayer\":" sprintf(nil "\"%s\"" guideLayer) "}}"
	)))
)
)
