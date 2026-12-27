; =============================================================================
; BoomFlow Official Plugin: boomflow.teardrop-assistant
; File: skill/teardrop.il
;
; Native Allegro SKILL teardrop preview, add, and remove engine.
; Compatibility: Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1.
; Namespace: All procedures strictly use boomflow_teardrop_assistant_ prefix.
; SDK Contract: Uses bf_ok, bf_err, bf_should_cancel, and bf_progress from bf_sdk.il.
; =============================================================================

procedure( boomflow_teardrop_assistant_arg_get(args key defaultVal)
let((val)
	if(tablep(args) then
		if(isCallable('bf_json_obj_get) then
			bf_json_obj_get(args key defaultVal)
		else
			val = args[key]
			if(val == nil || val == '__bf_json_missing__ then
				defaultVal
			else
				val
			)
		)
	else
		defaultVal
	)
)
)

procedure( boomflow_teardrop_assistant_to_float(val fallback minVal maxVal)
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
	when(res < float(minVal)
		res = float(minVal)
	)
	when(res > float(maxVal)
		res = float(maxVal)
	)
	res
)
)

procedure( boomflow_teardrop_assistant_to_int(val fallback minVal maxVal)
let((parsed res)
	res = cond(
		(fixp(val) val)
		(floatp(val) round(val))
		(stringp(val)
			parsed = errset(atoi(val) nil)
			if(parsed && fixp(car(parsed)) then car(parsed) else fallback)
		)
		(t fallback)
	)
	when(res < minVal
		res = minVal
	)
	when(res > maxVal
		res = maxVal
	)
	res
)
)

