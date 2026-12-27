; =============================================================================
; BoomFlow Official Plugin: boomflow.quick-net-inspector
; File: skill/net_inspector.il
;
; Read-only Allegro net summary and pin/via counter.
; Compatibility: Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1.
; Namespace: All procedures strictly use the boomflow_quick_net_inspector_ prefix.
; SDK Contract: Uses bf_ok, bf_err, and bf_should_cancel from bf_sdk.il.
; =============================================================================

procedure( boomflow_quick_net_inspector_arg_get(args key defaultVal)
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

procedure( boomflow_quick_net_inspector_to_int(val fallback minVal maxVal)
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

procedure( boomflow_quick_net_inspector_to_bool(val fallback)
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

procedure( boomflow_quick_net_inspector_encode_str(raw)
let((s)
	s = if(stringp(raw) then raw else "")
	if(isCallable('bf_json_encode_string) then
		bf_json_encode_string(s)
	else
		sprintf(nil "\"%s\"" s)
	)
)
)

procedure( boomflow_quick_net_inspector_matches_filter(netName filterUpper)
	if(!stringp(filterUpper) || filterUpper == "" then
		t
	else
		if(stringp(netName) && index(upperCase(netName) filterUpper) then
			t
		else
			nil
		)
	)
)

procedure( boomflow_quick_net_inspector_count_net(net)
let((branches br children ch oType pinCount viaCount branchCount clineCount shapeCount)
	pinCount = 0
	viaCount = 0
	branchCount = 0
	clineCount = 0
	shapeCount = 0
	branches = or(car(errset(net->branches nil)) nil)
	foreach(br branches
		branchCount = branchCount + 1
		children = or(car(errset(br->children nil)) nil)
		foreach(ch children
			oType = car(errset(ch->objType nil))
			cond(
				(oType == "pin"
					pinCount = pinCount + 1
				)
				(oType == "via"
					viaCount = viaCount + 1
				)
				(oType == "path"
					clineCount = clineCount + 1
				)
				(oType == "shape"
					shapeCount = shapeCount + 1
				)
			)
		)
	)
	list(pinCount viaCount branchCount clineCount shapeCount)
)
)

procedure( boomflow_quick_net_inspector_cmp_pins(a b)
	if(cadr(a) != cadr(b) then
		cadr(a) > cadr(b)
	else
		alphalessp(car(a) car(b))
	)
)

procedure( boomflow_quick_net_inspector_cmp_vias(a b)
	if(caddr(a) != caddr(b) then
		caddr(a) > caddr(b)
	else
		if(cadr(a) != cadr(b) then
			cadr(a) > cadr(b)
		else
			alphalessp(car(a) car(b))
		)
	)
)

procedure( boomflow_quick_net_inspector_cmp_name(a b)
	alphalessp(car(a) car(b))
)

procedure( boomflow_quick_net_inspector_encode_rows(rows limit)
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
				"{\"name\":" boomflow_quick_net_inspector_encode_str(car(row))
				",\"pinCount\":" sprintf(nil "%d" cadr(row))
				",\"viaCount\":" sprintf(nil "%d" caddr(row))
				",\"branchCount\":" sprintf(nil "%d" nth(3 row))
				",\"clineCount\":" sprintf(nil "%d" nth(4 row))
				",\"shapeCount\":" sprintf(nil "%d" nth(5 row))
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

procedure( boomflow_quick_net_inspector_run(@optional args ctx)
prog((design designName netFilterRaw filterUpper minPins includeUnconnected sortByRaw sortBy limit nets totalNets processed totalPins totalVias singlePinNets rows net netName counts pinCount viaCount branchCount clineCount shapeCount sortedRows encodedPair returnedCount rowsJson payloadJson)
	when(isCallable('bf_should_cancel) && bf_should_cancel()
		return(bf_err("CANCELLED" "Net inspection was cancelled before starting"))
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

	netFilterRaw = boomflow_quick_net_inspector_arg_get(args "netFilter" "")
	filterUpper = if(stringp(netFilterRaw) then upperCase(netFilterRaw) else "")
	minPins = boomflow_quick_net_inspector_to_int(
		boomflow_quick_net_inspector_arg_get(args "minPins" 0)
		0 0 100000
	)
	includeUnconnected = boomflow_quick_net_inspector_to_bool(
		boomflow_quick_net_inspector_arg_get(args "includeUnconnected" t)
		t
	)
	sortByRaw = boomflow_quick_net_inspector_arg_get(args "sortBy" "pinCount")
	sortBy = if(stringp(sortByRaw) && member(sortByRaw '("pinCount" "viaCount" "name")) then
		sortByRaw
	else
		"pinCount"
	)
	limit = boomflow_quick_net_inspector_to_int(
		boomflow_quick_net_inspector_arg_get(args "limit" 100)
		100 1 2000
	)

	nets = or(car(errset(design->nets nil)) nil)
	totalNets = length(nets)
	processed = 0
	totalPins = 0
	totalVias = 0
	singlePinNets = 0
	rows = nil

	foreach(net nets
		processed = processed + 1
		when(isCallable('bf_should_cancel) && mod(processed 16) == 0 && bf_should_cancel()
			return(bf_err("CANCELLED" "Net inspection was cancelled by user"))
		)
		when(isCallable('bf_progress) && totalNets >= 64 && mod(processed 64) == 0
			bf_progress((processed * 100) / totalNets "Scanning design nets")
		)

		netName = car(errset(net->name nil))
		unless(stringp(netName) && netName != ""
			netName = "<unnamed>"
		)

		counts = boomflow_quick_net_inspector_count_net(net)
		pinCount = car(counts)
		viaCount = cadr(counts)
		branchCount = caddr(counts)
		clineCount = nth(3 counts)
		shapeCount = nth(4 counts)

		totalPins = totalPins + pinCount
		totalVias = totalVias + viaCount
		when(pinCount <= 1
			singlePinNets = singlePinNets + 1
		)

		when(boomflow_quick_net_inspector_matches_filter(netName filterUpper) &&
		     pinCount >= minPins &&
		     (includeUnconnected || pinCount >= 2)
			rows = cons(list(netName pinCount viaCount branchCount clineCount shapeCount) rows)
		)
	)

	when(isCallable('bf_should_cancel) && bf_should_cancel()
		return(bf_err("CANCELLED" "Net inspection was cancelled before formatting results"))
	)

	sortedRows = cond(
		(sortBy == "viaCount"
			sort(rows 'boomflow_quick_net_inspector_cmp_vias)
		)
		(sortBy == "name"
			sort(rows 'boomflow_quick_net_inspector_cmp_name)
		)
		(t
			sort(rows 'boomflow_quick_net_inspector_cmp_pins)
		)
	)

	encodedPair = boomflow_quick_net_inspector_encode_rows(sortedRows limit)
	returnedCount = car(encodedPair)
	rowsJson = cadr(encodedPair)

	payloadJson = strcat(
		"{\"designName\":" boomflow_quick_net_inspector_encode_str(designName)
		",\"totalNets\":" sprintf(nil "%d" totalNets)
		",\"matchedNets\":" sprintf(nil "%d" length(sortedRows))
		",\"returnedNets\":" sprintf(nil "%d" returnedCount)
		",\"totalPins\":" sprintf(nil "%d" totalPins)
		",\"totalVias\":" sprintf(nil "%d" totalVias)
		",\"singlePinNets\":" sprintf(nil "%d" singlePinNets)
		",\"sortBy\":" boomflow_quick_net_inspector_encode_str(sortBy)
		",\"rows\":" rowsJson
		"}"
	)

	return(bf_ok(payloadJson))
)
)
