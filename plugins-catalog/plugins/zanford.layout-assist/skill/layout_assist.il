; =============================================================================
; BoomFlow Community Plugin: zanford.layout-assist
; File: skill/layout_assist.il
; Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1 compatible.
; =============================================================================

procedure( zanford_layout_assist_arg(args key defaultVal)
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

procedure( zanford_layout_assist_bool(val fallback)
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

procedure( zanford_layout_assist_float(val fallback)
let((parsed)
	cond(
		(floatp(val) val)
		(fixp(val) float(val))
		(stringp(val)
			parsed = errset(atof(val) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		)
		(t float(fallback))
	)
)
)

procedure( zanford_layout_assist_len_uu(val unit)
let((u s res)
	u = if(stringp(unit) && lowerCase(unit) == "mil" then "mil" else "mm")
	s = sprintf(nil "%.4f %s" float(val) u)
	res = car(errset(axlMKS2UU(s) nil))
	if(numberp(res) then float(res) else float(val))
)
)

procedure( zanford_layout_assist_sym(obj)
	cond(
		(!obj nil)
		(obj->objType == "symbol" obj)
		(obj->objType == "component" car(errset(obj->symbol nil)))
		(obj->parent && obj->parent->objType == "symbol" obj->parent)
		(t nil)
	)
)

procedure( zanford_layout_assist_selected()
prog((raw syms seen s)
	raw = car(errset(axlGetSelSet() nil))
	syms = nil
	seen = makeTable("zfLaSeen" nil)
	foreach(o raw
		s = zanford_layout_assist_sym(o)
		when(s && !seen[s]
			seen[s] = t
			syms = append1(syms s)
		)
	)
	return(syms)
)
)

procedure( zanford_layout_assist_metrics(sym)
let((bb xy x1 y1 x2 y2 cx cy w h)
	bb = car(errset(sym->bBox nil))
	if(listp(bb) && listp(car(bb)) && listp(cadr(bb)) then
		x1 = min(float(caar(bb)) float(caadr(bb)))
		x2 = max(float(caar(bb)) float(caadr(bb)))
		y1 = min(float(cadar(bb)) float(cadadr(bb)))
		y2 = max(float(cadar(bb)) float(cadadr(bb)))
	else
		xy = car(errset(sym->xy nil))
		x1 = if(listp(xy) then float(car(xy)) else 0.0)
		y1 = if(listp(xy) then float(cadr(xy)) else 0.0)
		x2 = x1
		y2 = y1
	)
	cx = 0.5 * (x1 + x2)
	cy = 0.5 * (y1 + y2)
	w = x2 - x1
	h = y2 - y1
	list(sym x1 x2 y1 y2 cx cy w h)
)
)

procedure( zanford_layout_assist_sort(mList keyIdx ascending)
let((arr n i j tmp a b)
	arr = listToVector(mList)
	n = length(mList)
	for(i 0 n - 2
		for(j i + 1 n - 1
			a = nth(keyIdx arr[i])
			b = nth(keyIdx arr[j])
			when(if(ascending then b < a else b > a)
				tmp = arr[i]
				arr[i] = arr[j]
				arr[j] = tmp
			)
		)
	)
	vectorToList(arr)
)
)

procedure( zanford_layout_assist_run(args)
prog((dsn action unit syms metrics moved)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(bf_err("NO_DESIGN_OPEN" "No active Allegro board design is open."))
	)

	action = lowerCase(or(zanford_layout_assist_arg(args "action" "align") "align"))
	unit = lowerCase(or(zanford_layout_assist_arg(args "unit" "mm") "mm"))

	cond(
		(action == "align"
			let((mode anchorMode firstM minX maxX minY maxY sumCx sumCy n targetVal m sym dx dy)
				syms = zanford_layout_assist_selected()
				when(length(syms) < 2
					return(bf_err("NEED_AT_LEAST_2_COMPONENTS" "Select at least 2 components in Allegro before aligning."))
				)
				metrics = nil
				foreach(s syms metrics = append1(metrics zanford_layout_assist_metrics(s)))
				firstM = car(metrics)
				minX = nth(1 firstM) maxX = nth(2 firstM)
				minY = nth(3 firstM) maxY = nth(4 firstM)
				sumCx = 0.0 sumCy = 0.0
				n = float(length(metrics))
				foreach(m metrics
					when(nth(1 m) < minX minX = nth(1 m))
					when(nth(2 m) > maxX maxX = nth(2 m))
					when(nth(3 m) < minY minY = nth(3 m))
					when(nth(4 m) > maxY maxY = nth(4 m))
					sumCx = sumCx + nth(5 m)
					sumCy = sumCy + nth(6 m)
				)
				mode = lowerCase(or(zanford_layout_assist_arg(args "alignMode" "left") "left"))
				anchorMode = lowerCase(or(zanford_layout_assist_arg(args "anchorMode" "edge") "edge"))
				targetVal = cond(
					(anchorMode == "first"
						cond(
							(mode == "left" nth(1 firstM))
							(mode == "right" nth(2 firstM))
							(mode == "bottom" nth(3 firstM))
							(mode == "top" nth(4 firstM))
							(mode == "center_x" nth(5 firstM))
							(mode == "center_y" nth(6 firstM))
							(t nth(1 firstM))
						)
					)
					(mode == "left" minX)
					(mode == "right" maxX)
					(mode == "bottom" minY)
					(mode == "top" maxY)
					(mode == "center_x" sumCx / n)
					(mode == "center_y" sumCy / n)
					(t minX)
				)
				moved = 0
				foreach(m metrics
					when(isCallable('bf_should_cancel) && bf_should_cancel()
						return(bf_err("CANCELLED" "Alignment cancelled by user."))
					)
					sym = nth(0 m)
					dx = 0.0 dy = 0.0
					cond(
						(mode == "left" dx = targetVal - nth(1 m))
						(mode == "right" dx = targetVal - nth(2 m))
						(mode == "bottom" dy = targetVal - nth(3 m))
						(mode == "top" dy = targetVal - nth(4 m))
						(mode == "center_x" dx = targetVal - nth(5 m))
						(mode == "center_y" dy = targetVal - nth(6 m))
					)
					when(abs(dx) > 1e-4 || abs(dy) > 1e-4
						when(car(errset(axlTransformObject(sym ?move list(dx dy)) nil))
							moved = moved + 1
						)
					)
				)
				errset(axlVisibleUpdate(t) nil)
				errset(axlFlushDisplay() nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"align\",\"mode\":" sprintf(nil "\"%s\"" mode)
					",\"selectedCount\":" sprintf(nil "%d" length(syms))
					",\"movedCount\":" sprintf(nil "%d" moved) "}}"
				)))
			)
		)

		(action == "distribute"
			let((axis distMode spacingVal sorted firstM lastM step pitchUu gapUu curEdge idx m sym dx dy)
				syms = zanford_layout_assist_selected()
				axis = lowerCase(or(zanford_layout_assist_arg(args "axis" "x") "x"))
				distMode = lowerCase(or(zanford_layout_assist_arg(args "distMode" "even") "even"))
				spacingVal = zanford_layout_assist_float(zanford_layout_assist_arg(args "spacing" 2.0) 2.0)
				when((distMode == "even" && length(syms) < 3) || (distMode != "even" && length(syms) < 2)
					return(bf_err("TOO_FEW_COMPONENTS" "Select at least 3 components for even distribution or 2 for pitch/gap."))
				)
				metrics = nil
				foreach(s syms metrics = append1(metrics zanford_layout_assist_metrics(s)))
				sorted = if(axis == "y" then
					zanford_layout_assist_sort(metrics 6 nil)
				else
					zanford_layout_assist_sort(metrics 5 t)
				)
				firstM = car(sorted)
				lastM = car(last(sorted))
				moved = 0
				cond(
					(distMode == "even"
						step = if(axis == "y" then
							(nth(6 lastM) - nth(6 firstM)) / float(length(sorted) - 1)
						else
							(nth(5 lastM) - nth(5 firstM)) / float(length(sorted) - 1)
						)
						idx = 0
						foreach(m sorted
							when(idx > 0 && idx < length(sorted) - 1
								sym = nth(0 m)
								dx = if(axis == "x" then (nth(5 firstM) + step * float(idx)) - nth(5 m) else 0.0)
								dy = if(axis == "y" then (nth(6 firstM) + step * float(idx)) - nth(6 m) else 0.0)
								when(abs(dx) > 1e-4 || abs(dy) > 1e-4
									when(car(errset(axlTransformObject(sym ?move list(dx dy)) nil))
										moved = moved + 1
									)
								)
							)
							idx = idx + 1
						)
					)
					(distMode == "pitch"
						pitchUu = zanford_layout_assist_len_uu(spacingVal unit)
						idx = 0
						foreach(m sorted
							when(idx > 0
								sym = nth(0 m)
								dx = if(axis == "x" then (nth(5 firstM) + pitchUu * float(idx)) - nth(5 m) else 0.0)
								dy = if(axis == "y" then (nth(6 firstM) - pitchUu * float(idx)) - nth(6 m) else 0.0)
								when(abs(dx) > 1e-4 || abs(dy) > 1e-4
									when(car(errset(axlTransformObject(sym ?move list(dx dy)) nil))
										moved = moved + 1
									)
								)
							)
							idx = idx + 1
						)
					)
					(t
						gapUu = zanford_layout_assist_len_uu(spacingVal unit)
						curEdge = if(axis == "y" then nth(3 firstM) else nth(2 firstM))
						idx = 0
						foreach(m sorted
							when(idx > 0
								sym = nth(0 m)
								if(axis == "x" then
									dx = (curEdge + gapUu) - nth(1 m)
									dy = 0.0
									curEdge = curEdge + gapUu + nth(7 m)
								else
									dx = 0.0
									dy = (curEdge - gapUu) - nth(4 m)
									curEdge = curEdge - gapUu - nth(8 m)
								)
								when(abs(dx) > 1e-4 || abs(dy) > 1e-4
									when(car(errset(axlTransformObject(sym ?move list(dx dy)) nil))
										moved = moved + 1
									)
								)
							)
							idx = idx + 1
						)
					)
				)
				errset(axlVisibleUpdate(t) nil)
				errset(axlFlushDisplay() nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"distribute\",\"axis\":" sprintf(nil "\"%s\"" axis)
					",\"mode\":" sprintf(nil "\"%s\"" distMode)
					",\"selectedCount\":" sprintf(nil "%d" length(sorted))
					",\"movedCount\":" sprintf(nil "%d" moved) "}}"
				)))
			)
		)

		(action == "gather"
			let((scopeMode filterText upFilter gapVal gapUu cols sumX sumY maxW maxH cellW cellH originX originY col row m sym dx dy)
				scopeMode = lowerCase(or(zanford_layout_assist_arg(args "gatherScope" "selected") "selected"))
				filterText = or(zanford_layout_assist_arg(args "filterText" "") "")
				upFilter = upperCase(if(stringp(filterText) then filterText else ""))
				gapVal = zanford_layout_assist_float(zanford_layout_assist_arg(args "spacing" 1.0) 1.0)
				cols = round(zanford_layout_assist_float(zanford_layout_assist_arg(args "cols" 0) 0.0))

				syms = nil
				cond(
					(scopeMode == "prefix" && upFilter != ""
						foreach(c car(errset(dsn->components nil))
							let((ref s)
								ref = upperCase(or(car(errset(c->name nil)) ""))
								s = car(errset(c->symbol nil))
								when(s && nindex(ref upFilter) == 1
									syms = append1(syms s)
								)
							)
						)
					)
					(scopeMode == "net" && upFilter != ""
						let((seen netObj nName s)
							seen = makeTable("zfLaNet" nil)
							foreach(netObj car(errset(dsn->nets nil))
								nName = upperCase(or(car(errset(netObj->name nil)) ""))
								when(nName == upFilter
									foreach(br car(errset(netObj->branches nil))
										foreach(ch car(errset(br->children nil))
											when(ch->objType == "pin" && ch->component && ch->component->symbol
												s = ch->component->symbol
												unless(seen[s]
													seen[s] = t
													syms = append1(syms s)
												)
											)
										)
									)
								)
							)
						)
					)
					(t
						syms = zanford_layout_assist_selected()
					)
				)
				when(null(syms)
					return(bf_err("NO_COMPONENTS_MATCHED" "No matching components found to gather."))
				)

				metrics = nil
				sumX = 0.0 sumY = 0.0 maxW = 0.0 maxH = 0.0
				foreach(s syms
					m = zanford_layout_assist_metrics(s)
					metrics = append1(metrics m)
					sumX = sumX + nth(5 m)
					sumY = sumY + nth(6 m)
					when(nth(7 m) > maxW maxW = nth(7 m))
					when(nth(8 m) > maxH maxH = nth(8 m))
				)
				gapUu = zanford_layout_assist_len_uu(gapVal unit)
				cellW = max(gapUu maxW + gapUu)
				cellH = max(gapUu maxH + gapUu)
				when(cols <= 0 cols = max(1 round(sqrt(float(length(metrics))))))
				originX = (sumX / float(length(metrics))) - 0.5 * float(cols - 1) * cellW
				originY = (sumY / float(length(metrics))) + 0.5 * float((length(metrics) - 1) / cols) * cellH

				moved = 0 col = 0 row = 0
				foreach(m metrics
					sym = nth(0 m)
					dx = (originX + float(col) * cellW) - nth(5 m)
					dy = (originY - float(row) * cellH) - nth(6 m)
					when(car(errset(axlTransformObject(sym ?move list(dx dy)) nil))
						moved = moved + 1
					)
					col = col + 1
					when(col >= cols col = 0 row = row + 1)
				)
				errset(axlVisibleUpdate(t) nil)
				errset(axlFlushDisplay() nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"gather\",\"matchedCount\":" sprintf(nil "%d" length(metrics))
					",\"movedCount\":" sprintf(nil "%d" moved)
					",\"cols\":" sprintf(nil "%d" cols) "}}"
				)))
			)
		)

		(action == "mirror_group"
			let((axis flipSide minX maxX minY maxY gcx gcy m sym dx dy)
				axis = lowerCase(or(zanford_layout_assist_arg(args "axis" "x") "x"))
				flipSide = zanford_layout_assist_bool(zanford_layout_assist_arg(args "flipSide" nil) nil)
				syms = zanford_layout_assist_selected()
				when(null(syms)
					return(bf_err("NO_COMPONENTS_SELECTED" "Select components in Allegro before mirroring."))
				)
				metrics = nil
				foreach(s syms metrics = append1(metrics zanford_layout_assist_metrics(s)))
				minX = nth(1 car(metrics)) maxX = nth(2 car(metrics))
				minY = nth(3 car(metrics)) maxY = nth(4 car(metrics))
				foreach(m metrics
					when(nth(1 m) < minX minX = nth(1 m))
					when(nth(2 m) > maxX maxX = nth(2 m))
					when(nth(3 m) < minY minY = nth(3 m))
					when(nth(4 m) > maxY maxY = nth(4 m))
				)
				gcx = 0.5 * (minX + maxX)
				gcy = 0.5 * (minY + maxY)
				moved = 0
				foreach(m metrics
					sym = nth(0 m)
					if(flipSide then
						when(car(errset(axlTransformObject(sym ?mirror t ?origin list(gcx gcy)) nil))
							moved = moved + 1
						)
					else
						if(axis == "y" then
							dx = 0.0
							dy = (2.0 * gcy - nth(6 m)) - nth(6 m)
						else
							dx = (2.0 * gcx - nth(5 m)) - nth(5 m)
							dy = 0.0
						)
						when(car(errset(axlTransformObject(sym ?move list(dx dy)) nil))
							moved = moved + 1
						)
					)
				)
				errset(axlVisibleUpdate(t) nil)
				errset(axlFlushDisplay() nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"mirror_group\",\"axis\":" sprintf(nil "\"%s\"" axis)
					",\"flipSide\":" if(flipSide then "true" else "false")
					",\"movedCount\":" sprintf(nil "%d" moved) "}}"
				)))
			)
		)

		(t
			return(bf_err("UNKNOWN_ACTION" strcat("Unsupported layout action: " action)))
		)
	)
)
)
