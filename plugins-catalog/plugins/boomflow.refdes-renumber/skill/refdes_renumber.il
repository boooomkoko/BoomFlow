; BoomFlow Plugin: boomflow.refdes-renumber
; File: skill/refdes_renumber.il
;
; Native Allegro SKILL refdes renumber engine (preview / apply).
; Compatibility: Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1.
; Namespace: All global procedures use boomflow_refdes_renumber_ prefix.
; SDK Contract: Uses bf_ok, bf_err, bf_should_cancel, bf_progress from bf_sdk.il.
; =============================================================================

procedure( boomflow_refdes_renumber_arg_get(args key defaultVal)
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

procedure( boomflow_refdes_renumber_to_int(val fallback minVal maxVal)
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
	when(res < minVal res = minVal)
	when(res > maxVal res = maxVal)
	res
)
)

procedure( boomflow_refdes_renumber_json_str(raw)
let((s out i ch)
	s = if(stringp(raw) then raw else "")
	if(isCallable('bf_json_encode_string) then
		bf_json_encode_string(s)
	else
		out = ""
		for(i 1 strlen(s)
			ch = substring(s i i)
			cond(
				(ch == "\\" out = strcat(out "\\\\"))
				(ch == "\"" out = strcat(out "\\\""))
				(t out = strcat(out ch))
			)
		)
		strcat("\"" out "\"")
	)
)
)

procedure( boomflow_refdes_renumber_prefix_of(refdes)
prog((parts p)
	when(!stringp(refdes) return(""))
	unless(rexMatchp("^[A-Za-z_]" refdes) return(""))
	parts = parseString(refdes "0123456789")
	p = if(listp(parts) then car(parts) else "")
	return(if(stringp(p) then p else ""))
)
)

procedure( boomflow_refdes_renumber_join_list(items sep)
let((out first)
	out = ""
	first = t
	foreach(it items
		if(first then
			out = strcat(out it)
			first = nil
		else
			out = strcat(out sep it)
		)
	)
	out
)
)

procedure( boomflow_refdes_renumber_dirname(path)
prog((parts out res i prefix)
	when(!stringp(path) || path == "" return(""))
	parts = parseString(path "/")
	if(length(parts) <= 1 then
		parts = parseString(path "\\")
	)
	if(length(parts) <= 1 return(""))
	prefix = if(substring(path 1 1) == "/" then "/" else "")
	out = nil
	for(i 0 length(parts) - 2
		out = cons(nth(i parts) out)
	)
	out = reverse(out)
	res = prefix
	res = strcat(res boomflow_refdes_renumber_join_list(out "/"))
	return(if(res == "" then "." else res))
)
)

procedure( boomflow_refdes_renumber_pad_num(num digits)
let((s)
	s = sprintf(nil "%d" num)
	while(strlen(s) < digits
		s = strcat("0" s)
	)
	s
)
)

; ---- Direction comparators: entry = (old new layer prefix x y status) ----
procedure( boomflow_refdes_renumber_cmp_ltr_ttb(a b)
let((ax ay bx by)
	ax = float(nth(4 a))
	ay = float(nth(5 a))
	bx = float(nth(4 b))
	by = float(nth(5 b))
	cond(
		(ay > by + 1e-6 t)
		(by > ay + 1e-6 nil)
		(ax < bx - 1e-6 t)
		(bx < ax - 1e-6 nil)
		(alphalessp(nth(0 a) nth(0 b)) t)
		(t nil)
	)
)
)

procedure( boomflow_refdes_renumber_cmp_rtl_ttb(a b)
let((ax ay bx by)
	ax = float(nth(4 a))
	ay = float(nth(5 a))
	bx = float(nth(4 b))
	by = float(nth(5 b))
	cond(
		(ay > by + 1e-6 t)
		(by > ay + 1e-6 nil)
		(ax > bx + 1e-6 t)
		(bx > ax + 1e-6 nil)
		(alphalessp(nth(0 a) nth(0 b)) t)
		(t nil)
	)
)
)

procedure( boomflow_refdes_renumber_cmp_ttb_ltr(a b)
let((ax ay bx by)
	ax = float(nth(4 a))
	ay = float(nth(5 a))
	bx = float(nth(4 b))
	by = float(nth(5 b))
	cond(
		(ax < bx - 1e-6 t)
		(bx < ax - 1e-6 nil)
		(ay > by + 1e-6 t)
		(by > ay + 1e-6 nil)
		(alphalessp(nth(0 a) nth(0 b)) t)
		(t nil)
	)
)
)

procedure( boomflow_refdes_renumber_cmp_btt_ltr(a b)
let((ax ay bx by)
	ax = float(nth(4 a))
	ay = float(nth(5 a))
	bx = float(nth(4 b))
	by = float(nth(5 b))
	cond(
		(ax < bx - 1e-6 t)
		(bx < ax - 1e-6 nil)
		(ay < by - 1e-6 t)
		(by < ay - 1e-6 nil)
		(alphalessp(nth(0 a) nth(0 b)) t)
		(t nil)
	)
)
)

procedure( boomflow_refdes_renumber_cmp_fn(dirName)
	cond(
		(dirName == "rtl_ttb" 'boomflow_refdes_renumber_cmp_rtl_ttb)
		(dirName == "ttb_ltr" 'boomflow_refdes_renumber_cmp_ttb_ltr)
		(dirName == "btt_ltr" 'boomflow_refdes_renumber_cmp_btt_ltr)
		(t 'boomflow_refdes_renumber_cmp_ltr_ttb)
	)
)

procedure( boomflow_refdes_renumber_is_ascii(s)
	!rexMatchp("[^ -~]" s)
)

procedure( boomflow_refdes_renumber_write_files(logPath mapPath boardPath settings entries changedCount totalCount unchangedCount skippedCount)
prog((p ok line firstEntry x y changedFlag createdAt)
	ok = errset(
		progn(
			p = outfile(logPath "w")
			fprintf(p "# BoomFlow Refdes Renumber Rename.log\n")
			fprintf(p "# board: %s\n" boardPath)
			fprintf(p "# layerScope: %s topDirection: %s bottomDirection: %s digits: %d\n"
				nth(0 settings) nth(1 settings) nth(2 settings) nth(3 settings))
			fprintf(p "# changed: %d unchanged: %d skipped: %d total: %d\n"
				changedCount unchangedCount skippedCount totalCount)
			foreach(e entries
				when(nth(0 e) != nth(1 e)
					fprintf(p "%s -> %s\n" nth(0 e) nth(1 e))
				)
			)
			close(p)
			t
		)
		nil
	)
	unless(ok
		return(nil)
	)
	ok = errset(
		progn(
			p = outfile(mapPath "w")
			fprintf(p "{\n")
			fprintf(p "  \"schema\": \"boomflow.refdes-renumber.map/v1\",\n")
			createdAt = car(errset(getCurrentTime() nil))
			unless(stringp(createdAt) createdAt = "")
			fprintf(p "  \"createdAt\": %s,\n" boomflow_refdes_renumber_json_str(createdAt))
			fprintf(p "  \"boardPath\": %s,\n" boomflow_refdes_renumber_json_str(boardPath))
			fprintf(p "  \"settings\": {\"layerScope\": %s, \"topDirection\": %s, \"bottomDirection\": %s, \"digits\": %d, \"prefixFilter\": %s},\n"
				boomflow_refdes_renumber_json_str(nth(0 settings))
				boomflow_refdes_renumber_json_str(nth(1 settings))
				boomflow_refdes_renumber_json_str(nth(2 settings))
				nth(3 settings)
				boomflow_refdes_renumber_json_str(nth(4 settings)))
			fprintf(p "  \"summary\": {\"totalComponents\": %d, \"changed\": %d, \"unchanged\": %d, \"skipped\": %d},\n"
				totalCount changedCount unchangedCount skippedCount)
			fprintf(p "  \"entries\": [\n")
			firstEntry = t
			foreach(e entries
				x = float(nth(4 e))
				y = float(nth(5 e))
				changedFlag = if(nth(0 e) != nth(1 e) then "true" else "false")
				unless(firstEntry
					fprintf(p ",\n")
				)
				firstEntry = nil
				fprintf(p "    {\"oldRefdes\": %s, \"newRefdes\": %s, \"layer\": %s, \"prefix\": %s, \"x\": %.4f, \"y\": %.4f, \"changed\": %s}"
					boomflow_refdes_renumber_json_str(nth(0 e))
					boomflow_refdes_renumber_json_str(nth(1 e))
					boomflow_refdes_renumber_json_str(nth(2 e))
					boomflow_refdes_renumber_json_str(nth(3 e))
					x y changedFlag)
			)
			fprintf(p "\n  ]\n}\n")
			close(p)
			t
		)
		nil
	)
	return(if(ok then t else nil))
)
)

procedure( boomflow_refdes_renumber_run(@optional args ctx)
prog((design designPath boardDir modeRaw mode layerScope topDir bottomDir digits prefixRaw
		prefixTokens groups prefixKeys allRefs comps comp refdes sym xy x y mirrored layer prefix prefixUpper
		entries skippedCount totalCount selectedCount groupList ordered topList bottomList cmpTop cmpBottom
		idx newRef changedCount unchangedCount finalSeen finalName dupNames renamedMap tempMap phase1 phase2
		oldRef tempRef newRef2 res ok failMsg logPath mapPath settings summaryJson rowsJson payloadJson
		firstRow e i tmpName tempIdx tempUsed oldEntry rowStatus)

	when(isCallable('bf_should_cancel) && bf_should_cancel()
		return(bf_err("CANCELLED" "Refdes renumber was cancelled before starting"))
	)

	design = car(errset(axlDBGetDesign() nil))
	unless(design
		return(bf_err("NO_ACTIVE_DESIGN" "No active Allegro board design is open"))
	)

	designPath = or(
		car(errset(axlGetDrawingName() nil))
		car(errset(design->name nil))
		car(errset(axlCurrentDesign() nil))
		""
	)
	designPath = if(stringp(designPath) then designPath else "")
	boardDir = boomflow_refdes_renumber_dirname(designPath)

	modeRaw = boomflow_refdes_renumber_arg_get(args "mode" "preview")
	mode = if(stringp(modeRaw) && member(lowerCase(modeRaw) '("preview" "apply")) then
		lowerCase(modeRaw)
	else
		"preview"
	)

	layerScope = boomflow_refdes_renumber_arg_get(args "layerScope" "both")
	layerScope = if(stringp(layerScope) && member(lowerCase(layerScope) '("both" "top" "bottom")) then
		lowerCase(layerScope)
	else
		"both"
	)

	topDir = boomflow_refdes_renumber_arg_get(args "topDirection" "ltr_ttb")
	topDir = if(stringp(topDir) && member(lowerCase(topDir) '("ltr_ttb" "rtl_ttb" "ttb_ltr" "btt_ltr")) then
		lowerCase(topDir)
	else
		"ltr_ttb"
	)

	bottomDir = boomflow_refdes_renumber_arg_get(args "bottomDirection" "rtl_ttb")
	bottomDir = if(stringp(bottomDir) && member(lowerCase(bottomDir) '("ltr_ttb" "rtl_ttb" "ttb_ltr" "btt_ltr")) then
		lowerCase(bottomDir)
	else
		"rtl_ttb"
	)

	digits = boomflow_refdes_renumber_to_int(
		boomflow_refdes_renumber_arg_get(args "digits" 1)
		1 1 5
	)

	prefixRaw = boomflow_refdes_renumber_arg_get(args "prefixFilter" "")
	prefixRaw = if(stringp(prefixRaw) then prefixRaw else "")
	prefixTokens = nil
	when(prefixRaw != ""
		foreach(tok parseString(prefixRaw ",")
			tok = buildString(parseString(upperCase(tok) " \t"))
			when(tok != ""
				prefixTokens = cons(tok prefixTokens)
			)
		)
	)

	groups = makeTable("bf_refdes_groups" nil)
	prefixKeys = nil
	allRefs = nil
	entries = nil
	skippedCount = 0
	totalCount = 0

	comps = car(errset(design->components nil))
	unless(listp(comps)
		comps = nil
	)

	foreach(comp comps
		when(isCallable('bf_should_cancel) && bf_should_cancel()
			return(bf_err("CANCELLED" "Refdes renumber was cancelled during component scan"))
		)
		refdes = car(errset(comp->name nil))
		if(stringp(refdes) && refdes != "" && index(refdes "BF_TMP_") != 0 then
			totalCount = totalCount + 1
			allRefs = cons(refdes allRefs)
			prefix = boomflow_refdes_renumber_prefix_of(refdes)
			if(prefix == "" then
				skippedCount = skippedCount + 1
			else
				prefixUpper = upperCase(prefix)
				if(prefixTokens && !member(prefixUpper prefixTokens) then
					nil
				else
					sym = car(errset(comp->symbol nil))
					xy = car(errset(comp->xy nil))
					when(!listp(xy) || length(xy) < 2
						xy = car(errset(sym->xy nil))
					)
					if(!listp(xy) || length(xy) < 2 then
						skippedCount = skippedCount + 1
					else
						x = float(car(xy))
						y = float(cadr(xy))
						mirrored = car(errset(sym->isMirrored nil))
						when(mirrored == nil
							mirrored = car(errset(comp->isMirrored nil))
						)
						layer = if(mirrored then "BOTTOM" else "TOP")
						if((layerScope == "both")
							|| (layerScope == "top" && layer == "TOP")
							|| (layerScope == "bottom" && layer == "BOTTOM")
						then
							when(groups[prefixUpper] == nil
								prefixKeys = cons(prefixUpper prefixKeys)
								groups[prefixUpper] = nil
							)
							groups[prefixUpper] = cons(list(refdes refdes layer prefix x y "unchanged") groups[prefixUpper])
						else
							nil
						)
					)
				)
			)
		else
			skippedCount = skippedCount + 1
		)
	)

	when(isCallable('bf_progress) bf_progress(30 "Sorting and numbering components"))

	cmpTop = boomflow_refdes_renumber_cmp_fn(topDir)
	cmpBottom = boomflow_refdes_renumber_cmp_fn(bottomDir)
	prefixKeys = sort(prefixKeys 'alphalessp)

	foreach(prefixUpper prefixKeys
		when(isCallable('bf_should_cancel) && bf_should_cancel()
			return(bf_err("CANCELLED" "Refdes renumber was cancelled during numbering"))
		)
		groupList = reverse(groups[prefixUpper])
		topList = nil
		bottomList = nil
		foreach(e groupList
			if(nth(2 e) == "BOTTOM" then
				bottomList = cons(e bottomList)
			else
				topList = cons(e topList)
			)
		)
		topList = reverse(topList)
		bottomList = reverse(bottomList)
		ordered = nil
		cond(
			(layerScope == "top"
				ordered = sort(topList cmpTop)
			)
			(layerScope == "bottom"
				ordered = sort(bottomList cmpBottom)
			)
			(t
				ordered = append(sort(topList cmpTop) sort(bottomList cmpBottom))
			)
		)
		idx = 1
		foreach(e ordered
			newRef = strcat(nth(3 e) boomflow_refdes_renumber_pad_num(idx digits))
			rowStatus = if(newRef == nth(0 e) then "unchanged" else "proposed")
			entries = cons(list(nth(0 e) newRef nth(2 e) nth(3 e) nth(4 e) nth(5 e) rowStatus) entries)
			idx = idx + 1
		)
	)

	entries = reverse(entries)
	selectedCount = length(entries)
	changedCount = 0
	unchangedCount = 0
	foreach(e entries
		if(nth(0 e) != nth(1 e) then
			changedCount = changedCount + 1
		else
			unchangedCount = unchangedCount + 1
		)
	)

	; Global uniqueness validation over final refdes of all components
	renamedMap = makeTable("bf_refdes_renamed" nil)
	foreach(e entries
		when(nth(0 e) != nth(1 e)
			renamedMap[nth(0 e)] = nth(1 e)
		)
	)
	finalSeen = makeTable("bf_refdes_final_seen" nil)
	dupNames = nil
	foreach(oldRef reverse(allRefs)
		finalName = renamedMap[oldRef]
		when(finalName == nil finalName = oldRef)
		if(finalSeen[finalName] == nil then
			finalSeen[finalName] = oldRef
		else
			dupNames = cons(finalName dupNames)
		)
	)
	when(dupNames
		return(bf_err("ERR_REFDES_CONFLICT"
			"Duplicate final refdes detected; no component was renamed"
			boomflow_refdes_renumber_join_list(reverse(dupNames) ", ")))
	)

	logPath = ""
	mapPath = ""
	settings = list(layerScope topDir bottomDir digits prefixRaw)

	if((mode == "apply") && (changedCount > 0) then
		unless(isCallable('axlRenameRefdes)
			return(bf_err("API_UNAVAILABLE" "axlRenameRefdes is not callable in this Allegro session"))
		)
		when(boardDir == "" || !boomflow_refdes_renumber_is_ascii(boardDir) || rexMatchp("\\.\\." boardDir)
			return(bf_err("INVALID_BOARD_DIR" "Board directory is missing, non-ASCII or contains parent traversal"))
		)
		logPath = strcat(boardDir "/Rename.log")
		mapPath = strcat(boardDir "/refdes-renumber.map.json")

		; Phase 1: old -> unique temporary names
		phase1 = nil
		tempUsed = makeTable("bf_refdes_temp_used" nil)
		foreach(oldRef reverse(allRefs)
			tempUsed[oldRef] = t
		)
		tempIdx = 1
		foreach(e entries
			when(nth(0 e) != nth(1 e)
				when(isCallable('bf_should_cancel) && bf_should_cancel()
					foreach(pair phase1
						errset(axlRenameRefdes(cadr(pair) car(pair)) nil)
					)
					return(bf_err("CANCELLED" "Refdes renumber was cancelled; temporary renames were rolled back"))
				)
				tempRef = nil
				while(tempRef == nil
					tmpName = strcat("BF_TMP_" boomflow_refdes_renumber_pad_num(tempIdx 4))
					if(tempUsed[tmpName] == nil then
						tempRef = tmpName
						tempUsed[tmpName] = t
					else
						tempIdx = tempIdx + 1
					)
				)
				oldRef = nth(0 e)
				res = errset(axlRenameRefdes(oldRef tempRef) nil)
				unless(res && car(res)
					failMsg = sprintf(nil "Failed to rename %s to temporary name %s" oldRef tempRef)
					foreach(pair phase1
						errset(axlRenameRefdes(cadr(pair) car(pair)) nil)
					)
					return(bf_err("ERR_RENAME_PHASE1" failMsg))
				)
				phase1 = cons(list(oldRef tempRef) phase1)
				tempIdx = tempIdx + 1
			)
		)

		; Write mapping files between phase 1 and phase 2
		ok = boomflow_refdes_renumber_write_files(logPath mapPath designPath settings entries changedCount totalCount unchangedCount skippedCount)
		unless(ok
			foreach(pair phase1
				errset(axlRenameRefdes(cadr(pair) car(pair)) nil)
			)
			return(bf_err("MAP_WRITE_FAILED" "Failed to write Rename.log or map JSON; renames were rolled back"))
		)

		; Phase 2: temporary -> final names
		phase2 = nil
		foreach(pair reverse(phase1)
			when(isCallable('bf_should_cancel) && bf_should_cancel()
				foreach(donePair phase2
					errset(axlRenameRefdes(cadr(donePair) car(donePair)) nil)
				)
				foreach(p1 pair reverse(phase1)
					errset(axlRenameRefdes(cadr(p1) car(p1)) nil)
				)
				return(bf_err("CANCELLED" "Refdes renumber was cancelled; all renames were rolled back"))
			)
			oldRef = car(pair)
			tempRef = cadr(pair)
			newRef2 = renamedMap[oldRef]
			when(newRef2 != nil
				res = errset(axlRenameRefdes(tempRef newRef2) nil)
				unless(res && car(res)
					foreach(donePair phase2
						errset(axlRenameRefdes(cadr(donePair) car(donePair)) nil)
					)
					foreach(p1 reverse(phase1)
						errset(axlRenameRefdes(cadr(p1) car(p1)) nil)
					)
					return(bf_err("ERR_RENAME_ROLLBACK"
						sprintf(nil "Failed to rename %s to %s; all renames were rolled back" oldRef newRef2)))
				)
				phase2 = cons(list(tempRef newRef2) phase2)
			)
		)

		; Mark applied status in rows
		entries = mapcar(lambda((e)
			if(nth(0 e) != nth(1 e) then
				list(nth(0 e) nth(1 e) nth(2 e) nth(3 e) nth(4 e) nth(5 e) "changed")
			else
				e
			)
		) entries)
	)

	when(isCallable('bf_progress) bf_progress(100 "Refdes renumber complete"))

	summaryJson = "{"
	summaryJson = strcat(summaryJson "\"mode\":" boomflow_refdes_renumber_json_str(mode) ",")
	summaryJson = strcat(summaryJson "\"designName\":" boomflow_refdes_renumber_json_str(designPath) ",")
	summaryJson = strcat(summaryJson "\"layerScope\":" boomflow_refdes_renumber_json_str(layerScope) ",")
	summaryJson = strcat(summaryJson "\"topDirection\":" boomflow_refdes_renumber_json_str(topDir) ",")
	summaryJson = strcat(summaryJson "\"bottomDirection\":" boomflow_refdes_renumber_json_str(bottomDir) ",")
	summaryJson = strcat(summaryJson "\"digits\":" sprintf(nil "%d" digits) ",")
	summaryJson = strcat(summaryJson "\"prefixFilter\":" boomflow_refdes_renumber_json_str(prefixRaw) ",")
	summaryJson = strcat(summaryJson "\"totalComponents\":" sprintf(nil "%d" totalCount) ",")
	summaryJson = strcat(summaryJson "\"selectedComponents\":" sprintf(nil "%d" selectedCount) ",")
	summaryJson = strcat(summaryJson "\"changed\":" sprintf(nil "%d" changedCount) ",")
	summaryJson = strcat(summaryJson "\"unchanged\":" sprintf(nil "%d" unchangedCount) ",")
	summaryJson = strcat(summaryJson "\"skipped\":" sprintf(nil "%d" skippedCount) ",")
	summaryJson = strcat(summaryJson "\"logPath\":" boomflow_refdes_renumber_json_str(logPath) ",")
	summaryJson = strcat(summaryJson "\"mapPath\":" boomflow_refdes_renumber_json_str(mapPath) "}")

	rowsJson = "[]"
	when(length(entries) > 0
		rowsJson = "["
		firstRow = t
		foreach(e entries
			unless(firstRow
				rowsJson = strcat(rowsJson ",")
			)
			firstRow = nil
			rowsJson = strcat(rowsJson
				"{\"oldRefdes\":" boomflow_refdes_renumber_json_str(nth(0 e))
				",\"newRefdes\":" boomflow_refdes_renumber_json_str(nth(1 e))
				",\"layer\":" boomflow_refdes_renumber_json_str(nth(2 e))
				",\"x\":" sprintf(nil "%.4f" float(nth(4 e)))
				",\"y\":" sprintf(nil "%.4f" float(nth(5 e)))
				",\"status\":" boomflow_refdes_renumber_json_str(nth(6 e))
				"}"
			)
		)
		rowsJson = strcat(rowsJson "]")
	)

	payloadJson = strcat("{\"summary\":" summaryJson ",\"rows\":" rowsJson "}")
	return(bf_ok(payloadJson))
)
)

procedure( boomflow_refdes_renumber_cmd()
	boomflow_refdes_renumber_run(nil nil)
)
