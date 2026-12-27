; ============================================================================
; BoomFlow Quick XNet Tool
; File: Cadence/allegro/tools/quick_xnet.il
; Compatibility: Cadence Allegro PCB Editor SPB 16.6 - 25.1 (Pure ASCII)
;
; Supports:
;   1. Context query: design info, active multi-net XNets with member nets &
;      bridging components, currently selected component count
;   2. Interactive pick / box-select mode (single-click or drag-box components;
;      auto-pairs both sides of 2-pin passives & multi-pin resistor packs/CMCs;
;      supports auto / left / right / custom XNet naming;
;      RMB Done / Oops / Cancel with per-step transaction rollback;
;      live EVENT:quick_xnet.step streaming to BoomFlow UI)
;   3. Apply-to-current-selection mode (supports selected symbols/comps/pins)
;   4. Remove XNet by component refdes list
;   5. Focus & highlight an XNet in Allegro viewport
;   6. Clear Quick XNet temporary highlights
;   7. Rename existing XNet (switch member net / revert auto / custom net rename)
; ============================================================================

unless(boundp('boomflow_qx_state)
	defvar(boomflow_qx_state ncons(nil))
)

; -- JSON & Primitive Helpers ------------------------------------------------

procedure( boomflow_qx_json_escape(str)
let((out ch len)
	if(!stringp(str) then
		""
	else
		if(!nindex(str "\\") && !nindex(str "\"") && !nindex(str "\n") && !nindex(str "\r") && !nindex(str "\t") then
			str
		else
			out = nil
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

procedure( boomflow_qx_json_str(str)
	sprintf(nil "\"%s\"" boomflow_qx_json_escape(if(stringp(str) then str else "")))
)

procedure( boomflow_qx_json_bool(val)
	if(val then "true" else "false")
)

procedure( boomflow_qx_json_str_array(items)
let((parts)
	parts = mapcar(lambda((s) boomflow_qx_json_str(s)) or(items nil))
	strcat("[" buildString(parts ",") "]")
)
)

procedure( boomflow_qx_bool(val)
	cond(
		(val == t t)
		(val == nil nil)
		(numberp(val) val != 0)
		(stringp(val) member(lowerCase(val) '("t" "true" "1" "yes" "on")) != nil)
		(t nil)
	)
)

procedure( boomflow_qx_trim(str)
let((s len i j)
	if(!stringp(str) then
		""
	else
		s = str
		len = strlen(s)
		i = 1
		while(i <= len && member(substring(s i 1) '(" " "\t" "\r" "\n"))
			i = i + 1
		)
		j = len
		while(j >= i && member(substring(s j 1) '(" " "\t" "\r" "\n"))
			j = j - 1
		)
		if(i > j then "" else substring(s i (j - i + 1)))
	)
)
)

procedure( boomflow_qx_point_p(xy)
	listp(xy) && numberp(car(xy)) && numberp(cadr(xy))
)

procedure( boomflow_qx_bbox_p(bbox)
	listp(bbox) && boomflow_qx_point_p(car(bbox)) && boomflow_qx_point_p(cadr(bbox))
)

procedure( boomflow_qx_rotate_xy(dx dy angleDeg)
let((rad ca sa)
	rad = float(angleDeg) * 0.017453292519943295
	ca = cos(rad)
	sa = sin(rad)
	list(float(dx) * ca - float(dy) * sa float(dx) * sa + float(dy) * ca)
)
)

; -- Net & Component Classification Helpers ----------------------------------

procedure( boomflow_qx_is_voltage_net_p(net)
	and(net net->prop && net->prop->VOLTAGE != nil)
)

procedure( boomflow_qx_is_power_or_gnd_name_p(netName)
let((up)
	if(!stringp(netName) || netName == "" then
		nil
	else
		up = upperCase(boomflow_qx_trim(netName))
		or(
			; Exact ground names (OrCAD Capture default GND is "0")
			member(up '("0" "GND" "AGND" "DGND" "PGND" "SGND" "CGND" "EGND" "FGND" "MGND" "HGND"
			            "VSS" "AVSS" "DVSS" "PVSS" "GNDA" "GNDD" "GNDP" "GND_EARTH" "GND EARTH"
			            "EARTH" "CHASSIS")) != nil
			; Ground name patterns
			rexMatchp("^GND[^A-Z0-9]" up)
			rexMatchp("[^A-Z0-9]GND$" up)
			rexMatchp("[^A-Z0-9]GND[^A-Z0-9]" up)
			rexMatchp("^GND[0-9]" up)
			rexMatchp("^[ADPSCEFMH]GND" up)
			rexMatchp("^VSS($|[0-9_+-])" up)
			rexMatchp("[^A-Z0-9]VSS($|[0-9_+-])" up)
			; Power rail patterns
			rexMatchp("^[+-]?[0-9]+(\\.[0-9]+)?V[0-9]*($|[_+-])" up)
			rexMatchp("^P[0-9]+V[0-9]+($|_)" up)
			rexMatchp("^(VCC|VDD|AVCC|DVCC|AVDD|DVDD|PVDD|VDDQ|VDDA|VDDD|VTT|VPP|VEE|VBAT|VSYS|VBUS|VIN|VOUT)($|[0-9_+-])" up)
			rexMatchp("_(VCC|VDD|VDDQ|AVDD|DVDD|VTT|3V3|5V|1V8|1V2|2V5|12V)$" up)
		)
	)
)
)

procedure( boomflow_qx_is_dummy_net_p(net)
let((res)
	if(!net || !stringp(net->name) || net->name == "" then
		t
	else
		res = if(getd('axlIsDummyNet) then car(errset(axlIsDummyNet(net) nil)) else nil)
		res != nil
	)
)
)

procedure( boomflow_qx_comp_is_discrete_eligible_p(comp onlyDiscrete)
let((ref cls pinCount upRef)
	if(!comp || !comp->symbol || !listp(comp->symbol->pins) then
		nil
	else
		pinCount = length(comp->symbol->pins)
		if(pinCount < 2 || pinCount > 16 then
			nil
		else
			if(!onlyDiscrete then
				t
			else
				cls = upperCase(if(stringp(comp->class) then comp->class else ""))
				ref = if(stringp(comp->name) then comp->name else "")
				upRef = upperCase(ref)
				or(
					cls == "DISCRETE"
					pinCount == 2
					rexMatchp("^(R|RN|RP|C|L|FB|B|F|FL|CM|CMC|T|D|Z|JP|NT)[0-9]" upRef)
				)
			)
		)
	)
)
)

procedure( boomflow_qx_comp_value_str(comp)
let((v)
	v = nil
	when(comp
		when(comp->prop && stringp(comp->prop->VALUE) && boomflow_qx_trim(comp->prop->VALUE) != ""
			v = boomflow_qx_trim(comp->prop->VALUE)
		)
		when(!v && comp->compdef && comp->compdef->prop && stringp(comp->compdef->prop->VALUE) && boomflow_qx_trim(comp->compdef->prop->VALUE) != ""
			v = boomflow_qx_trim(comp->compdef->prop->VALUE)
		)
	)
	or(v "")
)
)

; -- Electrical Type & Value Parser ------------------------------------------

procedure( boomflow_qx_parse_number_and_unit(rawStr defaultType)
prog((s len i ch numStr unitPart val mult parsed cType upUnit euroIdx leftPart rightPart)
	cType = defaultType
	s = boomflow_qx_trim(rawStr)
	when(s == ""
		return(nil)
	)

	; Handle European shorthand like 4K7, 2R2, 100R, 4N7, 1U5, 22P
	let((u)
		u = upperCase(s)
		; Strip trailing tolerance/voltage tokens after whitespace or '/' or '_'
		s = car(parseString(s " /_,;"))
		when(!s || s == ""
			return(nil)
		)
		len = strlen(s)
		; Check pattern <digits><R|K|M|U|N|P><digits>
		euroIdx = nil
		for(k 2 (len - 1)
			let((prevCh curCh nextCh)
				prevCh = substring(s (k - 1) 1)
				curCh = upperCase(substring(s k 1))
				nextCh = substring(s (k + 1) 1)
				when(!euroIdx && rexMatchp("^[0-9]$" prevCh) && rexMatchp("^[0-9]$" nextCh) && member(curCh '("R" "K" "M" "U" "N" "P"))
					euroIdx = k
				)
			)
		)
		when(euroIdx
			leftPart = substring(s 1 (euroIdx - 1))
			rightPart = substring(s (euroIdx + 1) (len - euroIdx))
			unitPart = substring(s euroIdx 1)
			parsed = car(errset(atof(strcat(leftPart "." rightPart)) nil))
			when(numberp(parsed)
				cond(
					(upperCase(unitPart) == "R"
						return(list("Resistor" max(0.001 float(parsed))))
					)
					(upperCase(unitPart) == "K"
						return(list("Resistor" max(0.001 float(parsed) * 1000.0)))
					)
					(unitPart == "M" && cType == "Resistor"
						return(list("Resistor" max(0.001 float(parsed) * 1.0e6)))
					)
					(unitPart == "m" && cType == "Resistor"
						return(list("Resistor" max(0.001 float(parsed) * 1.0e-3)))
					)
					(upperCase(unitPart) == "P" && cType == "Capacitor"
						return(list("Capacitor" float(parsed) * 1.0e-12))
					)
					(upperCase(unitPart) == "N" && cType == "Capacitor"
						return(list("Capacitor" float(parsed) * 1.0e-9))
					)
					(upperCase(unitPart) == "U" && cType == "Capacitor"
						return(list("Capacitor" float(parsed) * 1.0e-6))
					)
					(upperCase(unitPart) == "N" && cType == "Inductor"
						return(list("Inductor" float(parsed) * 1.0e-9))
					)
					(upperCase(unitPart) == "U" && cType == "Inductor"
						return(list("Inductor" float(parsed) * 1.0e-6))
					)
				)
			)
		)
	)

	; Standard <number>[space]<unit> parsing
	s = boomflow_qx_trim(rawStr)
	len = strlen(s)
	i = 1
	numStr = ""
	while(i <= len
		ch = substring(s i 1)
		if(rexMatchp("^[0-9.+-]$" ch) || (upperCase(ch) == "E" && numStr != "" && i < len && rexMatchp("^[0-9+-]$" substring(s (i + 1) 1))) then
			numStr = strcat(numStr ch)
			i = i + 1
		else
			i = len + 1
		)
	)
	when(numStr == "" || numStr == "." || numStr == "+" || numStr == "-"
		return(nil)
	)
	parsed = car(errset(atof(numStr) nil))
	unless(numberp(parsed)
		return(nil)
	)
	val = float(parsed)
	unitPart = boomflow_qx_trim(substring(s (strlen(numStr) + 1)))
	unitPart = or(car(parseString(unitPart " /_,;")) "")
	upUnit = upperCase(unitPart)

	; Reject frequency / non-RLC units (e.g. "20 MHz", "100MHz", "3.3V", "16V", "500mA")
	when(rexMatchp("HZ$" upUnit) || rexMatchp("V$" upUnit) || rexMatchp("A$" upUnit) || rexMatchp("W$" upUnit)
		return(nil)
	)

	; Refine type from explicit unit suffix if present
	cond(
		(rexMatchp("OHM" upUnit) || upUnit == "R" || upUnit == "KR" || upUnit == "MR"
			cType = "Resistor"
		)
		(rexMatchp("F$" upUnit)
			cType = "Capacitor"
		)
		(rexMatchp("H$" upUnit)
			cType = "Inductor"
		)
	)

	cond(
		(cType == "Resistor"
			mult = cond(
				(strncmp(unitPart "M" 1) == 0 || rexMatchp("^MEG" upUnit) 1.0e6)
				(strncmp(unitPart "m" 1) == 0 1.0e-3)
				(rexMatchp("^K" upUnit) 1.0e3)
				(rexMatchp("^G" upUnit) 1.0e9)
				(t 1.0)
			)
			val = val * mult
			when(val < 0.001 val = 0.001)
			return(list("Resistor" val))
		)
		(cType == "Capacitor"
			mult = cond(
				(rexMatchp("^P" upUnit) 1.0e-12)
				(rexMatchp("^N" upUnit) 1.0e-9)
				(rexMatchp("^U" upUnit) 1.0e-6)
				(rexMatchp("^M" upUnit) 1.0e-3)
				(t 1.0)
			)
			val = val * mult
			when(val <= 0.0 || val > 1.0 val = 1.0e-7)
			return(list("Capacitor" val))
		)
		(cType == "Inductor"
			mult = cond(
				(rexMatchp("^P" upUnit) 1.0e-12)
				(rexMatchp("^N" upUnit) 1.0e-9)
				(rexMatchp("^U" upUnit) 1.0e-6)
				(rexMatchp("^M" upUnit) 1.0e-3)
				(t 1.0)
			)
			val = val * mult
			when(val <= 0.0 || val > 1.0 val = 1.0e-8)
			return(list("Inductor" val))
		)
		(t
			when(val < 0.001 val = 0.001)
			return(list("Resistor" val))
		)
	)
)
)

procedure( boomflow_qx_resolve_circuit_spec(comp)
prog((ref upRef sigInfo parsed valStr defaultType)
	ref = if(comp && stringp(comp->name) then comp->name else "")
	upRef = upperCase(ref)

	; 1. Prefer Allegro's built-in discrete parser when VALUE starts with a digit
	valStr = boomflow_qx_comp_value_str(comp)
	when(ref != "" && valStr != "" && rexMatchp("^[0-9.]" valStr)
		sigInfo = car(errset(sigModelGetDiscreteTypeAndValue(ref) nil))
		when(listp(sigInfo) && stringp(car(sigInfo)) && stringp(cadr(sigInfo))
			let((tName vText)
				tName = car(sigInfo)
				vText = cadr(sigInfo)
				when(member(tName '("Resistor" "Capacitor" "Inductor"))
					parsed = boomflow_qx_parse_number_and_unit(vText tName)
					when(parsed
						return(parsed)
					)
				)
			)
		)
	)

	; 2. Fallback to RefDes prefix + VALUE property
	defaultType = cond(
		(rexMatchp("^C[0-9]" upRef) "Capacitor")
		(rexMatchp("^L[0-9]" upRef) "Inductor")
		(t "Resistor")
	)
	parsed = boomflow_qx_parse_number_and_unit(valStr defaultType)
	when(parsed
		return(parsed)
	)

	; 3. Safe non-zero defaults so SPICE & XNet generation never fail on missing/0R values
	cond(
		(defaultType == "Capacitor" return(list("Capacitor" 1.0e-7)))
		(defaultType == "Inductor" return(list("Inductor" 1.0e-8)))
		(t return(list("Resistor" 0.001)))
	)
)
)

; -- Multi-Pin Opposite-Side Pairing Engine ----------------------------------

procedure( boomflow_qx_net_similarity(nameA nameB)
let((a b lenA lenB minLen pref suff i)
	a = upperCase(if(stringp(nameA) then nameA else ""))
	b = upperCase(if(stringp(nameB) then nameB else ""))
	lenA = strlen(a)
	lenB = strlen(b)
	minLen = min(lenA lenB)
	if(minLen == 0 then
		0.0
	else
		pref = 0
		i = 1
		while(i <= minLen && substring(a i 1) == substring(b i 1)
			pref = pref + 1
			i = i + 1
		)
		suff = 0
		i = 0
		while(i < (minLen - pref) && substring(a (lenA - i) 1) == substring(b (lenB - i) 1)
			suff = suff + 1
			i = i + 1
		)
		float(pref * 2 + suff) / float(max(lenA lenB))
	)
)
)

procedure( boomflow_qx_likely_diffpair_names_p(nameA nameB)
let((a b lenA lenB stemA stemB sufA sufB)
	a = upperCase(if(stringp(nameA) then boomflow_qx_trim(nameA) else ""))
	b = upperCase(if(stringp(nameB) then boomflow_qx_trim(nameB) else ""))
	lenA = strlen(a)
	lenB = strlen(b)
	if(lenA < 2 || lenB < 2 || lenA != lenB then
		nil
	else
		stemA = substring(a 1 (lenA - 1))
		stemB = substring(b 1 (lenB - 1))
		sufA = substring(a lenA 1)
		sufB = substring(b lenB 1)
		and(
			stemA == stemB
			or(
				(sufA == "+" && sufB == "-")
				(sufA == "-" && sufB == "+")
				(sufA == "P" && sufB == "N")
				(sufA == "N" && sufB == "P")
			)
		)
	)
)
)

procedure( boomflow_qx_same_diffpair_p(netA netB)
let((dpA dpB)
	dpA = if(netA then car(errset(netA->diffpair nil)) else nil)
	dpB = if(netB then car(errset(netB->diffpair nil)) else nil)
	or(
		and(dpA dpB dpA == dpB)
		and(netA netB boomflow_qx_likely_diffpair_names_p(netA->name netB->name))
	)
)
)

procedure( boomflow_qx_evaluate_axis_split(localPins splitByU)
prog((n half sorted sideA sideB pairs i pA pB netA netB alignSum sepSum simSum minSA maxSA minSB maxSB intraA intraB ok)
	n = length(localPins)
	half = n / 2
	; Each entry in localPins is list(pin u v)
	if(splitByU then
		sorted = sort(copy(localPins) lambda((a b) cadr(a) < cadr(b)))
	else
		sorted = sort(copy(localPins) lambda((a b) caddr(a) < caddr(b)))
	)

	sideA = nil
	sideB = nil
	i = 0
	foreach(item sorted
		if(i < half then
			sideA = cons(item sideA)
		else
			sideB = cons(item sideB)
		)
		i = i + 1
	)

	; Sort each side along the perpendicular axis so opposite pins line up 1-to-1
	if(splitByU then
		sideA = sort(sideA lambda((a b) caddr(a) < caddr(b)))
		sideB = sort(sideB lambda((a b) caddr(a) < caddr(b)))
	else
		sideA = sort(sideA lambda((a b) cadr(a) < cadr(b)))
		sideB = sort(sideB lambda((a b) cadr(a) < cadr(b)))
	)

	; Measure within-side spread along the split axis:
	; True opposite-edge dual-row packages have intraA == 0 and intraB == 0!
	minSA = nil maxSA = nil
	minSB = nil maxSB = nil
	foreach(item sideA
		let((sVal)
			sVal = if(splitByU then cadr(item) else caddr(item))
			if(!minSA then minSA = sVal maxSA = sVal
			else
				when(sVal < minSA minSA = sVal)
				when(sVal > maxSA maxSA = sVal)
			)
		)
	)
	foreach(item sideB
		let((sVal)
			sVal = if(splitByU then cadr(item) else caddr(item))
			if(!minSB then minSB = sVal maxSB = sVal
			else
				when(sVal < minSB minSB = sVal)
				when(sVal > maxSB maxSB = sVal)
			)
		)
	)
	intraA = if(minSA && maxSA then (maxSA - minSA) else 0.0)
	intraB = if(minSB && maxSB then (maxSB - minSB) else 0.0)

	pairs = nil
	alignSum = 0.0
	sepSum = 0.0
	simSum = 0.0
	ok = t
	for(k 0 (half - 1)
		let((eA eB)
			eA = nth(k sideA)
			eB = nth(k sideB)
			pA = car(eA)
			pB = car(eB)
			netA = pA->net
			netB = pB->net
			if(!netA || !netB || netA == netB || boomflow_qx_same_diffpair_p(netA netB) then
				ok = nil
			else
				if(splitByU then
					alignSum = alignSum + abs(caddr(eA) - caddr(eB))
					sepSum = sepSum + abs(cadr(eA) - cadr(eB))
				else
					alignSum = alignSum + abs(cadr(eA) - cadr(eB))
					sepSum = sepSum + abs(caddr(eA) - caddr(eB))
				)
				simSum = simSum + boomflow_qx_net_similarity(netA->name netB->name)
				pairs = cons(list(pA pB) pairs)
			)
		)
	)
	unless(ok && pairs
		return(nil)
	)

	; Geometry dominates for 6+ pin dual-row packs (intraRatio == 0 for true opposite sides);
	; Net-name similarity breaks ties for symmetric 4-pin 2x2 components (e.g. CMCs).
	let((avgSep intraRatio alignRatio avgSim tieBonus score)
		avgSep = sepSum / float(half)
		intraRatio = if(avgSep > 1.0e-5 then (intraA + intraB) / avgSep else 10.0)
		alignRatio = if(avgSep > 1.0e-5 then (alignSum / float(half)) / avgSep else 10.0)
		avgSim = simSum / float(half)
		tieBonus = if(n == 4 then min(avgSep 1000.0) * 1.0e-5 else 0.0)
		score = (-100.0 * intraRatio) - (50.0 * alignRatio) + (avgSim * 8.0) + tieBonus
		return(list(score reverse(pairs)))
	)
)
)

procedure( boomflow_qx_orient_pair(pA pB)
let((xyA xyB xA yA xB yB dx dy)
	xyA = if(pA then pA->xy else nil)
	xyB = if(pB then pB->xy else nil)
	if(boomflow_qx_point_p(xyA) && boomflow_qx_point_p(xyB) then
		xA = float(car(xyA))
		yA = float(cadr(xyA))
		xB = float(car(xyB))
		yB = float(cadr(xyB))
		dx = abs(xA - xB)
		dy = abs(yA - yB)
		if(dx >= dy then
			if(xA <= xB then list(pA pB) else list(pB pA))
		else
			if(yA >= yB then list(pA pB) else list(pB pA))
		)
	else
		list(pA pB)
	)
)
)

; Analyzes a component and returns list(status detailOrPairs):
;   list('ok pairsList)       where pairsList is list of (pinA pinB)
;   list('skip reasonCode)    reasonCode in:
;     "not_discrete" | "too_many_pins" | "already_modeled" | "skip_power" |
;     "insufficient_nets" | "same_net" | "same_diffpair" | "odd_pins" | "cannot_pair"
procedure( boomflow_qx_analyze_component(comp skipPowerNets onlyDiscrete overwriteExisting)
prog((sym pins pinCount eligible skippedPower p1 p2 cx cy rot localPins candU candV chosen)
	unless(comp && comp->symbol && listp(comp->symbol->pins)
		return(list('skip "insufficient_nets"))
	)
	sym = comp->symbol
	pins = sym->pins
	pinCount = length(pins)
	when(pinCount > 16
		return(list('skip "too_many_pins"))
	)
	unless(boomflow_qx_comp_is_discrete_eligible_p(comp onlyDiscrete)
		return(list('skip "not_discrete"))
	)

	; If component already has SIGNAL_MODEL and active multi-net XNet, respect overwriteExisting
	when(!overwriteExisting && comp->prop && stringp(comp->prop->SIGNAL_MODEL) && comp->prop->SIGNAL_MODEL != "" && !comp->prop->NO_XNET_CONNECTION
		let((hasMulti)
			hasMulti = nil
			foreach(p pins
				when(!hasMulti && p->net && p->net->xnet && listp(p->net->xnet->groupMembers) && length(p->net->xnet->groupMembers) > 1
					hasMulti = t
				)
			)
			when(hasMulti
				return(list('skip "already_modeled"))
			)
		)
	)

	; Filter to valid signal pins
	eligible = nil
	skippedPower = 0
	foreach(p pins
		when(p && p->net && !boomflow_qx_is_dummy_net_p(p->net)
			cond(
				(boomflow_qx_is_voltage_net_p(p->net)
					skippedPower = skippedPower + 1
				)
				(skipPowerNets && boomflow_qx_is_power_or_gnd_name_p(p->net->name)
					skippedPower = skippedPower + 1
				)
				(t
					eligible = cons(p eligible)
				)
			)
		)
	)
	eligible = reverse(eligible)

	when(length(eligible) < 2
		if(skippedPower > 0 then
			return(list('skip "skip_power"))
		else
			return(list('skip "insufficient_nets"))
		)
	)

	; Fast path: exact 2 eligible signal pins (covers R/C/L/FB/D/F and 3/4-pin parts with GND/NC pins)
	when(length(eligible) == 2
		p1 = car(eligible)
		p2 = cadr(eligible)
		when(p1->net == p2->net
			return(list('skip "same_net"))
		)
		when(boomflow_qx_same_diffpair_p(p1->net p2->net)
			return(list('skip "same_diffpair"))
		)
		return(list('ok list(boomflow_qx_orient_pair(p1 p2))))
	)

	; Odd number of signal pins (>=3): ambiguous topology, skip safely
	when(oddp(length(eligible))
		return(list('skip "odd_pins"))
	)

	; Multi-pin even count (4..16): pair pins geometrically across the two opposite sides
	cx = 0.0
	cy = 0.0
	foreach(p eligible
		when(boomflow_qx_point_p(p->xy)
			cx = cx + float(car(p->xy))
			cy = cy + float(cadr(p->xy))
		)
	)
	cx = cx / float(length(eligible))
	cy = cy / float(length(eligible))
	rot = if(numberp(sym->rotation) then float(sym->rotation) else 0.0)

	localPins = nil
	foreach(p eligible
		let((px py uv)
			px = if(boomflow_qx_point_p(p->xy) then float(car(p->xy)) else cx)
			py = if(boomflow_qx_point_p(p->xy) then float(cadr(p->xy)) else cy)
			uv = boomflow_qx_rotate_xy((px - cx) (py - cy) (-rot))
			localPins = cons(list(p car(uv) cadr(uv)) localPins)
		)
	)

	candU = boomflow_qx_evaluate_axis_split(localPins t)
	candV = boomflow_qx_evaluate_axis_split(localPins nil)

	chosen = cond(
		(candU && candV
			if(car(candU) >= car(candV) then cadr(candU) else cadr(candV))
		)
		(candU cadr(candU))
		(candV cadr(candV))
		(t nil)
	)

	if(chosen then
		return(list('ok mapcar(lambda((pr) boomflow_qx_orient_pair(car(pr) cadr(pr))) chosen)))
	else
		return(list('skip "cannot_pair"))
	)
)
)

; -- ESpiceDevice Model Creation & Assignment --------------------------------

procedure( boomflow_qx_sanitize_token(str)
let((out i len ch)
	out = ""
	when(stringp(str)
		len = strlen(str)
		for(i 1 len
			ch = substring(str i 1)
			if(rexMatchp("^[A-Za-z0-9_]$" ch) then
				out = strcat(out ch)
			else
				out = strcat(out "_")
			)
		)
	)
	if(out == "" then "X" else out)
)
)

procedure( boomflow_qx_format_val_token(circuitType valNum)
let((v s)
	v = float(valNum)
	s = cond(
		(circuitType == "Capacitor"
			cond(
				(v >= 1.0e-6 sprintf(nil "%.3gU" v * 1.0e6))
				(v >= 1.0e-9 sprintf(nil "%.3gN" v * 1.0e9))
				(t sprintf(nil "%.3gP" v * 1.0e12))
			)
		)
		(circuitType == "Inductor"
			cond(
				(v >= 1.0e-3 sprintf(nil "%.3gM" v * 1.0e3))
				(v >= 1.0e-6 sprintf(nil "%.3gU" v * 1.0e6))
				(t sprintf(nil "%.3gN" v * 1.0e9))
			)
		)
		(t
			cond(
				(v >= 1.0e6 sprintf(nil "%.3gM" v / 1.0e6))
				(v >= 1.0e3 sprintf(nil "%.3gK" v / 1.0e3))
				(v <= 0.002 "0R")
				(t sprintf(nil "%.4gR" v))
			)
		)
	)
	boomflow_qx_sanitize_token(s)
)
)

procedure( boomflow_qx_simple_hash(str)
let((h i len ch c)
	h = 5381
	when(stringp(str)
		len = strlen(str)
		for(i 1 len
			ch = getchar(str i)
			c = or(car(errset(charToInt(ch) nil)) 0)
			h = mod((h * 33 + c) 999983)
		)
	)
	sprintf(nil "%06d" abs(h))
)
)

procedure( boomflow_qx_build_model_name(circuitType valNum flatPinList)
let((typeTag valTag pinTag full)
	typeTag = cond(
		(circuitType == "Capacitor" "C")
		(circuitType == "Inductor" "L")
		(t "R")
	)
	valTag = boomflow_qx_format_val_token(circuitType valNum)
	pinTag = buildString(mapcar('boomflow_qx_sanitize_token flatPinList) "_")
	full = strcat("BF_XN_" typeTag "_" valTag "_P" pinTag)
	when(strlen(full) > 56
		full = strcat("BF_XN_" typeTag "_" valTag "_" boomflow_qx_simple_hash(pinTag))
	)
	full
)
)

procedure( boomflow_qx_ensure_model(modelName circuitType valNum flatPinList)
prog((existing created tmpDir)
	existing = car(errset(SILDmlFindModel(modelName nil) nil))
	when(existing
		return(t)
	)
	created = car(errset(
		sigCreateESpiceDevModel(
			modelName
			?circuitType circuitType
			?value float(valNum)
			?singlePins flatPinList
		)
		nil
	))
	when(created
		return(t)
	)
	; Fallback: if current working directory is read-only, redirect DML working library to temp dir
	when(getd('SILDmlSetWorkingLibPath) && getd('boomflow_bridge_get_tempdir)
		tmpDir = boomflow_bridge_get_tempdir()
		when(stringp(tmpDir) && tmpDir != ""
			errset(SILDmlSetWorkingLibPath(tmpDir) nil)
			created = car(errset(
				sigCreateESpiceDevModel(
					modelName
					?circuitType circuitType
					?value float(valNum)
					?singlePins flatPinList
				)
				nil
			))
			when(created
				return(t)
			)
		)
	)
	return(nil)
)
)

; Extract unique component DBIDs from selected symbols, components, or pins
procedure( boomflow_qx_extract_components(objs)
let((seen comps comp)
	seen = makeTable("bf_qx_seen_comps" nil)
	comps = nil
	foreach(obj objs
		comp = cond(
			(obj && obj->objType == "component" obj)
			(obj && obj->objType == "symbol" obj->component)
			(obj && obj->objType == "pin" obj->component)
			(t nil)
		)
		when(comp && comp->name && !seen[comp]
			seen[comp] = t
			comps = cons(comp comps)
		)
	)
	reverse(comps)
)
)

procedure( boomflow_qx_collect_comp_xnets(comp)
let((seen xnets xn)
	seen = makeTable("bf_qx_cxn" nil)
	xnets = nil
	when(comp && comp->symbol && listp(comp->symbol->pins)
		foreach(p comp->symbol->pins
			when(p && p->net
				axlDBRefreshId(p->net)
				xn = p->net->xnet
				when(xn
					axlDBRefreshId(xn)
					when(listp(xn->groupMembers) && length(xn->groupMembers) > 1 && !seen[xn]
						seen[xn] = t
						xnets = cons(xn xnets)
					)
				)
			)
		)
	)
	reverse(xnets)
)
)

; -- XNet Naming & Rename Helpers --------------------------------------------

procedure( boomflow_qx_normalize_naming_mode(rawMode)
let((m)
	m = if(stringp(rawMode) then lowerCase(boomflow_qx_trim(rawMode)) else "auto")
	cond(
		(member(m '("left" "right" "custom" "auto")) m)
		(t "auto")
	)
)
)

procedure( boomflow_qx_is_valid_net_name_p(name)
prog((len i ch code)
	unless(stringp(name)
		return(nil)
	)
	len = strlen(name)
	when(len == 0 || len > 255
		return(nil)
	)
	for(i 1 len
		ch = substring(name i 1)
		code = or(car(errset(charToInt(getchar(name i)) nil)) 0)
		when(code < 33 || code > 126
			return(nil)
		)
		when(member(ch '("\"" "'" "\\" "," ";" "(" ")" "{" "}"))
			return(nil)
		)
	)
	return(t)
)
)

procedure( boomflow_qx_is_auto_net_name_p(netName)
let((up)
	if(!stringp(netName) || netName == "" then
		nil
	else
		up = upperCase(boomflow_qx_trim(netName))
		or(
			rexMatchp("^N[0-9][0-9][0-9][0-9]+$" up)
			rexMatchp("^NET[0-9]+$" up)
			rexMatchp("^\\$N[0-9]+$" up)
			rexMatchp("^UNNAMED" up)
		)
	)
)
)

procedure( boomflow_qx_find_member_net_by_name(xn nameStr)
prog((targetUp exact ci)
	unless(xn && listp(xn->groupMembers) && stringp(nameStr) && nameStr != ""
		return(nil)
	)
	targetUp = upperCase(boomflow_qx_trim(nameStr))
	exact = nil
	ci = nil
	foreach(m xn->groupMembers
		when(m && stringp(m->name)
			when(!exact && m->name == nameStr
				exact = m
			)
			when(!ci && upperCase(m->name) == targetUp
				ci = m
			)
		)
	)
	return(or(exact ci))
)
)

procedure( boomflow_qx_select_xnet_member_net(xn targetNet)
prog((actualXn)
	unless(xn && targetNet && listp(xn->groupMembers)
		return(nil)
	)
	foreach(m xn->groupMembers
		when(m && m->prop && m->prop->CDS_XNET_NAME
			errset(axlDBDeleteProp(m "CDS_XNET_NAME") nil)
		)
	)
	errset(axlDBAddProp(targetNet list("CDS_XNET_NAME" "SELECT")) nil)
	errset(axlDBRefreshId(targetNet) nil)
	errset(axlDBRefreshId(xn) nil)
	actualXn = targetNet->xnet
	when(actualXn
		errset(axlDBRefreshId(actualXn) nil)
	)
	return(and(actualXn stringp(actualXn->name) actualXn->name == targetNet->name))
)
)

procedure( boomflow_qx_clear_xnet_selection(xn)
prog((firstNet actualXn)
	unless(xn && listp(xn->groupMembers)
		return("")
	)
	firstNet = car(xn->groupMembers)
	foreach(m xn->groupMembers
		when(m && m->prop && m->prop->CDS_XNET_NAME
			errset(axlDBDeleteProp(m "CDS_XNET_NAME") nil)
		)
	)
	foreach(m xn->groupMembers
		when(m errset(axlDBRefreshId(m) nil))
	)
	errset(axlDBRefreshId(xn) nil)
	actualXn = if(firstNet && firstNet->xnet then firstNet->xnet else xn)
	when(actualXn errset(axlDBRefreshId(actualXn) nil))
	return(if(actualXn && stringp(actualXn->name) then actualXn->name else ""))
)
)

procedure( boomflow_qx_pick_rename_victim(xn preferredNet)
prog((members autoPick)
	unless(xn && listp(xn->groupMembers)
		return(preferredNet)
	)
	members = xn->groupMembers
	when(preferredNet && member(preferredNet members) && boomflow_qx_is_auto_net_name_p(preferredNet->name)
		return(preferredNet)
	)
	autoPick = nil
	foreach(m members
		when(!autoPick && m && stringp(m->name) && boomflow_qx_is_auto_net_name_p(m->name)
			autoPick = m
		)
	)
	when(autoPick
		return(autoPick)
	)
	when(preferredNet && member(preferredNet members)
		return(preferredNet)
	)
	return(car(members))
)
)

procedure( boomflow_qx_allocate_custom_name(baseName xn totalInBatch usedTbl)
prog((existingMem k cand)
	existingMem = boomflow_qx_find_member_net_by_name(xn baseName)
	when(existingMem && totalInBatch <= 1
		usedTbl[upperCase(existingMem->name)] = t
		return(existingMem->name)
	)
	when(totalInBatch <= 1 && !usedTbl[upperCase(baseName)] && !car(errset(axlDBFindByName('net baseName) nil))
		usedTbl[upperCase(baseName)] = t
		return(baseName)
	)
	k = 1
	cand = sprintf(nil "%s_%d" baseName k)
	while(usedTbl[upperCase(cand)] || car(errset(axlDBFindByName('net cand) nil))
		k = k + 1
		cand = sprintf(nil "%s_%d" baseName k)
	)
	usedTbl[upperCase(cand)] = t
	return(cand)
)
)

; Applies configured naming strategy to a newly formed XNet.
; Returns list(ok finalXnetName renamedFrom renamedTo note).
procedure( boomflow_qx_apply_xnet_naming(pLeft pRight namingMode customName totalInBatch usedTbl)
prog((nL nR xn target ok base desired existingMem victim oldName renOk newNet newXn selOk finalXn finalName)
	nL = if(pLeft then pLeft->net else nil)
	nR = if(pRight then pRight->net else nil)
	when(nL errset(axlDBRefreshId(nL) nil))
	when(nR errset(axlDBRefreshId(nR) nil))
	xn = if(nL then nL->xnet else nil)
	when(!xn && nR xn = nR->xnet)
	when(xn errset(axlDBRefreshId(xn) nil))
	unless(xn && listp(xn->groupMembers) && length(xn->groupMembers) > 1
		return(list(nil "" "" "" ""))
	)

	when(namingMode == "auto"
		return(list(t or(xn->name "") "" "" ""))
	)

	when(namingMode == "left" || namingMode == "right"
		target = if(namingMode == "right" then or(nR nL) else or(nL nR))
		unless(target
			return(list(nil or(xn->name "") "" "" ""))
		)
		ok = boomflow_qx_select_xnet_member_net(xn target)
		when(target errset(axlDBRefreshId(target) nil))
		finalXn = if(target && target->xnet then target->xnet else xn)
		when(finalXn errset(axlDBRefreshId(finalXn) nil))
		finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else or(xn->name ""))
		return(list(ok finalName "" "" if(ok then "" else "select_not_honored")))
	)

	when(namingMode == "custom"
		base = boomflow_qx_trim(customName)
		unless(boomflow_qx_is_valid_net_name_p(base)
			return(list(nil or(xn->name "") "" "" "invalid_name"))
		)
		desired = boomflow_qx_allocate_custom_name(base xn totalInBatch usedTbl)
		existingMem = boomflow_qx_find_member_net_by_name(xn desired)
		if(existingMem then
			ok = boomflow_qx_select_xnet_member_net(xn existingMem)
			finalXn = if(existingMem->xnet then existingMem->xnet else xn)
			when(finalXn errset(axlDBRefreshId(finalXn) nil))
			finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else or(xn->name ""))
			return(list(ok finalName "" "" if(ok then "" else "select_not_honored")))
		else
			victim = boomflow_qx_pick_rename_victim(xn nL)
			oldName = if(victim && stringp(victim->name) then victim->name else "")
			unless(victim && oldName != ""
				return(list(nil or(xn->name "") "" "" "rename_failed"))
			)
			renOk = car(errset(axlRenameNet(victim desired) nil))
			errset(axlDBRefreshId(nil) nil)
			unless(renOk
				return(list(nil or(xn->name "") "" "" "rename_failed"))
			)
			newNet = car(errset(axlDBFindByName('net desired) nil))
			newXn = if(newNet then newNet->xnet else nil)
			selOk = if(newXn && newNet then boomflow_qx_select_xnet_member_net(newXn newNet) else nil)
			when(newNet errset(axlDBRefreshId(newNet) nil))
			finalXn = if(newNet && newNet->xnet then newNet->xnet else newXn)
			when(finalXn errset(axlDBRefreshId(finalXn) nil))
			finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else desired)
			return(list(t finalName oldName desired if(selOk || finalName == desired then "" else "select_not_honored")))
		)
	)

	return(list(t or(xn->name "") "" "" ""))
)
)

; Process a batch of components for actionMode = "create" or "remove".
; Returns a DPL with stats, item entries (JSON strings), and highlighted net DBIDs.
procedure( boomflow_qx_process_components(comps actionMode skipPowerNets onlyDiscrete overwriteExisting @optional (namingMode "auto") (customName ""))
let((res itemsJson touchedComps touchedMeta highlightNets createdCount removedCount skippedCount failedCount xnetTotal sink normNamingMode)
	res = ncons(nil)
	itemsJson = nil
	touchedComps = nil
	touchedMeta = nil
	highlightNets = nil
	createdCount = 0
	removedCount = 0
	skippedCount = 0
	failedCount = 0
	xnetTotal = 0
	normNamingMode = boomflow_qx_normalize_naming_mode(namingMode)

	if(actionMode == "remove" then
		foreach(comp comps
			let((hadModel prevXnets)
				hadModel = and(comp->prop stringp(comp->prop->SIGNAL_MODEL) comp->prop->SIGNAL_MODEL != "")
				prevXnets = boomflow_qx_collect_comp_xnets(comp)
				if(!hadModel && !prevXnets then
					skippedCount = skippedCount + 1
					itemsJson = cons(
						sprintf(nil "{\"refdes\":%s,\"status\":\"skipped\",\"reason\":\"no_model\",\"model\":\"\",\"xnets\":[],\"pairs\":[]}"
							boomflow_qx_json_str(comp->name))
						itemsJson
					)
				else
					errset(axlDBDeleteProp(comp "SIGNAL_MODEL") nil)
					touchedComps = cons(comp touchedComps)
					touchedMeta = cons(list(comp prevXnets) touchedMeta)
				)
			)
		)
		when(touchedComps
			touchedComps = reverse(touchedComps)
			touchedMeta = reverse(touchedMeta)
			sink = car(errset(outstring() nil))
			when(sink
				errset(sigUpdateCompsBasedOnAssignedModel(touchedComps sink) nil)
				errset(close(sink) nil)
			)
			errset(axlDBRefreshId(nil) nil)
			foreach(meta touchedMeta
				let((comp prevXnets prevNames)
					comp = car(meta)
					prevXnets = cadr(meta)
					prevNames = mapcar(lambda((x) if(stringp(x->name) then x->name else "")) prevXnets)
					removedCount = removedCount + 1
					xnetTotal = xnetTotal + length(prevNames)
					itemsJson = cons(
						sprintf(nil "{\"refdes\":%s,\"status\":\"removed\",\"reason\":\"\",\"model\":\"\",\"xnets\":%s,\"pairs\":[]}"
							boomflow_qx_json_str(comp->name)
							boomflow_qx_json_str_array(prevNames))
						itemsJson
					)
				)
			)
		)
	else
		; actionMode == "create"
		foreach(comp comps
			let((analysis status detail pairs flatPins spec cType valNum modelName modelOk)
				analysis = boomflow_qx_analyze_component(comp skipPowerNets onlyDiscrete overwriteExisting)
				status = car(analysis)
				detail = cadr(analysis)
				if(status != 'ok then
					skippedCount = skippedCount + 1
					itemsJson = cons(
						sprintf(nil "{\"refdes\":%s,\"status\":\"skipped\",\"reason\":%s,\"model\":%s,\"xnets\":[],\"pairs\":[]}"
							boomflow_qx_json_str(comp->name)
							boomflow_qx_json_str(detail)
							boomflow_qx_json_str(if(comp->prop && stringp(comp->prop->SIGNAL_MODEL) then comp->prop->SIGNAL_MODEL else "")))
						itemsJson
					)
				else
					pairs = detail
					flatPins = nil
					foreach(pr pairs
						flatPins = cons(car(pr)->number flatPins)
						flatPins = cons(cadr(pr)->number flatPins)
					)
					flatPins = reverse(flatPins)

					spec = boomflow_qx_resolve_circuit_spec(comp)
					cType = car(spec)
					valNum = cadr(spec)
					modelName = boomflow_qx_build_model_name(cType valNum flatPins)
					modelOk = boomflow_qx_ensure_model(modelName cType valNum flatPins)

					if(!modelOk then
						failedCount = failedCount + 1
						itemsJson = cons(
							sprintf(nil "{\"refdes\":%s,\"status\":\"failed\",\"reason\":\"model_create_failed\",\"model\":%s,\"xnets\":[],\"pairs\":[]}"
								boomflow_qx_json_str(comp->name)
								boomflow_qx_json_str(modelName))
							itemsJson
						)
					else
						; Clear NO_XNET_CONNECTION if it was blocking XNet creation
						when(comp->prop && comp->prop->NO_XNET_CONNECTION
							errset(axlDBDeleteProp(comp "NO_XNET_CONNECTION") nil)
						)
						errset(axlDBAddProp(comp list("SIGNAL_MODEL" modelName)) nil)
						touchedComps = cons(comp touchedComps)
						touchedMeta = cons(list(comp modelName pairs) touchedMeta)
					)
				)
			)
		)

		when(touchedComps
			touchedComps = reverse(touchedComps)
			touchedMeta = reverse(touchedMeta)
			sink = car(errset(outstring() nil))
			when(sink
				errset(sigUpdateCompsBasedOnAssignedModel(touchedComps sink) nil)
				errset(close(sink) nil)
			)
			errset(axlDBRefreshId(nil) nil)

			; Pass 1 & 2: Apply XNet naming strategy once per distinct formed XNet in this batch
			let((batchXnetSeen batchXnetTasks usedNamesTbl totalInBatch renameInfoByPair)
				renameInfoByPair = makeTable("bf_qx_ren_pair" nil)
				when(normNamingMode != "auto"
					batchXnetSeen = makeTable("bf_qx_bxn" nil)
					batchXnetTasks = nil
					foreach(meta touchedMeta
						foreach(pr nth(2 meta)
							let((pA pB nA xn)
								pA = car(pr)
								pB = cadr(pr)
								nA = if(pA then pA->net else nil)
								when(nA errset(axlDBRefreshId(nA) nil))
								xn = if(nA then nA->xnet else nil)
								when(xn errset(axlDBRefreshId(xn) nil))
								when(xn && listp(xn->groupMembers) && length(xn->groupMembers) > 1 && !batchXnetSeen[xn]
									batchXnetSeen[xn] = t
									batchXnetTasks = cons(list(pA pB) batchXnetTasks)
								)
							)
						)
					)
					batchXnetTasks = reverse(batchXnetTasks)
					totalInBatch = length(batchXnetTasks)
					usedNamesTbl = makeTable("bf_qx_used_names" nil)
					foreach(task batchXnetTasks
						let((pA pB namRes)
							pA = car(task)
							pB = cadr(task)
							namRes = boomflow_qx_apply_xnet_naming(pA pB normNamingMode customName totalInBatch usedNamesTbl)
							when(pA
								renameInfoByPair[pA] = namRes
							)
						)
					)
					errset(axlDBRefreshId(nil) nil)
				)

				; Pass 3: Collect final live net & XNet names and fresh highlight handles
				foreach(meta touchedMeta
					let((comp modelName pairs xnetSeen xnetNames pairsJson formed)
						comp = nth(0 meta)
						modelName = nth(1 meta)
						pairs = nth(2 meta)
						xnetSeen = makeTable("bf_qx_xn_seen" nil)
						xnetNames = nil
						pairsJson = nil
						formed = nil

						foreach(pr pairs
							let((pA pB nA nB xn xnName namInfo renFrom renTo namNote)
								pA = car(pr)
								pB = cadr(pr)
								nA = if(pA then pA->net else nil)
								nB = if(pB then pB->net else nil)
								when(nA errset(axlDBRefreshId(nA) nil))
								when(nB errset(axlDBRefreshId(nB) nil))
								xn = if(nA then nA->xnet else nil)
								when(!xn && nB xn = nB->xnet)
								when(xn errset(axlDBRefreshId(xn) nil))
								xnName = ""
								when(xn && listp(xn->groupMembers) && length(xn->groupMembers) > 1
									xnName = if(stringp(xn->name) then xn->name else "")
									formed = t
									unless(xnetSeen[xnName]
										xnetSeen[xnName] = t
										xnetNames = cons(xnName xnetNames)
									)
									foreach(m xn->groupMembers
										when(m && !member(m highlightNets)
											highlightNets = cons(m highlightNets)
										)
									)
								)
								namInfo = if(pA then renameInfoByPair[pA] else nil)
								renFrom = if(listp(namInfo) && stringp(nth(2 namInfo)) then nth(2 namInfo) else "")
								renTo = if(listp(namInfo) && stringp(nth(3 namInfo)) then nth(3 namInfo) else "")
								namNote = if(listp(namInfo) && stringp(nth(4 namInfo)) then nth(4 namInfo) else "")
								pairsJson = cons(
									sprintf(nil "{\"pin1\":%s,\"net1\":%s,\"pin2\":%s,\"net2\":%s,\"xnet\":%s,\"renamedFrom\":%s,\"renamedTo\":%s,\"namingNote\":%s}"
										boomflow_qx_json_str(pA->number)
										boomflow_qx_json_str(if(nA && stringp(nA->name) then nA->name else ""))
										boomflow_qx_json_str(pB->number)
										boomflow_qx_json_str(if(nB && stringp(nB->name) then nB->name else ""))
										boomflow_qx_json_str(xnName)
										boomflow_qx_json_str(renFrom)
										boomflow_qx_json_str(renTo)
										boomflow_qx_json_str(namNote))
									pairsJson
								)
							)
						)
						xnetNames = reverse(xnetNames)
						pairsJson = reverse(pairsJson)

						if(formed then
							createdCount = createdCount + 1
							xnetTotal = xnetTotal + length(xnetNames)
							itemsJson = cons(
								sprintf(nil "{\"refdes\":%s,\"status\":\"created\",\"reason\":\"\",\"model\":%s,\"xnets\":%s,\"pairs\":[%s]}"
									boomflow_qx_json_str(comp->name)
									boomflow_qx_json_str(modelName)
									boomflow_qx_json_str_array(xnetNames)
									buildString(pairsJson ","))
								itemsJson
							)
						else
							failedCount = failedCount + 1
							itemsJson = cons(
								sprintf(nil "{\"refdes\":%s,\"status\":\"failed\",\"reason\":\"xnet_not_formed\",\"model\":%s,\"xnets\":[],\"pairs\":[%s]}"
									boomflow_qx_json_str(comp->name)
									boomflow_qx_json_str(modelName)
									buildString(pairsJson ","))
								itemsJson
							)
						)
					)
				)
			)
		)
	)

	res->compsProcessed = length(comps)
	res->createdCount = createdCount
	res->removedCount = removedCount
	res->skippedCount = skippedCount
	res->failedCount = failedCount
	res->xnetsAffected = xnetTotal
	res->itemsJson = reverse(itemsJson)
	res->highlightNets = highlightNets
	res
)
)

; -- Public Entry 1: Query Board XNet Context --------------------------------

procedure( boomflow_QuickXnet_GetContext()
prog((design designName xnets netToXnet xnetToComps compSeen modeledCount sel selComps xnetJsonItems)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	designName = or(car(errset(axlCurrentDesign() nil)) design->name "unnamed.brd")

	netToXnet = makeTable("bf_qx_n2x" nil)
	xnetToComps = makeTable("bf_qx_x2c" nil)
	compSeen = makeTable("bf_qx_cseen" nil)
	xnets = nil

	foreach(xn design->xnet
		when(xn && listp(xn->groupMembers) && length(xn->groupMembers) > 1
			xnets = cons(xn xnets)
			foreach(net xn->groupMembers
				when(net
					netToXnet[net] = xn
				)
			)
		)
	)
	xnets = sort(xnets lambda((a b) alphalessp(or(a->name "") or(b->name ""))))

	modeledCount = 0
	foreach(comp design->components
		when(comp && comp->prop && stringp(comp->prop->SIGNAL_MODEL) && comp->prop->SIGNAL_MODEL != ""
			modeledCount = modeledCount + 1
			when(comp->symbol && listp(comp->symbol->pins)
				let((xnetNetsTbl pinXnets)
					xnetNetsTbl = makeTable("bf_qx_xnt" nil)
					pinXnets = nil
					foreach(p comp->symbol->pins
						when(p && p->net && netToXnet[p->net]
							let((xn curNets)
								xn = netToXnet[p->net]
								curNets = xnetNetsTbl[xn]
								unless(member(p->net curNets)
									xnetNetsTbl[xn] = cons(p->net curNets)
								)
								unless(member(xn pinXnets)
									pinXnets = cons(xn pinXnets)
								)
							)
						)
					)
					; Only count components that actually bridge >= 2 distinct member nets of this XNet
					foreach(xn pinXnets
						when(length(or(xnetNetsTbl[xn] nil)) >= 2
							let((key)
								key = strcat(or(xn->name "") ":" or(comp->name ""))
								unless(compSeen[key]
									compSeen[key] = t
									xnetToComps[xn] = cons(comp xnetToComps[xn])
								)
							)
						)
					)
				)
			)
		)
	)

	xnetJsonItems = nil
	foreach(xn xnets
		let((memNames comps compsJson selectedNet sideMap netSidesJson)
			selectedNet = ""
			foreach(n xn->groupMembers
				when(selectedNet == "" && n && stringp(n->name) && n->prop && n->prop->CDS_XNET_NAME == "SELECT"
					selectedNet = n->name
				)
			)

			comps = sort(or(xnetToComps[xn] nil) lambda((a b) alphalessp(or(a->name "") or(b->name ""))))
			sideMap = makeTable("bf_qx_smap" nil)
			when(comps
				let((bc bPins pA pB oriented)
					bc = car(comps)
					when(bc && bc->symbol && listp(bc->symbol->pins)
						bPins = nil
						foreach(p bc->symbol->pins
							when(p && p->net && member(p->net xn->groupMembers)
								bPins = cons(p bPins)
							)
						)
						bPins = reverse(bPins)
						pA = car(bPins)
						pB = nil
						foreach(p cdr(bPins)
							when(!pB && pA && p->net != pA->net
								pB = p
							)
						)
						when(pA && pB
							oriented = boomflow_qx_orient_pair(pA pB)
							when(car(oriented)->net && stringp(car(oriented)->net->name)
								sideMap[car(oriented)->net->name] = "left"
							)
							when(cadr(oriented)->net && stringp(cadr(oriented)->net->name)
								sideMap[cadr(oriented)->net->name] = "right"
							)
						)
					)
				)
			)

			memNames = sort(mapcar(lambda((n) if(stringp(n->name) then n->name else "")) xn->groupMembers) 'alphalessp)
			when(length(memNames) == 2 && sideMap[cadr(memNames)] == "left" && sideMap[car(memNames)] == "right"
				memNames = list(cadr(memNames) car(memNames))
			)
			netSidesJson = mapcar(
				lambda((nm)
					sprintf(nil "{\"net\":%s,\"side\":%s}"
						boomflow_qx_json_str(nm)
						boomflow_qx_json_str(or(sideMap[nm] "")))
				)
				memNames
			)
			compsJson = mapcar(
				lambda((c)
					sprintf(nil "{\"refdes\":%s,\"signalModel\":%s,\"value\":%s}"
						boomflow_qx_json_str(c->name)
						boomflow_qx_json_str(if(c->prop && stringp(c->prop->SIGNAL_MODEL) then c->prop->SIGNAL_MODEL else ""))
						boomflow_qx_json_str(boomflow_qx_comp_value_str(c)))
				)
				comps
			)
			xnetJsonItems = cons(
				sprintf(nil "{\"name\":%s,\"selectedNet\":%s,\"nets\":%s,\"netSides\":[%s],\"components\":[%s]}"
					boomflow_qx_json_str(or(xn->name ""))
					boomflow_qx_json_str(selectedNet)
					boomflow_qx_json_str_array(memNames)
					buildString(netSidesJson ",")
					buildString(compsJson ","))
				xnetJsonItems
			)
		)
	)
	xnetJsonItems = reverse(xnetJsonItems)

	sel = car(errset(axlGetSelSet() nil))
	selComps = boomflow_qx_extract_components(sel)

	let((selPreviewJson)
		selPreviewJson = "null"
		when(length(selComps) == 1
			let((sc analysis pairsJson)
				sc = car(selComps)
				analysis = boomflow_qx_analyze_component(sc t nil t)
				when(car(analysis) == 'ok && listp(cadr(analysis))
					pairsJson = mapcar(
						lambda((pr)
							let((pA pB nA nB xnName)
								pA = car(pr)
								pB = cadr(pr)
								nA = if(pA then pA->net else nil)
								nB = if(pB then pB->net else nil)
								xnName = if(nA && nA->xnet && listp(nA->xnet->groupMembers) && length(nA->xnet->groupMembers) > 1 then or(nA->xnet->name "") else "")
								sprintf(nil "{\"pin1\":%s,\"net1\":%s,\"pin2\":%s,\"net2\":%s,\"xnet\":%s}"
									boomflow_qx_json_str(pA->number)
									boomflow_qx_json_str(if(nA && stringp(nA->name) then nA->name else ""))
									boomflow_qx_json_str(pB->number)
									boomflow_qx_json_str(if(nB && stringp(nB->name) then nB->name else ""))
									boomflow_qx_json_str(xnName))
							)
						)
						cadr(analysis)
					)
					selPreviewJson = sprintf(nil "{\"refdes\":%s,\"pairs\":[%s]}"
						boomflow_qx_json_str(sc->name)
						buildString(pairsJson ","))
				)
			)
		)
		return(sprintf(nil
			"{\"ok\":true,\"designName\":%s,\"xnetCount\":%d,\"modeledCompCount\":%d,\"selectedCompCount\":%d,\"selectedPreview\":%s,\"xnets\":[%s]}"
			boomflow_qx_json_str(designName)
			length(xnets)
			modeledCount
			length(selComps)
			selPreviewJson
			buildString(xnetJsonItems ",")
		))
	)
)
)

; -- Highlight Tracking & Clean Restore --------------------------------------

procedure( boomflow_qx_clear_highlights(@optional (redraw t))
let((targets seen net)
	targets = nil
	seen = makeTable("bf_qx_chl" nil)
	when(boomflow_qx_state->lastHlDbids
		foreach(d boomflow_qx_state->lastHlDbids
			when(d && car(errset(d->objType nil)) && !seen[d]
				seen[d] = t
				targets = cons(d targets)
			)
		)
	)
	when(boomflow_qx_state->lastHlNetNames
		foreach(nName boomflow_qx_state->lastHlNetNames
			when(stringp(nName) && nName != ""
				net = car(errset(axlDBFindByName('net nName) nil))
				when(net && !seen[net]
					seen[net] = t
					targets = cons(net targets)
				)
			)
		)
	)
	when(targets
		errset(axlDehighlightObject(targets nil) nil)
	)
	boomflow_qx_state->lastHlDbids = nil
	boomflow_qx_state->lastHlNetNames = nil
	boomflow_qx_state->focusedXnet = nil
	when(redraw
		errset(axlFlushDisplay() nil)
		errset(axlVisibleUpdate(t) nil)
	)
	t
)
)

procedure( boomflow_qx_set_highlights(nets)
let((valid seen names)
	boomflow_qx_clear_highlights(nil)
	valid = nil
	names = nil
	seen = makeTable("bf_qx_shl" nil)
	foreach(n or(nets nil)
		when(n && car(errset(n->objType nil)) && !seen[n]
			seen[n] = t
			valid = cons(n valid)
			when(stringp(n->name) && n->name != ""
				names = cons(n->name names)
			)
		)
	)
	when(valid
		boomflow_qx_state->lastHlDbids = valid
		boomflow_qx_state->lastHlNetNames = names
		errset(axlHighlightObject(valid nil) nil)
	)
	errset(axlFlushDisplay() nil)
	t
)
)

; -- Public Entry 2: Interactive Pick / Box-Select Mode ----------------------

procedure( boomflow_qx_emit_pick_state(stateName)
	when(getd('boomflow_bridge_emit_event)
		errset(boomflow_bridge_emit_event("pick.state" sprintf(nil "{\"tool\":\"quick-xnet\",\"state\":%s}" boomflow_qx_json_str(stateName))) t)
	)
)

procedure( boomflow_qx_emit_step_event(actionMode stats)
	when(getd('boomflow_bridge_emit_event) && stats
		errset(
			boomflow_bridge_emit_event(
				"quick_xnet.step"
				sprintf(nil
					"{\"actionMode\":%s,\"compsProcessed\":%d,\"createdCount\":%d,\"removedCount\":%d,\"skippedCount\":%d,\"failedCount\":%d,\"xnetsAffected\":%d,\"items\":[%s]}"
					boomflow_qx_json_str(actionMode)
					stats->compsProcessed
					stats->createdCount
					stats->removedCount
					stats->skippedCount
					stats->failedCount
					stats->xnetsAffected
					buildString(or(stats->itemsJson nil) ",")
				)
			)
			t
		)
	)
)

procedure( boomflow_qx_commit_all_tx()
	when(boomflow_qx_state->stepTxStack
		foreach(stx boomflow_qx_state->stepTxStack
			when(stx errset(axlDBTransactionCommit(stx) nil))
		)
		boomflow_qx_state->stepTxStack = nil
	)
	when(boomflow_qx_state->pickTx
		errset(axlDBTransactionCommit(boomflow_qx_state->pickTx) nil)
		boomflow_qx_state->pickTx = nil
	)
	t
)

procedure( boomflow_qx_rollback_all_tx()
	when(boomflow_qx_state->stepTxStack
		foreach(stx boomflow_qx_state->stepTxStack
			when(stx errset(axlDBTransactionRollback(stx) nil))
		)
		boomflow_qx_state->stepTxStack = nil
	)
	when(boomflow_qx_state->pickTx
		errset(axlDBTransactionRollback(boomflow_qx_state->pickTx) nil)
		boomflow_qx_state->pickTx = nil
	)
	t
)

procedure( boomflow_qx_pick_done()
	boomflow_qx_state->pickContinue = nil
	boomflow_qx_commit_all_tx()
	boomflow_qx_clear_highlights(t)
	boomflow_qx_emit_pick_state("done")
	axlCancelEnterFun()
)

procedure( boomflow_qx_pick_oops()
	if(boomflow_qx_state->stepTxStack then
		let((stx)
			stx = car(boomflow_qx_state->stepTxStack)
			boomflow_qx_state->stepTxStack = cdr(boomflow_qx_state->stepTxStack)
			when(stx
				errset(axlDBTransactionRollback(stx) nil)
			)
			errset(axlDBRefreshId(nil) nil)
			boomflow_qx_clear_highlights(t)
			when(getd('boomflow_bridge_emit_event)
				errset(boomflow_bridge_emit_event("quick_xnet.oops" sprintf(nil "{\"remainingSteps\":%d}" length(boomflow_qx_state->stepTxStack))) t)
			)
			axlMsgPut("BoomFlow QuickXNet: Undid last step (%d step(s) remaining)." length(boomflow_qx_state->stepTxStack))
		)
	else
		axlMsgPut("BoomFlow QuickXNet: Nothing left to undo.")
	)
)

procedure( boomflow_qx_pick_cancel()
	boomflow_qx_state->pickContinue = nil
	boomflow_qx_rollback_all_tx()
	errset(axlDBRefreshId(nil) nil)
	boomflow_qx_clear_highlights(t)
	boomflow_qx_emit_pick_state("cancelled")
	axlCancelEnterFun()
)

procedure( boomflow_QuickXnet_PickCmd()
prog((cfg savedFilter myPopup prevPopup sel comps stats runRet stepTx promptText)
	unless(axlDBGetDesign()
		axlMsgPut("BoomFlow QuickXNet: No design is open.")
		return(nil)
	)
	cfg = boomflow_qx_state->cfg
	unless(cfg
		axlMsgPut("BoomFlow QuickXNet: Configuration not initialized.")
		return(nil)
	)

	savedFilter = list(
		car(errset(axlGetFindFilter(nil) nil))
		car(errset(axlGetFindFilter(t) nil))
	)
	myPopup = axlUIPopupDefine(nil
		list(
			list("Done" 'boomflow_qx_pick_done)
			list("Oops" 'boomflow_qx_pick_oops)
			list("Cancel" 'boomflow_qx_pick_cancel)
		)
	)
	prevPopup = axlUIPopupSet(myPopup)

	boomflow_qx_state->stepTxStack = nil
	boomflow_qx_state->pickTx = axlDBTransactionStart()
	axlDBTransactionMark(boomflow_qx_state->pickTx)
	boomflow_qx_state->pickContinue = t

	boomflow_qx_state->totalProcessed = 0
	boomflow_qx_state->totalCreated = 0
	boomflow_qx_state->totalRemoved = 0
	boomflow_qx_state->totalSkipped = 0
	boomflow_qx_state->totalFailed = 0
	boomflow_qx_state->totalXnets = 0

	axlClearSelSet()
	axlSetFindFilter(?enabled '("NOALL" "SYMBOLS") ?onButtons '("NOALL" "SYMBOLS"))

	promptText = if(cfg->actionMode == "remove" then
		"BoomFlow QuickXNet [REMOVE]: Click or drag-box component(s) to clear XNet. RMB -> Done/Oops/Cancel."
	else
		"BoomFlow QuickXNet: Click or drag-box component(s) to auto-create XNet(s). RMB -> Done/Oops/Cancel."
	)

	while(boomflow_qx_state->pickContinue
		axlClearSelSet()
		if(axlSelect(?prompt promptText) then
			sel = axlGetSelSet()
			comps = boomflow_qx_extract_components(sel)
			if(!comps then
				axlMsgPut("BoomFlow QuickXNet: No components selected.")
			else
				stepTx = axlDBTransactionStart()
				axlDBTransactionMark(stepTx)
				stats = nil
				runRet = errset(
					progn(
						stats = boomflow_qx_process_components(
							comps
							cfg->actionMode
							cfg->skipPowerNets
							cfg->onlyDiscrete
							cfg->overwriteExisting
							cfg->namingMode
							cfg->customName
						)
						t
					)
					t
				)
				if(runRet && stats then
					boomflow_qx_state->totalProcessed = boomflow_qx_state->totalProcessed + stats->compsProcessed
					boomflow_qx_state->totalCreated = boomflow_qx_state->totalCreated + stats->createdCount
					boomflow_qx_state->totalRemoved = boomflow_qx_state->totalRemoved + stats->removedCount
					boomflow_qx_state->totalSkipped = boomflow_qx_state->totalSkipped + stats->skippedCount
					boomflow_qx_state->totalFailed = boomflow_qx_state->totalFailed + stats->failedCount
					boomflow_qx_state->totalXnets = boomflow_qx_state->totalXnets + stats->xnetsAffected

					if(stats->createdCount > 0 || stats->removedCount > 0 then
						boomflow_qx_state->stepTxStack = cons(stepTx boomflow_qx_state->stepTxStack)
						if(stats->highlightNets then
							boomflow_qx_set_highlights(stats->highlightNets)
						else
							boomflow_qx_clear_highlights(t)
						)
						if(cfg->actionMode == "remove" then
							axlMsgPut("BoomFlow QuickXNet: Cleared XNet on %d component(s) (skipped %d)."
								stats->removedCount stats->skippedCount)
						else
							axlMsgPut("BoomFlow QuickXNet: %d component(s) -> %d XNet(s) created (skipped %d, failed %d)."
								stats->createdCount stats->xnetsAffected stats->skippedCount stats->failedCount)
						)
					else
						errset(axlDBTransactionRollback(stepTx) nil)
						axlMsgPut("BoomFlow QuickXNet: Selected %d component(s), no XNet changed (skipped %d, failed %d)."
							stats->compsProcessed stats->skippedCount stats->failedCount)
					)
					boomflow_qx_emit_step_event(cfg->actionMode stats)
				else
					errset(axlDBTransactionRollback(stepTx) nil)
					axlMsgPut("BoomFlow QuickXNet: Error processing selected component(s); reverted last step.")
				)
			)
		else
			boomflow_qx_state->pickContinue = nil
		)
	)

	boomflow_qx_commit_all_tx()

	axlClearSelSet()
	boomflow_qx_clear_highlights(t)
	when(prevPopup
		errset(axlUIPopupSet(prevPopup) nil)
	)
	when(savedFilter
		errset(axlSetFindFilter(
			?enabled cons("NOALL" or(car(savedFilter) nil))
			?onButtons cons("NOALL" or(cadr(savedFilter) nil))
		) nil)
	)
	errset(axlFinishEnterFun() nil)
	t
)
)

axlCmdRegister("bf_quick_xnet_pick" 'boomflow_QuickXnet_PickCmd ?cmdType "interactive")

procedure( boomflow_QuickXnet_StartPick(actionMode skipPowerNets onlyDiscrete overwriteExisting @optional (namingMode "auto") (customName ""))
prog((design cfg modeNorm normNaming cleanCustom)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)

	modeNorm = if(stringp(actionMode) && lowerCase(actionMode) == "remove" then "remove" else "create")
	normNaming = boomflow_qx_normalize_naming_mode(namingMode)
	cleanCustom = boomflow_qx_trim(customName)
	when(modeNorm == "create" && normNaming == "custom" && !boomflow_qx_is_valid_net_name_p(cleanCustom)
		return("{\"ok\":false,\"error\":\"Invalid custom XNet name. Use ASCII characters without spaces or quotes.\"}")
	)

	cfg = ncons(nil)
	cfg->actionMode = modeNorm
	cfg->skipPowerNets = boomflow_qx_bool(skipPowerNets)
	cfg->onlyDiscrete = boomflow_qx_bool(onlyDiscrete)
	cfg->overwriteExisting = boomflow_qx_bool(overwriteExisting)
	cfg->namingMode = normNaming
	cfg->customName = cleanCustom
	boomflow_qx_state->cfg = cfg

	boomflow_qx_emit_pick_state("started")
	axlShell("bf_quick_xnet_pick")

	return(sprintf(nil
		"{\"ok\":true,\"mode\":\"pick\",\"actionMode\":%s,\"compsProcessed\":%d,\"createdCount\":%d,\"removedCount\":%d,\"skippedCount\":%d,\"failedCount\":%d,\"xnetsAffected\":%d}"
		boomflow_qx_json_str(modeNorm)
		or(boomflow_qx_state->totalProcessed 0)
		or(boomflow_qx_state->totalCreated 0)
		or(boomflow_qx_state->totalRemoved 0)
		or(boomflow_qx_state->totalSkipped 0)
		or(boomflow_qx_state->totalFailed 0)
		or(boomflow_qx_state->totalXnets 0)
	))
)
)

; -- Public Entry 3: Apply to Current Allegro Selection ----------------------

procedure( boomflow_QuickXnet_ApplySelected(actionMode skipPowerNets onlyDiscrete overwriteExisting @optional (namingMode "auto") (customName ""))
prog((design modeNorm normNaming cleanCustom sel comps tx stats runRet)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)

	modeNorm = if(stringp(actionMode) && lowerCase(actionMode) == "remove" then "remove" else "create")
	normNaming = boomflow_qx_normalize_naming_mode(namingMode)
	cleanCustom = boomflow_qx_trim(customName)
	when(modeNorm == "create" && normNaming == "custom" && !boomflow_qx_is_valid_net_name_p(cleanCustom)
		return("{\"ok\":false,\"error\":\"Invalid custom XNet name. Use ASCII characters without spaces or quotes.\"}")
	)

	sel = car(errset(axlGetSelSet() nil))
	comps = boomflow_qx_extract_components(sel)
	unless(comps
		return("{\"ok\":false,\"error\":\"No components are currently selected in Allegro.\"}")
	)

	tx = axlDBTransactionStart()
	axlDBTransactionMark(tx)
	stats = nil
	runRet = errset(
		progn(
			stats = boomflow_qx_process_components(
				comps
				modeNorm
				boomflow_qx_bool(skipPowerNets)
				boomflow_qx_bool(onlyDiscrete)
				boomflow_qx_bool(overwriteExisting)
				normNaming
				cleanCustom
			)
			t
		)
		t
	)

	if(runRet && stats then
		axlDBTransactionCommit(tx)
		if(stats->highlightNets then
			boomflow_qx_set_highlights(stats->highlightNets)
		else
			boomflow_qx_clear_highlights(t)
		)
		return(sprintf(nil
			"{\"ok\":true,\"mode\":\"selected\",\"actionMode\":%s,\"compsProcessed\":%d,\"createdCount\":%d,\"removedCount\":%d,\"skippedCount\":%d,\"failedCount\":%d,\"xnetsAffected\":%d,\"items\":[%s]}"
			boomflow_qx_json_str(modeNorm)
			stats->compsProcessed
			stats->createdCount
			stats->removedCount
			stats->skippedCount
			stats->failedCount
			stats->xnetsAffected
			buildString(or(stats->itemsJson nil) ",")
		))
	else
		errset(axlDBTransactionRollback(tx) nil)
		return("{\"ok\":false,\"error\":\"Failed to update XNets in Allegro; all changes were rolled back.\"}")
	)
)
)

; -- Public Entry 4: Remove XNet by Component RefDes List --------------------

procedure( boomflow_QuickXnet_RemoveByComp(refdesCsv)
prog((design rawRefs refSet comps tx stats runRet)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	rawRefs = if(stringp(refdesCsv) then parseString(refdesCsv ",;| ") else nil)
	unless(rawRefs
		return("{\"ok\":false,\"error\":\"No component RefDes provided.\"}")
	)
	refSet = makeTable("bf_qx_rm_refs" nil)
	foreach(r rawRefs
		refSet[upperCase(boomflow_qx_trim(r))] = t
	)
	comps = nil
	foreach(c design->components
		when(c && stringp(c->name) && refSet[upperCase(c->name)]
			comps = cons(c comps)
		)
	)
	comps = reverse(comps)
	unless(comps
		return("{\"ok\":false,\"error\":\"Matching components were not found in the active board.\"}")
	)

	tx = axlDBTransactionStart()
	axlDBTransactionMark(tx)
	stats = nil
	runRet = errset(
		progn(
			stats = boomflow_qx_process_components(comps "remove" nil nil t)
			t
		)
		t
	)
	if(runRet && stats then
		axlDBTransactionCommit(tx)
		boomflow_qx_clear_highlights(t)
		return(sprintf(nil
			"{\"ok\":true,\"removedCount\":%d,\"skippedCount\":%d,\"xnetsAffected\":%d}"
			stats->removedCount
			stats->skippedCount
			stats->xnetsAffected
		))
	else
		errset(axlDBTransactionRollback(tx) nil)
		return("{\"ok\":false,\"error\":\"Failed to remove XNet model assignment in Allegro.\"}")
	)
)
)

; -- Public Entry 5: Focus & Highlight XNet in Allegro -----------------------

procedure( boomflow_QuickXnet_FocusXnet(xnetName)
prog((design targetXn members minX minY maxX maxY hasBb pad)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	unless(stringp(xnetName) && boomflow_qx_trim(xnetName) != ""
		return("{\"ok\":false,\"error\":\"XNet name is empty.\"}")
	)

	; Clicking the currently highlighted XNet toggles highlight off cleanly
	when(boomflow_qx_state->focusedXnet && boomflow_qx_state->focusedXnet == xnetName
		boomflow_qx_clear_highlights(t)
		return(sprintf(nil
			"{\"ok\":true,\"xnetName\":%s,\"netCount\":0,\"highlighted\":false}"
			boomflow_qx_json_str(xnetName)
		))
	)

	design = axlDBGetDesign()
	targetXn = nil
	foreach(xn design->xnet
		when(!targetXn && xn && stringp(xn->name) && xn->name == xnetName && listp(xn->groupMembers) && length(xn->groupMembers) > 1
			targetXn = xn
		)
	)
	unless(targetXn
		return("{\"ok\":false,\"error\":\"XNet not found in the current board.\"}")
	)

	members = targetXn->groupMembers
	boomflow_qx_set_highlights(members)
	boomflow_qx_state->focusedXnet = xnetName

	hasBb = nil
	foreach(net members
		when(net && listp(net->branches)
			foreach(br net->branches
				when(br && listp(br->children)
					foreach(ch br->children
						when(ch && boomflow_qx_bbox_p(ch->bBox)
							let((bb)
								bb = ch->bBox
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
					)
				)
			)
		)
	)
	when(hasBb
		pad = max(axlMKS2UU("100 mil") max((maxX - minX) (maxY - minY)) * 0.25)
		errset(axlWindowBoxSet(list(list(minX - pad minY - pad) list(maxX + pad maxY + pad))) nil)
	)

	return(sprintf(nil
		"{\"ok\":true,\"xnetName\":%s,\"netCount\":%d,\"highlighted\":true}"
		boomflow_qx_json_str(xnetName)
		length(members)
	))
)
)

; -- Public Entry 6: Clear Quick XNet Temporary Highlights -------------------

procedure( boomflow_QuickXnet_ClearHighlight()
prog((design)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	boomflow_qx_clear_highlights(t)
	return("{\"ok\":true,\"cleared\":true}")
)
)

; -- Public Entry 7: Rename / Switch Existing XNet Name ----------------------

procedure( boomflow_QuickXnet_RenameXnet(xnetName mode targetValue @optional (renameSourceNet ""))
prog((design oldName normMode cleanTarget cleanSource targetXn tx finalName renamedFrom renamedTo selectedNet finalXn memNames anchorNet)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	oldName = boomflow_qx_trim(xnetName)
	when(oldName == ""
		return("{\"ok\":false,\"error\":\"XNet name cannot be empty.\"}")
	)
	normMode = lowerCase(boomflow_qx_trim(or(mode "member")))
	cleanTarget = boomflow_qx_trim(or(targetValue ""))
	cleanSource = boomflow_qx_trim(or(renameSourceNet ""))

	targetXn = nil
	foreach(xn design->xnet
		when(!targetXn && xn && stringp(xn->name) && xn->name == oldName && listp(xn->groupMembers) && length(xn->groupMembers) > 1
			targetXn = xn
		)
	)
	unless(targetXn
		return("{\"ok\":false,\"error\":\"XNet not found in the current board.\"}")
	)

	renamedFrom = ""
	renamedTo = ""
	selectedNet = ""
	anchorNet = car(targetXn->groupMembers)

	tx = axlDBTransactionStart()
	axlDBTransactionMark(tx)

	cond(
		(normMode == "auto"
			finalName = boomflow_qx_clear_xnet_selection(targetXn)
			axlDBTransactionCommit(tx)
			errset(axlDBRefreshId(nil) nil)
			finalXn = if(anchorNet && anchorNet->xnet then anchorNet->xnet else targetXn)
			when(finalXn errset(axlDBRefreshId(finalXn) nil))
			when(finalXn && stringp(finalXn->name) finalName = finalXn->name)
		)
		(normMode == "member"
			let((mem selOk)
				mem = boomflow_qx_find_member_net_by_name(targetXn cleanTarget)
				unless(mem
					errset(axlDBTransactionRollback(tx) nil)
					return("{\"ok\":false,\"error\":\"Selected member net was not found in this XNet.\"}")
				)
				selOk = boomflow_qx_select_xnet_member_net(targetXn mem)
				unless(selOk
					errset(axlDBTransactionRollback(tx) nil)
					return("{\"ok\":false,\"error\":\"Current Allegro/OrCAD license does not support changing XNet member name via CDS_XNET_NAME.\"}")
				)
				axlDBTransactionCommit(tx)
				errset(axlDBRefreshId(nil) nil)
				anchorNet = mem
				finalXn = if(mem->xnet then mem->xnet else targetXn)
				when(finalXn errset(axlDBRefreshId(finalXn) nil))
				finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else mem->name)
				selectedNet = mem->name
			)
		)
		(normMode == "custom"
			unless(boomflow_qx_is_valid_net_name_p(cleanTarget)
				errset(axlDBTransactionRollback(tx) nil)
				return("{\"ok\":false,\"error\":\"Invalid custom XNet name. Use ASCII characters without spaces or quotes.\"}")
			)
			let((existingMem conflict victim renOk newNet selOk)
				existingMem = boomflow_qx_find_member_net_by_name(targetXn cleanTarget)
				if(existingMem then
					selOk = boomflow_qx_select_xnet_member_net(targetXn existingMem)
					unless(selOk
						errset(axlDBTransactionRollback(tx) nil)
						return("{\"ok\":false,\"error\":\"Current Allegro/OrCAD license does not support changing XNet member name via CDS_XNET_NAME.\"}")
					)
					axlDBTransactionCommit(tx)
					errset(axlDBRefreshId(nil) nil)
					anchorNet = existingMem
					finalXn = if(existingMem->xnet then existingMem->xnet else targetXn)
					when(finalXn errset(axlDBRefreshId(finalXn) nil))
					finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else existingMem->name)
					selectedNet = existingMem->name
					normMode = "member"
				else
					conflict = car(errset(axlDBFindByName('net cleanTarget) nil))
					when(conflict
						errset(axlDBTransactionRollback(tx) nil)
						return(sprintf(nil "{\"ok\":false,\"error\":\"Net name %s already exists on this board.\"}" boomflow_qx_json_escape(cleanTarget)))
					)
					victim = if(cleanSource != "" then boomflow_qx_find_member_net_by_name(targetXn cleanSource) else nil)
					unless(victim
						victim = boomflow_qx_pick_rename_victim(targetXn nil)
					)
					unless(victim && stringp(victim->name)
						errset(axlDBTransactionRollback(tx) nil)
						return("{\"ok\":false,\"error\":\"Could not resolve a member net to rename.\"}")
					)
					renamedFrom = victim->name
					renOk = car(errset(axlRenameNet(victim cleanTarget) nil))
					errset(axlDBRefreshId(nil) nil)
					unless(renOk
						errset(axlDBTransactionRollback(tx) nil)
						return("{\"ok\":false,\"error\":\"Allegro rejected renaming the target net.\"}")
					)
					renamedTo = cleanTarget
					newNet = car(errset(axlDBFindByName('net cleanTarget) nil))
					finalXn = if(newNet then newNet->xnet else nil)
					selOk = if(finalXn && newNet then boomflow_qx_select_xnet_member_net(finalXn newNet) else nil)
					when(newNet errset(axlDBRefreshId(newNet) nil))
					finalXn = if(newNet && newNet->xnet then newNet->xnet else finalXn)
					when(finalXn errset(axlDBRefreshId(finalXn) nil))
					finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else cleanTarget)
					selectedNet = if(selOk then cleanTarget else "")
					anchorNet = newNet
					axlDBTransactionCommit(tx)
				)
			)
		)
		(t
			errset(axlDBTransactionRollback(tx) nil)
			return("{\"ok\":false,\"error\":\"Unsupported XNet rename mode.\"}")
		)
	)

	; Keep focused highlight state synchronized if this XNet was highlighted
	when(boomflow_qx_state->focusedXnet && boomflow_qx_state->focusedXnet == oldName
		boomflow_qx_state->focusedXnet = finalName
		when(finalXn && listp(finalXn->groupMembers)
			boomflow_qx_state->lastHlDbids = finalXn->groupMembers
			boomflow_qx_state->lastHlNetNames = mapcar(lambda((m) if(m && stringp(m->name) then m->name else "")) finalXn->groupMembers)
		)
	)

	memNames = if(finalXn && listp(finalXn->groupMembers) then
		sort(mapcar(lambda((m) if(m && stringp(m->name) then m->name else "")) finalXn->groupMembers) 'alphalessp)
	else
		nil
	)

	return(sprintf(nil
		"{\"ok\":true,\"oldXnetName\":%s,\"newXnetName\":%s,\"modeApplied\":%s,\"selectedNet\":%s,\"renamedNetFrom\":%s,\"renamedNetTo\":%s,\"nets\":%s}"
		boomflow_qx_json_str(oldName)
		boomflow_qx_json_str(finalName)
		boomflow_qx_json_str(normMode)
		boomflow_qx_json_str(selectedNet)
		boomflow_qx_json_str(renamedFrom)
		boomflow_qx_json_str(renamedTo)
		boomflow_qx_json_str_array(memNames)
	))
)
)

; -- Public Entries 8-10: Staged Pick / Inspect / Commit Workflow ------------

procedure( boomflow_qx_split_tabs(line)
let((s len i ch buf out)
	s = if(stringp(line) then line else "")
	; Strip trailing CR/LF
	while(strlen(s) > 0 && member(substring(s strlen(s) 1) '("\r" "\n"))
		s = substring(s 1 (strlen(s) - 1))
	)
	len = strlen(s)
	buf = ""
	out = nil
	for(i 1 len
		ch = substring(s i 1)
		if(ch == "\t" then
			out = cons(buf out)
			buf = ""
		else
			buf = strcat(buf ch)
		)
	)
	out = cons(buf out)
	reverse(out)
)
)

procedure( boomflow_qx_stage_analyze_components(comps skipPowerNets onlyDiscrete overwriteExisting)
let((res stagedJson skippedJson highlightNets stagedCount skippedCount)
	res = ncons(nil)
	stagedJson = nil
	skippedJson = nil
	highlightNets = nil
	stagedCount = 0
	skippedCount = 0

	foreach(comp comps
		let((analysis status detail valStr)
			analysis = boomflow_qx_analyze_component(comp skipPowerNets onlyDiscrete overwriteExisting)
			status = car(analysis)
			detail = cadr(analysis)
			if(status != 'ok then
				skippedCount = skippedCount + 1
				skippedJson = cons(
					sprintf(nil "{\"refdes\":%s,\"reason\":%s}"
						boomflow_qx_json_str(comp->name)
						boomflow_qx_json_str(detail))
					skippedJson
				)
			else
				valStr = boomflow_qx_comp_value_str(comp)
				foreach(pr detail
					let((p1 p2 n1 n2 curXn)
						p1 = car(pr)
						p2 = cadr(pr)
						n1 = if(p1 then p1->net else nil)
						n2 = if(p2 then p2->net else nil)
						curXn = ""
						when(n1 && n1->xnet && listp(n1->xnet->groupMembers) && length(n1->xnet->groupMembers) > 1
							curXn = if(stringp(n1->xnet->name) then n1->xnet->name else "")
						)
						when(n1 && !member(n1 highlightNets)
							highlightNets = cons(n1 highlightNets)
						)
						when(n2 && !member(n2 highlightNets)
							highlightNets = cons(n2 highlightNets)
						)
						stagedCount = stagedCount + 1
						stagedJson = cons(
							sprintf(nil "{\"refdes\":%s,\"value\":%s,\"pin1\":%s,\"net1\":%s,\"pin2\":%s,\"net2\":%s,\"currentXnet\":%s}"
								boomflow_qx_json_str(comp->name)
								boomflow_qx_json_str(valStr)
								boomflow_qx_json_str(if(p1 && stringp(p1->number) then p1->number else ""))
								boomflow_qx_json_str(if(n1 && stringp(n1->name) then n1->name else ""))
								boomflow_qx_json_str(if(p2 && stringp(p2->number) then p2->number else ""))
								boomflow_qx_json_str(if(n2 && stringp(n2->name) then n2->name else ""))
								boomflow_qx_json_str(curXn))
							stagedJson
						)
					)
				)
			)
		)
	)

	res->compsProcessed = length(comps)
	res->stagedCount = stagedCount
	res->skippedCount = skippedCount
	res->stagedJson = reverse(stagedJson)
	res->skippedJson = reverse(skippedJson)
	res->highlightNets = highlightNets
	res
)
)

procedure( boomflow_qx_stage_pick_done()
	boomflow_qx_state->stageContinue = nil
	boomflow_qx_clear_highlights(t)
	boomflow_qx_emit_pick_state("done")
	axlCancelEnterFun()
)

procedure( boomflow_qx_stage_pick_oops()
	if(boomflow_qx_state->stageStepStack then
		let((stepId)
			stepId = car(boomflow_qx_state->stageStepStack)
			boomflow_qx_state->stageStepStack = cdr(boomflow_qx_state->stageStepStack)
			boomflow_qx_clear_highlights(t)
			when(getd('boomflow_bridge_emit_event)
				errset(boomflow_bridge_emit_event("quick_xnet.stage_oops" sprintf(nil "{\"stepId\":%d}" stepId)) t)
			)
			axlMsgPut("BoomFlow QuickXNet: Undid last selection step (%d remaining)." length(boomflow_qx_state->stageStepStack))
		)
	else
		axlMsgPut("BoomFlow QuickXNet: Nothing left to undo in this selection session.")
	)
)

procedure( boomflow_qx_stage_pick_cancel()
	boomflow_qx_state->stageContinue = nil
	boomflow_qx_state->stageStepStack = nil
	boomflow_qx_clear_highlights(t)
	when(getd('boomflow_bridge_emit_event)
		errset(boomflow_bridge_emit_event("quick_xnet.stage_cancel" sprintf(nil "{\"sessionId\":%d}" or(boomflow_qx_state->stageSessionId 0))) t)
	)
	boomflow_qx_emit_pick_state("cancelled")
	axlCancelEnterFun()
)

procedure( boomflow_QuickXnet_StagePickCmd()
prog((cfg savedFilter myPopup prevPopup sel comps stats stepId promptText)
	unless(axlDBGetDesign()
		axlMsgPut("BoomFlow QuickXNet: No design is open.")
		return(nil)
	)
	cfg = boomflow_qx_state->stageCfg
	unless(cfg
		axlMsgPut("BoomFlow QuickXNet: Stage pick configuration not initialized.")
		return(nil)
	)

	savedFilter = list(
		car(errset(axlGetFindFilter(nil) nil))
		car(errset(axlGetFindFilter(t) nil))
	)
	myPopup = axlUIPopupDefine(nil
		list(
			list("Done" 'boomflow_qx_stage_pick_done)
			list("Oops" 'boomflow_qx_stage_pick_oops)
			list("Cancel" 'boomflow_qx_stage_pick_cancel)
		)
	)
	prevPopup = axlUIPopupSet(myPopup)

	boomflow_qx_state->stageSessionId = or(boomflow_qx_state->stageSessionId 0) + 1
	boomflow_qx_state->stageStepSeq = or(boomflow_qx_state->stageStepSeq 0)
	boomflow_qx_state->stageStepStack = nil
	boomflow_qx_state->stageContinue = t
	boomflow_qx_state->stageTotalComps = 0
	boomflow_qx_state->stageTotalItems = 0
	boomflow_qx_state->stageTotalSkipped = 0

	axlClearSelSet()
	axlSetFindFilter(?enabled '("NOALL" "SYMBOLS") ?onButtons '("NOALL" "SYMBOLS"))
	promptText = "BoomFlow QuickXNet: Click or drag-box component(s) to add to XNet table. RMB -> Done/Oops/Cancel."

	while(boomflow_qx_state->stageContinue
		axlClearSelSet()
		if(axlSelect(?prompt promptText) then
			sel = axlGetSelSet()
			comps = boomflow_qx_extract_components(sel)
			if(!comps then
				axlMsgPut("BoomFlow QuickXNet: No components selected.")
			else
				stats = boomflow_qx_stage_analyze_components(
					comps
					cfg->skipPowerNets
					cfg->onlyDiscrete
					cfg->overwriteExisting
				)
				boomflow_qx_state->stageTotalComps = boomflow_qx_state->stageTotalComps + stats->compsProcessed
				boomflow_qx_state->stageTotalItems = boomflow_qx_state->stageTotalItems + stats->stagedCount
				boomflow_qx_state->stageTotalSkipped = boomflow_qx_state->stageTotalSkipped + stats->skippedCount

				if(stats->stagedCount > 0 then
					boomflow_qx_state->stageStepSeq = boomflow_qx_state->stageStepSeq + 1
					stepId = boomflow_qx_state->stageStepSeq
					boomflow_qx_state->stageStepStack = cons(stepId boomflow_qx_state->stageStepStack)
					boomflow_qx_set_highlights(stats->highlightNets)
					axlMsgPut("BoomFlow QuickXNet: Staged %d XNet pair(s) (skipped %d). RMB Done when ready."
						stats->stagedCount stats->skippedCount)
				else
					stepId = 0
					axlMsgPut("BoomFlow QuickXNet: Selected %d component(s), 0 eligible (skipped %d)."
						stats->compsProcessed stats->skippedCount)
				)

				when(getd('boomflow_bridge_emit_event)
					errset(
						boomflow_bridge_emit_event(
							"quick_xnet.staged"
							sprintf(nil
								"{\"sessionId\":%d,\"stepId\":%d,\"compsSelected\":%d,\"stagedCount\":%d,\"skippedCount\":%d,\"items\":[%s],\"skipped\":[%s]}"
								boomflow_qx_state->stageSessionId
								stepId
								stats->compsProcessed
								stats->stagedCount
								stats->skippedCount
								buildString(or(stats->stagedJson nil) ",")
								buildString(or(stats->skippedJson nil) ",")
							)
						)
						t
					)
				)
			)
		else
			boomflow_qx_state->stageContinue = nil
		)
	)

	axlClearSelSet()
	boomflow_qx_clear_highlights(t)
	when(prevPopup
		errset(axlUIPopupSet(prevPopup) nil)
	)
	when(savedFilter
		errset(axlSetFindFilter(
			?enabled cons("NOALL" or(car(savedFilter) nil))
			?onButtons cons("NOALL" or(cadr(savedFilter) nil))
		) nil)
	)
	errset(axlFinishEnterFun() nil)
	t
)
)

axlCmdRegister("bf_quick_xnet_stage_pick" 'boomflow_QuickXnet_StagePickCmd ?cmdType "interactive")

procedure( boomflow_QuickXnet_StartStagePick(skipPowerNets onlyDiscrete overwriteExisting)
prog((design cfg)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)

	cfg = ncons(nil)
	cfg->skipPowerNets = boomflow_qx_bool(skipPowerNets)
	cfg->onlyDiscrete = boomflow_qx_bool(onlyDiscrete)
	cfg->overwriteExisting = boomflow_qx_bool(overwriteExisting)
	boomflow_qx_state->stageCfg = cfg

	boomflow_qx_emit_pick_state("started")
	axlShell("bf_quick_xnet_stage_pick")

	return(sprintf(nil
		"{\"ok\":true,\"mode\":\"stage_pick\",\"compsProcessed\":%d,\"stagedCount\":%d,\"skippedCount\":%d}"
		or(boomflow_qx_state->stageTotalComps 0)
		or(boomflow_qx_state->stageTotalItems 0)
		or(boomflow_qx_state->stageTotalSkipped 0)
	))
)
)

procedure( boomflow_QuickXnet_InspectSelected(skipPowerNets onlyDiscrete overwriteExisting)
prog((design sel comps stats)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	sel = car(errset(axlGetSelSet() nil))
	comps = boomflow_qx_extract_components(sel)
	unless(comps
		return("{\"ok\":false,\"error\":\"No components are currently selected in Allegro.\"}")
	)

	stats = boomflow_qx_stage_analyze_components(
		comps
		boomflow_qx_bool(skipPowerNets)
		boomflow_qx_bool(onlyDiscrete)
		boomflow_qx_bool(overwriteExisting)
	)
	if(stats->highlightNets then
		boomflow_qx_set_highlights(stats->highlightNets)
	else
		boomflow_qx_clear_highlights(t)
	)

	return(sprintf(nil
		"{\"ok\":true,\"mode\":\"inspect_selected\",\"compsProcessed\":%d,\"stagedCount\":%d,\"skippedCount\":%d,\"items\":[%s],\"skipped\":[%s]}"
		stats->compsProcessed
		stats->stagedCount
		stats->skippedCount
		buildString(or(stats->stagedJson nil) ",")
		buildString(or(stats->skippedJson nil) ",")
	))
)
)

procedure( boomflow_qx_apply_staged_row_naming(p1 p2 rowMode targetVal)
prog((n1 n2 xn mem ok finalXn finalName cleanTarget existingMem conflict victim oldName renOk newNet newXn selOk)
	n1 = if(p1 then p1->net else nil)
	n2 = if(p2 then p2->net else nil)
	when(n1 errset(axlDBRefreshId(n1) nil))
	when(n2 errset(axlDBRefreshId(n2) nil))
	xn = if(n1 then n1->xnet else nil)
	when(!xn && n2 xn = n2->xnet)
	when(xn errset(axlDBRefreshId(xn) nil))
	unless(xn && listp(xn->groupMembers) && length(xn->groupMembers) > 1
		return(list(nil "" "" "" "xnet_not_formed"))
	)

	when(rowMode == "auto"
		return(list(t or(xn->name "") "" "" ""))
	)

	cleanTarget = boomflow_qx_trim(or(targetVal ""))
	when(rowMode == "member"
		mem = boomflow_qx_find_member_net_by_name(xn cleanTarget)
		unless(mem
			return(list(nil or(xn->name "") "" "" "member_not_found"))
		)
		ok = boomflow_qx_select_xnet_member_net(xn mem)
		when(mem errset(axlDBRefreshId(mem) nil))
		finalXn = if(mem->xnet then mem->xnet else xn)
		when(finalXn errset(axlDBRefreshId(finalXn) nil))
		finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else or(xn->name ""))
		return(list(ok finalName "" "" if(ok then "" else "select_not_honored")))
	)

	when(rowMode == "custom"
		unless(boomflow_qx_is_valid_net_name_p(cleanTarget)
			return(list(nil or(xn->name "") "" "" "invalid_name"))
		)
		existingMem = boomflow_qx_find_member_net_by_name(xn cleanTarget)
		if(existingMem then
			ok = boomflow_qx_select_xnet_member_net(xn existingMem)
			finalXn = if(existingMem->xnet then existingMem->xnet else xn)
			when(finalXn errset(axlDBRefreshId(finalXn) nil))
			finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else or(xn->name ""))
			return(list(ok finalName "" "" if(ok then "" else "select_not_honored")))
		else
			conflict = car(errset(axlDBFindByName('net cleanTarget) nil))
			when(conflict
				return(list(nil or(xn->name "") "" "" "name_conflict"))
			)
			victim = boomflow_qx_pick_rename_victim(xn n1)
			oldName = if(victim && stringp(victim->name) then victim->name else "")
			unless(victim && oldName != ""
				return(list(nil or(xn->name "") "" "" "rename_failed"))
			)
			renOk = car(errset(axlRenameNet(victim cleanTarget) nil))
			errset(axlDBRefreshId(nil) nil)
			unless(renOk
				return(list(nil or(xn->name "") "" "" "rename_failed"))
			)
			newNet = car(errset(axlDBFindByName('net cleanTarget) nil))
			newXn = if(newNet then newNet->xnet else nil)
			selOk = if(newXn && newNet then boomflow_qx_select_xnet_member_net(newXn newNet) else nil)
			when(newNet errset(axlDBRefreshId(newNet) nil))
			finalXn = if(newNet && newNet->xnet then newNet->xnet else newXn)
			when(finalXn errset(axlDBRefreshId(finalXn) nil))
			finalName = if(finalXn && stringp(finalXn->name) then finalXn->name else cleanTarget)
			return(list(t finalName oldName cleanTarget if(selOk || finalName == cleanTarget then "" else "select_not_honored")))
		)
	)

	return(list(t or(xn->name "") "" "" ""))
)
)

procedure( boomflow_QuickXnet_CommitStaged(planFilePath overwriteExisting)
prog((design inPort line compByRef groupOrder groupsMap tx runRet
      touchedComps touchedMeta itemsJson highlightNets createdCount skippedCount failedCount xnetTotal sink)
	design = axlDBGetDesign()
	unless(design
		return("{\"ok\":false,\"error\":\"No design is open in Allegro.\"}")
	)
	unless(stringp(planFilePath) && isFile(planFilePath)
		return("{\"ok\":false,\"error\":\"Staged XNet plan file not found.\"}")
	)

	compByRef = makeTable("bf_qx_cbyref" nil)
	foreach(c design->components
		when(c && stringp(c->name)
			compByRef[upperCase(c->name)] = c
		)
	)

	groupsMap = makeTable("bf_qx_grp" nil)
	groupOrder = nil
	inPort = infile(planFilePath)
	unless(inPort
		return("{\"ok\":false,\"error\":\"Failed to open staged XNet plan file.\"}")
	)
	while(gets(line inPort)
		let((cols ref pin1 pin2 mode val key)
			cols = boomflow_qx_split_tabs(line)
			when(length(cols) >= 4
				ref = boomflow_qx_trim(nth(0 cols))
				pin1 = boomflow_qx_trim(nth(1 cols))
				pin2 = boomflow_qx_trim(nth(2 cols))
				mode = lowerCase(boomflow_qx_trim(nth(3 cols)))
				val = if(length(cols) >= 5 then boomflow_qx_trim(nth(4 cols)) else "")
				when(ref != "" && pin1 != "" && pin2 != ""
					key = upperCase(ref)
					unless(groupsMap[key]
						groupOrder = cons(list(key ref) groupOrder)
					)
					groupsMap[key] = cons(list(pin1 pin2 mode val) groupsMap[key])
				)
			)
		)
	)
	close(inPort)
	groupOrder = reverse(groupOrder)
	unless(groupOrder
		return("{\"ok\":false,\"error\":\"Staged XNet list is empty.\"}")
	)

	tx = axlDBTransactionStart()
	axlDBTransactionMark(tx)

	itemsJson = nil
	touchedComps = nil
	touchedMeta = nil
	highlightNets = nil
	createdCount = 0
	skippedCount = 0
	failedCount = 0
	xnetTotal = 0

	runRet = errset(
		progn(
			foreach(entry groupOrder
				let((key ref rows comp pinTbl validPairs flatPins spec cType valNum modelName modelOk)
					key = car(entry)
					ref = cadr(entry)
					rows = reverse(groupsMap[key])
					comp = compByRef[key]
					if(!comp || !comp->symbol || !listp(comp->symbol->pins) then
						failedCount = failedCount + 1
						itemsJson = cons(
							sprintf(nil "{\"refdes\":%s,\"status\":\"failed\",\"reason\":\"comp_not_found\",\"model\":\"\",\"xnets\":[],\"pairs\":[]}"
								boomflow_qx_json_str(ref))
							itemsJson
						)
					else
						pinTbl = makeTable("bf_qx_ptbl" nil)
						foreach(p comp->symbol->pins
							when(p && stringp(p->number)
								pinTbl[upperCase(p->number)] = p
							)
						)
						validPairs = nil
						foreach(rw rows
							let((p1 p2)
								p1 = pinTbl[upperCase(nth(0 rw))]
								p2 = pinTbl[upperCase(nth(1 rw))]
								when(p1 && p2 && p1 != p2 && p1->net && p2->net && p1->net != p2->net
									validPairs = cons(list(p1 p2 nth(2 rw) nth(3 rw)) validPairs)
								)
							)
						)
						validPairs = reverse(validPairs)
						if(!validPairs then
							skippedCount = skippedCount + 1
							itemsJson = cons(
								sprintf(nil "{\"refdes\":%s,\"status\":\"skipped\",\"reason\":\"insufficient_nets\",\"model\":\"\",\"xnets\":[],\"pairs\":[]}"
									boomflow_qx_json_str(comp->name))
								itemsJson
							)
						else
							flatPins = nil
							foreach(vp validPairs
								flatPins = cons(nth(0 vp)->number flatPins)
								flatPins = cons(nth(1 vp)->number flatPins)
							)
							flatPins = reverse(flatPins)
							spec = boomflow_qx_resolve_circuit_spec(comp)
							cType = car(spec)
							valNum = cadr(spec)
							modelName = boomflow_qx_build_model_name(cType valNum flatPins)
							modelOk = boomflow_qx_ensure_model(modelName cType valNum flatPins)
							if(!modelOk then
								failedCount = failedCount + 1
								itemsJson = cons(
									sprintf(nil "{\"refdes\":%s,\"status\":\"failed\",\"reason\":\"model_create_failed\",\"model\":%s,\"xnets\":[],\"pairs\":[]}"
										boomflow_qx_json_str(comp->name)
										boomflow_qx_json_str(modelName))
									itemsJson
								)
							else
								when(comp->prop && comp->prop->NO_XNET_CONNECTION
									errset(axlDBDeleteProp(comp "NO_XNET_CONNECTION") nil)
								)
								errset(axlDBAddProp(comp list("SIGNAL_MODEL" modelName)) nil)
								touchedComps = cons(comp touchedComps)
								touchedMeta = cons(list(comp modelName validPairs) touchedMeta)
							)
						)
					)
				)
			)

			when(touchedComps
				touchedComps = reverse(touchedComps)
				touchedMeta = reverse(touchedMeta)
				sink = car(errset(outstring() nil))
				when(sink
					errset(sigUpdateCompsBasedOnAssignedModel(touchedComps sink) nil)
					errset(close(sink) nil)
				)
				errset(axlDBRefreshId(nil) nil)

				; Apply per-row naming
				let((renameInfoByPin)
					renameInfoByPin = makeTable("bf_qx_st_ren" nil)
					foreach(meta touchedMeta
						foreach(vp nth(2 meta)
							let((p1 p2 rowMode targetVal namRes)
								p1 = nth(0 vp)
								p2 = nth(1 vp)
								rowMode = nth(2 vp)
								targetVal = nth(3 vp)
								when(rowMode != "auto"
									namRes = boomflow_qx_apply_staged_row_naming(p1 p2 rowMode targetVal)
									when(p1
										renameInfoByPin[p1] = namRes
									)
								)
							)
						)
					)
					errset(axlDBRefreshId(nil) nil)

					; Collect final names & highlights
					foreach(meta touchedMeta
						let((comp modelName validPairs xnetSeen xnetNames pairsJson formed)
							comp = nth(0 meta)
							modelName = nth(1 meta)
							validPairs = nth(2 meta)
							xnetSeen = makeTable("bf_qx_st_xs" nil)
							xnetNames = nil
							pairsJson = nil
							formed = nil

							foreach(vp validPairs
								let((p1 p2 n1 n2 xn xnName namInfo renFrom renTo namNote)
									p1 = nth(0 vp)
									p2 = nth(1 vp)
									n1 = if(p1 then p1->net else nil)
									n2 = if(p2 then p2->net else nil)
									when(n1 errset(axlDBRefreshId(n1) nil))
									when(n2 errset(axlDBRefreshId(n2) nil))
									xn = if(n1 then n1->xnet else nil)
									when(!xn && n2 xn = n2->xnet)
									when(xn errset(axlDBRefreshId(xn) nil))
									xnName = ""
									when(xn && listp(xn->groupMembers) && length(xn->groupMembers) > 1
										xnName = if(stringp(xn->name) then xn->name else "")
										formed = t
										unless(xnetSeen[xnName]
											xnetSeen[xnName] = t
											xnetNames = cons(xnName xnetNames)
										)
										foreach(m xn->groupMembers
											when(m && !member(m highlightNets)
												highlightNets = cons(m highlightNets)
											)
										)
									)
									namInfo = if(p1 then renameInfoByPin[p1] else nil)
									renFrom = if(listp(namInfo) && stringp(nth(2 namInfo)) then nth(2 namInfo) else "")
									renTo = if(listp(namInfo) && stringp(nth(3 namInfo)) then nth(3 namInfo) else "")
									namNote = if(listp(namInfo) && stringp(nth(4 namInfo)) then nth(4 namInfo) else "")
									pairsJson = cons(
										sprintf(nil "{\"pin1\":%s,\"net1\":%s,\"pin2\":%s,\"net2\":%s,\"xnet\":%s,\"renamedFrom\":%s,\"renamedTo\":%s,\"namingNote\":%s}"
											boomflow_qx_json_str(p1->number)
											boomflow_qx_json_str(if(n1 && stringp(n1->name) then n1->name else ""))
											boomflow_qx_json_str(p2->number)
											boomflow_qx_json_str(if(n2 && stringp(n2->name) then n2->name else ""))
											boomflow_qx_json_str(xnName)
											boomflow_qx_json_str(renFrom)
											boomflow_qx_json_str(renTo)
											boomflow_qx_json_str(namNote))
										pairsJson
									)
								)
							)
							xnetNames = reverse(xnetNames)
							pairsJson = reverse(pairsJson)

							if(formed then
								createdCount = createdCount + 1
								xnetTotal = xnetTotal + length(xnetNames)
								itemsJson = cons(
									sprintf(nil "{\"refdes\":%s,\"status\":\"created\",\"reason\":\"\",\"model\":%s,\"xnets\":%s,\"pairs\":[%s]}"
										boomflow_qx_json_str(comp->name)
										boomflow_qx_json_str(modelName)
										boomflow_qx_json_str_array(xnetNames)
										buildString(pairsJson ","))
									itemsJson
								)
							else
								failedCount = failedCount + 1
								itemsJson = cons(
									sprintf(nil "{\"refdes\":%s,\"status\":\"failed\",\"reason\":\"xnet_not_formed\",\"model\":%s,\"xnets\":[],\"pairs\":[%s]}"
										boomflow_qx_json_str(comp->name)
										boomflow_qx_json_str(modelName)
										buildString(pairsJson ","))
									itemsJson
								)
							)
						)
					)
				)
			)
			t
		)
		t
	)

	if(runRet then
		axlDBTransactionCommit(tx)
		if(highlightNets then
			boomflow_qx_set_highlights(highlightNets)
		else
			boomflow_qx_clear_highlights(t)
		)
		return(sprintf(nil
			"{\"ok\":true,\"mode\":\"commit_staged\",\"actionMode\":\"create\",\"compsProcessed\":%d,\"createdCount\":%d,\"removedCount\":0,\"skippedCount\":%d,\"failedCount\":%d,\"xnetsAffected\":%d,\"items\":[%s]}"
			length(groupOrder)
			createdCount
			skippedCount
			failedCount
			xnetTotal
			buildString(reverse(itemsJson) ",")
		))
	else
		errset(axlDBTransactionRollback(tx) nil)
		return("{\"ok\":false,\"error\":\"Failed to commit staged XNets in Allegro; all changes were rolled back.\"}")
	)
)
)
