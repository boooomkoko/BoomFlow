; =============================================================================
; BoomFlow Community Plugin: zanford.route-assist
; File: skill/route_assist.il
; Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1 compatible. Zero axlShell calls.
; Operations:
;   - match_group   : Batch create Relative Propagation Delay Match Group
;   - replace_via   : Batch replace via padstack (selected or all matching)
;   - change_width  : Batch change cline width (selected or by net)
;   - line_to_shape : Convert selected clines/lines to filled shapes (C2S)
;   - swap_layer    : Batch move selected routing/shapes/text to target subclass
; =============================================================================

procedure( zanford_route_assist_arg(args key defaultVal)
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

procedure( zanford_route_assist_bool(val fallback)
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

procedure( zanford_route_assist_float(val fallback)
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

procedure( zanford_route_assist_len_uu(val unit)
let((u s res)
	u = if(stringp(unit) && lowerCase(unit) == "mm" then "mm" else "mil")
	s = sprintf(nil "%.4f %s" float(val) u)
	res = car(errset(axlMKS2UU(s) nil))
	if(numberp(res) then float(res) else float(val))
)
)

procedure( zanford_route_assist_esc(str)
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

procedure( zanford_route_assist_q(str)
	sprintf(nil "\"%s\"" zanford_route_assist_esc(str))
)

procedure( zanford_route_assist_run(args)
prog((dsn action unit)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(bf_err("NO_DESIGN_OPEN" "No active Allegro board design is open."))
	)

	action = lowerCase(or(zanford_route_assist_arg(args "action" "match_group") "match_group"))
	unit = lowerCase(or(zanford_route_assist_arg(args "unit" "mil") "mil"))

	cond(
		(action == "match_group"
			let((gName netNamesRaw tokens netMap targetNets n upN deltaVal tolStr propVal added)
				gName = or(zanford_route_assist_arg(args "groupName" "MG_BUS0") "MG_BUS0")
				when(gName == "" gName = "MG_BUS0")
				netNamesRaw = or(zanford_route_assist_arg(args "netNames" "") "")
				deltaVal = zanford_route_assist_float(zanford_route_assist_arg(args "deltaTolerance" 50.0) 50.0)
				tokens = if(stringp(netNamesRaw) && netNamesRaw != "" then parseString(netNamesRaw "|,;\r\n ") else nil)

				netMap = makeTable("zfRaMg" nil)
				foreach(n car(errset(dsn->nets nil))
					when(stringp(n->name) netMap[upperCase(n->name)] = n)
				)
				targetNets = nil
				if(tokens then
					foreach(tok tokens
						upN = upperCase(tok)
						when(netMap[upN] targetNets = append1(targetNets netMap[upN]))
					)
				else
					let((seen)
						seen = makeTable("zfRaMgSel" nil)
						foreach(o car(errset(axlGetSelSet() nil))
							n = car(errset(o->net nil))
							when(n && stringp(n->name) && !seen[n->name]
								seen[n->name] = t
								targetNets = append1(targetNets n)
							)
						)
					)
				)
				when(length(targetNets) < 2
					return(bf_err("NEED_AT_LEAST_2_NETS" "Provide or select at least 2 nets to create a Match Group."))
				)
				tolStr = sprintf(nil "%.2f %s" deltaVal if(unit == "mm" then "mm" else "mil"))
				propVal = strcat(gName ":G::0:" tolStr)
				added = 0
				if(getd('axlMatchGroupCreate) && car(errset(axlMatchGroupCreate(gName targetNets) nil)) then
					added = length(targetNets)
				else
					foreach(n targetNets
						when(car(errset(axlDBAddProp(n list("RELATIVE_PROPAGATION_DELAY" propVal)) nil))
							added = added + 1
						)
					)
				)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"match_group\",\"groupName\":" zanford_route_assist_q(gName)
					",\"netCount\":" sprintf(nil "%d" added)
					",\"tolerance\":" zanford_route_assist_q(tolStr) "}}"
				)))
			)
		)

		(action == "replace_via"
			let((fromName toName scope vias v replaced xy netName)
				fromName = or(zanford_route_assist_arg(args "fromVia" "") "")
				toName = or(zanford_route_assist_arg(args "toVia" "") "")
				scope = lowerCase(or(zanford_route_assist_arg(args "scope" "selected") "selected"))
				when(toName == "" return(bf_err("EMPTY_TARGET_VIA" "Specify target via padstack name.")))

				vias = nil
				if(scope == "all" then
					foreach(net car(errset(dsn->nets nil))
						foreach(br car(errset(net->branches nil))
							foreach(ch car(errset(br->children nil))
								when(ch->objType == "via" && (fromName == "" || lowerCase(or(ch->name "")) == lowerCase(fromName))
									vias = cons(ch vias)
								)
							)
						)
					)
				else
					vias = setof(x car(errset(axlGetSelSet() nil)) (x && x->objType == "via"))
					when(fromName != ""
						vias = setof(x vias (lowerCase(or(x->name "")) == lowerCase(fromName)))
					)
				)
				when(null(vias) return(bf_err("NO_MATCHING_VIAS" "No matching vias found in scope.")))

				replaced = 0
				foreach(v vias
					when(isCallable('bf_should_cancel) && bf_should_cancel()
						return(bf_err("CANCELLED" "Via replacement cancelled by user."))
					)
					if(getd('axlReplacePadstack) && car(errset(axlReplacePadstack(v toName) nil)) then
						replaced = replaced + 1
					else
						xy = car(errset(v->xy nil))
						netName = car(errset(v->net->name nil))
						when(xy
							errset(axlDeleteObject(v) nil)
							when(car(errset(axlDBCreateVia(toName xy netName) nil))
								replaced = replaced + 1
							)
						)
					)
				)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"replace_via\",\"toVia\":" zanford_route_assist_q(toName)
					",\"replacedCount\":" sprintf(nil "%d" replaced) "}}"
				)))
			)
		)

		(action == "change_width"
			let((widthVal widthUu scope upNet segs s changed)
				widthVal = zanford_route_assist_float(zanford_route_assist_arg(args "lineWidth" 5.0) 5.0)
				widthUu = zanford_route_assist_len_uu(widthVal unit)
				when(widthUu <= 0.0 return(bf_err("INVALID_WIDTH" "Line width must be positive.")))
				scope = lowerCase(or(zanford_route_assist_arg(args "scope" "selected") "selected"))
				upNet = upperCase(or(zanford_route_assist_arg(args "netFilter" "") ""))

				segs = nil
				if(scope == "net" && upNet != "" then
					foreach(n car(errset(dsn->nets nil))
						when(upperCase(or(n->name "")) == upNet
							foreach(br car(errset(n->branches nil))
								foreach(ch car(errset(br->children nil))
									when(ch->objType == "path" && ch->segments
										segs = append(ch->segments segs)
									)
								)
							)
						)
					)
				else
					foreach(o car(errset(axlGetSelSet() nil))
						cond(
							(o->objType == "path" && o->segments segs = append(o->segments segs))
							(o->objType == "line" || o->objType == "arc" segs = cons(o segs))
						)
					)
				)
				when(null(segs) return(bf_err("NO_CLINES_FOUND" "Select clines/segments or specify a valid net name.")))

				changed = 0
				foreach(s segs
					when(car(errset(axlChangeWidth(s widthUu) nil))
						changed = changed + 1
					)
				)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"change_width\",\"changedSegments\":" sprintf(nil "%d" changed) "}}"
				)))
			)
		)

		(action == "line_to_shape"
			let((deleteOrig objs o layer netName polys p converted)
				deleteOrig = zanford_route_assist_bool(zanford_route_assist_arg(args "deleteOriginal" t) t)
				objs = setof(x car(errset(axlGetSelSet() nil)) (x && (x->objType == "path" || x->objType == "line" || x->objType == "arc")))
				when(null(objs) return(bf_err("NO_LINES_SELECTED" "Select clines or lines in Allegro first.")))
				converted = 0
				foreach(o objs
					layer = car(errset(o->layer nil))
					netName = car(errset(o->net->name nil))
					polys = car(errset(axlPolyFromDB(o) nil))
					when(polys && stringp(layer)
						foreach(p polys
							when(car(errset(axlDBCreateShape(p t layer netName) nil))
								converted = converted + 1
							)
						)
						when(deleteOrig errset(axlDeleteObject(o) nil))
					)
				)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"line_to_shape\",\"shapesCreated\":" sprintf(nil "%d" converted) "}}"
				)))
			)
		)

		(action == "swap_layer"
			let((tgt sels o oldLayer parts cls newLayer moved)
				tgt = upperCase(or(zanford_route_assist_arg(args "targetLayer" "") ""))
				when(tgt == "" return(bf_err("EMPTY_TARGET_LAYER" "Specify target etch layer name (e.g. TOP / BOTTOM / INNER1).")))
				sels = car(errset(axlGetSelSet() nil))
				when(null(sels) return(bf_err("NO_OBJECTS_SELECTED" "Select clines, shapes, or text in Allegro first.")))
				moved = 0
				foreach(o sels
					oldLayer = car(errset(o->layer nil))
					when(stringp(oldLayer)
						parts = parseString(oldLayer "/")
						cls = upperCase(car(parts))
						newLayer = strcat(cls "/" tgt)
						when(car(errset(axlIsLayer(newLayer) nil)) && newLayer != oldLayer
							when(getd('axlDBChangeLayer) && car(errset(axlDBChangeLayer(o newLayer) nil))
								moved = moved + 1
							)
						)
					)
				)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"swap_layer\",\"targetLayer\":" zanford_route_assist_q(tgt)
					",\"movedCount\":" sprintf(nil "%d" moved) "}}"
				)))
			)
		)

		(t
			return(bf_err("UNKNOWN_ACTION" strcat("Unsupported routing action: " action)))
		)
	)
)
)