procedure( boomflow_teardrop_assistant_to_bool(val fallback)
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

procedure( boomflow_teardrop_assistant_length_to_db(val defaultVal defaultUnit)
let((numVal unitVal conv)
	cond(
		(tablep(val)
			numVal = boomflow_teardrop_assistant_to_float(
				boomflow_teardrop_assistant_arg_get(val "value" defaultVal)
				defaultVal 0.0 100000.0
			)
			unitVal = boomflow_teardrop_assistant_arg_get(val "unit" defaultUnit)
			unless(stringp(unitVal) && unitVal != ""
				unitVal = defaultUnit
			)
		)
		(numberp(val)
			numVal = float(val)
			unitVal = defaultUnit
		)
		(t
			numVal = float(defaultVal)
			unitVal = defaultUnit
		)
	)
	if(isCallable('bf_to_db_units) then
		conv = errset(bf_to_db_units(numVal unitVal) nil)
		if(conv && numberp(car(conv)) then float(car(conv)) else numVal)
	else
		numVal
	)
)
)

procedure( boomflow_teardrop_assistant_encode_str(raw)
let((s)
	s = if(stringp(raw) then raw else "")
	if(isCallable('bf_json_encode_string) then
		bf_json_encode_string(s)
	else
		sprintf(nil "\"%s\"" s)
	)
)
)

procedure( boomflow_teardrop_assistant_norm_layer(layerStr)
let((parts)
	if(stringp(layerStr) && layerStr != "" then
		parts = parseString(upperCase(layerStr) "/")
		if(parts then car(last(parts)) else "")
	else
		""
	)
)
)

procedure( boomflow_teardrop_assistant_layer_matches(layerStr filterNorm)
	if(!stringp(filterNorm) || filterNorm == "" then
		t
	else
		equal(boomflow_teardrop_assistant_norm_layer(layerStr) filterNorm)
	)
)

procedure( boomflow_teardrop_assistant_net_matches(netName filterUpper)
	if(!stringp(filterUpper) || filterUpper == "" then
		t
	else
		if(stringp(netName) && index(upperCase(netName) filterUpper) then t else nil)
	)
)

procedure( boomflow_teardrop_assistant_is_teardrop_shape(obj)
let((isFil props)
	isFil = car(errset(obj->isFillet nil))
	if(isFil then
		t
	else
		props = car(errset(obj->prop nil))
		if(props && (props->BOOMFLOW_TEARDROP || props->FILLET) then
			t
		else
			nil
		)
	)
)
)

procedure( boomflow_teardrop_assistant_obj_radius_cached(obj layerName padName radiusCache)
let((cacheKey cached pad bBox dx dy r)
	cacheKey = if(stringp(padName) && padName != "" && stringp(layerName) && layerName != "" then
		strcat(padName "|" layerName)
	else
		nil
	)
	if(cacheKey && tablep(radiusCache) && radiusCache[cacheKey] != '__td_miss__ then
		radiusCache[cacheKey]
	else
		r = 0.0
		when(isCallable('axlDBGetPad) && stringp(layerName) && layerName != ""
			pad = car(errset(axlDBGetPad(obj layerName "REGULAR") nil))
			when(pad && listp(pad->bBox) && length(pad->bBox) == 2
				dx = abs(float(caadr(pad->bBox)) - float(caar(pad->bBox)))
				dy = abs(float(cadadr(pad->bBox)) - float(cadar(pad->bBox)))
				r = min(dx dy) * 0.5
			)
		)
		when(r <= 0.0
			bBox = car(errset(obj->bBox nil))
			when(listp(bBox) && length(bBox) == 2
				dx = abs(float(caadr(bBox)) - float(caar(bBox)))
				dy = abs(float(cadadr(bBox)) - float(cadar(bBox)))
				r = min(dx dy) * 0.5
			)
		)
		when(cacheKey && tablep(radiusCache)
			radiusCache[cacheKey] = r
		)
		r
	)
)
)

procedure( boomflow_teardrop_assistant_obj_radius(obj layerName)
	boomflow_teardrop_assistant_obj_radius_cached(obj layerName nil nil)
)

procedure( boomflow_teardrop_assistant_dist(p1 p2)
let((dx dy)
	dx = float(car(p2)) - float(car(p1))
	dy = float(cadr(p2)) - float(cadr(p1))
	sqrt((dx * dx) + (dy * dy))
)
)

procedure( boomflow_teardrop_assistant_create_fillet(centerPt otherPt padRadius segWidth layerName netName taperPct maxAngleDeg)
prog((dx dy segLen ux uy px py halfW targetR reach angleRad tanVal maxReach pLeft pRight tLeft tRight tipPt pathObj created)
	dx = float(car(otherPt)) - float(car(centerPt))
	dy = float(cadr(otherPt)) - float(cadr(centerPt))
	segLen = sqrt((dx * dx) + (dy * dy))
	when(segLen <= 1.0e-6
		return(nil)
	)
	halfW = float(segWidth) * 0.5
	targetR = float(padRadius) * (float(taperPct) / 100.0)
	when(targetR <= halfW * 1.15
		return(nil)
	)
	angleRad = (float(maxAngleDeg) * 3.141592653589793) / 180.0
	tanVal = tan(angleRad)
	when(tanVal <= 0.05
		tanVal = 0.05
	)
	reach = (targetR - halfW) / tanVal
	maxReach = min(segLen * 0.65 padRadius * 2.5)
	when(reach > maxReach
		reach = maxReach
	)
	when(reach <= padRadius * 0.25
		return(nil)
	)

	ux = dx / segLen
	uy = dy / segLen
	px = -uy
	py = ux

	pLeft = list((float(car(centerPt)) + px * targetR) (float(cadr(centerPt)) + py * targetR))
	pRight = list((float(car(centerPt)) - px * targetR) (float(cadr(centerPt)) - py * targetR))
	tLeft = list((float(car(centerPt)) + ux * reach + px * halfW) (float(cadr(centerPt)) + uy * reach + py * halfW))
	tRight = list((float(car(centerPt)) + ux * reach - px * halfW) (float(cadr(centerPt)) + uy * reach - py * halfW))
	tipPt = list((float(car(centerPt)) + ux * reach) (float(cadr(centerPt)) + uy * reach))

	unless(isCallable('axlPathStart) && isCallable('axlPathLine) && isCallable('axlDBCreateShape)
		return(nil)
	)
	pathObj = car(errset(axlPathStart(list(pLeft)) nil))
	unless(pathObj
		return(nil)
	)
	errset(axlPathLine(pathObj 0.0 tLeft) nil)
	errset(axlPathLine(pathObj 0.0 tipPt) nil)
	errset(axlPathLine(pathObj 0.0 tRight) nil)
	errset(axlPathLine(pathObj 0.0 pRight) nil)
	errset(axlPathLine(pathObj 0.0 pLeft) nil)

	created = car(errset(axlDBCreateShape(pathObj t layerName netName) nil))
	when(created && isCallable('axlDBAddProp)
		errset(axlDBAddProp(created list("BOOMFLOW_TEARDROP" "1")) nil)
	)
	return(created)
)
)

procedure( boomflow_teardrop_assistant_cell_key(gx gy)
	sprintf(nil "%d:%d" gx gy)
)

procedure( boomflow_teardrop_assistant_collect_net_candidates(net targetScope layerFilterNorm maxTraceWidthDb cellSizeDb radiusCache)
prog((branches br children ch oType pins vias clines fillets
      anchorGrid largeAnchors anchor xy padName bBox dx dy approxR gx gy cKey entry
      segs seg startEnd p1 p2 segLayer segW segCount
      epIdx endPt otherPt cx cy ox oy cellItems candList
      aObj aXy aPad radius tol d2 matched)
	pins = nil
	vias = nil
	clines = nil
	fillets = nil
	branches = or(car(errset(net->branches nil)) nil)

	foreach(br branches
		children = or(car(errset(br->children nil)) nil)
		foreach(ch children
			oType = car(errset(ch->objType nil))
			cond(
				(oType == "pin"
					when(targetScope == "all" || targetScope == "pins"
						pins = cons(ch pins)
					)
				)
				(oType == "via"
					when(targetScope == "all" || targetScope == "vias"
						vias = cons(ch vias)
					)
				)
				(oType == "path"
					clines = cons(ch clines)
				)
				(oType == "shape"
					when(boomflow_teardrop_assistant_is_teardrop_shape(ch)
						let((shLayer)
							shLayer = car(errset(ch->layer nil))
							when(boomflow_teardrop_assistant_layer_matches(shLayer layerFilterNorm)
								fillets = cons(ch fillets)
							)
						)
					)
				)
			)
		)
	)

	; Fast path: no anchors or no clines -> zero junction candidates
	when((!pins && !vias) || !clines
		return(list(length(pins) length(vias) nil reverse(fillets) nil))
	)

	; Build 2D spatial hash grid over all pins & vias in O(P + V)
	anchorGrid = makeTable('tdGrid nil)
	largeAnchors = nil
	foreach(anchor append(pins vias)
		xy = car(errset(anchor->xy nil))
		when(listp(xy) && length(xy) == 2
			padName = or(car(errset(anchor->name nil)) "")
			approxR = 0.0
			bBox = car(errset(anchor->bBox nil))
			when(listp(bBox) && length(bBox) == 2
				dx = abs(float(caadr(bBox)) - float(caar(bBox)))
				dy = abs(float(cadadr(bBox)) - float(cadar(bBox)))
				approxR = max(dx dy) * 0.5
			)
			entry = list(anchor float(car(xy)) float(cadr(xy)) padName)
			if(approxR > cellSizeDb * 0.75 then
				largeAnchors = cons(entry largeAnchors)
			else
				gx = floor(float(car(xy)) / cellSizeDb)
				gy = floor(float(cadr(xy)) / cellSizeDb)
				cKey = boomflow_teardrop_assistant_cell_key(gx gy)
				anchorGrid[cKey] = cons(entry anchorGrid[cKey])
			)
		)
	)

	; Probe only local 3x3 spatial cells per segment endpoint: O(S) instead of O((P+V)*S)
	candList = nil
	segCount = 0
	foreach(ch clines
		segs = or(car(errset(ch->segments nil)) nil)
		foreach(seg segs
			segCount = segCount + 1
			when(isCallable('bf_should_cancel) && mod(segCount 256) == 0 && bf_should_cancel()
				return(list(length(pins) length(vias) nil reverse(fillets) t))
			)
			segLayer = car(errset(seg->layer nil))
			when(boomflow_teardrop_assistant_layer_matches(segLayer layerFilterNorm)
				startEnd = car(errset(seg->startEnd nil))
				segW = car(errset(seg->width nil))
				when(listp(startEnd) && length(startEnd) == 2 && numberp(segW) && segW > 0.0
					when(maxTraceWidthDb <= 0.0 || float(segW) <= maxTraceWidthDb
						p1 = car(startEnd)
						p2 = cadr(startEnd)
						for(epIdx 0 1
							if(epIdx == 0 then
								endPt = p1
								otherPt = p2
							else
								endPt = p2
								otherPt = p1
							)
							cx = floor(float(car(endPt)) / cellSizeDb)
							cy = floor(float(cadr(endPt)) / cellSizeDb)
							matched = nil
							for(ox -1 1
								unless(matched
									for(oy -1 1
										unless(matched
											cellItems = anchorGrid[boomflow_teardrop_assistant_cell_key((cx + ox) (cy + oy))]
											foreach(entry cellItems
												unless(matched
													aObj = car(entry)
													aXy = list(cadr(entry) caddr(entry))
													aPad = nth(3 entry)
													dx = float(car(endPt)) - cadr(entry)
													dy = float(cadr(endPt)) - caddr(entry)
													; Cheap squared-distance prefilter before radius lookup
													when((dx * dx + dy * dy) <= (cellSizeDb * cellSizeDb)
														radius = boomflow_teardrop_assistant_obj_radius_cached(aObj segLayer aPad radiusCache)
														tol = max(radius * 0.25 1.0e-3)
														when((dx * dx + dy * dy) <= (tol * tol) && radius > float(segW) * 0.6
															candList = cons(
																list(aObj aXy otherPt radius float(segW) segLayer)
																candList
															)
															matched = t
														)
													)
												)
											)
										)
									)
								)
							)
							when(!matched && largeAnchors
								foreach(entry largeAnchors
									unless(matched
										aObj = car(entry)
										aXy = list(cadr(entry) caddr(entry))
										aPad = nth(3 entry)
										radius = boomflow_teardrop_assistant_obj_radius_cached(aObj segLayer aPad radiusCache)
										tol = max(radius * 0.25 1.0e-3)
										dx = float(car(endPt)) - cadr(entry)
										dy = float(cadr(endPt)) - caddr(entry)
										d2 = dx * dx + dy * dy
										when(d2 <= (tol * tol) && radius > float(segW) * 0.6
											candList = cons(
												list(aObj aXy otherPt radius float(segW) segLayer)
												candList
											)
											matched = t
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

	return(list(length(pins) length(vias) reverse(candList) reverse(fillets) nil))
)
)

procedure( boomflow_teardrop_assistant_encode_rows(rows limit)
prog((parts first count row itemJson)
	parts = list("[")
	first = t
	count = 0
	foreach(row rows
		when(count < limit
			unless(first
				parts = cons("," parts)
			)
			first = nil
			itemJson = strcat(
				"{\"objectKey\":" boomflow_teardrop_assistant_encode_str(strcat("net/" car(row)))
				",\"net\":" boomflow_teardrop_assistant_encode_str(car(row))
				",\"eligiblePins\":" sprintf(nil "%d" cadr(row))
				",\"eligibleVias\":" sprintf(nil "%d" caddr(row))
				",\"candidateJunctions\":" sprintf(nil "%d" nth(3 row))
				",\"existingTeardrops\":" sprintf(nil "%d" nth(4 row))
				",\"modified\":" sprintf(nil "%d" nth(5 row))
				"}"
			)
			parts = cons(itemJson parts)
			count = count + 1
		)
	)
	parts = cons("]" parts)
	return(list(count buildString(reverse(parts) "")))
)
)

procedure( boomflow_teardrop_assistant_run(@optional args ctx)
prog((design designName modeRaw mode targetScopeRaw targetScope layerFilterRaw layerFilterNorm netFilterRaw netFilterUpper taperPct maxAngleDeg maxTraceWidthDb skipLockedNets limit cellSizeDb radiusCache nets totalNets processed totalPins totalVias totalCandidates totalExisting addedCount removedCount skippedCount failedCount netRows net netName netProps scanRes pinCnt viaCnt candList filletList scanCancelled netModified cand filletObj created delOk encodedPair returnedRows rowsJson summaryJson payloadJson)
	when(isCallable('bf_should_cancel) && bf_should_cancel()
		return(bf_err("CANCELLED" "Teardrop assistant was cancelled before starting"))
	)

	design = car(errset(axlDBGetDesign() nil))
	unless(design
		return(bf_err("NO_ACTIVE_DESIGN" "No active Allegro board design is open"))
	)

	designName = or(
		car(errset(axlCurrentDesign() nil))
		car(errset(design->name nil))
		"unnamed.brd"
	)

	modeRaw = boomflow_teardrop_assistant_arg_get(args "mode" "preview")
	mode = if(stringp(modeRaw) && member(lowerCase(modeRaw) '("preview" "add" "remove")) then
		lowerCase(modeRaw)
	else
		"preview"
	)

	targetScopeRaw = boomflow_teardrop_assistant_arg_get(args "targetScope" "all")
	targetScope = if(stringp(targetScopeRaw) && member(lowerCase(targetScopeRaw) '("all" "vias" "pins")) then
		lowerCase(targetScopeRaw)
	else
		"all"
	)

	layerFilterRaw = boomflow_teardrop_assistant_arg_get(args "layerFilter" "")
	layerFilterNorm = boomflow_teardrop_assistant_norm_layer(layerFilterRaw)

	netFilterRaw = boomflow_teardrop_assistant_arg_get(args "netFilter" "")
	netFilterUpper = if(stringp(netFilterRaw) then upperCase(netFilterRaw) else "")

	taperPct = boomflow_teardrop_assistant_to_float(
		boomflow_teardrop_assistant_arg_get(args "taperPercent" 55.0)
		55.0 15.0 95.0
	)
	maxAngleDeg = boomflow_teardrop_assistant_to_float(
		boomflow_teardrop_assistant_arg_get(args "maxAngleDeg" 45.0)
		45.0 15.0 80.0
	)
	maxTraceWidthDb = boomflow_teardrop_assistant_length_to_db(
		boomflow_teardrop_assistant_arg_get(args "maxTraceWidth" nil)
		0.0 "mm"
	)
	skipLockedNets = boomflow_teardrop_assistant_to_bool(
		boomflow_teardrop_assistant_arg_get(args "skipLockedNets" t)
		t
	)
	limit = boomflow_teardrop_assistant_to_int(
		boomflow_teardrop_assistant_arg_get(args "limit" 200)
		200 1 2000
	)
	cellSizeDb = boomflow_teardrop_assistant_length_to_db(1.0 1.0 "mm")
	when(!numberp(cellSizeDb) || cellSizeDb <= 1.0e-4
		cellSizeDb = 40.0
	)
	radiusCache = makeTable('tdRadiusCache '__td_miss__)

	nets = or(car(errset(design->nets nil)) nil)
	totalNets = length(nets)
	processed = 0
	totalPins = 0
	totalVias = 0
	totalCandidates = 0
	totalExisting = 0
	addedCount = 0
	removedCount = 0
	skippedCount = 0
	failedCount = 0
	netRows = nil

	; Phase 1: Always scan and compute explicit preview counts before any write
	foreach(net nets
		processed = processed + 1
		when(isCallable('bf_should_cancel) && mod(processed 16) == 0 && bf_should_cancel()
			return(bf_err("CANCELLED" "Teardrop assistant was cancelled during board scan"))
		)
		when(isCallable('bf_progress) && totalNets >= 32 && mod(processed 32) == 0
			bf_progress((processed * 50) / totalNets "Scanning pins, vias, and clines")
		)

		netName = car(errset(net->name nil))
		when(stringp(netName) && netName != "" && boomflow_teardrop_assistant_net_matches(netName netFilterUpper)
			netProps = car(errset(net->prop nil))
			if(skipLockedNets && netProps && netProps->FIXED then
				skippedCount = skippedCount + 1
			else
				scanRes = boomflow_teardrop_assistant_collect_net_candidates(
					net targetScope layerFilterNorm maxTraceWidthDb cellSizeDb radiusCache
				)
				pinCnt = car(scanRes)
				viaCnt = cadr(scanRes)
				candList = caddr(scanRes)
				filletList = nth(3 scanRes)
				scanCancelled = nth(4 scanRes)
				when(scanCancelled
					return(bf_err("CANCELLED" "Teardrop assistant was cancelled during segment scan"))
				)
				netModified = 0

				totalPins = totalPins + pinCnt
				totalVias = totalVias + viaCnt
				totalCandidates = totalCandidates + length(candList)
				totalExisting = totalExisting + length(filletList)

				; Phase 2: Execute requested write mode only after preview stats are computed
				cond(
					(mode == "add"
						foreach(cand candList
							when(isCallable('bf_should_cancel) && bf_should_cancel()
								return(bf_err("CANCELLED" "Teardrop addition cancelled by user"))
							)
							created = boomflow_teardrop_assistant_create_fillet(
								cadr(cand) caddr(cand) nth(3 cand) nth(4 cand) nth(5 cand)
								netName taperPct maxAngleDeg
							)
							if(created then
								addedCount = addedCount + 1
								netModified = netModified + 1
							else
								skippedCount = skippedCount + 1
							)
						)
					)
					(mode == "remove"
						foreach(filletObj filletList
							when(isCallable('bf_should_cancel) && bf_should_cancel()
								return(bf_err("CANCELLED" "Teardrop removal cancelled by user"))
							)
							delOk = car(errset(axlDeleteObject(filletObj) nil))
							if(delOk then
								removedCount = removedCount + 1
								netModified = netModified + 1
							else
								failedCount = failedCount + 1
							)
						)
					)
				)

				when(length(candList) > 0 || length(filletList) > 0
					netRows = cons(
						list(netName pinCnt viaCnt length(candList) length(filletList) netModified)
						netRows
					)
				)
			)
		)
	)

	when(isCallable('bf_should_cancel) && bf_should_cancel()
		return(bf_err("CANCELLED" "Teardrop assistant was cancelled before finalizing report"))
	)
	when(isCallable('bf_progress)
		bf_progress(100 "Teardrop assistant complete")
	)

	encodedPair = boomflow_teardrop_assistant_encode_rows(reverse(netRows) limit)
	returnedRows = car(encodedPair)
	rowsJson = cadr(encodedPair)

	summaryJson = strcat(
		"{\"designName\":" boomflow_teardrop_assistant_encode_str(designName)
		",\"mode\":" boomflow_teardrop_assistant_encode_str(mode)
		",\"targetScope\":" boomflow_teardrop_assistant_encode_str(targetScope)
		",\"scannedNets\":" sprintf(nil "%d" totalNets)
		",\"previewEligiblePins\":" sprintf(nil "%d" totalPins)
		",\"previewEligibleVias\":" sprintf(nil "%d" totalVias)
		",\"previewCandidateJunctions\":" sprintf(nil "%d" totalCandidates)
		",\"previewExistingTeardrops\":" sprintf(nil "%d" totalExisting)
		",\"addedCount\":" sprintf(nil "%d" addedCount)
		",\"removedCount\":" sprintf(nil "%d" removedCount)
		",\"skippedCount\":" sprintf(nil "%d" skippedCount)
		",\"failedCount\":" sprintf(nil "%d" failedCount)
		",\"returnedNetRows\":" sprintf(nil "%d" returnedRows)
		"}"
	)

	payloadJson = strcat(
		"{\"summary\":" summaryJson
		",\"rows\":" rowsJson
		",\"warnings\":[]"
		"}"
	)

	return(bf_ok(payloadJson))
)
)
