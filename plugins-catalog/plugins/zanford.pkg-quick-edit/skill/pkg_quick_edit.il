; =============================================================================
; BoomFlow Community Plugin: zanford.pkg-quick-edit
; File: skill/pkg_quick_edit.il
; Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1 compatible.
; =============================================================================

procedure( zanford_pkg_quick_edit_arg(args key defaultVal)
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

procedure( zanford_pkg_quick_edit_float(val fallback)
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

procedure( zanford_pkg_quick_edit_len_uu(val unit)
let((u s res)
	u = if(stringp(unit) && lowerCase(unit) == "mil" then "mil" else "mm")
	s = sprintf(nil "%.4f %s" float(val) u)
	res = car(errset(axlMKS2UU(s) nil))
	if(numberp(res) then float(res) else float(val))
)
)

procedure( zanford_pkg_quick_edit_collect_pins()
let((dsn pins)
	dsn = car(errset(axlDBGetDesign() nil))
	pins = nil
	when(dsn
		axlClearSelSet()
		axlSetFindFilter(?enabled '("NOALL" "PINS") ?onButtons '("PINS"))
		axlAddSelectAll()
		pins = setof(x car(errset(axlGetSelSet() nil)) (x && x->objType == "pin"))
		axlClearSelSet()
	)
	pins
)
)

procedure( zanford_pkg_quick_edit_run(args)
prog((dsn action unit)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(bf_err("NO_DESIGN_OPEN" "No active Allegro drawing or board is open."))
	)

	action = lowerCase(or(zanford_pkg_quick_edit_arg(args "action" "change_origin") "change_origin"))
	unit = lowerCase(or(zanford_pkg_quick_edit_arg(args "unit" "mm") "mm"))

	cond(
		(action == "change_origin"
			let((mode customX customY targetPt pins bb ok)
				mode = lowerCase(or(zanford_pkg_quick_edit_arg(args "originMode" "center") "center"))
				customX = zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "customX" 0.0) 0.0)
				customY = zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "customY" 0.0) 0.0)
				targetPt = nil
				cond(
					(mode == "pin1"
						pins = zanford_pkg_quick_edit_collect_pins()
						foreach(p pins
							when(!targetPt && stringp(p->number) && (p->number == "1" || upperCase(p->number) == "A1")
								targetPt = car(errset(p->xy nil))
							)
						)
						unless(targetPt return(bf_err("PIN_1_NOT_FOUND" "Could not find Pin 1 / A1 in active drawing.")))
					)
					(mode == "custom"
						targetPt = list(
							zanford_pkg_quick_edit_len_uu(customX unit)
							zanford_pkg_quick_edit_len_uu(customY unit)
						)
					)
					(t
						pins = zanford_pkg_quick_edit_collect_pins()
						if(pins then
							let((minX maxX minY maxY xy)
								xy = car(pins)->xy
								minX = float(car(xy)) maxX = minX
								minY = float(cadr(xy)) maxY = minY
								foreach(p pins
									xy = p->xy
									when(float(car(xy)) < minX minX = float(car(xy)))
									when(float(car(xy)) > maxX maxX = float(car(xy)))
									when(float(cadr(xy)) < minY minY = float(cadr(xy)))
									when(float(cadr(xy)) > maxY maxY = float(cadr(xy)))
								)
								targetPt = list(0.5 * (minX + maxX) 0.5 * (minY + maxY))
							)
						else
							bb = car(errset(axlExtentDB() nil))
							unless(listp(bb) && listp(car(bb)) && listp(cadr(bb))
								return(bf_err("EMPTY_DESIGN_EXTENT" "No geometry found to compute center origin."))
							)
							targetPt = list(
								0.5 * (float(caar(bb)) + float(caadr(bb)))
								0.5 * (float(cadar(bb)) + float(cadadr(bb)))
							)
						)
					)
				)
				ok = car(errset(axlDBChangeDesignOrigin(targetPt) nil))
				unless(ok return(bf_err("CHANGE_ORIGIN_FAILED" "Failed to shift drawing origin.")))
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"change_origin\",\"mode\":" sprintf(nil "\"%s\"" mode)
					",\"originX\":" sprintf(nil "%.3f" float(car(targetPt)))
					",\"originY\":" sprintf(nil "%.3f" float(cadr(targetPt))) "}}"
				)))
			)
		)

		(action == "rename_pins"
			let((sortMode startNum prefix pins arr n i j tmp xi yi xj yj swap num newName renamed)
				sortMode = lowerCase(or(zanford_pkg_quick_edit_arg(args "sortMode" "ltr_ttb") "ltr_ttb"))
				startNum = round(zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "startNum" 1) 1.0))
				prefix = or(zanford_pkg_quick_edit_arg(args "pinPrefix" "") "")
				unless(stringp(prefix) prefix = "")

				pins = setof(x car(errset(axlGetSelSet() nil)) (x && x->objType == "pin"))
				when(null(pins) pins = zanford_pkg_quick_edit_collect_pins())
				when(null(pins) return(bf_err("NO_PINS_FOUND" "No pins found in selection or active symbol.")))

				arr = listToVector(pins)
				n = length(pins)
				for(i 0 n - 2
					for(j i + 1 n - 1
						xi = float(car(arr[i]->xy))
						yi = float(cadr(arr[i]->xy))
						xj = float(car(arr[j]->xy))
						yj = float(cadr(arr[j]->xy))
						swap = cond(
							(sortMode == "ttb_ltr" (yj > yi + 1e-3) || (abs(yj - yi) <= 1e-3 && xj < xi))
							(sortMode == "btt_ltr" (yj < yi - 1e-3) || (abs(yj - yi) <= 1e-3 && xj < xi))
							(sortMode == "rtl_ttb" (xj > xi + 1e-3) || (abs(xj - xi) <= 1e-3 && yj > yi))
							(t (xj < xi - 1e-3) || (abs(xj - xi) <= 1e-3 && yj > yi))
						)
						when(swap
							tmp = arr[i]
							arr[i] = arr[j]
							arr[j] = tmp
						)
					)
				)
				pins = vectorToList(arr)
				num = startNum
				renamed = 0
				foreach(p pins
					when(isCallable('bf_should_cancel) && bf_should_cancel()
						return(bf_err("CANCELLED" "Pin rename cancelled by user."))
					)
					newName = sprintf(nil "%s%d" prefix num)
					if(getd('axlDBChangePinNumber) && car(errset(axlDBChangePinNumber(p newName) nil)) then
						renamed = renamed + 1
					else
						when(car(errset(axlDBAddProp(p list("PIN_NUMBER" newName)) nil))
							renamed = renamed + 1
						)
					)
					num = num + 1
				)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"rename_pins\",\"sortMode\":" sprintf(nil "\"%s\"" sortMode)
					",\"renamedCount\":" sprintf(nil "%d" renamed) "}}"
				)))
			)
		)

		(action == "add_keepout"
			let((kind marginVal targetLayer marginUu layerPath sels bb x1 y1 x2 y2 minX maxX minY maxY rectPath created)
				kind = upperCase(or(zanford_pkg_quick_edit_arg(args "keepoutKind" "ROUTE") "ROUTE"))
				marginVal = zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "keepoutMargin" 0.2) 0.2)
				targetLayer = upperCase(or(zanford_pkg_quick_edit_arg(args "keepoutLayer" "ALL") "ALL"))
				when(targetLayer == "" targetLayer = "ALL")
				marginUu = zanford_pkg_quick_edit_len_uu(marginVal unit)

				layerPath = cond(
					(kind == "VIA" strcat("VIA KEEPOUT/" targetLayer))
					(kind == "PACKAGE" strcat("PACKAGE KEEPOUT/" targetLayer))
					(t strcat("ROUTE KEEPOUT/" targetLayer))
				)
				unless(car(errset(axlIsLayer(layerPath) nil))
					layerPath = cond(
						(kind == "VIA" "VIA KEEPOUT/ALL")
						(kind == "PACKAGE" "PACKAGE KEEPOUT/ALL")
						(t "ROUTE KEEPOUT/ALL")
					)
				)

				sels = car(errset(axlGetSelSet() nil))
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
				unless(minX
					bb = car(errset(axlExtentDB() nil))
					when(listp(bb) && listp(car(bb)) && listp(cadr(bb))
						minX = min(float(caar(bb)) float(caadr(bb)))
						maxX = max(float(caar(bb)) float(caadr(bb)))
						minY = min(float(cadar(bb)) float(cadadr(bb)))
						maxY = max(float(cadar(bb)) float(cadadr(bb)))
					)
				)
				unless(minX return(bf_err("NO_VALID_BBOX" "Unable to determine bounding box for keepout.")))

				minX = minX - marginUu
				maxX = maxX + marginUu
				minY = minY - marginUu
				maxY = maxY + marginUu
				rectPath = axlPathStart(list(list(minX minY) list(maxX minY) list(maxX maxY) list(minX maxY) list(minX minY)))
				created = car(errset(axlDBCreateShape(rectPath t layerPath) nil))
				unless(created return(bf_err("CREATE_KEEPOUT_FAILED" "Failed to create keepout shape.")))
				errset(axlVisibleLayer(layerPath t) nil)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"add_keepout\",\"layer\":" sprintf(nil "\"%s\"" layerPath) "}}"
				)))
			)
		)

		(action == "oblong_thermal"
			let((iw ih ow oh sw outerPoly innerPoly hSpoke vSpoke resPolys p created)
				iw = zanford_pkg_quick_edit_len_uu(zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "innerW" 1.2) 1.2) unit)
				ih = zanford_pkg_quick_edit_len_uu(zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "innerH" 0.8) 0.8) unit)
				ow = zanford_pkg_quick_edit_len_uu(zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "outerW" 2.0) 2.0) unit)
				oh = zanford_pkg_quick_edit_len_uu(zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "outerH" 1.6) 1.6) unit)
				sw = zanford_pkg_quick_edit_len_uu(zanford_pkg_quick_edit_float(zanford_pkg_quick_edit_arg(args "spokeW" 0.3) 0.3) unit)
				when(ow <= iw || oh <= ih || sw <= 0.0
					return(bf_err("INVALID_DIMENSIONS" "Outer dimensions must exceed inner dimensions and spoke width must be positive."))
				)
				outerPoly = axlPolyFromHole(list(list(-0.5 * ow -0.5 * oh) list(0.5 * ow 0.5 * oh)))
				innerPoly = axlPolyFromHole(list(list(-0.5 * iw -0.5 * ih) list(0.5 * iw 0.5 * ih)))
				hSpoke = axlPolyFromHole(list(list(-0.6 * ow -0.5 * sw) list(0.6 * ow 0.5 * sw)))
				vSpoke = axlPolyFromHole(list(list(-0.5 * sw -0.6 * oh) list(0.5 * sw 0.6 * oh)))
				resPolys = axlPolyOperation(outerPoly innerPoly 'ANDNOT)
				resPolys = axlPolyOperation(resPolys hSpoke 'ANDNOT)
				resPolys = axlPolyOperation(resPolys vSpoke 'ANDNOT)
				created = 0
				foreach(p resPolys
					when(car(errset(axlDBCreateShape(p t "ETCH/TOP") nil))
						created = created + 1
					)
				)
				errset(axlVisibleUpdate(t) nil)
				return(bf_ok(strcat(
					"{\"summary\":{\"action\":\"oblong_thermal\",\"shapesCreated\":" sprintf(nil "%d" created) "}}"
				)))
			)
		)

		(t
			return(bf_err("UNKNOWN_ACTION" strcat("Unsupported action: " action)))
		)
	)
)
)
