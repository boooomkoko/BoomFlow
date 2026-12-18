; ============================================================================
; BoomFlow PCB Design QA Engine (40 Rules: 28 FP_QA + 2 Fab + 10 Phase 2 Rules)
; File: Cadence/allegro/tools/design_qa.il
; Compatibility: Cadence Allegro PCB Editor SPB 16.6 - 25.1
;
; Architecture:
;   - 40 check rules across 7 categories:
;       1. general    (2):  DesignUnit, CheckDRC
;       2. package    (6):  NoRefdes, SymbolOrient, CompOrigin, NoPlaceBound,
;                           PadNoSolder, PadNoPaste
;       3. design     (9):  ClineAcute, DanglingCline, DanglingVia, DupShape,
;                           ViaOverlap, ShortCline, AntiEtch_Via, InvalidSymbol,
;                           AntipadClearance
;       4. electrical (4):  SingleNet, SinglePinComp, TwoPinSameNet,
;                           SameValDiffPkg
;       5. process   (13):  ViaKind, EtchOnSolder, CheckSilkWidth, TextDirection,
;                           RefdesNoSameLayer, LineToPinAcute, TextToSolderMask,
;                           TextMirror, CopperRate, NcRoutePathCheck,
;                           AspectRatio, CopperTraceCap, AnnularRing
;       6. si         (2):  CrossPlane, TestpointStub
;       7. dfa        (4):  RefdesProximity, BoardEdgeClear, BgaReworkClear,
;                           WaveSolderClear
;   - Single namespaced state DPL (`boomflow_qa_state`), zero global leaks
;   - Preserves Allegro visibility & selection set across all rule checks
;   - Uses exact per-issue vlayer_list on focus with saved view restore
; ============================================================================

unless(boundp('boomflow_qa_state)
	defvar(boomflow_qa_state ncons(nil))
)

; -- JSON & String Helpers ----------------------------------------------------

procedure( boomflow_qa_json_escape(str)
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

procedure( boomflow_qa_json_str(str)
	sprintf(nil "\"%s\"" boomflow_qa_json_escape(if(stringp(str) then str else "")))
)

procedure( boomflow_qa_json_bool(val)
	if(val then "true" else "false")
)

procedure( boomflow_qa_json_int(val)
	sprintf(nil "%d" if(numberp(val) then fix(val) else 0))
)

procedure( boomflow_qa_json_num(val)
	if(numberp(val) then
		sprintf(nil "%.4f" float(val))
	else
		"0.0"
	)
)

procedure( boomflow_qa_json_str_list(items)
let((parts)
	parts = '()
	foreach(it or(items nil)
		when(stringp(it)
			parts = cons(boomflow_qa_json_str(it) parts)
		)
	)
	strcat("[" buildString(reverse(parts) ",") "]")
)
)

procedure( boomflow_qa_json_err(msg)
	strcat("{\"ok\":false,\"error\":" boomflow_qa_json_str(msg) "}")
)

procedure( boomflow_qa_trim(str)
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

procedure( boomflow_qa_to_float(val fallback)
let((parsed)
	cond(
		(numberp(val) float(val))
		(stringp(val)
			parsed = errset(atof(val) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		)
		(t float(fallback))
	)
)
)

procedure( boomflow_qa_to_int(val fallback)
let((parsed)
	cond(
		(numberp(val) fix(val))
		(stringp(val)
			parsed = errset(atoi(val) nil)
			if(parsed && numberp(car(parsed)) then fix(car(parsed)) else fix(fallback))
		)
		(t fix(fallback))
	)
)
)

procedure( boomflow_qa_to_bool(val fallback)
let((s)
	cond(
		(val == t t)
		(val == nil fallback)
		(numberp(val) val != 0)
		(stringp(val)
			s = lowerCase(boomflow_qa_trim(val))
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

; Parse "k1=v1;k2=v2" into a SKILL hash table
procedure( boomflow_qa_parse_cfg(cfgStr)
let((tbl tokens eqIdx k v)
	tbl = makeTable("qaCfg" nil)
	when(stringp(cfgStr) && strlen(cfgStr) > 0
		tokens = parseString(cfgStr ";")
		foreach(tok tokens
			eqIdx = nindex(tok "=")
			when(eqIdx && eqIdx > 1
				k = boomflow_qa_trim(substring(tok 1 (eqIdx - 1)))
				v = boomflow_qa_trim(substring(tok (eqIdx + 1) (strlen(tok) - eqIdx)))
				when(strlen(k) > 0
					tbl[k] = v
				)
			)
		)
	)
	tbl
)
)

procedure( boomflow_qa_cfg_str(cfg key fallback)
let((v)
	v = when(cfg cfg[key])
	if(stringp(v) && strlen(v) > 0 then v else fallback)
)
)

procedure( boomflow_qa_cfg_float(cfg key fallback)
let((v)
	v = when(cfg cfg[key])
	if(v then boomflow_qa_to_float(v fallback) else float(fallback))
)
)

procedure( boomflow_qa_cfg_int(cfg key fallback)
let((v)
	v = when(cfg cfg[key])
	if(v then boomflow_qa_to_int(v fallback) else fix(fallback))
)
)

procedure( boomflow_qa_cfg_bool(cfg key fallback)
let((v)
	v = when(cfg cfg[key])
	if(v then boomflow_qa_to_bool(v fallback) else fallback)
)
)

; Parse leading numeric prefix from strings like "1.6MM" or "0.33OZ" safely on SPB 16.6-25.1
procedure( boomflow_qa_parse_leading_float(str fallback)
let((s len i ch out parsed)
	if(!stringp(str) then
		float(fallback)
	else
		s = boomflow_qa_trim(str)
		len = strlen(s)
		i = 1
		out = '()
		while(i <= len
			ch = substring(s i 1)
			if(member(ch '("0" "1" "2" "3" "4" "5" "6" "7" "8" "9" "." "+" "-")) then
				out = cons(ch out)
				i++
			else
				i = len + 1
			)
		)
		if(out then
			parsed = errset(atof(buildString(reverse(out) "")) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		else
			float(fallback)
		)
	)
)
)

; Safe portable token matcher for pipe/comma/space separated patterns (zero POSIX regex crash risk)
procedure( boomflow_qa_token_match_p(nameStr patternStr prefixOnly)
prog((uName tokens tok isPref)
	unless(stringp(nameStr) && strlen(nameStr) > 0 && stringp(patternStr) && strlen(patternStr) > 0
		return(nil)
	)
	uName = upperCase(boomflow_qa_trim(nameStr))
	tokens = parseString(upperCase(patternStr) "|,; \t")
	foreach(tok tokens
		when(stringp(tok) && strlen(tok) > 0
			isPref = prefixOnly
			when(equal(substring(tok 1 1) "^")
				isPref = t
				tok = if(strlen(tok) > 1 then substring(tok 2 (strlen(tok) - 1)) else "")
			)
			when(strlen(tok) > 0
				if(isPref then
					when(equal(nindex(uName tok) 1)
						return(t)
					)
				else
					when(nindex(uName tok) != nil
						return(t)
					)
				)
			)
		)
	)
	return(nil)
)
)

; Check if a component or symbol matches non-electrical / mechanical / mark / testpoint exemption
procedure( boomflow_qa_is_ignored_comp(comp sym ignorePat)
prog((symType refName pkgName)
	when(sym
		symType = upperCase(sprintf(nil "%s" or(car(errset(sym->type nil)) "")))
		when(member(symType '("MECHANICAL" "FORMAT"))
			return(t)
		)
		pkgName = or(car(errset(sym->name nil)) "")
		when(stringp(pkgName) && strlen(pkgName) > 0 && boomflow_qa_token_match_p(pkgName ignorePat t)
			return(t)
		)
	)
	refName = or(when(comp car(errset(comp->name nil))) when(sym car(errset(sym->refdes nil))) "")
	when(stringp(refName) && strlen(refName) > 0 && boomflow_qa_token_match_p(refName ignorePat t)
		return(t)
	)
	return(nil)
)
)

; Outer copper weight (OZ) x process profile -> empirical minimum outer etch width (mils)
; Calibrated for modern Tier-1 / domestic mass production (e.g. JLCPCB 3.5-4 mil @ 1OZ)
procedure( boomflow_qa_copper_min_width_mil(ozVal profileId)
let((oz prof)
	oz = float(ozVal)
	prof = lowerCase(boomflow_qa_trim(or(profileId "production")))
	cond(
		(oz <= 0.55
			cond(
				(equal(prof "prototype") 3.5)
				(equal(prof "hdi")       3.0)
				(t                       3.5)
			)
		)
		(oz <= 1.15
			cond(
				(equal(prof "prototype") 3.5)
				(equal(prof "hdi")       3.0)
				(t                       3.5)
			)
		)
		(oz <= 2.15
			cond(
				(equal(prof "prototype") 5.0)
				(equal(prof "hdi")       5.0)
				(t                       6.0)
			)
		)
		(oz <= 3.15
			cond(
				(equal(prof "prototype") 8.0)
				(equal(prof "hdi")       8.0)
				(t                       10.0)
			)
		)
		(t
			cond(
				(equal(prof "prototype") 10.0)
				(equal(prof "hdi")       10.0)
				(t                       12.0)
			)
		)
	)
)
)

; -- Unit & Geometry Helpers --------------------------------------------------

procedure( boomflow_qa_unit_name()
let((u)
	u = car(errset(axlDBGetDesignUnits() nil))
	if(listp(u) && stringp(car(u)) then car(u) else "mils")
)
)

procedure( boomflow_qa_mil_to_uu(milVal)
let((res)
	res = car(errset(axlMKSConvert(float(milVal) "mils") nil))
	unless(numberp(res)
		res = car(errset(axlMKS2UU(sprintf(nil "%.6f mils" float(milVal))) nil))
	)
	if(numberp(res) then float(res) else float(milVal))
)
)

procedure( boomflow_qa_mm_to_uu(mmVal)
let((res)
	res = car(errset(axlMKSConvert(float(mmVal) "mm") nil))
	unless(numberp(res)
		res = car(errset(axlMKS2UU(sprintf(nil "%.6f mm" float(mmVal))) nil))
	)
	if(numberp(res) then float(res) else float(mmVal))
)
)

procedure( boomflow_qa_uu_to_mm(uuVal)
let((oneMm)
	oneMm = boomflow_qa_mm_to_uu(1.0)
	if(oneMm > 0.000001 then float(uuVal) / oneMm else float(uuVal))
)
)

procedure( boomflow_qa_uu_to_mil(uuVal)
let((oneMil)
	oneMil = boomflow_qa_mil_to_uu(1.0)
	if(oneMil > 0.000001 then float(uuVal) / oneMil else float(uuVal))
)
)

; Compute total board thickness in mm from Allegro Cross-Section (0.0 if unavailable)
procedure( boomflow_qa_xsection_thickness_mm()
prog((xsList totalMm xs lyrType mat rawThk sLower uuVal mmVal numVal)
	totalMm = 0.0
	xsList = car(errset(axlGetXSection() nil))
	when(listp(xsList)
		foreach(xs xsList
			when(listp(xs) && length(xs) >= 4
				lyrType = upperCase(sprintf(nil "%s" or(nth(1 xs) "")))
				mat = upperCase(sprintf(nil "%s" or(nth(2 xs) "")))
				when(lyrType != "SURFACE" && mat != "AIR"
					rawThk = nth(3 xs)
					mmVal = 0.0
					cond(
						(numberp(rawThk) && greaterp(rawThk 0.0)
							mmVal = boomflow_qa_uu_to_mm(rawThk)
						)
						(stringp(rawThk) && strlen(boomflow_qa_trim(rawThk)) > 0
							sLower = lowerCase(boomflow_qa_trim(rawThk))
							if(nindex(sLower "mm") || nindex(sLower "mil") || nindex(sLower "in") || nindex(sLower "um") || nindex(sLower "cm") then
								uuVal = car(errset(axlMKS2UU(rawThk) nil))
								when(numberp(uuVal) && greaterp(uuVal 0.0)
									mmVal = boomflow_qa_uu_to_mm(uuVal)
								)
							else
								; axlGetXSection() defaults to mils when no explicit unit suffix is present
								numVal = boomflow_qa_parse_leading_float(rawThk 0.0)
								when(greaterp(numVal 0.0)
									mmVal = numVal * 0.0254
								)
							)
						)
					)
					when(greaterp(mmVal 0.0) && lessp(mmVal 20.0)
						totalMm = totalMm + mmVal
					)
				)
			)
		)
	)
	if(greaterp(totalMm 0.09) && lessp(totalMm 25.0) then
		return(totalMm)
	else
		return(0.0)
	)
)
)

; Compute board outline area in UU^2: ROUTE KEEPIN/ALL -> DESIGN_OUTLINE -> OUTLINE
procedure( boomflow_qa_board_area_uu(dsn)
prog((lShp area p polys poly a bestArea lLines)
	; 1. Preferred: ROUTE KEEPIN/ALL shape(s)
	lShp = car(errset(axlDBGetShapes("ROUTE KEEPIN/ALL") nil))
	when(lShp
		area = 0.0
		foreach(p lShp
			polys = car(errset(axlPolyFromDB(p) nil))
			foreach(poly or(polys nil)
				a = car(errset(poly->area nil))
				when(numberp(a) && greaterp(a 0.0)
					area = area + float(a)
				)
			)
		)
		when(greaterp(area 0.0)
			return(list(area "ROUTE KEEPIN/ALL"))
		)
	)
	; 2. Fallback: BOARD GEOMETRY/DESIGN_OUTLINE shape(s) (SPB 17.2+)
	lShp = car(errset(axlDBGetShapes("BOARD GEOMETRY/DESIGN_OUTLINE") nil))
	when(lShp
		area = 0.0
		foreach(p lShp
			polys = car(errset(axlPolyFromDB(p) nil))
			foreach(poly or(polys nil)
				a = car(errset(poly->area nil))
				when(numberp(a) && greaterp(a 0.0)
					area = area + float(a)
				)
			)
		)
		when(greaterp(area 0.0)
			return(list(area "BOARD GEOMETRY/DESIGN_OUTLINE"))
		)
	)
	; 3. Fallback: BOARD GEOMETRY/OUTLINE shape(s)
	lShp = car(errset(axlDBGetShapes("BOARD GEOMETRY/OUTLINE") nil))
	when(lShp
		area = 0.0
		foreach(p lShp
			polys = car(errset(axlPolyFromDB(p) nil))
			foreach(poly or(polys nil)
				a = car(errset(poly->area nil))
				when(numberp(a) && greaterp(a 0.0)
					area = area + float(a)
				)
			)
		)
		when(greaterp(area 0.0)
			return(list(area "BOARD GEOMETRY/OUTLINE"))
		)
	)
	; 4. Fallback: closed OUTLINE / DESIGN_OUTLINE lines
	bestArea = 0.0
	lLines = or(boomflow_qa_fp_lib_get_object_list('("LINES") '("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE")) nil)
	foreach(p lLines
		polys = car(errset(axlPolyFromDB(p) nil))
		foreach(poly or(polys nil)
			a = car(errset(poly->area nil))
			when(numberp(a) && greaterp(a bestArea)
				bestArea = float(a)
			)
		)
	)
	when(greaterp(bestArea 0.0)
		return(list(bestArea "BOARD GEOMETRY/OUTLINE"))
	)
	return(nil)
)
)

; Resolve via start/end etch layer index range (1..maxIdx) for blind/buried overlap checks
procedure( boomflow_qa_via_layer_span_idx(via etchIndexTbl maxIdx)
let((se s1 s2 sub1 sub2 i1 i2)
	se = when(via car(errset(via->startEnd nil)))
	i1 = 1
	i2 = max(1 fix(maxIdx))
	when(listp(se) && length(se) >= 2 && stringp(car(se)) && stringp(cadr(se))
		s1 = parseString(car(se) "/")
		s2 = parseString(cadr(se) "/")
		sub1 = upperCase(or(nth(1 s1) car(s1) ""))
		sub2 = upperCase(or(nth(1 s2) car(s2) ""))
		when(etchIndexTbl[sub1] && etchIndexTbl[sub2]
			i1 = etchIndexTbl[sub1]
			i2 = etchIndexTbl[sub2]
		)
	)
	if(i1 <= i2 then list(i1 i2) else list(i2 i1))
)
)

procedure( boomflow_qa_point_p(pt)
	listp(pt) && numberp(car(pt)) && numberp(cadr(pt))
)

procedure( boomflow_qa_bbox_p(bb)
	listp(bb) && boomflow_qa_point_p(car(bb)) && boomflow_qa_point_p(cadr(bb))
)

procedure( boomflow_qa_bbox_center(bb)
	if(boomflow_qa_bbox_p(bb) then
		list(
			(float(caar(bb)) + float(caadr(bb))) / 2.0
			(float(cadar(bb)) + float(cadadr(bb))) / 2.0
		)
	else
		list(0.0 0.0)
	)
)

procedure( boomflow_qa_dist(p1 p2)
let((dx dy)
	if(boomflow_qa_point_p(p1) && boomflow_qa_point_p(p2) then
		dx = float(car(p2)) - float(car(p1))
		dy = float(cadr(p2)) - float(cadr(p1))
		sqrt(dx * dx + dy * dy)
	else
		0.0
	)
)
)

procedure( boomflow_qa_layer_exists(layerStr)
let((p)
	p = car(errset(axlGetParam(strcat("paramLayerGroup:" car(parseString(layerStr "/")))) nil))
	if(p && car(errset(axlIsLayer(layerStr) nil)) then t else nil)
)
)

procedure( boomflow_qa_ordered_etch_subclasses()
let((grp members)
	grp = car(errset(axlGetParam("paramLayerGroup:ETCH") nil))
	members = or(when(grp grp->groupMembers) nil)
	if(members then members else '("TOP" "BOTTOM"))
)
)

procedure( boomflow_qa_is_etch_negative(subName)
let((p)
	p = car(errset(axlGetParam(strcat("paramLayerGroup:ETCH/paramLayer:" subName)) nil))
	if(p && car(errset(p->negative nil)) then t else nil)
)
)

procedure( boomflow_qa_safe_acos_deg(cosVal)
let((c)
	c = float(cosVal)
	when(c > 1.0 c = 1.0)
	when(c < -1.0 c = -1.0)
	(180.0 * acos(c)) / 3.1415926
)
)

; ============================================================================
; Faithfully Ported FP_Lib.cxt Helper Engine (5 Direct Dependencies of FP_QA)
; ============================================================================

; Port of FP_Lib_BBoxUnion
procedure( boomflow_qa_fp_lib_bbox_union(bBoxList)
prog((llxList llyList urxList uryList minllx minlly maxurx maxury)
	if(bBoxList then
		if(equal(length(bBoxList) 1) then
			return(car(bBoxList))
		else
			llxList = mapcan(lambda((bBox) when(boomflow_qa_bbox_p(bBox) list(xCoord(lowerLeft(bBox))))) bBoxList)
			llyList = mapcan(lambda((bBox) when(boomflow_qa_bbox_p(bBox) list(yCoord(lowerLeft(bBox))))) bBoxList)
			urxList = mapcan(lambda((bBox) when(boomflow_qa_bbox_p(bBox) list(xCoord(upperRight(bBox))))) bBoxList)
			uryList = mapcan(lambda((bBox) when(boomflow_qa_bbox_p(bBox) list(yCoord(upperRight(bBox))))) bBoxList)
			when(llxList && llyList && urxList && uryList
				minllx = apply('min llxList)
				minlly = apply('min llyList)
				maxurx = apply('max urxList)
				maxury = apply('max uryList)
				return(list(list(minllx minlly) list(maxurx maxury)))
			)
			return(nil)
		)
	else
		return(nil)
	)
)
)

; Port of FP_Lib_GetFileContent
procedure( boomflow_qa_fp_lib_get_file_content(sFile)
prog((pIn sLine lReturn parsed)
	lReturn = nil
	when(sFile && isReadable(sFile)
		pIn = infile(sFile)
		when(portp(pIn)
			while(gets(sLine pIn)
				when(!blankstrp(sLine) && sLine != "\n"
					parsed = parseString(sLine "\r\n")
					when(car(parsed)
						lReturn = cons(car(parsed) lReturn)
					)
				)
			)
			close(pIn)
		)
	)
	return(reverse(lReturn))
)
)

; Port of FP_Lib_GetObjectList
procedure( boomflow_qa_fp_lib_get_object_list(@optional (lFilter nil) (lLayer nil))
prog((vis_list lSel lFilter1)
	lSel = nil
	when(lFilter
		vis_list = axlVisibleGet()
		if(lLayer then
			axlVisibleDesign(nil)
			foreach(p lLayer
				when(stringp(p) && axlIsLayer(p)
					axlVisibleLayer(p t)
				)
			)
			lFilter1 = lFilter
		else
			lFilter1 = append1(lFilter "INVISIBLE")
		)
		axlClearSelSet()
		axlSetFindFilter(?enabled cons("noall" lFilter1) ?onButtons cons("noall" lFilter))
		axlAddSelectAll()
		lSel = axlGetSelSet()
		axlClearSelSet()
		when(vis_list axlVisibleSet(vis_list))
	)
	return(lSel)
)
)

; Port of FP_Lib_GetSymBox
procedure( boomflow_qa_fp_lib_get_sym_box(obj @optional (isUsePlacebound t))
prog((lRectObjects lx ly rx ry lAllxy object_box object_lx object_ly object_rx object_ry)
	when(obj && equal(obj->objType "symbol")
		if(isUsePlacebound then
			lRectObjects = setof(p or(obj->children nil)
				(equal(p->objType "shape") && stringp(p->layer) && index(p->layer "PACKAGE GEOMETRY/PLACE_BOUND")))
		else
			lRectObjects = setof(p or(obj->children nil)
				(nequal(p->objType "text") && stringp(p->layer) && index(p->layer "PACKAGE GEOMETRY/SILKSCREEN")))
		)
		unless(lRectObjects
			lRectObjects = obj->pins
		)
		when(lRectObjects
			lAllxy = nil
			foreach(p lRectObjects
				object_box = p->bBox
				when(boomflow_qa_bbox_p(object_box)
					object_lx = xCoord(lowerLeft(object_box))
					object_ly = yCoord(lowerLeft(object_box))
					object_rx = xCoord(upperRight(object_box))
					object_ry = yCoord(upperRight(object_box))
					lAllxy = cons(list(object_lx object_ly) lAllxy)
					lAllxy = cons(list(object_lx object_ry) lAllxy)
					lAllxy = cons(list(object_rx object_ly) lAllxy)
					lAllxy = cons(list(object_rx object_ry) lAllxy)
				)
			)
			when(lAllxy
				lx = 999999999.0
				ly = 999999999.0
				rx = -999999999.0
				ry = -999999999.0
				foreach(z lAllxy
					lx = min(lx float(xCoord(z)))
					ly = min(ly float(yCoord(z)))
					rx = max(rx float(xCoord(z)))
					ry = max(ry float(yCoord(z)))
				)
				return(list(list(lx ly) list(rx ry)))
			)
		)
	)
	return(when(obj obj->bBox))
)
)

; Port of FP_Lib_GetTextBox (exact ascender/descender/center tight bounding box)
procedure( boomflow_qa_fp_lib_get_text_box(text)
prog((up_char_list center_char_list down_char_list full_char_list
      s_textBlock s_bBox s_text s_rotation
      only_all_flag only_up_flag only_down_flag
      i j up_flag down_flag center_flag
      temp text_photoWidth text_pwidth_offset
      lx rx ly ry r s_height s_seg_height newbox)
	unless(text && equal(text->objType "text")
		return(nil)
	)
	up_char_list = '("0" "1" "2" "3" "4" "5" "6" "7" "8" "9"
	                 "b" "d" "f" "h" "i" "k" "l" "t"
	                 "A" "B" "C" "D" "E" "F" "G" "H" "I" "J" "K" "L" "M"
	                 "N" "O" "P" "Q" "R" "S" "T" "U" "V" "W" "X" "Y" "Z")
	center_char_list = '("a" "c" "e" "m" "n" "o" "r" "s" "u" "v" "w" "x" "z" "=" "-")
	down_char_list = '("_" "g" "p" "q" "y")
	full_char_list = '("j" "@" "#" "$" "&" "^" "(" ")" "?")

	s_textBlock = text->textBlock
	s_bBox = text->bBox
	s_text = or(text->text "")
	s_rotation = or(text->rotation 0.0)
	unless(boomflow_qa_bbox_p(s_bBox)
		return(s_bBox)
	)

	only_all_flag = nil
	only_up_flag = nil
	only_down_flag = nil
	for(i 1 strlen(s_text)
		j = sprintf(nil "%s" getchar(s_text i))
		when(member(j full_char_list) only_all_flag = t)
		when(member(j up_char_list) only_up_flag = t)
		when(member(j down_char_list) only_down_flag = t)
	)

	up_flag = nil
	down_flag = nil
	center_flag = nil
	when(only_all_flag return(s_bBox))
	when(only_up_flag && only_down_flag return(s_bBox))
	when(only_up_flag up_flag = t)
	when(only_down_flag down_flag = t)
	when(!only_up_flag && !only_down_flag center_flag = t)

	temp = when(s_textBlock car(errset(axlGetParam(strcat("paramTextBlock:" s_textBlock)) nil)))
	unless(temp return(s_bBox))
	text_photoWidth = float(or(temp->photoWidth 0.0))
	text_pwidth_offset = text_photoWidth / 4.0

	lx = float(xCoord(lowerLeft(s_bBox)))
	ly = float(yCoord(lowerLeft(s_bBox)))
	rx = float(xCoord(upperRight(s_bBox)))
	ry = float(yCoord(upperRight(s_bBox)))
	r = atoi(sprintf(nil "%f" float(s_rotation)))

	case(r
		(0
			s_height = ry - ly
			s_seg_height = s_height / 4.0
			when(up_flag
				ly = (ly + s_seg_height) - text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(down_flag
				ry = (ry - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(center_flag
				ly = (ly + s_seg_height) - text_pwidth_offset
				ry = (ry - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
		)
		(90
			s_height = rx - lx
			s_seg_height = s_height / 4.0
			when(up_flag
				rx = (rx - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(down_flag
				lx = (lx + s_seg_height) - text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(center_flag
				lx = (lx + s_seg_height) - text_pwidth_offset
				rx = (rx - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
		)
		(180
			s_height = ry - ly
			s_seg_height = s_height / 4.0
			when(up_flag
				ry = (ry - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(down_flag
				ly = (ly + s_seg_height) - text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(center_flag
				ly = (ly + s_seg_height) - text_pwidth_offset
				ry = (ry - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
		)
		(270
			s_height = rx - lx
			s_seg_height = s_height / 4.0
			when(up_flag
				lx = (lx + s_seg_height) - text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(down_flag
				rx = (rx - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
			when(center_flag
				lx = (lx + s_seg_height) - text_pwidth_offset
				rx = (rx - s_seg_height) + text_pwidth_offset
				newbox = list(list(lx ly) list(rx ry))
				return(newbox)
			)
		)
		(t return(s_bBox))
	)
	return(s_bBox)
)
)

; ============================================================================
; Faithfully Ported FP_QA Artwork Film Detection & Layer Resolution
; ============================================================================

; Port of FP_QA_GetSilkSolderList -> returns list(soldertop solderbot silktop silkbot)
procedure( boomflow_qa_fp_get_silk_solder_list()
prog((artParam rawFilms p up fParam lTemp uTemp soldertop solderbot silktop silkbot)
	artParam = car(errset(axlGetParam("artwork") nil))
	rawFilms = or(when(artParam artParam->groupMembers) nil)
	soldertop = nil
	solderbot = nil
	silktop = nil
	silkbot = nil
	foreach(p rawFilms
		up = upperCase(p)
		unless(up == "ADT" || up == "ADB"
			fParam = car(errset(axlGetParam(strcat("artwork:" p)) nil))
			lTemp = or(when(fParam fParam->groupMembers) nil)
			when(lTemp
				uTemp = mapcar('upperCase lTemp)
				when(member("PIN/SOLDERMASK_TOP" uTemp) && member("PACKAGE GEOMETRY/SOLDERMASK_TOP" uTemp)
					soldertop = p
				)
				when(member("PIN/SOLDERMASK_BOTTOM" uTemp) && member("PACKAGE GEOMETRY/SOLDERMASK_BOTTOM" uTemp)
					solderbot = p
				)
				when(member("PACKAGE GEOMETRY/SILKSCREEN_TOP" uTemp) && member("BOARD GEOMETRY/SILKSCREEN_TOP" uTemp) && !member("PIN/TOP" uTemp)
					silktop = p
				)
				when(member("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" uTemp) && member("BOARD GEOMETRY/SILKSCREEN_BOTTOM" uTemp) && !member("PIN/BOTTOM" uTemp)
					silkbot = p
				)
			)
		)
	)
	return(list(or(soldertop "") or(solderbot "") or(silktop "") or(silkbot "")))
)
)

; Mechanical / outline / drill layers commonly bundled into Gerber artwork films
; that are NOT soldermask openings or silkscreen graphics (critical for Allegro 17.2+
; where BOARD GEOMETRY/DESIGN_OUTLINE and CUTOUT are solid closed polygons!).
procedure( boomflow_qa_is_non_content_artwork_layer(layerStr)
let((u)
	u = upperCase(boomflow_qa_trim(if(stringp(layerStr) then layerStr else "")))
	(u == "BOARD GEOMETRY/OUTLINE" ||
	 u == "BOARD GEOMETRY/DESIGN_OUTLINE" ||
	 u == "BOARD GEOMETRY/CUTOUT" ||
	 u == "BOARD GEOMETRY/NCROUTE_PATH" ||
	 u == "BOARD GEOMETRY/DIMENSION" ||
	 u == "BOARD GEOMETRY/TOOLING_CORNERS" ||
	 u == "MANUFACTURING/PHOTOPLOT_OUTLINE" ||
	 u == "MANUFACTURING/NCDRILL_FIGURE" ||
	 u == "MANUFACTURING/NCDRILL_LEGEND" ||
	 equal(nindex(u "MANUFACTURING/NCLEGEND") 1))
)
)

; Resolve configured artwork film name (case-insensitive) -> groupMembers list or nil
procedure( boomflow_qa_fp_get_artwork_layers(filmName stripOutlines)
prog((want artParam rawFilms matched p fParam layers out)
	want = boomflow_qa_trim(if(stringp(filmName) then filmName else ""))
	when(strlen(want) == 0 || upperCase(want) == "*NONE"
		return(nil)
	)
	artParam = car(errset(axlGetParam("artwork") nil))
	rawFilms = or(when(artParam artParam->groupMembers) nil)
	matched = nil
	foreach(p rawFilms
		when(upperCase(p) == upperCase(want)
			matched = p
		)
	)
	unless(matched return(nil))
	fParam = car(errset(axlGetParam(strcat("artwork:" matched)) nil))
	layers = or(when(fParam fParam->groupMembers) nil)
	unless(layers return(nil))
	if(stripOutlines then
		out = '()
		foreach(l layers
			when(stringp(l)
				unless(boomflow_qa_is_non_content_artwork_layer(l)
					out = cons(l out)
				)
			)
		)
		return(reverse(out))
	else
		return(copy(layers))
	)
)
)

; Resolve effective SOLDERTOP / SOLDERBOT / SILKTOP / SILKBOT from cfg (fallback to FP_QA_GetSilkSolderList)
procedure( boomflow_qa_fp_resolve_films(cfg)
let((autoFilms st sb kt kb)
	autoFilms = boomflow_qa_fp_get_silk_solder_list()
	st = boomflow_qa_cfg_str(cfg "solderTopArtwork" nth(0 autoFilms))
	sb = boomflow_qa_cfg_str(cfg "solderBotArtwork" nth(1 autoFilms))
	kt = boomflow_qa_cfg_str(cfg "silkTopArtwork" nth(2 autoFilms))
	kb = boomflow_qa_cfg_str(cfg "silkBotArtwork" nth(3 autoFilms))
	when(upperCase(st) == "*NONE" st = "")
	when(upperCase(sb) == "*NONE" sb = "")
	when(upperCase(kt) == "*NONE" kt = "")
	when(upperCase(kb) == "*NONE" kb = "")
	list(st sb kt kb)
)
)

; -- Issue Pure-Value Spec Cache (survives Allegro cross-RPC DBID invalidation) -

procedure( boomflow_qa_serialize_seg(seg)
let((se p1 p2 w isArc isCw arcXy)
	se = car(errset(seg->startEnd nil))
	if(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se)) then
		p1 = list(float(caar(se)) float(cadar(se)))
		p2 = list(float(caadr(se)) float(cadadr(se)))
		w = boomflow_qa_to_float(car(errset(seg->width nil)) 0.0)
		isArc = if(car(errset(seg->isArc nil)) then t else nil)
		isCw = if(car(errset(seg->isClockwise nil)) then t else nil)
		arcXy = car(errset(seg->xy nil))
		arcXy = when(boomflow_qa_point_p(arcXy) list(float(car(arcXy)) float(cadr(arcXy))))
		list("seg" p1 p2 w isArc isCw arcXy)
	else
		nil
	)
)
)

procedure( boomflow_qa_serialize_obj(obj)
let((oType ref num xy bb segs firstSeg se p1 p2 lyr netName dName)
	oType = when(obj car(errset(obj->objType nil)))
	cond(
		(oType == "pin"
			ref = boomflow_qa_trim(or(
				when(car(errset(obj->component nil)) obj->component->name)
				when(car(errset(obj->parent nil)) obj->parent->refdes)
				""
			))
			num = sprintf(nil "%s" or(car(errset(obj->number nil)) ""))
			xy = or(car(errset(obj->xy nil)) '(0.0 0.0))
			list("pin" ref num float(car(xy)) float(cadr(xy)))
		)
		(oType == "via"
			xy = or(car(errset(obj->xy nil)) '(0.0 0.0))
			list("via" float(car(xy)) float(cadr(xy)))
		)
		(oType == "symbol"
			ref = boomflow_qa_trim(or(car(errset(obj->refdes nil)) ""))
			xy = or(car(errset(obj->xy nil)) '(0.0 0.0))
			list("symbol" ref float(car(xy)) float(cadr(xy)))
		)
		(oType == "drc"
			dName = or(car(errset(obj->name nil)) "")
			lyr = or(car(errset(obj->layer nil)) "")
			xy = car(errset(obj->xy nil))
			unless(boomflow_qa_point_p(xy)
				bb = car(errset(obj->bBox nil))
				xy = if(boomflow_qa_bbox_p(bb) then boomflow_qa_bbox_center(bb) else '(0.0 0.0))
			)
			list("drc" dName lyr float(car(xy)) float(cadr(xy)))
		)
		(oType == "text"
			lyr = or(car(errset(obj->layer nil)) "")
			xy = car(errset(obj->xy nil))
			unless(boomflow_qa_point_p(xy)
				bb = car(errset(obj->bBox nil))
				xy = if(boomflow_qa_bbox_p(bb) then boomflow_qa_bbox_center(bb) else '(0.0 0.0))
			)
			list("text" or(car(errset(obj->text nil)) "") lyr float(car(xy)) float(cadr(xy)))
		)
		(oType == "shape"
			lyr = or(car(errset(obj->layer nil)) "")
			netName = or(when(car(errset(obj->net nil)) obj->net->name) "")
			bb = car(errset(obj->bBox nil))
			when(boomflow_qa_bbox_p(bb)
				list("shape" lyr netName float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)))
			)
		)
		(oType == "line"
			lyr = or(car(errset(obj->layer nil)) "")
			se = car(errset(obj->startEnd nil))
			when(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se))
				p1 = list(float(caar(se)) float(cadar(se)))
				p2 = list(float(caadr(se)) float(cadadr(se)))
				list("seg" lyr p1 p2)
			)
		)
		(oType == "path"
			lyr = or(car(errset(obj->layer nil)) "")
			bb = car(errset(obj->bBox nil))
			segs = or(car(errset(obj->segments nil)) nil)
			firstSeg = car(segs)
			se = when(firstSeg car(errset(firstSeg->startEnd nil)))
			p1 = when(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) list(float(caar(se)) float(cadar(se))))
			p2 = when(listp(se) && length(se) >= 2 && boomflow_qa_point_p(cadr(se)) list(float(caadr(se)) float(cadadr(se))))
			when(boomflow_qa_bbox_p(bb)
				list("path" lyr p1 p2 float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)))
			)
		)
		(t nil)
	)
)
)

procedure( boomflow_qa_reg_dbid(id obj)
let((objs specs o s)
	unless(boomflow_qa_state->issueSpecs
		boomflow_qa_state->issueSpecs = makeTable("qaIssueSpecs" nil)
	)
	when(stringp(id) && obj
		objs = if(listp(obj) then obj else list(obj))
		specs = '()
		foreach(o objs
			s = boomflow_qa_serialize_obj(o)
			when(s specs = cons(s specs))
		)
		when(specs
			boomflow_qa_state->issueSpecs[id] = reverse(specs)
		)
	)
	t
)
)

procedure( boomflow_qa_reg_layers(id layerList)
	unless(boomflow_qa_state->issueLayers
		boomflow_qa_state->issueLayers = makeTable("qaIssueLayers" nil)
	)
	when(stringp(id) && listp(layerList) && length(layerList) > 0
		boomflow_qa_state->issueLayers[id] = layerList
	)
	t
)

procedure( boomflow_qa_reg_dangling(id spec)
	unless(boomflow_qa_state->danglingMap
		boomflow_qa_state->danglingMap = makeTable("qaDanglingMap" nil)
	)
	when(stringp(id) && spec
		boomflow_qa_state->danglingMap[id] = spec
	)
	t
)

; Pick primary display layer string from FP_QA vlayer_list (prefer non-OUTLINE/CUTOUT layer)
procedure( boomflow_qa_primary_layer(layerList)
prog((l u)
	unless(listp(layerList)
		return(if(stringp(layerList) then layerList else ""))
	)
	foreach(l layerList
		when(stringp(l)
			u = upperCase(l)
			when(strlen(u) > 0 &&
			     u != "BOARD GEOMETRY/OUTLINE" &&
			     u != "BOARD GEOMETRY/DESIGN_OUTLINE" &&
			     u != "BOARD GEOMETRY/CUTOUT"
				return(l)
			)
		)
	)
	return(or(when(stringp(car(layerList)) car(layerList)) ""))
)
)

; Dedup key matching FP_QA's `(unless (member (list boxObj lObjLayers sInfo) lRet) ...)`
procedure( boomflow_qa_fp_dedup_key(boxObj sInfo)
	if(boomflow_qa_bbox_p(boxObj) then
		sprintf(nil "%.4f,%.4f,%.4f,%.4f|%s"
			float(caar(boxObj)) float(cadar(boxObj))
			float(caadr(boxObj)) float(cadadr(boxObj))
			if(stringp(sInfo) then sInfo else ""))
	else
		sprintf(nil "nobox|%s" if(stringp(sInfo) then sInfo else ""))
	)
)

; -- Issue Item & Rule Result JSON Builders -----------------------------------

procedure( boomflow_qa_make_item_json(id ruleId severity title detail layer refdes net x y bbox fixable)
let((bbStr)
	unless(boomflow_qa_state->issueAnchors
		boomflow_qa_state->issueAnchors = makeTable("qaIssueAnchors" nil)
	)
	when(stringp(id)
		boomflow_qa_state->issueAnchors[id] = list(
			boomflow_qa_to_float(x 0.0)
			boomflow_qa_to_float(y 0.0)
			upperCase(boomflow_qa_trim(if(stringp(layer) then layer else "")))
			boomflow_qa_trim(if(stringp(refdes) then refdes else ""))
		)
	)
	bbStr = if(boomflow_qa_bbox_p(bbox) then
		sprintf(nil "[%.4f,%.4f,%.4f,%.4f]"
			float(caar(bbox)) float(cadar(bbox)) float(caadr(bbox)) float(cadadr(bbox)))
	else
		"null"
	)
	strcat(
		"{"
		"\"id\":" boomflow_qa_json_str(id) ","
		"\"ruleId\":" boomflow_qa_json_str(ruleId) ","
		"\"severity\":" boomflow_qa_json_str(severity) ","
		"\"title\":" boomflow_qa_json_str(title) ","
		"\"detail\":" boomflow_qa_json_str(detail) ","
		"\"layer\":" if(stringp(layer) && strlen(layer) > 0 then boomflow_qa_json_str(layer) else "null") ","
		"\"refdes\":" if(stringp(refdes) && strlen(refdes) > 0 then boomflow_qa_json_str(refdes) else "null") ","
		"\"net\":" if(stringp(net) && strlen(net) > 0 then boomflow_qa_json_str(net) else "null") ","
		"\"x\":" boomflow_qa_json_num(x) ","
		"\"y\":" boomflow_qa_json_num(y) ","
		"\"xMm\":" boomflow_qa_json_num(boomflow_qa_uu_to_mm(x)) ","
		"\"yMm\":" boomflow_qa_json_num(boomflow_qa_uu_to_mm(y)) ","
		"\"bbox\":" bbStr ","
		"\"fixable\":" boomflow_qa_json_bool(fixable)
		"}"
	)
)
)

procedure( boomflow_qa_make_rule_result(ruleId category status totalCount itemsJsonList metricsJson durationMs errMsg)
let((ordered cnt truncated)
	ordered = reverse(or(itemsJsonList nil))
	cnt = length(ordered)
	truncated = (totalCount > cnt)
	strcat(
		"{"
		"\"ok\":true,"
		"\"ruleId\":" boomflow_qa_json_str(ruleId) ","
		"\"category\":" boomflow_qa_json_str(category) ","
		"\"status\":" boomflow_qa_json_str(status) ","
		"\"issueCount\":" boomflow_qa_json_int(totalCount) ","
		"\"returnedCount\":" boomflow_qa_json_int(cnt) ","
		"\"truncated\":" boomflow_qa_json_bool(truncated) ","
		"\"durationMs\":" boomflow_qa_json_int(durationMs) ","
		"\"errorMessage\":" if(stringp(errMsg) && strlen(errMsg) > 0 then boomflow_qa_json_str(errMsg) else "null") ","
		"\"metrics\":" if(stringp(metricsJson) && strlen(metricsJson) > 0 then metricsJson else "null") ","
		"\"items\":[" buildString(ordered ",") "]"
		"}"
	)
)
)

; Emit one FP_QA spatial finding with exact vlayer_list & bbox caching
procedure( boomflow_qa_emit_fp_item(ruleId severity title detail boxObj layerList refdes net objForSpec fixable total)
let((ctr x y primaryLyr id itemJson)
	ctr = boomflow_qa_bbox_center(boxObj)
	x = car(ctr)
	y = cadr(ctr)
	primaryLyr = boomflow_qa_primary_layer(layerList)
	id = sprintf(nil "%s:%d:%s:%.2f,%.2f" ruleId total primaryLyr float(x) float(y))
	when(objForSpec
		boomflow_qa_reg_dbid(id objForSpec)
	)
	when(!objForSpec && boomflow_qa_bbox_p(boxObj)
		unless(boomflow_qa_state->issueSpecs
			boomflow_qa_state->issueSpecs = makeTable("qaIssueSpecs" nil)
		)
		boomflow_qa_state->issueSpecs[id] = list(
			list("bbox" float(caar(boxObj)) float(cadar(boxObj)) float(caadr(boxObj)) float(cadadr(boxObj)))
		)
	)
	boomflow_qa_reg_layers(id layerList)
	itemJson = boomflow_qa_make_item_json(
		id ruleId severity title detail primaryLyr refdes net x y boxObj fixable
	)
	list(id itemJson)
)
)

; -- Public Entrypoint 1: Get Board Context -----------------------------------

procedure( boomflow_QA_GetContext()
prog((dsn verStr designName designPath units accuracy
      etchSubs layerParts idx sub isNeg isPlane
      artParam filmNames filmParts fname fParam fLayers fNeg
      fpFilms recSolderTop recSolderBot recSilkTop recSilkBot
      compCnt viaCnt netCnt drcCnt unroutedCnt rRes
      netClasses ncParam diffPairCnt)

	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_qa_json_err("No Allegro board design is currently open."))
	)

	verStr = sprintf(nil "%.1f" boomflow_qa_to_float(car(errset(axlVersion('version) nil)) 17.4))
	designName = or(car(errset(dsn->name nil)) car(errset(axlCurrentDesign() nil)) "untitled")
	designPath = or(car(errset(axlGetDrawingName() nil)) designName)
	units = boomflow_qa_unit_name()
	accuracy = boomflow_qa_to_int(car(errset(nth(1 axlDBGetDesignUnits()) nil)) 2)

	etchSubs = boomflow_qa_ordered_etch_subclasses()
	layerParts = '()
	idx = 1
	foreach(sub etchSubs
		isNeg = boomflow_qa_is_etch_negative(sub)
		isPlane = isNeg || (nindex(upperCase(sub) "GND") != nil) || (nindex(upperCase(sub) "PWR") != nil) || (nindex(upperCase(sub) "VCC") != nil) || (nindex(upperCase(sub) "PLANE") != nil)
		layerParts = append1(layerParts
			strcat("{"
				"\"index\":" boomflow_qa_json_int(idx) ","
				"\"name\":" boomflow_qa_json_str(sub) ","
				"\"isNegative\":" boomflow_qa_json_bool(isNeg) ","
				"\"isPlane\":" boomflow_qa_json_bool(isPlane)
			"}")
		)
		idx++
	)

	; Artwork films + exact FP_QA_GetSilkSolderList detection
	artParam = car(errset(axlGetParam("artwork") nil))
	filmNames = or(when(artParam artParam->groupMembers) nil)
	filmParts = '()
	foreach(fname filmNames
		fParam = car(errset(axlGetParam(strcat("artwork:" fname)) nil))
		fLayers = or(when(fParam fParam->groupMembers) nil)
		fNeg = nil
		when(fParam
			when(upperCase(sprintf(nil "%s" or(fParam->filmType ""))) == "NEGATIVE" || fParam->plotMode == 0
				fNeg = t
			)
		)
		filmParts = append1(filmParts
			strcat("{"
				"\"name\":" boomflow_qa_json_str(fname) ","
				"\"isNegative\":" boomflow_qa_json_bool(fNeg) ","
				"\"layers\":" boomflow_qa_json_str_list(fLayers)
			"}")
		)
	)
	fpFilms = boomflow_qa_fp_get_silk_solder_list()
	recSolderTop = nth(0 fpFilms)
	recSolderBot = nth(1 fpFilms)
	recSilkTop = nth(2 fpFilms)
	recSilkBot = nth(3 fpFilms)

	compCnt = length(or(car(errset(dsn->components nil)) nil))
	netCnt = length(or(car(errset(dsn->nets nil)) nil))
	drcCnt = length(or(car(errset(dsn->drcs nil)) nil))
	viaCnt = length(or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil))
	unroutedCnt = 0
	rRes = errset(length(dsn->ratsnest) nil)
	when(rRes && numberp(car(rRes))
		unroutedCnt = fix(car(rRes))
	)

	netClasses = '()
	ncParam = car(errset(dsn->netclasses nil))
	when(listp(ncParam)
		foreach(nc ncParam
			when(car(errset(nc->name nil))
				netClasses = append1(netClasses nc->name)
			)
		)
	)
	diffPairCnt = length(or(car(errset(dsn->diffpairs nil)) nil))

	return(strcat(
		"{"
		"\"ok\":true,"
		"\"designName\":" boomflow_qa_json_str(designName) ","
		"\"designPath\":" boomflow_qa_json_str(designPath) ","
		"\"units\":" boomflow_qa_json_str(units) ","
		"\"accuracy\":" boomflow_qa_json_int(accuracy) ","
		"\"allegroVersion\":" boomflow_qa_json_str(verStr) ","
		"\"hasSavedView\":" boomflow_qa_json_bool(boomflow_qa_state->savedVis != nil) ","
		"\"refLinkSide\":" boomflow_qa_json_str(or(boomflow_qa_state->refLinkSide "OFF")) ","
		"\"copperLayers\":[" buildString(layerParts ",") "],"
		"\"artworkFilms\":[" buildString(filmParts ",") "],"
		"\"recommendedFilms\":{"
			"\"silkTop\":" boomflow_qa_json_str(recSilkTop) ","
			"\"silkBottom\":" boomflow_qa_json_str(recSilkBot) ","
			"\"solderTop\":" boomflow_qa_json_str(recSolderTop) ","
			"\"solderBottom\":" boomflow_qa_json_str(recSolderBot)
		"},"
		"\"netClasses\":" boomflow_qa_json_str_list(netClasses) ","
		"\"diffPairCount\":" boomflow_qa_json_int(diffPairCnt) ","
		"\"stats\":{"
			"\"components\":" boomflow_qa_json_int(compCnt) ","
			"\"vias\":" boomflow_qa_json_int(viaCnt) ","
			"\"nets\":" boomflow_qa_json_int(netCnt) ","
			"\"drcs\":" boomflow_qa_json_int(drcCnt) ","
			"\"unrouted\":" boomflow_qa_json_int(unroutedCnt)
		"}"
		"}"
	))
)
)

; ============================================================================
; 30 Check Rules - 28 FP_QA Rules + 2 Fab Capability Rules
; ============================================================================

; -- [1/30] general_design_unit  <-  FP_QA_FUNC_DesignUnit --------------------
procedure( boomflow_qa_func_design_unit(dsn cfg maxItems)
let((units sUnit uLower iAcc allowMetric isOk items id title detail metricsJson)
	units = axlDBGetDesignUnits()
	sUnit = or(nth(0 units) "")
	uLower = lowerCase(sUnit)
	iAcc = fix(or(nth(1 units) 0))
	allowMetric = boomflow_qa_cfg_bool(cfg "allowMetricUnits" t)
	isOk = (equal(uLower "mils") && greaterp(iAcc 1)) ||
	       (allowMetric && member(uLower '("millimeters" "mm")) && greaterp(iAcc 3))
	metricsJson = sprintf(nil "{\"unit\":%s,\"accuracy\":%d,\"allowMetric\":%s}"
		boomflow_qa_json_str(sUnit) iAcc boomflow_qa_json_bool(allowMetric))
	if(isOk then
		list("general" "pass" 0 '() metricsJson)
	else
		id = sprintf(nil "general_design_unit:%s:%d" sUnit iAcc)
		if(allowMetric then
			title = sprintf(nil "Unit=%s, Accuracy=%d (requires mils>=2 or mm>=4)" sUnit iAcc)
			detail = sprintf(nil "Current unit is %s, accuracy is %d. Expected mils (accuracy >= 2) or mm (accuracy >= 4)." sUnit iAcc)
		else
			title = sprintf(nil "Unit=%s, Accuracy=%d (requires mils & accuracy >= 2)" sUnit iAcc)
			detail = sprintf(nil "Current unit is %s, accuracy is %d. Expected unit='mils' with accuracy > 1." sUnit iAcc)
		)
		items = list(boomflow_qa_make_item_json(
			id "general_design_unit" "fail" title detail "" "" "" 0.0 0.0 nil nil
		))
		list("general" "fail" 1 items metricsJson)
	)
)
)

; -- [2/30] general_check_drc  <-  FP_QA_FUNC_CheckDRC ------------------------
procedure( boomflow_qa_func_check_drc(dsn cfg maxItems)
let((lDRCs etchMembers seen items total d boxObj sLayer sTemp lLayers sInfo key emitted breakdown brkParts k)
	lDRCs = or(dsn->drcs nil)
	etchMembers = boomflow_qa_ordered_etch_subclasses()
	seen = makeTable("qaSeenDrc" nil)
	breakdown = makeTable("qaDrcBrk" 0)
	items = '()
	total = 0

	foreach(d lDRCs
		boxObj = d->bBox
		sLayer = or(d->layer "")
		sTemp = nth(1 parseString(sLayer "/"))
		if(sTemp && member(sTemp etchMembers) then
			lLayers = list(strcat("ETCH/" sTemp) strcat("PIN/" sTemp) strcat("VIA CLASS/" sTemp) sLayer "BOARD GEOMETRY/OUTLINE")
		else
			lLayers = list("BOARD GEOMETRY/OUTLINE" sLayer)
			when(d->violations
				foreach(vl or(car(errset(getSGq(d->violations layer) nil)) nil)
					when(stringp(vl) lLayers = append1(lLayers vl))
				)
			)
		)
		sInfo = sprintf(nil "%s" or(d->name "DRC"))
		key = boomflow_qa_fp_dedup_key(boxObj sInfo)
		unless(seen[key]
			seen[key] = t
			breakdown[sInfo] = (breakdown[sInfo] || 0) + 1
			total++
			when(total <= maxItems
				emitted = boomflow_qa_emit_fp_item(
					"general_check_drc" "fail" sInfo
					sprintf(nil "DRC: %s (%s)" sInfo sLayer)
					boxObj lLayers "" "" d nil total
				)
				items = cons(cadr(emitted) items)
			)
		)
	)
	brkParts = '()
	foreach(k breakdown
		brkParts = cons(sprintf(nil "{\"name\":%s,\"count\":%d}" boomflow_qa_json_str(k) breakdown[k]) brkParts)
	)
	list("general" if(total > 0 then "fail" else "pass") total items strcat("{\"breakdown\":[" buildString(brkParts ",") "]}"))
)
)

; -- [3/30] package_no_refdes  <-  FP_QA_FUNC_NoRefdes ------------------------
procedure( boomflow_qa_func_no_refdes(dsn cfg maxItems)
let((lComps ignorePat seen items total comps bRefOk sym rt boxObj lObjLayers sInfo key emitted)
	lComps = or(dsn->components nil)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern" "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	seen = makeTable("qaSeenNoRef" nil)
	items = '()
	total = 0

	foreach(comps lComps
		bRefOk = nil
		sym = comps->symbol
		when(sym && !boomflow_qa_is_ignored_comp(comps sym ignorePat)
			foreach(rt or(axlDBGetAttachedText(sym) nil)
				when(equal(rt->layer "REF DES/SILKSCREEN_TOP") || equal(rt->layer "REF DES/SILKSCREEN_BOTTOM")
					bRefOk = rt
				)
			)
			when(equal(bRefOk nil) && nequal(comps->name nil)
				boxObj = boomflow_qa_fp_lib_get_sym_box(sym)
				if(sym->isMirrored then
					lObjLayers = '("BOARD GEOMETRY/OUTLINE" "REF DES/SILKSCREEN_BOTTOM" "PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM")
				else
					lObjLayers = '("BOARD GEOMETRY/OUTLINE" "REF DES/SILKSCREEN_TOP" "PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP")
				)
				sInfo = sprintf(nil "Component: %s" comps->name)
				key = boomflow_qa_fp_dedup_key(boxObj sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						emitted = boomflow_qa_emit_fp_item(
							"package_no_refdes" "fail" sInfo
							sprintf(nil "Component %s has no attached REF DES/SILKSCREEN_TOP or BOTTOM text." comps->name)
							boxObj lObjLayers comps->name "" sym nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [4/30] package_symbol_orient  <-  FP_QA_FUNC_SymbolOrient ----------------
procedure( boomflow_qa_func_symbol_orient(dsn cfg maxItems)
let((lComps ignorePat seen items total c sym boxSymbol ptSymbol lObjLayers sInfo key emitted)
	lComps = or(dsn->components nil)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern" "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	seen = makeTable("qaSeenSymOri" nil)
	items = '()
	total = 0

	foreach(c lComps
		sym = c->symbol
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			boxSymbol = boomflow_qa_fp_lib_get_sym_box(sym t)
			ptSymbol = sym->xy
			when(ptSymbol && boomflow_qa_bbox_p(boxSymbol) && !axlIsPointInsideBox(ptSymbol boxSymbol)
				sInfo = sprintf(nil "Component: %s" or(c->name ""))
				if(sym->isMirrored then
					lObjLayers = '("BOARD GEOMETRY/OUTLINE" "BOARD GEOMETRY/SILKSCREEN_BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "PIN/BOTTOM")
				else
					lObjLayers = '("BOARD GEOMETRY/OUTLINE" "BOARD GEOMETRY/SILKSCREEN_TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP" "PIN/TOP")
				)
				key = boomflow_qa_fp_dedup_key(boxSymbol sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						emitted = boomflow_qa_emit_fp_item(
							"package_symbol_orient" "fail" sInfo
							sprintf(nil "Origin (%.2f, %.2f) is outside symbol bounding box." float(car(ptSymbol)) float(cadr(ptSymbol)))
							boxSymbol lObjLayers or(c->name "") "" sym nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [5/30] package_comp_origin  <-  In-Memory Body Center vs Origin ----------
procedure( boomflow_qa_func_comp_origin(dsn cfg maxItems)
let((originMil fOriginOffset ignorePat comp sym oPt cPt boxObj dist
     lObjLayers sInfo key seen items total emitted)
	originMil = boomflow_qa_cfg_float(cfg "originOffsetMil" 5.0)
	fOriginOffset = boomflow_qa_mil_to_uu(originMil)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern" "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	seen = makeTable("qaSeenCompOrg" nil)
	items = '()
	total = 0

	foreach(comp or(dsn->components nil)
		sym = when(comp comp->symbol)
		when(comp && comp->name && sym && !boomflow_qa_is_ignored_comp(comp sym ignorePat)
			oPt = sym->xy
			cPt = car(errset(axlDBAltOrigin('center sym) nil))
			boxObj = boomflow_qa_fp_lib_get_sym_box(sym t)
			unless(boomflow_qa_point_p(cPt)
				when(boomflow_qa_bbox_p(boxObj)
					cPt = boomflow_qa_bbox_center(boxObj)
				)
			)
			when(boomflow_qa_point_p(oPt) && boomflow_qa_point_p(cPt)
				dist = boomflow_qa_dist(oPt cPt)
				when(greaterp(dist fOriginOffset)
					if(sym->isMirrored then
						lObjLayers = '("BOARD GEOMETRY/OUTLINE" "REF DES/SILKSCREEN_BOTTOM" "PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM")
					else
						lObjLayers = '("BOARD GEOMETRY/OUTLINE" "REF DES/SILKSCREEN_TOP" "PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP")
					)
					sInfo = sprintf(nil "Component: %s  Offset: %.4f" comp->name float(dist))
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"package_comp_origin" "fail" sInfo
								sprintf(nil "Origin-to-body-center offset %.4f exceeds %.4f (%.2f mil)." float(dist) float(fOriginOffset) originMil)
								boxObj lObjLayers comp->name "" sym nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [6/30] package_no_place_bound  <-  FP_QA_FUNC_NoPlaceBound ---------------
procedure( boomflow_qa_func_no_place_bound(dsn cfg maxItems)
let((lSymbols ignorePat seen items total sym lFilter lPinBox boxObj sInfo lObjLayers key emitted)
	lSymbols = getSGq(or(dsn->components nil) symbol)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern" "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	seen = makeTable("qaSeenNoPB" nil)
	items = '()
	total = 0

	foreach(sym lSymbols
		when(sym && !boomflow_qa_is_ignored_comp(sym->component sym ignorePat)
			lFilter = setof(p or(sym->children nil)
				member(p->layer '("PACKAGE GEOMETRY/PLACE_BOUND_TOP" "PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM")))
			unless(lFilter
				when(sym->pins
					lPinBox = getSGq(sym->pins bBox)
					if(lPinBox then
						boxObj = boomflow_qa_fp_lib_bbox_union(lPinBox)
					else
						boxObj = boomflow_qa_fp_lib_get_sym_box(sym nil)
					)
					sInfo = sprintf(nil "Component: %s" or(sym->refdes ""))
					if(sym->isMirrored then
						lObjLayers = '("BOARD GEOMETRY/OUTLINE" "PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM" "BOARD GEOMETRY/SILKSCREEN_BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "PIN/BOTTOM")
					else
						lObjLayers = '("BOARD GEOMETRY/OUTLINE" "PACKAGE GEOMETRY/PLACE_BOUND_TOP" "BOARD GEOMETRY/SILKSCREEN_TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP" "PIN/TOP")
					)
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"package_no_place_bound" "fail" sInfo
								sprintf(nil "Component %s has no PACKAGE GEOMETRY/PLACE_BOUND shape." or(sym->refdes ""))
								boxObj lObjLayers or(sym->refdes "") "" sym nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [7/30] package_pad_no_solder  <-  FP_QA_FUNC_PadNoSolder -----------------
procedure( boomflow_qa_func_pad_no_solder(dsn cfg maxItems)
let((lSMDPins ignorePat seen items total pin se pad boxObj lObjLayers sInfo ref key emitted)
	lSMDPins = or(boomflow_qa_fp_lib_get_object_list('("PINS") nil) nil)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern" "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	seen = makeTable("qaSeenNoSm" nil)
	items = '()
	total = 0

	foreach(pin lSMDPins
		se = pin->startEnd
		when(!pin->isMech && listp(se) && equal(car(se) cadr(se)) &&
		     !boomflow_qa_is_ignored_comp(pin->component pin->parent ignorePat)
			when(equal(car(se) "ETCH/TOP")
				pad = axlDBGetPad(pin "PIN/SOLDERMASK_TOP" 'REGULAR)
				when(!pad || equal(pad->figure nil)
					boxObj = pin->bBox
					lObjLayers = '("PIN/TOP" "PIN/SOLDERMASK_TOP")
					sInfo = sprintf(nil "Padstack: %s" or(pin->name ""))
					ref = or(when(pin->component pin->component->name) when(pin->parent pin->parent->refdes) "")
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"package_pad_no_solder" "fail" sInfo
								sprintf(nil "SMD pin %s.%s (%s) missing PIN/SOLDERMASK_TOP REGULAR pad." ref sprintf(nil "%s" or(pin->number "")) or(pin->name ""))
								boxObj lObjLayers ref or(when(pin->net pin->net->name) "") pin nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
			when(equal(car(se) "ETCH/BOTTOM")
				pad = axlDBGetPad(pin "PIN/SOLDERMASK_BOTTOM" 'REGULAR)
				when(!pad || equal(pad->figure nil)
					boxObj = pin->bBox
					lObjLayers = '("PIN/BOTTOM" "PIN/SOLDERMASK_BOTTOM")
					sInfo = sprintf(nil "Padstack: %s" or(pin->name ""))
					ref = or(when(pin->component pin->component->name) when(pin->parent pin->parent->refdes) "")
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"package_pad_no_solder" "fail" sInfo
								sprintf(nil "SMD pin %s.%s (%s) missing PIN/SOLDERMASK_BOTTOM REGULAR pad." ref sprintf(nil "%s" or(pin->number "")) or(pin->name ""))
								boxObj lObjLayers ref or(when(pin->net pin->net->name) "") pin nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [8/30] package_pad_no_paste  <-  FP_QA_FUNC_PadNoPaste -------------------
procedure( boomflow_qa_func_pad_no_paste(dsn cfg maxItems)
let((lSMDPins ignorePat seen items total pin se pad boxObj lObjLayers sInfo ref key emitted)
	lSMDPins = or(boomflow_qa_fp_lib_get_object_list('("PINS") nil) nil)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern" "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	seen = makeTable("qaSeenNoPm" nil)
	items = '()
	total = 0

	foreach(pin lSMDPins
		se = pin->startEnd
		when(!pin->isMech && listp(se) && equal(car(se) cadr(se)) &&
		     !boomflow_qa_is_ignored_comp(pin->component pin->parent ignorePat)
			when(equal(car(se) "ETCH/TOP")
				pad = axlDBGetPad(pin "PIN/PASTEMASK_TOP" 'REGULAR)
				when(!pad || equal(pad->figure nil)
					boxObj = pin->bBox
					lObjLayers = '("PIN/TOP" "PIN/PASTEMASK_TOP")
					sInfo = sprintf(nil "Padstack: %s" or(pin->name ""))
					ref = or(when(pin->component pin->component->name) when(pin->parent pin->parent->refdes) "")
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"package_pad_no_paste" "fail" sInfo
								sprintf(nil "SMD pin %s.%s (%s) missing PIN/PASTEMASK_TOP REGULAR pad." ref sprintf(nil "%s" or(pin->number "")) or(pin->name ""))
								boxObj lObjLayers ref or(when(pin->net pin->net->name) "") pin nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
			when(equal(car(se) "ETCH/BOTTOM")
				pad = axlDBGetPad(pin "PIN/PASTEMASK_BOTTOM" 'REGULAR)
				when(!pad || equal(pad->figure nil)
					boxObj = pin->bBox
					lObjLayers = '("PIN/BOTTOM" "PIN/PASTEMASK_BOTTOM")
					sInfo = sprintf(nil "Padstack: %s" or(pin->name ""))
					ref = or(when(pin->component pin->component->name) when(pin->parent pin->parent->refdes) "")
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"package_pad_no_paste" "fail" sInfo
								sprintf(nil "SMD pin %s.%s (%s) missing PIN/PASTEMASK_BOTTOM REGULAR pad." ref sprintf(nil "%s" or(pin->number "")) or(pin->name ""))
								boxObj lObjLayers ref or(when(pin->net pin->net->name) "") pin nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [9/30] design_cline_acute  <-  FP_QA_FUNC_ClineAcute ---------------------
procedure( boomflow_qa_func_cline_acute(dsn cfg maxItems)
let((lClines flagRight maxAngle seen items total p_children all_seg i cl next_cl
     cl_start cl_end next_cl_start next_cl_end pa pb pc a b c
     mycos seg_angle pad50 lx ly rx ry boxObj layer lObjLayers sInfo key emitted netName)
	lClines = or(boomflow_qa_fp_lib_get_object_list('("CLINES") nil) nil)
	flagRight = boomflow_qa_cfg_bool(cfg "flagRightAngle" nil)
	maxAngle = if(flagRight then 90.5 else 89.0)
	seen = makeTable("qaSeenAcute" nil)
	items = '()
	total = 0
	pad50 = axlMKSConvert(50.0 "MILS")

	foreach(p_children lClines
		when(equal(p_children->objType "path")
			all_seg = p_children->segments
			when(all_seg && length(all_seg) >= 2
				for(i 0 (length(all_seg) - 2)
					cl = nth(i all_seg)
					next_cl = nth(i + 1 all_seg)
					when(equal(cl->objType "line") && equal(next_cl->objType "line")
						cl_start = nth(0 cl->startEnd)
						cl_end = nth(1 cl->startEnd)
						next_cl_start = nth(0 next_cl->startEnd)
						next_cl_end = nth(1 next_cl->startEnd)
						pa = nil
						pb = nil
						pc = nil
						when(equal(cl_start next_cl_start) pa = cl_start pb = cl_end pc = next_cl_end)
						when(equal(cl_start next_cl_end)   pa = cl_start pb = cl_end pc = next_cl_start)
						when(equal(cl_end next_cl_start)   pa = cl_end pb = cl_start pc = next_cl_end)
						when(equal(cl_end next_cl_end)     pa = cl_end pb = cl_start pc = next_cl_start)
						when(pa && pb && pc
							a = axlDistance(pb pc)
							b = axlDistance(pa pc)
							c = axlDistance(pa pb)
							if(b <= 0.0 || c <= 0.0 || equal(car(errset(axlLineSlope(list(pa pb)) nil)) car(errset(axlLineSlope(list(pa pc)) nil))) then
								seg_angle = 0.0
							else
								mycos = ((b * b) + (c * c) - (a * a)) / (2.0 * b * c)
								seg_angle = boomflow_qa_safe_acos_deg(mycos)
							)
							when(greaterp(seg_angle 1.0) && leqp(seg_angle maxAngle)
								lx = xCoord(pa) - pad50
								ly = yCoord(pa) - pad50
								rx = xCoord(pa) + pad50
								ry = yCoord(pa) + pad50
								boxObj = list(list(lx ly) list(rx ry))
								layer = nth(1 parseString(or(next_cl->layer "") "/"))
								if(layer then
									lObjLayers = list(strcat("ETCH/" layer) strcat("VIA CLASS/" layer) strcat("PIN/" layer) "BOARD GEOMETRY/OUTLINE")
								else
									lObjLayers = list(or(next_cl->layer ""))
								)
								netName = or(when(next_cl->net next_cl->net->name) "")
								sInfo = sprintf(nil "Angle: %.2f deg" float(seg_angle))
								key = boomflow_qa_fp_dedup_key(boxObj sInfo)
								unless(seen[key]
									seen[key] = t
									total++
									when(total <= maxItems
										emitted = boomflow_qa_emit_fp_item(
											"design_cline_acute" "fail" sInfo
											sprintf(nil "Acute/right cline bend %.2f deg on %s (Net: %s)." float(seg_angle) or(next_cl->layer "") netName)
											boxObj lObjLayers "" netName list(cl next_cl) nil total
										)
										items = cons(cadr(emitted) items)
									)
								)
							)
						)
					)
				)
			)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [10/30] design_dangling_cline  <-  FP_QA_FUNC_DanglingCline --------------
procedure( boomflow_qa_func_dangling_cline(dsn cfg maxItems)
let((lClines seen items total cline lSegLines dbFirstSeg boxObj sTemp lObjLayers sInfo netName key emitted se p1 p2 mx my fixable)
	lClines = or(boomflow_qa_fp_lib_get_object_list('("clines") nil) nil)
	seen = makeTable("qaSeenDCl" nil)
	items = '()
	total = 0

	foreach(cline lClines
		when(lessp(length(axlDBGetConnect(cline t)) 2) &&
		     equal(when(cline->prop cline->prop->FILLET) nil) &&
		     (lSegLines = cline->segments) &&
		     (dbFirstSeg = car(lSegLines)) &&
		     car(dbFirstSeg->startEnd)
			boxObj = dbFirstSeg->bBox
			sTemp = nth(1 parseString(or(dbFirstSeg->layer "") "/"))
			lObjLayers = if(sTemp then
				list(strcat("ETCH/" sTemp) strcat("PIN/" sTemp) strcat("VIA CLASS/" sTemp) dbFirstSeg->layer "BOARD GEOMETRY/OUTLINE")
			else
				list(or(dbFirstSeg->layer "") "BOARD GEOMETRY/OUTLINE")
			)
			netName = or(when(dbFirstSeg->net dbFirstSeg->net->name) "")
			sInfo = sprintf(nil "Net: %s" netName)
			key = boomflow_qa_fp_dedup_key(boxObj sInfo)
			unless(seen[key]
				seen[key] = t
				total++
				when(total <= maxItems
					fixable = !car(errset(cline->isFixed nil))
					emitted = boomflow_qa_emit_fp_item(
						"design_dangling_cline" "fail" sInfo
						sprintf(nil "Dangling cline on %s (Net: %s, connections < 2)." or(dbFirstSeg->layer "") netName)
						boxObj lObjLayers "" netName cline fixable total
					)
					when(fixable
						se = dbFirstSeg->startEnd
						if(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se)) then
							p1 = car(se)
							p2 = cadr(se)
							mx = (float(car(p1)) + float(car(p2))) / 2.0
							my = (float(cadr(p1)) + float(cadr(p2))) / 2.0
						else
							let((ctr)
								ctr = boomflow_qa_bbox_center(boxObj)
								mx = car(ctr)
								my = cadr(ctr)
							)
						)
						boomflow_qa_reg_dangling(car(emitted) list("cline" upperCase(or(dbFirstSeg->layer "")) mx my netName))
					)
					items = cons(cadr(emitted) items)
				)
			)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [11/30] design_dangling_via  <-  FP_QA_FUNC_DanglingVia ------------------
procedure( boomflow_qa_func_dangling_via(dsn cfg maxItems)
let((lVias etchMembers allLayers seen items total p pn connects isDangling reason boxObj sInfo key emitted xy fixable)
	lVias = or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil)
	etchMembers = boomflow_qa_ordered_etch_subclasses()
	allLayers = cons("BOARD GEOMETRY/OUTLINE"
		mapcan(lambda((l) list(sprintf(nil "VIA CLASS/%s" l) sprintf(nil "ETCH/%s" l) sprintf(nil "PIN/%s" l))) etchMembers))
	seen = makeTable("qaSeenDVia" nil)
	items = '()
	total = 0

	foreach(p lVias
		when(equal(p->objType "via")
		pn = when(p->net p->net->name)
		when(equal(pn nil) pn = "Not a Net")
		when(equal(pn "") pn = "Dummy Net")
		when(equal(p->testPoint nil)
			connects = axlDBGetConnect(p t)
			isDangling = nil
			reason = ""
			if(lessp(length(connects) 2) then
				isDangling = t
				reason = "connections < 2"
			else
				when(lessp(length(unique(getSGq(connects layer))) 2)
					isDangling = t
					reason = "connected on fewer than 2 layers"
				)
			)
			when(isDangling
				boxObj = p->bBox
				sInfo = sprintf(nil "Net: %s" pn)
				key = boomflow_qa_fp_dedup_key(boxObj sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						fixable = !car(errset(p->isFixed nil))
						emitted = boomflow_qa_emit_fp_item(
							"design_dangling_via" "fail" sInfo
							sprintf(nil "Dangling via %s (Net: %s, %s)." or(p->name "") pn reason)
							boxObj allLayers "" pn p fixable total
						)
						when(fixable && boomflow_qa_point_p(p->xy)
							xy = p->xy
							boomflow_qa_reg_dangling(car(emitted) list("via" float(car(xy)) float(cadr(xy))))
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; Helper: Port of FP_QA_FUNC_DupShape_IsConnectCline
procedure( boomflow_qa_fp_dup_shape_is_connect_cline(dbPV)
	greaterp(length(setof(s or(axlDBGetConnect(dbPV t) nil) equal(s->objType "path"))) 1)
)

; -- [12/30] design_dup_shape  <-  FP_QA_FUNC_DupShape ------------------------
procedure( boomflow_qa_func_dup_shape(dsn cfg maxItems)
let((lEtchLayers lShapes powerPat seen items total Shape lCts lCtPinVias allConnected pv boxObj sNetName sTemp lObjLayers sInfo key emitted)
	lEtchLayers = mapcar(lambda((p) strcat("ETCH/" p)) boomflow_qa_ordered_etch_subclasses())
	lShapes = or(boomflow_qa_fp_lib_get_object_list('("shapes") lEtchLayers) nil)
	powerPat = boomflow_qa_cfg_str(cfg "powerNetPattern" "GND|VCC|VDD|VSS|VEE|PWR|POWER|VBUS|VBAT|VTT|VREF|VIN|VOUT|3V3|5V|12V|24V|1V8|1V2|2V5|3P3|5P0|1P8|1P5|1P2|1P0|2P5|AGND|PGND|DGND|AVDD|DVDD|PVDD|SW|BST|PH")
	seen = makeTable("qaSeenDupShp" nil)
	items = '()
	total = 0

	foreach(Shape lShapes
		lCts = axlDBGetConnect(Shape t)
		lCtPinVias = setof(s or(lCts nil) (equal(s->objType "pin") || equal(s->objType "via")))
		; Exact semantics of `(apply 'and (mapcan (lambda (p) (list (IsConnectCline p))) lCtPinVias))`
		allConnected = t
		foreach(pv lCtPinVias
			when(allConnected && !boomflow_qa_fp_dup_shape_is_connect_cline(pv)
				allConnected = nil
			)
		)
		when(allConnected
			boxObj = or(when(lCtPinVias car(lCtPinVias)->bBox) Shape->bBox)
			sNetName = when(Shape->net Shape->net->name)
			when(sNetName && stringp(sNetName)
				unless(boomflow_qa_token_match_p(sNetName powerPat nil)
					sTemp = nth(1 parseString(or(Shape->layer "") "/"))
					lObjLayers = if(sTemp then
						list(strcat("ETCH/" sTemp) strcat("PIN/" sTemp) strcat("VIA CLASS/" sTemp) Shape->layer "BOARD GEOMETRY/OUTLINE")
					else
						list(or(Shape->layer "") "BOARD GEOMETRY/OUTLINE")
					)
					sInfo = sprintf(nil "Suspected signal net: %s" sNetName)
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"design_dup_shape" "fail" sInfo
								sprintf(nil "Copper shape on %s assigned to non-power net %s." or(Shape->layer "") sNetName)
								boxObj lObjLayers "" sNetName Shape nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [13/30] design_via_overlap  <-  Spatial Grid + Layer Span Via Overlap ----
procedure( boomflow_qa_func_via_overlap(dsn cfg maxItems)
let((lVias etchMembers nEtch etchIndexTbl idx sub lObjLayers overlapMil overlapUu cellSize
     buckets seen items total v xy span vIdx gx gy dx dy bKey aEntry bEntry cellList
     aIdx v1 ax ay aStart aEnd bIdx v2 bx by bStart bEnd dist distMil
     boxObj sInfo detail net1 net2 key emitted)
	lVias = or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil)
	etchMembers = boomflow_qa_ordered_etch_subclasses()
	nEtch = max(1 length(etchMembers))
	etchIndexTbl = makeTable("qaEtchIdx" nil)
	idx = 1
	foreach(sub etchMembers
		etchIndexTbl[upperCase(sub)] = idx
		idx++
	)
	lObjLayers = cons("BOARD GEOMETRY/OUTLINE" mapcar(lambda((p) sprintf(nil "VIA CLASS/%s" p)) etchMembers))
	overlapMil = max(0.1 boomflow_qa_cfg_float(cfg "viaOverlapMil" 4.0))
	overlapUu = boomflow_qa_mil_to_uu(overlapMil)
	cellSize = max(overlapUu boomflow_qa_mil_to_uu(1.0))
	when(cellSize <= 0.0001 cellSize = 1.0)
	buckets = makeTable("qaViaGrid" nil)
	seen = makeTable("qaSeenViaOv" nil)
	items = '()
	total = 0

	; Index every via into O(1) spatial grid cells along with its drill layer span
	vIdx = 0
	foreach(v lVias
		xy = v->xy
		when(equal(v->objType "via") && boomflow_qa_point_p(xy)
			vIdx++
			ax = float(car(xy))
			ay = float(cadr(xy))
			span = boomflow_qa_via_layer_span_idx(v etchIndexTbl nEtch)
			gx = floor(ax / cellSize)
			gy = floor(ay / cellSize)
			bKey = sprintf(nil "%d,%d" gx gy)
			buckets[bKey] = cons(list(vIdx v ax ay car(span) cadr(span) gx gy) buckets[bKey])
		)
	)

	; Inspect 3x3 neighbor cells for exact or near-overlapping vias with overlapping drill layer span
	foreach(bKey buckets
		foreach(aEntry buckets[bKey]
			aIdx = nth(0 aEntry)
			v1 = nth(1 aEntry)
			ax = nth(2 aEntry)
			ay = nth(3 aEntry)
			aStart = nth(4 aEntry)
			aEnd = nth(5 aEntry)
			gx = nth(6 aEntry)
			gy = nth(7 aEntry)
			for(dx -1 1
				for(dy -1 1
					cellList = buckets[sprintf(nil "%d,%d" (gx + dx) (gy + dy))]
					foreach(bEntry or(cellList nil)
						bIdx = nth(0 bEntry)
						when(bIdx > aIdx
							v2 = nth(1 bEntry)
							bx = nth(2 bEntry)
							by = nth(3 bEntry)
							bStart = nth(4 bEntry)
							bEnd = nth(5 bEntry)
							; Skip non-overlapping stacked blind/buried vias (disjoint layer spans)
							when(!(aEnd < bStart || bEnd < aStart)
								dist = sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by))
								when(dist <= 0.0001 || lessp(dist overlapUu)
									boxObj = or(boomflow_qa_fp_lib_bbox_union(list(v1->bBox v2->bBox)) v2->bBox v1->bBox)
									net1 = or(when(v1->net v1->net->name) "")
									net2 = or(when(v2->net v2->net->name) "")
									distMil = boomflow_qa_uu_to_mil(dist)
									if(equal(net1 net2) then
										sInfo = sprintf(nil "Net: %s" net1)
									else
										sInfo = sprintf(nil "Net: %s / %s" net1 net2)
									)
									key = sprintf(nil "%d:%d" aIdx bIdx)
									unless(seen[key]
										seen[key] = t
										total++
										when(total <= maxItems
											if(dist <= 0.0001 && equal(net1 net2) then
												detail = sprintf(nil "Overlapping vias at identical coordinate on net %s." net1)
											else
												if(equal(net1 net2) then
													detail = sprintf(nil "Near-overlapping vias on net %s (dist=%.2f mil < %.2f mil)." net1 distMil overlapMil)
												else
													detail = sprintf(nil "Near-overlapping vias across nets %s / %s (dist=%.2f mil < %.2f mil)." net1 net2 distMil overlapMil)
												)
											)
											emitted = boomflow_qa_emit_fp_item(
												"design_via_overlap" "fail" sInfo detail
												boxObj lObjLayers "" net1 list(v1 v2) nil total
											)
											items = cons(cadr(emitted) items)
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
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [14/30] design_short_cline  <-  FP_QA_FUNC_ShortCline --------------------
procedure( boomflow_qa_func_short_cline(dsn cfg maxItems)
let((lClines hasLenFn seen items total seg fLength w fWidthMax fWidthMin lConObj boxObj sTemp lObjLayers sInfo netName key emitted)
	lClines = or(boomflow_qa_fp_lib_get_object_list('("CLINESEGS") nil) nil)
	hasLenFn = isCallable('axlDBGetLength)
	seen = makeTable("qaSeenShortCl" nil)
	items = '()
	total = 0

	foreach(seg lClines
		fLength = if(hasLenFn then
			float(axlDBGetLength(seg))
		else
			float(axlMPythag(nth(0 seg->startEnd) nth(1 seg->startEnd)))
		)
		w = float(or(seg->width 0.0))
		fWidthMax = w / 2.0
		fWidthMin = w / 20.0
		lConObj = setof(p or(axlDBGetConnect(seg t) nil) (equal(p->objType "pin") || equal(p->objType "via")))
		when(lessp(fLength fWidthMax) && null(lConObj) && greaterp(fLength fWidthMin)
			boxObj = seg->bBox
			sTemp = nth(1 parseString(or(seg->layer "") "/"))
			lObjLayers = if(sTemp then
				list(strcat("ETCH/" sTemp) strcat("PIN/" sTemp) strcat("VIA CLASS/" sTemp) seg->layer "BOARD GEOMETRY/OUTLINE")
			else
				list(or(seg->layer "") "BOARD GEOMETRY/OUTLINE")
			)
			netName = or(when(seg->net seg->net->name) "")
			sInfo = sprintf(nil "Net: %s" netName)
			key = boomflow_qa_fp_dedup_key(boxObj sInfo)
			unless(seen[key]
				seen[key] = t
				total++
				when(total <= maxItems
					emitted = boomflow_qa_emit_fp_item(
						"design_short_cline" "fail" sInfo
						sprintf(nil "Short cline segment (len=%.4f, width/20=%.4f..width/2=%.4f) on %s." fLength fWidthMin fWidthMax or(seg->layer ""))
						boxObj lObjLayers "" netName seg nil total
					)
					items = cons(cadr(emitted) items)
				)
			)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [15/30] design_anti_etch_via  <-  FP_QA_FUNC_AntiEtch_Via ----------------
procedure( boomflow_qa_func_anti_etch_via(dsn cfg maxItems)
let((lPinVia marginMil addMargin seen items total v def drill drillVal vd vclist vr vs vx vy
     vp1 vp2 vp3 vp4 vp5 vp6 vp7 vp8 s boxObj sub sVlayer lObjLayers sInfo netName key emitted)
	lPinVia = or(boomflow_qa_fp_lib_get_object_list('("VIAS" "PINS") nil) nil)
	marginMil = max(0.5 boomflow_qa_cfg_float(cfg "antiEtchMarginMil" 6.0))
	addMargin = boomflow_qa_mil_to_uu(marginMil)
	seen = makeTable("qaSeenAntiEtch" nil)
	items = '()
	total = 0

	foreach(v lPinVia
		when(member(v->objType '("via" "pin"))
		def = v->definition
		drill = when(def def->drillDiameter)
		drillVal = if(numberp(drill) then float(drill) else 0.0)
		vd = drillVal + float(addMargin)
		when(greaterp(vd 0.0) && boomflow_qa_point_p(v->xy)
			vclist = mapcan(lambda((s)
				when(equal(s->objType "shape") && axlIsLayerNegative(s->layer)
					list(s)
				)
			) or(axlDBGetConnect(v t) nil))
			when(vclist
				vr = vd / 2.0
				vs = vr * sqrt(2.0) * 0.5
				vx = float(xCoord(v->xy))
				vy = float(yCoord(v->xy))
				vp1 = list(vx + vr vy)
				vp2 = list(vx + vs vy + vs)
				vp3 = list(vx vy + vr)
				vp4 = list(vx - vs vy + vs)
				vp5 = list(vx - vr vy)
				vp6 = list(vx - vs vy - vs)
				vp7 = list(vx vy - vr)
				vp8 = list(vx + vs vy - vs)
				foreach(s vclist
					unless(axlGeoPointInShape(vp1 s t) && axlGeoPointInShape(vp2 s t) &&
					       axlGeoPointInShape(vp3 s t) && axlGeoPointInShape(vp4 s t) &&
					       axlGeoPointInShape(vp5 s t) && axlGeoPointInShape(vp6 s t) &&
					       axlGeoPointInShape(vp7 s t) && axlGeoPointInShape(vp8 s t)
						boxObj = v->bBox
						sub = nth(1 parseString(or(s->layer "") "/"))
						sVlayer = when(sub strcat("VIA CLASS/" sub))
						if(sVlayer then
							lObjLayers = list(s->layer sVlayer)
						else
							lObjLayers = list(s->layer "VIA CLASS/TOP" "VIA CLASS/BOTTOM")
						)
						netName = or(when(v->net v->net->name) "")
						sInfo = sprintf(nil "Net: %s" netName)
						key = boomflow_qa_fp_dedup_key(boxObj sInfo)
						unless(seen[key]
							seen[key] = t
							total++
							when(total <= maxItems
								emitted = boomflow_qa_emit_fp_item(
									"design_anti_etch_via" "fail" sInfo
									sprintf(nil "Negative plane thermal/drill crosses anti-etch boundary on %s." or(s->layer ""))
									boxObj lObjLayers "" netName v nil total
								)
								items = cons(cadr(emitted) items)
							)
						)
					)
				)
			)
		)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [16/30] design_invalid_symbol  <-  FP_QA_FUNC_InvalidSymbol --------------
procedure( boomflow_qa_func_invalid_symbol(dsn cfg maxItems)
let((lSymbols lCompName pkgTbl p seen items total sym boxObj lObjLayers sInfo key emitted)
	lSymbols = or(dsn->symbols nil)
	lCompName = unique(getSGq(or(dsn->components nil) package))
	pkgTbl = makeTable("qaCompPkg" nil)
	foreach(p lCompName
		when(p pkgTbl[p] = t)
	)
	seen = makeTable("qaSeenInvSym" nil)
	items = '()
	total = 0

	foreach(sym lSymbols
		when(sym && sym->name && equal(sym->refdes nil) && pkgTbl[sym->name]
			boxObj = boomflow_qa_fp_lib_get_sym_box(sym)
			if(sym->isMirrored then
				lObjLayers = '("BOARD GEOMETRY/OUTLINE" "REF DES/SILKSCREEN_BOTTOM" "PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM")
			else
				lObjLayers = '("BOARD GEOMETRY/OUTLINE" "REF DES/SILKSCREEN_TOP" "PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP")
			)
			sInfo = sprintf(nil "Package: %s" sym->name)
			key = boomflow_qa_fp_dedup_key(boxObj sInfo)
			unless(seen[key]
				seen[key] = t
				total++
				when(total <= maxItems
					emitted = boomflow_qa_emit_fp_item(
						"design_invalid_symbol" "fail" sInfo
						sprintf(nil "Unassigned symbol instance '%s' matches a component package but lacks RefDes." sym->name)
						boxObj lObjLayers "" "" sym nil total
					)
					items = cons(cadr(emitted) items)
				)
			)
		)
	)
	list("design" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [17/30] electrical_single_net  <-  FP_QA_FUNC_SingleNet ------------------
procedure( boomflow_qa_func_single_net(dsn cfg maxItems)
let((lNets ignoreNetPat seen items total n noRat lPins pin boxObj lObjLayers sInfo netName ref key emitted)
	lNets = or(dsn->nets nil)
	ignoreNetPat = boomflow_qa_cfg_str(cfg "ignoreSingleNetPattern" "NC|TP|TEST|UNUSED|DUMMY|RSV|RSVD")
	seen = makeTable("qaSeenSNet" nil)
	items = '()
	total = 0

	foreach(n lNets
		noRat = car(errset(when(n->property n->property->NO_RAT) nil))
		when(!axlIsDummyNet(n) && !noRat
			lPins = axlPinsOfNet(n 'pins)
			when(leqp(length(lPins) 1) && car(lPins)
				pin = car(lPins)
				netName = or(when(pin->net pin->net->name) n->name "")
				boxObj = pin->bBox
				when(!boomflow_qa_token_match_p(netName ignoreNetPat t) &&
				     boomflow_qa_bbox_p(boxObj) && nequal(nth(0 boxObj) nth(1 boxObj))
					if(pin->isMirrored then
						lObjLayers = '("PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/OUTLINE")
					else
						lObjLayers = '("PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP" "BOARD GEOMETRY/OUTLINE")
					)
					ref = or(when(pin->component pin->component->name) when(pin->parent pin->parent->refdes) "")
					sInfo = sprintf(nil "Net: %s" netName)
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"electrical_single_net" "fail" sInfo
								sprintf(nil "Single-pin net %s connected only to %s.%s." netName ref sprintf(nil "%s" or(pin->number "")))
								boxObj lObjLayers ref netName pin nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("electrical" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [18/30] electrical_single_pin_comp  <-  FP_QA_FUNC_SinglePinComp ---------
procedure( boomflow_qa_func_single_pin_comp(dsn cfg maxItems)
let((lSymbols seen items total s nlist boxObj lObjLayers sInfo ref key emitted)
	lSymbols = or(dsn->symbols nil)
	seen = makeTable("qaSeenSPComp" nil)
	items = '()
	total = 0

	foreach(s lSymbols
		when(s && greaterp(length(or(s->pins nil)) 1)
			nlist = setof(p s->pins !axlIsDummyNet(p->net))
			when(equal(length(nlist) 1)
				boxObj = boomflow_qa_fp_lib_get_sym_box(s t)
				if(s->isMirrored then
					lObjLayers = '("PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/OUTLINE")
				else
					lObjLayers = '("PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP" "BOARD GEOMETRY/OUTLINE")
				)
				ref = or(s->refdes "")
				sInfo = sprintf(nil "Component: %s" ref)
				key = boomflow_qa_fp_dedup_key(boxObj sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						emitted = boomflow_qa_emit_fp_item(
							"electrical_single_pin_comp" "fail" sInfo
							sprintf(nil "Multi-pin component %s (%d pins) has only 1 non-dummy net pin connected." ref length(s->pins))
							boxObj lObjLayers ref or(when(car(nlist)->net car(nlist)->net->name) "") s nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	list("electrical" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [19/30] process_via_kind  <-  FP_QA_FUNC_ViaKind (Through vs BB split) ---
procedure( boomflow_qa_func_via_kind(dsn cfg maxItems)
let((lVias maxTypes diaTbl thrDiaTbl bbDiaTbl nameCountTbl nameDiaTbl nameThroughTbl
     lViasDia thrDias bbDias v def dName dia diaKey isThr k
     metricsParts metricsJson items total id idx)
	lVias = or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil)
	maxTypes = max(1 boomflow_qa_cfg_int(cfg "maxViaTypes" 2))
	diaTbl = makeTable("qaViaDia" nil)
	thrDiaTbl = makeTable("qaViaThrDia" nil)
	bbDiaTbl = makeTable("qaViaBbDia" nil)
	nameCountTbl = makeTable("qaViaCnt" 0)
	nameDiaTbl = makeTable("qaViaNDia" 0.0)
	nameThroughTbl = makeTable("qaViaNThr" t)
	foreach(v lVias
		when(equal(v->objType "via")
			def = v->definition
			when(def
				dName = or(def->name "")
				dia = float(or(def->drillDiameter 0.0))
				diaKey = sprintf(nil "%.6f" dia)
				isThr = if(car(errset(v->isThrough nil)) then t else nil)
				diaTbl[diaKey] = t
				if(isThr then
					thrDiaTbl[diaKey] = t
				else
					bbDiaTbl[diaKey] = t
				)
				nameCountTbl[dName] = (nameCountTbl[dName] || 0) + 1
				nameDiaTbl[dName] = dia
				nameThroughTbl[dName] = isThr
			)
		)
	)
	lViasDia = '()
	foreach(k diaTbl lViasDia = cons(k lViasDia))
	thrDias = '()
	foreach(k thrDiaTbl thrDias = cons(k thrDias))
	bbDias = '()
	foreach(k bbDiaTbl bbDias = cons(k bbDias))

	metricsParts = '()
	foreach(dName nameCountTbl
		metricsParts = cons(
			sprintf(nil "{\"name\":%s,\"count\":%d,\"drill\":%.4f,\"through\":%s}"
				boomflow_qa_json_str(dName) nameCountTbl[dName] nameDiaTbl[dName]
				boomflow_qa_json_bool(nameThroughTbl[dName]))
			metricsParts
		)
	)
	metricsJson = strcat(
		"{\"drillTypeCount\":" boomflow_qa_json_int(length(lViasDia))
		",\"throughDrillTypeCount\":" boomflow_qa_json_int(length(thrDias))
		",\"bbDrillTypeCount\":" boomflow_qa_json_int(length(bbDias))
		",\"maxViaTypes\":" boomflow_qa_json_int(maxTypes)
		",\"viaTypes\":[" buildString(metricsParts ",") "]}"
	)
	if(leqp(length(thrDias) maxTypes) then
		list("process" "pass" 0 '() metricsJson)
	else
		items = '()
		total = 0
		idx = 0
		foreach(dName nameCountTbl
			when(nameThroughTbl[dName]
				idx++
				total++
				when(total <= maxItems
					id = sprintf(nil "process_via_kind:%s" dName)
					items = cons(boomflow_qa_make_item_json(
						id "process_via_kind" "fail"
						sprintf(nil "VIA: %s  Drill: %.4f (x%d)" dName nameDiaTbl[dName] nameCountTbl[dName])
						sprintf(nil "Design has %d distinct through-hole via drill diameters (> %d). Padstack %s drill=%.4f, count=%d."
							length(thrDias) maxTypes dName nameDiaTbl[dName] nameCountTbl[dName])
						"" "" "" 0.0 0.0 nil nil
					) items)
				)
			)
		)
		list("process" "fail" total items metricsJson)
	)
)
)

; Helper for FP_QA_FUNC_EtchOnSolder (one side: TOP or BOTTOM)
procedure( boomflow_qa_fp_etch_on_solder_side(sideStr solderLayers seen items total maxItems)
let((pad1mil etchLayer viaLayer pinLayer lSolder p bb tb old_lx old_ly old_rx old_ry
     s lSelect lPinVia pv pvLayer pv_poly lEtch mask_poly isTextMask etch etch_poly ok_poly
     boxObj pLayer lObjLayers sInfo netName key emitted outItems)
	outItems = items
	pad1mil = axlMKSConvert(1.0 "MILS")
	etchLayer = strcat("ETCH/" sideStr)
	viaLayer = strcat("VIA CLASS/" sideStr)
	pinLayer = strcat("PIN/" sideStr)
	lSolder = or(boomflow_qa_fp_lib_get_object_list('("SHAPES" "LINESEGS" "TEXT") solderLayers) nil)

	foreach(p lSolder
		pLayer = or(when(stringp(p->layer) p->layer) "")
		unless(boomflow_qa_is_non_content_artwork_layer(pLayer)
			isTextMask = equal(p->objType "text")
			mask_poly = if(isTextMask then nil else car(errset(axlPolyFromDB(p) nil)))
			tb = when(isTextMask boomflow_qa_fp_lib_get_text_box(p))
			bb = if(isTextMask then or(tb p->bBox) else p->bBox)
			when((mask_poly || isTextMask) && boomflow_qa_bbox_p(bb)
				old_lx = xCoord(lowerLeft(bb)) - pad1mil
				old_ly = yCoord(lowerLeft(bb)) - pad1mil
				old_rx = xCoord(upperRight(bb)) + pad1mil
				old_ry = yCoord(upperRight(bb)) + pad1mil
				axlVisibleDesign(nil)
				foreach(s list(etchLayer viaLayer pinLayer)
					when(axlIsLayer(s) axlVisibleLayer(s t))
				)
				axlSetFindFilter(?enabled '("noall" "CLINESEGS" "SHAPES" "VIAS" "PINS") ?onButtons '("noall" "CLINESEGS" "SHAPES" "VIAS" "PINS"))
				axlSingleSelectBox(list(list(old_lx old_ly) list(old_rx old_ry)))
				lSelect = axlGetSelSet()
				axlClearSelSet()
				when(lSelect
					lObjLayers = append(
						if(strlen(pLayer) > 0 then cons(pLayer remove(pLayer solderLayers)) else solderLayers)
						list(etchLayer viaLayer pinLayer "BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE")
					)
					lPinVia = setof(s lSelect (equal(s->objType "pin") || equal(s->objType "via")))
					when(lPinVia
						foreach(pv lPinVia
							when(boomflow_qa_bbox_p(pv->bBox)
								ok_poly = nil
								if(mask_poly then
									pvLayer = if(equal(pv->objType "pin") then pinLayer else viaLayer)
									pv_poly = car(errset(axlPolyFromDB(pv ?layer pvLayer ?padType 'REGULAR) nil))
									when(pv_poly
										ok_poly = car(errset(axlPolyOperation(pv_poly mask_poly 'AND) nil))
									)
								else
									; Text opening fallback: exact tight text box overlap check
									when(boomflow_qa_bbox_p(bb) &&
									     xCoord(lowerLeft(pv->bBox)) <= xCoord(upperRight(bb)) &&
									     xCoord(upperRight(pv->bBox)) >= xCoord(lowerLeft(bb)) &&
									     yCoord(lowerLeft(pv->bBox)) <= yCoord(upperRight(bb)) &&
									     yCoord(upperRight(pv->bBox)) >= yCoord(lowerLeft(bb))
										ok_poly = t
									)
								)
								when((ok_poly == t) || (listp(ok_poly) && axlIsPolyType(car(ok_poly)))
									boxObj = pv->bBox
									netName = or(when(pv->net pv->net->name) "")
									sInfo = sprintf(nil "Net: %s" netName)
									key = boomflow_qa_fp_dedup_key(boxObj sInfo)
									unless(seen[key]
										seen[key] = t
										total++
										when(total <= maxItems
											emitted = boomflow_qa_emit_fp_item(
												"process_etch_on_solder" "fail" sInfo
												sprintf(nil "Pin/Via exposed by soldermask opening on %s (Net: %s)." sideStr netName)
												boxObj lObjLayers "" netName pv nil total
											)
											outItems = cons(cadr(emitted) outItems)
										)
									)
								)
							)
						)
					)
					lEtch = setof(s lSelect (equal(s->objType "line") || equal(s->objType "shape")))
					when(lEtch
						foreach(etch lEtch
							ok_poly = nil
							if(mask_poly then
								etch_poly = car(errset(axlPolyFromDB(etch) nil))
								when(etch_poly
									ok_poly = car(errset(axlPolyOperation(etch_poly mask_poly 'AND) nil))
								)
							else
								when(boomflow_qa_bbox_p(etch->bBox) && boomflow_qa_bbox_p(bb) &&
								     xCoord(lowerLeft(etch->bBox)) <= xCoord(upperRight(bb)) &&
								     xCoord(upperRight(etch->bBox)) >= xCoord(lowerLeft(bb)) &&
								     yCoord(lowerLeft(etch->bBox)) <= yCoord(upperRight(bb)) &&
								     yCoord(upperRight(etch->bBox)) >= yCoord(lowerLeft(bb))
									ok_poly = t
								)
							)
							when((ok_poly == t) || (listp(ok_poly) && axlIsPolyType(car(ok_poly)))
								boxObj = or(
									when(listp(ok_poly) && axlIsPolyType(car(ok_poly)) && boomflow_qa_bbox_p(car(ok_poly)->bBox)
										car(ok_poly)->bBox
									)
									etch->bBox
								)
								netName = or(when(etch->net etch->net->name) "")
								sInfo = sprintf(nil "Net: %s" netName)
								key = boomflow_qa_fp_dedup_key(boxObj sInfo)
								unless(seen[key]
									seen[key] = t
									total++
									when(total <= maxItems
										emitted = boomflow_qa_emit_fp_item(
											"process_etch_on_solder" "fail" sInfo
											sprintf(nil "Etch copper intersects soldermask opening on %s (Net: %s)." sideStr netName)
											boxObj lObjLayers "" netName etch nil total
										)
										outItems = cons(cadr(emitted) outItems)
									)
								)
							)
						)
					)
				)
			)
		)
	)
	list(outItems total)
)
)

; -- [20/30] process_etch_on_solder  <-  FP_QA_FUNC_EtchOnSolder --------------
procedure( boomflow_qa_func_etch_on_solder(dsn cfg maxItems)
let((films solderTopLayers solderBotLayers seen items total r)
	films = boomflow_qa_fp_resolve_films(cfg)
	solderTopLayers = boomflow_qa_fp_get_artwork_layers(nth(0 films) t)
	solderBotLayers = boomflow_qa_fp_get_artwork_layers(nth(1 films) t)
	seen = makeTable("qaSeenEtchSm" nil)
	items = '()
	total = 0

	when(solderTopLayers
		r = boomflow_qa_fp_etch_on_solder_side("TOP" solderTopLayers seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	when(solderBotLayers
		r = boomflow_qa_fp_etch_on_solder_side("BOTTOM" solderBotLayers seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; Helper for FP_QA_FUNC_CheckSilkWidth (one side)
procedure( boomflow_qa_fp_check_silk_width_side(silkLayers minWidth seen items total maxItems)
let((lSelect s boxObj shape_box shape_width shape_height temp text_photoWidth lObjLayers sInfo key emitted outItems)
	outItems = items
	lSelect = or(boomflow_qa_fp_lib_get_object_list('("LINESEGS" "SHAPES" "TEXT") silkLayers) nil)
	foreach(s lSelect
		when(equal(s->objType "line")
			when(numberp(s->width) && lessp(s->width minWidth)
				boxObj = s->bBox
				lObjLayers = list(s->layer "BOARD GEOMETRY/OUTLINE")
				sInfo = sprintf(nil "Width: %.4f" float(s->width))
				key = boomflow_qa_fp_dedup_key(boxObj sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						emitted = boomflow_qa_emit_fp_item(
							"process_check_silk_width" "fail" sInfo
							sprintf(nil "Silkscreen line width %.4f < min %.4f on %s." float(s->width) float(minWidth) or(s->layer ""))
							boxObj lObjLayers "" "" s nil total
						)
						outItems = cons(cadr(emitted) outItems)
					)
				)
			)
		)
		when(equal(s->objType "shape")
			shape_box = s->bBox
			when(boomflow_qa_bbox_p(shape_box)
				shape_width = xCoord(upperRight(shape_box)) - xCoord(lowerLeft(shape_box))
				shape_height = yCoord(upperRight(shape_box)) - yCoord(lowerLeft(shape_box))
				when(lessp(shape_width minWidth) || lessp(shape_height minWidth)
					boxObj = shape_box
					lObjLayers = list(s->layer "BOARD GEOMETRY/OUTLINE")
					sInfo = sprintf(nil "Width: %.4f" float(min(shape_width shape_height)))
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"process_check_silk_width" "fail" sInfo
								sprintf(nil "Silkscreen shape min dimension %.4f < min %.4f on %s." float(min(shape_width shape_height)) float(minWidth) or(s->layer ""))
								boxObj lObjLayers "" "" s nil total
							)
							outItems = cons(cadr(emitted) outItems)
						)
					)
				)
			)
		)
		when(equal(s->objType "text")
			when(s->textBlock
				temp = car(errset(axlGetParam(strcat("paramTextBlock:" s->textBlock)) nil))
				text_photoWidth = when(temp temp->photoWidth)
				when(numberp(text_photoWidth) && lessp(text_photoWidth minWidth)
					boxObj = s->bBox
					lObjLayers = list(s->layer "BOARD GEOMETRY/OUTLINE")
					sInfo = sprintf(nil "Width: %.4f" float(text_photoWidth))
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"process_check_silk_width" "fail" sInfo
								sprintf(nil "Silkscreen text '%s' photoWidth %.4f < min %.4f on %s." or(s->text "") float(text_photoWidth) float(minWidth) or(s->layer ""))
								boxObj lObjLayers "" "" s nil total
							)
							outItems = cons(cadr(emitted) outItems)
						)
					)
				)
			)
		)
	)
	list(outItems total)
)
)

; -- [21/30] process_check_silk_width  <-  FP_QA_FUNC_CheckSilkWidth ----------
procedure( boomflow_qa_func_check_silk_width(dsn cfg maxItems)
let((minMil minWidth films silkTopLayers silkBotLayers seen items total r)
	minMil = boomflow_qa_cfg_float(cfg "silkMinWidthMil" 4.0)
	minWidth = axlMKSConvert(minMil "mils")
	films = boomflow_qa_fp_resolve_films(cfg)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) t)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) t)
	seen = makeTable("qaSeenSilkW" nil)
	items = '()
	total = 0

	when(silkTopLayers
		r = boomflow_qa_fp_check_silk_width_side(silkTopLayers minWidth seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	when(silkBotLayers
		r = boomflow_qa_fp_check_silk_width_side(silkBotLayers minWidth seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; Helper for FP_QA_FUNC_TextDirection (one side)
procedure( boomflow_qa_fp_text_direction_side(silkLayers seen items total maxItems)
let((lPass lSelectText rt fTextRotation text bad boxObj sInfo key emitted outItems)
	outItems = items
	lPass = '("o" "0" "+" "-" "O")
	lSelectText = or(boomflow_qa_fp_lib_get_object_list('("TEXT") silkLayers) nil)
	foreach(rt lSelectText
		fTextRotation = float(or(rt->rotation 0.0))
		text = or(rt->text "")
		bad = if(equal(rt->isMirrored nil) then
			(greaterp(fTextRotation 90.0) && leqp(fTextRotation 270.0))
		else
			(geqp(fTextRotation 90.0) && lessp(fTextRotation 270.0))
		)
		when(bad && !member(text lPass)
			boxObj = rt->bBox
			sInfo = sprintf(nil "Text: %s" text)
			key = boomflow_qa_fp_dedup_key(boxObj sInfo)
			unless(seen[key]
				seen[key] = t
				total++
				when(total <= maxItems
					emitted = boomflow_qa_emit_fp_item(
						"process_text_direction" "fail" sInfo
						sprintf(nil "Silkscreen text '%s' rotation=%.1f deg (mirrored=%L) on %s." text fTextRotation rt->isMirrored or(rt->layer ""))
						boxObj silkLayers text "" rt nil total
					)
					outItems = cons(cadr(emitted) outItems)
				)
			)
		)
	)
	list(outItems total)
)
)

; -- [22/30] process_text_direction  <-  FP_QA_FUNC_TextDirection -------------
procedure( boomflow_qa_func_text_direction(dsn cfg maxItems)
let((films silkTopLayers silkBotLayers seen items total r)
	films = boomflow_qa_fp_resolve_films(cfg)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) t)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) t)
	seen = makeTable("qaSeenTxtDir" nil)
	items = '()
	total = 0

	when(silkTopLayers
		r = boomflow_qa_fp_text_direction_side(silkTopLayers seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	when(silkBotLayers
		r = boomflow_qa_fp_text_direction_side(silkBotLayers seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [23/30] process_refdes_no_same_layer  <-  FP_QA_FUNC_RefdesNoSameLayer -
procedure( boomflow_qa_func_refdes_no_same_layer(dsn cfg maxItems)
let((lComps seen items total sym lRef ref boxObj lObjLayers sInfo key emitted)
	lComps = or(dsn->symbols nil)
	seen = makeTable("qaSeenRefLyr" nil)
	items = '()
	total = 0

	foreach(sym lComps
		when(sym
			lRef = setof(rt or(axlDBGetAttachedText(sym) nil) (stringp(rt->layer) && index(rt->layer "REF DES")))
			foreach(ref lRef
				when(nequal(ref->mirrorType sym->mirrorType) ||
				     (index(ref->layer "TOP") && sym->isMirrored) ||
				     (index(ref->layer "BOTTOM") && !sym->isMirrored)
					boxObj = ref->bBox
					if(sym->isMirrored then
						lObjLayers = list(ref->layer "PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/OUTLINE")
					else
						lObjLayers = list(ref->layer "PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP" "BOARD GEOMETRY/OUTLINE")
					)
					sInfo = sprintf(nil "Component: %s" or(ref->text ""))
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"process_refdes_no_same_layer" "fail" sInfo
								sprintf(nil "RefDes '%s' on %s mismatches symbol side/mirror." or(ref->text "") or(ref->layer ""))
								boxObj lObjLayers or(ref->text "") "" ref nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; Helper: Port of FP_QA_FUNC_LineToPinAcute_NG
procedure( boomflow_qa_fp_line_to_pin_acute_ng(poly @optional (maxDeg 50.0))
prog((lSegs i bFind pa pb pc a b c mycos fAngle)
	bFind = nil
	lSegs = when(poly poly->vertices)
	when(lSegs && length(lSegs) >= 3
		for(i 0 (length(lSegs) - 3)
			pb = car(nth(i lSegs))
			pa = car(nth(i + 1 lSegs))
			pc = car(nth(i + 2 lSegs))
			when(pa && pb && pc && nequal(pa pb) && nequal(pb pc) && nequal(pa pc)
				a = axlDistance(pb pc)
				b = axlDistance(pa pc)
				c = axlDistance(pa pb)
				if(b <= 0.0 || c <= 0.0 || equal(car(errset(axlLineSlope(list(pa pb)) nil)) car(errset(axlLineSlope(list(pa pc)) nil))) then
					fAngle = 0.0
				else
					mycos = ((b * b) + (c * c) - (a * a)) / (2.0 * b * c)
					fAngle = boomflow_qa_safe_acos_deg(mycos)
				)
				when(greaterp(fAngle 1.0) && lessp(fAngle float(maxDeg))
					bFind = t
				)
			)
		)
	)
	return(bFind)
)
)

; -- [24/30] process_line_to_pin_acute  <-  FP_QA_FUNC_LineToPinAcute ---------
procedure( boomflow_qa_func_line_to_pin_acute(dsn cfg maxItems)
let((lSymbols maxDeg seen items total s p lConnects pc polyPin polyCline polyRes boxObj lObjLayers sInfo netName ref key emitted found)
	lSymbols = or(dsn->symbols nil)
	maxDeg = max(5.0 min(89.0 boomflow_qa_cfg_float(cfg "lineToPinAcuteDeg" 50.0)))
	seen = makeTable("qaSeenPinAc" nil)
	items = '()
	total = 0

	foreach(s lSymbols
		foreach(p or(s->pins nil)
			when(equal(p->isThrough nil)
				lConnects = axlDBGetConnect(p nil)
				when(lConnects
					found = nil
					foreach(pc lConnects
						unless(found
							polyPin = car(errset(axlPolyFromDB(p ?layer pc->layer) nil))
							polyCline = car(errset(axlPolyFromDB(pc ?endCapType 'OCTAGON) nil))
							when(polyPin && polyCline
								polyRes = car(errset(axlPolyOperation(polyPin polyCline 'OR) nil))
								when(polyRes && car(polyRes) && boomflow_qa_fp_line_to_pin_acute_ng(car(polyRes) maxDeg)
									found = t
									boxObj = p->bBox
									if(p->isMirrored then
										lObjLayers = '("ETCH/BOTTOM" "PIN/BOTTOM" "VIA CLASS/BOTTOM" "BOARD GEOMETRY/OUTLINE")
									else
										lObjLayers = '("ETCH/TOP" "PIN/TOP" "VIA CLASS/TOP" "BOARD GEOMETRY/OUTLINE")
									)
									netName = or(when(p->net p->net->name) "")
									ref = or(when(p->component p->component->name) s->refdes "")
									sInfo = sprintf(nil "Net: %s" netName)
									key = boomflow_qa_fp_dedup_key(boxObj sInfo)
									unless(seen[key]
										seen[key] = t
										total++
										when(total <= maxItems
											emitted = boomflow_qa_emit_fp_item(
												"process_line_to_pin_acute" "fail" sInfo
												sprintf(nil "Acute trace exit (< %.1f deg) at SMD pin %s.%s (Net: %s)." maxDeg ref sprintf(nil "%s" or(p->number "")) netName)
												boxObj lObjLayers ref netName p nil total
											)
											items = cons(cadr(emitted) items)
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
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; Helper for FP_QA_FUNC_TextToSolderMask (one side — Phase 2 precision upgrade)
; Applies Tait autosilkUtils Soldered-Pads-Only PTH filtering, configurable clearance,
; 0.2 mil tolerance, and exact polygon intersection against circular/shaped soldermask openings.
procedure( boomflow_qa_fp_text_to_solder_side(silkLayers solderLayers sideStr clearUu tolUu solderedPadsOnly seen items total maxItems)
let((lSelect p boxText searchBox s lSelectRes filtered smObj sym isHit txtPoly
     smPolys smLyr hitPoly hitObj lObjLayers sInfo detail clearMil key emitted outItems)
	outItems = items
	clearMil = boomflow_qa_uu_to_mil(clearUu)
	lSelect = or(boomflow_qa_fp_lib_get_object_list('("TEXT") silkLayers) nil)
	when(lSelect
		foreach(p lSelect
			boxText = boomflow_qa_fp_lib_get_text_box(p)
			when(boomflow_qa_bbox_p(boxText)
				searchBox = if(greaterp(clearUu 0.0) then
					list(
						list(float(caar(boxText)) - clearUu float(cadar(boxText)) - clearUu)
						list(float(caadr(boxText)) + clearUu float(cadadr(boxText)) + clearUu)
					)
				else
					boxText
				)
				axlVisibleDesign(nil)
				foreach(s solderLayers
					when(axlIsLayer(s) axlVisibleLayer(s t))
				)
				axlSetFindFilter(?enabled '("noall" "PINS" "VIAS" "SHAPES" "LINESEGS" "TEXT") ?onButtons '("noall" "PINS" "VIAS" "SHAPES" "LINESEGS" "TEXT"))
				axlSingleSelectBox(searchBox)
				lSelectRes = axlGetSelSet()
				axlClearSelSet()
				when(lSelectRes
					; Optional Tait autosilkUtils rule: for PTH pins, only inspect the soldered (opposite) side
					if(solderedPadsOnly then
						filtered = '()
						foreach(smObj lSelectRes
							if(equal(car(errset(smObj->objType nil)) "pin") && car(errset(smObj->isThrough nil)) then
								sym = car(errset(smObj->parent nil))
								when(!sym ||
								     (equal(sideStr "BOTTOM") && !car(errset(sym->isMirrored nil))) ||
								     (equal(sideStr "TOP") && car(errset(sym->isMirrored nil)))
									filtered = cons(smObj filtered)
								)
							else
								filtered = cons(smObj filtered)
							)
						)
						lSelectRes = reverse(filtered)
					)
					when(lSelectRes
						; Build exact text polygon with clearance / 0.2 mil tolerance
						txtPoly = boomflow_qa_bbox_to_poly(boxText (clearUu - tolUu))
						isHit = nil
						hitObj = nil
						foreach(smObj lSelectRes
							unless(isHit
								smLyr = cond(
									(equal(car(errset(smObj->objType nil)) "pin")
										strcat("PIN/SOLDERMASK_" sideStr))
									(equal(car(errset(smObj->objType nil)) "via")
										strcat("VIA CLASS/SOLDERMASK_" sideStr))
									(t or(car(errset(smObj->layer nil)) ""))
								)
								smPolys = when(stringp(smLyr) && strlen(smLyr) > 0
									car(errset(axlPolyFromDB(smObj ?layer smLyr) nil))
								)
								if(txtPoly && smPolys then
									hitPoly = car(errset(axlPolyOperation(txtPoly smPolys 'AND) nil))
									when(boomflow_qa_poly_has_area(hitPoly 0.0)
										isHit = t
										hitObj = smObj
									)
								else
									; Fallback for text/line objects where axlPolyFromDB may return nil
									when(boomflow_qa_bbox_p(car(errset(smObj->bBox nil)))
										when(lessp(boomflow_qa_bbox_gap(boxText smObj->bBox) max(0.0 (clearUu - tolUu)))
											isHit = t
											hitObj = smObj
										)
									)
								)
							)
						)
						when(isHit
							lObjLayers = append(silkLayers solderLayers)
							sInfo = sprintf(nil "Text: %s" or(p->text ""))
							key = boomflow_qa_fp_dedup_key(boxText sInfo)
							unless(seen[key]
								seen[key] = t
								total++
								when(total <= maxItems
									detail = if(greaterp(clearMil 0.05) then
										sprintf(nil "Silkscreen text '%s' violates %.1f mil clearance to soldermask opening (%s)."
											or(p->text "") clearMil or(p->layer ""))
									else
										sprintf(nil "Silkscreen text '%s' overlaps soldermask opening (%s)."
											or(p->text "") or(p->layer ""))
									)
									emitted = boomflow_qa_emit_fp_item(
										"process_text_to_solder_mask" "fail" sInfo detail
										boxText lObjLayers or(p->text "") ""
										if(hitObj then list(p hitObj) else p) nil total
									)
									outItems = cons(cadr(emitted) outItems)
								)
							)
						)
					)
				)
			)
		)
	)
	list(outItems total)
)
)

; -- [25/40] process_text_to_solder_mask  <-  FP_QA + autosilkUtils precision -
procedure( boomflow_qa_func_text_to_solder_mask(dsn cfg maxItems)
let((films solderTopLayers solderBotLayers silkTopLayers silkBotLayers
     clearMil clearUu tolUu solderedPadsOnly seen items total r)
	films = boomflow_qa_fp_resolve_films(cfg)
	solderTopLayers = boomflow_qa_fp_get_artwork_layers(nth(0 films) t)
	solderBotLayers = boomflow_qa_fp_get_artwork_layers(nth(1 films) t)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) t)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) t)
	clearMil = max(0.0 boomflow_qa_cfg_float(cfg "silkSolderClearMil" 0.0))
	clearUu = boomflow_qa_mil_to_uu(clearMil)
	tolUu = boomflow_qa_mil_to_uu(0.2)
	solderedPadsOnly = boomflow_qa_cfg_bool(cfg "silkSolderedPadsOnly" t)
	seen = makeTable("qaSeenTxtSm" nil)
	items = '()
	total = 0

	when(silkTopLayers && solderTopLayers
		r = boomflow_qa_fp_text_to_solder_side(silkTopLayers solderTopLayers "TOP" clearUu tolUu solderedPadsOnly seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	when(silkBotLayers && solderBotLayers
		r = boomflow_qa_fp_text_to_solder_side(silkBotLayers solderBotLayers "BOTTOM" clearUu tolUu solderedPadsOnly seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; -- [26/30] process_text_mirror  <-  FP_QA_FUNC_TextMirror -------------------
procedure( boomflow_qa_func_text_mirror(dsn cfg maxItems)
let((films silkTopLayers silkBotLayers lPass lSelectText s text boxObj lObjLayers sInfo key seen items total emitted)
	films = boomflow_qa_fp_resolve_films(cfg)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) t)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) t)
	lPass = '("o" "0" "+" "-" "O" "A" "W" "M" "T")
	seen = makeTable("qaSeenTxtMir" nil)
	items = '()
	total = 0

	when(silkTopLayers
		lSelectText = or(boomflow_qa_fp_lib_get_object_list('("TEXT") silkTopLayers) nil)
		foreach(s lSelectText
			when(s->isMirrored
				text = or(s->text "")
				unless(member(text lPass)
					boxObj = s->bBox
					lObjLayers = list(s->layer "BOARD GEOMETRY/OUTLINE")
					sInfo = sprintf(nil "Text: %s" text)
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"process_text_mirror" "fail" sInfo
								sprintf(nil "TOP silkscreen text '%s' is mirrored (%s)." text or(s->layer ""))
								boxObj lObjLayers text "" s nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	when(silkBotLayers
		lSelectText = or(boomflow_qa_fp_lib_get_object_list('("TEXT") silkBotLayers) nil)
		foreach(s lSelectText
			unless(s->isMirrored
				text = or(s->text "")
				unless(member(text lPass)
					boxObj = s->bBox
					lObjLayers = list(s->layer "BOARD GEOMETRY/OUTLINE")
					sInfo = sprintf(nil "Text: %s" text)
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"process_text_mirror" "fail" sInfo
								sprintf(nil "BOTTOM silkscreen text '%s' is NOT mirrored (%s)." text or(s->layer ""))
								boxObj lObjLayers text "" s nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; Helper: Port of FP_QA_FUNC_CopperRate_CalcArea
procedure( boomflow_qa_fp_copper_rate_calc_area(layer)
prog((fArea lObject p lPoly areas)
	lObject = boomflow_qa_fp_lib_get_object_list('("SHAPES" "CLINES" "PINS") list(strcat("ETCH/" layer) strcat("PIN/" layer)))
	fArea = 0.0
	when(lObject
		foreach(p lObject
			if(equal(p->objType "pin") then
				unless(p->isThrough
					lPoly = car(errset(axlPolyFromDB(p ?layer strcat("PIN/" layer)) nil))
					when(lPoly
						areas = setof(a or(car(errset(getSGq(lPoly area) nil)) nil) numberp(a))
						fArea = fArea + float(apply('plus nconc(list(0.0 0.0) areas)))
					)
				)
			else
				lPoly = car(errset(axlPolyFromDB(p ?layer strcat("ETCH/" layer)) nil))
				when(lPoly
					areas = setof(a or(car(errset(getSGq(lPoly area) nil)) nil) numberp(a))
					fArea = fArea + float(apply('plus nconc(list(0.0 0.0) areas)))
				)
			)
		)
	)
	return(fArea)
)
)

; -- [27/30] process_copper_rate  <-  FP_QA_FUNC_CopperRate (+ Outline fallback)
procedure( boomflow_qa_func_copper_rate(dsn cfg maxItems)
prog((areaInfo fRKI areaSrc outerLimit innerLimit fAreaTop fAreaBottom lEtch nEtch half
      fAreaA fAreaB i fTemp fTolOuter fTolInner rTop rBot rA rB items total metricsJson)
	outerLimit = max(0.01 boomflow_qa_cfg_float(cfg "outerCopperDiffPct" 0.20))
	innerLimit = max(0.01 boomflow_qa_cfg_float(cfg "innerCopperDiffPct" 0.40))
	areaInfo = boomflow_qa_board_area_uu(dsn)
	unless(areaInfo && numberp(car(areaInfo)) && greaterp(car(areaInfo) 0.0)
		items = list(boomflow_qa_make_item_json(
			"process_copper_rate:no_rki" "process_copper_rate" "fail"
			"ROUTE KEEPIN/ALL not found"
			"Cannot find ROUTE KEEPIN/ALL, DESIGN_OUTLINE, or OUTLINE shape to compute board area."
			"ROUTE KEEPIN/ALL" "" "" 0.0 0.0 nil nil
		))
		return(list("process" "fail" 1 items nil))
	)
	fRKI = float(car(areaInfo))
	areaSrc = or(cadr(areaInfo) "ROUTE KEEPIN/ALL")
	fAreaTop = float(boomflow_qa_fp_copper_rate_calc_area("TOP"))
	fAreaBottom = float(boomflow_qa_fp_copper_rate_calc_area("BOTTOM"))
	lEtch = boomflow_qa_ordered_etch_subclasses()
	nEtch = length(lEtch)
	fAreaA = 0.0
	fAreaB = 0.0
	half = quotient(nEtch 2)

	when(greaterp(nEtch 2)
		for(i 1 (half - 1)
			fTemp = boomflow_qa_fp_copper_rate_calc_area(nth(i lEtch))
			when(numberp(fTemp) fAreaA = fAreaA + float(fTemp))
		)
		for(i half (nEtch - 2)
			fTemp = boomflow_qa_fp_copper_rate_calc_area(nth(i lEtch))
			when(numberp(fTemp) fAreaB = fAreaB + float(fTemp))
		)
	)

	rTop = fAreaTop / fRKI
	rBot = fAreaBottom / fRKI
	rA = fAreaA / fRKI
	rB = fAreaB / fRKI
	fTolOuter = abs(rTop - rBot)
	fTolInner = abs(rA - rB)

	items = '()
	total = 0
	when(greaterp(fTolOuter outerLimit)
		total++
		items = cons(boomflow_qa_make_item_json(
			"process_copper_rate:outer" "process_copper_rate" "fail"
			sprintf(nil "Outer copper ratio diff %.4f > %.2f (TOP=%.4f, BOT=%.4f)" fTolOuter outerLimit rTop rBot)
			sprintf(nil "Outer layer copper ratio difference exceeds %.2f. Top=%.4f, Bottom=%.4f." outerLimit rTop rBot)
			"ETCH/TOP" "" "" 0.0 0.0 nil nil
		) items)
	)
	when(greaterp(nEtch 2) && greaterp(fTolInner innerLimit)
		total++
		items = cons(boomflow_qa_make_item_json(
			"process_copper_rate:inner" "process_copper_rate" "fail"
			sprintf(nil "Inner copper ratio diff %.4f > %.2f (L2-L%d=%.4f, L%d-L%d=%.4f)" fTolInner innerLimit half rA (half + 1) (nEtch - 1) rB)
			sprintf(nil "Inner layer copper ratio difference exceeds %.2f. L2-L%d=%.4f, L%d-L%d=%.4f." innerLimit half rA (half + 1) (nEtch - 1) rB)
			"" "" "" 0.0 0.0 nil nil
		) items)
	)
	metricsJson = sprintf(nil "{\"topRate\":%.4f,\"bottomRate\":%.4f,\"outerDiff\":%.4f,\"outerLimit\":%.2f,\"innerUpperSum\":%.4f,\"innerLowerSum\":%.4f,\"innerDiff\":%.4f,\"innerLimit\":%.2f,\"layerCount\":%d,\"areaSource\":%s}"
		rTop rBot fTolOuter outerLimit rA rB fTolInner innerLimit nEtch boomflow_qa_json_str(areaSrc))
	return(list("process" if(total > 0 then "fail" else "pass") total items metricsJson))
)
)

; -- [28/30] process_nc_route_path_check  <-  Slot Width + Copper Clearance ---
procedure( boomflow_qa_func_nc_route_path_check(dsn cfg maxItems)
let((lObjs etchSubs etchLayers minSlotMm clearMil minSlotUu clearUu epsUu
     seen items total hasFail p boxObj lObjLayers segs seg wUu wMm dx dy minDim
     ncPolys expPolys expBox lyr hits eObj ePolys hitPoly slotHadFail
     sInfo detail key emitted sub netName)
	lObjs = or(boomflow_qa_fp_lib_get_object_list('("LINES" "SHAPES") '("BOARD GEOMETRY/NCROUTE_PATH")) nil)
	minSlotMm = max(0.1 boomflow_qa_cfg_float(cfg "ncRouteMinWidthMm" 0.8))
	clearMil = max(1.0 boomflow_qa_cfg_float(cfg "ncRouteCopperClearMil" 12.0))
	minSlotUu = boomflow_qa_mm_to_uu(minSlotMm)
	clearUu = boomflow_qa_mil_to_uu(clearMil)
	epsUu = boomflow_qa_mm_to_uu(0.005)
	seen = makeTable("qaSeenNc" nil)
	items = '()
	total = 0
	hasFail = nil

	when(lObjs
		etchSubs = boomflow_qa_ordered_etch_subclasses()
		etchLayers = mapcar(lambda((s) strcat("ETCH/" s)) etchSubs)
		foreach(p lObjs
			slotHadFail = nil
			lObjLayers = '("BOARD GEOMETRY/OUTLINE" "BOARD GEOMETRY/NCROUTE_PATH")
			boxObj = p->bBox

			; 1. Slot minimum width check
			cond(
				(equal(p->objType "line")
					segs = or(car(errset(p->segments nil)) nil)
					foreach(seg segs
						wUu = float(or(car(errset(seg->width nil)) 0.0))
						when(greaterp(wUu 0.0) && lessp(wUu (minSlotUu - epsUu))
							slotHadFail = t
							hasFail = t
							wMm = boomflow_qa_uu_to_mm(wUu)
							sInfo = sprintf(nil "NC slot width %.3f mm < %.2f mm" wMm minSlotMm)
							key = boomflow_qa_fp_dedup_key(or(seg->bBox boxObj) sInfo)
							unless(seen[key]
								seen[key] = t
								total++
								when(total <= maxItems
									detail = sprintf(nil "NCROUTE_PATH slot width %.3f mm is narrower than min %.2f mm milling cutter." wMm minSlotMm)
									emitted = boomflow_qa_emit_fp_item(
										"process_nc_route_path_check" "fail" sInfo detail
										or(seg->bBox boxObj) lObjLayers "" "" p nil total
									)
									items = cons(cadr(emitted) items)
								)
							)
						)
					)
				)
				(equal(p->objType "shape") && boomflow_qa_bbox_p(boxObj)
					dx = abs(float(caadr(boxObj)) - float(caar(boxObj)))
					dy = abs(float(cadadr(boxObj)) - float(cadar(boxObj)))
					minDim = min(dx dy)
					when(greaterp(minDim 0.0) && lessp(minDim (minSlotUu - epsUu))
						slotHadFail = t
						hasFail = t
						wMm = boomflow_qa_uu_to_mm(minDim)
						sInfo = sprintf(nil "NC slot width %.3f mm < %.2f mm" wMm minSlotMm)
						key = boomflow_qa_fp_dedup_key(boxObj sInfo)
						unless(seen[key]
							seen[key] = t
							total++
							when(total <= maxItems
								detail = sprintf(nil "NCROUTE_PATH slot shape min dimension %.3f mm is narrower than min %.2f mm milling cutter." wMm minSlotMm)
								emitted = boomflow_qa_emit_fp_item(
									"process_nc_route_path_check" "fail" sInfo detail
									boxObj lObjLayers "" "" p nil total
								)
								items = cons(cadr(emitted) items)
							)
						)
					)
				)
			)

			; 2. Copper-to-slot clearance check (Etch copper within clearMil of NCROUTE_PATH)
			when(boomflow_qa_bbox_p(boxObj)
				ncPolys = car(errset(axlPolyFromDB(p) nil))
				expPolys = when(ncPolys car(errset(axlPolyExpand(ncPolys clearUu 'ALL_ARC) nil)))
				when(expPolys
					expBox = list(
						list(float(caar(boxObj)) - clearUu float(cadar(boxObj)) - clearUu)
						list(float(caadr(boxObj)) + clearUu float(cadadr(boxObj)) + clearUu)
					)
					axlVisibleDesign(nil)
					foreach(lyr etchLayers
						when(axlIsLayer(lyr) axlVisibleLayer(lyr t))
					)
					axlClearSelSet()
					axlSetFindFilter(?enabled '("noall" "CLINESEGS" "SHAPES") ?onButtons '("noall" "CLINESEGS" "SHAPES"))
					axlSingleSelectBox(expBox)
					hits = axlGetSelSet()
					axlClearSelSet()
					foreach(eObj or(hits nil)
						when(eObj && neq(eObj p) && stringp(eObj->layer) && equal(nindex(eObj->layer "ETCH/") 1)
							ePolys = car(errset(axlPolyFromDB(eObj ?layer eObj->layer) nil))
							hitPoly = when(ePolys car(errset(axlPolyOperation(expPolys ePolys 'AND) nil)))
							when(hitPoly
								slotHadFail = t
								hasFail = t
								sub = nth(1 parseString(eObj->layer "/"))
								netName = or(when(eObj->net eObj->net->name) "")
								sInfo = sprintf(nil "Copper < %.1f mil from NC slot (%s)" clearMil eObj->layer)
								key = boomflow_qa_fp_dedup_key(or(eObj->bBox boxObj) strcat(sInfo ":" or(sub "")))
								unless(seen[key]
									seen[key] = t
									total++
									when(total <= maxItems
										detail = sprintf(nil "Etch copper on %s (Net: %s) is within %.1f mil of BOARD GEOMETRY/NCROUTE_PATH." eObj->layer netName clearMil)
										emitted = boomflow_qa_emit_fp_item(
											"process_nc_route_path_check" "fail" sInfo detail
											or(eObj->bBox boxObj)
											list(eObj->layer "BOARD GEOMETRY/NCROUTE_PATH" "BOARD GEOMETRY/OUTLINE")
											"" netName list(p eObj) nil total
										)
										items = cons(cadr(emitted) items)
									)
								)
							)
						)
					)
				)
			)

			; 3. Manual confirmation notice when slot geometry has no automatic width/clearance violation
			unless(slotHadFail
				sInfo = "Confirm NC Route Path geometry"
				key = boomflow_qa_fp_dedup_key(boxObj sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						emitted = boomflow_qa_emit_fp_item(
							"process_nc_route_path_check" "warn" sInfo
							"NCROUTE_PATH line/shape found on BOARD GEOMETRY/NCROUTE_PATH; confirm milling geometry."
							boxObj lObjLayers "" "" p nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	list("process" cond((hasFail "fail") (total > 0 "warn") (t "pass")) total items nil)
)
)

; -- [29/30] process_aspect_ratio  <-  Board Thickness / Min Plated Drill -----
procedure( boomflow_qa_func_aspect_ratio(dsn cfg maxItems)
let((pcbThkStr maxAR xsMm boardMm thkSource etchMembers nEtch etchIndexTbl idx sub
     lHoles seen items total checkedHoles minDrillMm worstRatio
     obj def drillUu plating isThr span drillMm drillMil ratio
     boxObj lObjLayers ref netName dName sInfo detail key emitted metricsJson)
	pcbThkStr = boomflow_qa_cfg_str(cfg "pcbThickness" "1.6MM")
	maxAR = max(1.0 boomflow_qa_cfg_float(cfg "maxAspectRatio" 8.0))
	xsMm = boomflow_qa_xsection_thickness_mm()
	if(equal(upperCase(pcbThkStr) "AUTO") then
		if(greaterp(xsMm 0.09) then
			boardMm = xsMm
			thkSource = "xsection"
		else
			boardMm = 1.6
			thkSource = "default"
		)
	else
		boardMm = max(0.1 boomflow_qa_parse_leading_float(pcbThkStr 1.6))
		thkSource = "config"
	)

	etchMembers = boomflow_qa_ordered_etch_subclasses()
	nEtch = max(1 length(etchMembers))
	etchIndexTbl = makeTable("qaArEtch" nil)
	idx = 1
	foreach(sub etchMembers
		etchIndexTbl[upperCase(sub)] = idx
		idx++
	)

	lHoles = or(boomflow_qa_fp_lib_get_object_list('("VIAS" "PINS") nil) nil)
	seen = makeTable("qaSeenAR" nil)
	items = '()
	total = 0
	checkedHoles = 0
	minDrillMm = 999999.0
	worstRatio = 0.0

	foreach(obj lHoles
		when(member(obj->objType '("via" "pin"))
			def = obj->definition
			drillUu = when(def car(errset(def->drillDiameter nil)))
			when(numberp(drillUu) && greaterp(drillUu 0.0)
				plating = upperCase(sprintf(nil "%s" or(when(def car(errset(def->plating nil))) "")))
				isThr = if(car(errset(obj->isThrough nil)) then t else nil)
				; Skip non-plated mounting holes (NPTH) and single-layer laser microvias
				unless(equal(plating "NON_PLATED") || (equal(obj->objType "pin") && obj->isMech && !equal(plating "PLATED"))
					span = boomflow_qa_via_layer_span_idx(obj etchIndexTbl nEtch)
					unless(equal(obj->objType "via") && !isThr && leqp((cadr(span) - car(span)) 1)
						drillMm = boomflow_qa_uu_to_mm(drillUu)
						when(greaterp(drillMm 0.001)
							checkedHoles++
							when(lessp(drillMm minDrillMm) minDrillMm = drillMm)
							ratio = boardMm / drillMm
							when(greaterp(ratio worstRatio) worstRatio = ratio)
							when(greaterp(ratio (maxAR + 0.001))
								boxObj = obj->bBox
								dName = or(when(def def->name) obj->name "")
								ref = or(when(equal(obj->objType "pin") when(obj->component obj->component->name)) "")
								netName = or(when(obj->net obj->net->name) "")
								drillMil = boomflow_qa_uu_to_mil(drillUu)
								if(equal(obj->objType "via") then
									lObjLayers = '("VIA CLASS/TOP" "VIA CLASS/BOTTOM" "BOARD GEOMETRY/OUTLINE")
								else
									lObjLayers = '("PIN/TOP" "PIN/BOTTOM" "BOARD GEOMETRY/OUTLINE")
								)
								sInfo = sprintf(nil "Aspect Ratio %.2f:1 > %.1f:1 (Drill %.3f mm)" ratio maxAR drillMm)
								key = boomflow_qa_fp_dedup_key(boxObj sInfo)
								unless(seen[key]
									seen[key] = t
									total++
									when(total <= maxItems
										detail = sprintf(nil "Plated drill %s diameter %.3f mm (%.1f mil) on %.2f mm board gives aspect ratio %.2f:1 > %.1f:1."
											dName drillMm drillMil boardMm ratio maxAR)
										emitted = boomflow_qa_emit_fp_item(
											"process_aspect_ratio" "fail" sInfo detail
											boxObj lObjLayers ref netName obj nil total
										)
										items = cons(cadr(emitted) items)
									)
								)
							)
						)
					)
				)
			)
		)
	)
	when(checkedHoles == 0 minDrillMm = 0.0)
	metricsJson = sprintf(nil "{\"boardThicknessMm\":%.3f,\"xsectionThicknessMm\":%.3f,\"thicknessSource\":%s,\"maxAspectRatio\":%.2f,\"minDrillMm\":%.4f,\"worstRatio\":%.2f,\"checkedHoles\":%d}"
		boardMm xsMm boomflow_qa_json_str(thkSource) maxAR minDrillMm worstRatio checkedHoles)
	list("process" if(total > 0 then "fail" else "pass") total items metricsJson)
)
)

; -- [30/30] process_copper_trace_cap  <-  Outer Copper Weight vs Trace Width -
procedure( boomflow_qa_func_copper_trace_cap(dsn cfg maxItems)
let((outerOzStr profileId ozVal minWidthMil minWidthUu epsUu lSegs
     seen items total checkedSegs minFoundMil seg wUu wMil wMm
     boxObj sub lObjLayers netName sInfo detail key emitted metricsJson)
	outerOzStr = boomflow_qa_cfg_str(cfg "outerThickness" "1OZ")
	profileId = lowerCase(boomflow_qa_cfg_str(cfg "profileId" "production"))
	ozVal = boomflow_qa_parse_leading_float(outerOzStr 1.0)
	minWidthMil = boomflow_qa_copper_min_width_mil(ozVal profileId)
	minWidthUu = boomflow_qa_mil_to_uu(minWidthMil)
	epsUu = boomflow_qa_mil_to_uu(0.02)

	lSegs = or(boomflow_qa_fp_lib_get_object_list('("CLINESEGS") '("ETCH/TOP" "ETCH/BOTTOM")) nil)
	seen = makeTable("qaSeenCuCap" nil)
	items = '()
	total = 0
	checkedSegs = 0
	minFoundMil = 999999.0

	foreach(seg lSegs
		wUu = float(or(car(errset(seg->width nil)) 0.0))
		when(greaterp(wUu 0.0)
			checkedSegs++
			wMil = boomflow_qa_uu_to_mil(wUu)
			when(lessp(wMil minFoundMil) minFoundMil = wMil)
			when(lessp(wUu (minWidthUu - epsUu))
				boxObj = seg->bBox
				sub = nth(1 parseString(or(seg->layer "") "/"))
				lObjLayers = list(
					or(seg->layer "ETCH/TOP")
					strcat("PIN/" or(sub "TOP"))
					strcat("VIA CLASS/" or(sub "TOP"))
					"BOARD GEOMETRY/OUTLINE"
				)
				netName = or(when(seg->net seg->net->name) "")
				wMm = boomflow_qa_uu_to_mm(wUu)
				sInfo = sprintf(nil "Outer trace %.2f mil < %.1f mil (%s)" wMil minWidthMil outerOzStr)
				key = boomflow_qa_fp_dedup_key(boxObj sInfo)
				unless(seen[key]
					seen[key] = t
					total++
					when(total <= maxItems
						detail = sprintf(nil "Outer etch cline width %.2f mil (%.3f mm) on %s is below %.1f mil capability for %s copper (Net: %s)."
							wMil wMm or(seg->layer "") minWidthMil outerOzStr netName)
						emitted = boomflow_qa_emit_fp_item(
							"process_copper_trace_cap" "fail" sInfo detail
							boxObj lObjLayers "" netName seg nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	when(checkedSegs == 0 minFoundMil = 0.0)
	metricsJson = sprintf(nil "{\"outerThickness\":%s,\"profileId\":%s,\"minWidthMil\":%.2f,\"minFoundMil\":%.2f,\"checkedSegs\":%d}"
		boomflow_qa_json_str(outerOzStr) boomflow_qa_json_str(profileId) minWidthMil minFoundMil checkedSegs)
	list("process" if(total > 0 then "fail" else "pass") total items metricsJson)
)
)

; ============================================================================
; Phase 2 Shared Geometry & Component Helpers (Pure Read-Only In-Memory)
; ============================================================================

; Euclidean edge-to-edge distance between two axis-aligned bounding boxes (0.0 if overlapping)
procedure( boomflow_qa_bbox_gap(bb1 bb2)
let((dx dy)
	if(boomflow_qa_bbox_p(bb1) && boomflow_qa_bbox_p(bb2) then
		dx = max(0.0 max(float(caar(bb1)) - float(caadr(bb2)) float(caar(bb2)) - float(caadr(bb1))))
		dy = max(0.0 max(float(cadar(bb1)) - float(cadadr(bb2)) float(cadar(bb2)) - float(cadadr(bb1))))
		sqrt(dx * dx + dy * dy)
	else
		999999.0
	)
)
)

; Fast AABB overlap test with symmetric margin padUu
procedure( boomflow_qa_bbox_overlaps_p(bb1 bb2 padUu)
	boomflow_qa_bbox_p(bb1) && boomflow_qa_bbox_p(bb2) &&
	(float(caar(bb1)) - float(padUu)) <= float(caadr(bb2)) &&
	(float(caadr(bb1)) + float(padUu)) >= float(caar(bb2)) &&
	(float(cadar(bb1)) - float(padUu)) <= float(cadadr(bb2)) &&
	(float(cadadr(bb1)) + float(padUu)) >= float(cadar(bb2))
)

; Fast point-in-AABB test
procedure( boomflow_qa_pt_in_bbox_p(pt bb)
	boomflow_qa_point_p(pt) && boomflow_qa_bbox_p(bb) &&
	float(car(pt)) >= float(caar(bb)) && float(car(pt)) <= float(caadr(bb)) &&
	float(cadr(pt)) >= float(cadar(bb)) && float(cadr(pt)) <= float(cadadr(bb))
)

; Build in-memory Allegro polygon from a bbox with optional expansion/contraction deltaUu
procedure( boomflow_qa_bbox_to_poly(bb @optional (deltaUu 0.0))
let((x1 y1 x2 y2 rp polys)
	when(boomflow_qa_bbox_p(bb)
		x1 = float(caar(bb)) - float(deltaUu)
		y1 = float(cadar(bb)) - float(deltaUu)
		x2 = float(caadr(bb)) + float(deltaUu)
		y2 = float(cadadr(bb)) + float(deltaUu)
		when(greaterp(x2 x1) && greaterp(y2 y1)
			rp = car(errset(axlPathStart(list(list(x1 y1) list(x2 y1) list(x2 y2) list(x1 y2) list(x1 y1))) nil))
			when(rp
				polys = car(errset(axlPolyFromDB(rp) nil))
				car(polys)
			)
		)
	)
)
)

; Extract leading alphabetic prefix from a RefDes ("R102" -> "R", "JP1" -> "JP")
procedure( boomflow_qa_refdes_alpha_prefix(refStr)
let((s len i ch out)
	if(!stringp(refStr) then
		""
	else
		s = upperCase(boomflow_qa_trim(refStr))
		len = strlen(s)
		i = 1
		out = '()
		while(i <= len
			ch = substring(s i 1)
			if(nindex("ABCDEFGHIJKLMNOPQRSTUVWXYZ" ch) then
				out = cons(ch out)
				i++
			else
				i = len + 1
			)
		)
		buildString(reverse(out) "")
	)
)
)

; Load and cache padstack drill dimensions & plating: list(drillW drillH drillMax plating)
procedure( boomflow_qa_padstack_drill_info(psName cacheTbl)
let((cached ps dDiam dW dH plating)
	cached = when(cacheTbl cacheTbl[psName])
	if(cached then
		cached
	else
		ps = when(stringp(psName) && strlen(psName) > 0 car(errset(axlLoadPadstack(psName) nil)))
		dDiam = float(or(when(ps car(errset(ps->drillDiameter nil))) 0.0))
		dW = float(or(when(ps car(errset(ps->drillSizeWidth nil))) 0.0))
		dH = float(or(when(ps car(errset(ps->drillSizeHeight nil))) 0.0))
		when(dW <= 0.0 dW = dDiam)
		when(dH <= 0.0 dH = dDiam)
		plating = upperCase(sprintf(nil "%s" or(when(ps car(errset(ps->plating nil))) "")))
		cached = list(dW dH max(dW dH) plating)
		when(cacheTbl cacheTbl[psName] = cached)
		cached
	)
)
)

; Return list(padW padH padBb) when pin/via has a real non-null REGULAR or ANTIPAD pad on layer
procedure( boomflow_qa_get_pad_dims(pv layerName padType)
let((pad bb fig w h)
	pad = car(errset(axlDBGetPad(pv layerName padType) nil))
	fig = when(pad car(errset(pad->figure nil)))
	bb = when(pad car(errset(pad->bBox nil)))
	when(pad && fig && boomflow_qa_bbox_p(bb)
		w = abs(float(caadr(bb)) - float(caar(bb)))
		h = abs(float(cadadr(bb)) - float(cadar(bb)))
		when(greaterp(w 0.0001) && greaterp(h 0.0001)
			list(w h bb)
		)
	)
)
)

; Detect BGA/CSP package by name OR >= 36 SMD pins arranged in a 2D interior ball grid
procedure( boomflow_qa_is_bga_symbol(sym)
prog((pkg uPkg smdPins xTbl yTbl xs ys minX maxX minY maxY p xy px py qx qy innerCnt w h)
	unless(sym && equal(car(errset(sym->objType nil)) "symbol")
		return(nil)
	)
	pkg = or(car(errset(sym->name nil)) "")
	uPkg = upperCase(pkg)
	when(nindex(uPkg "BGA") || nindex(uPkg "WLCSP") || nindex(uPkg "CSP")
		return(t)
	)
	smdPins = setof(p or(car(errset(sym->pins nil)) nil) !car(errset(p->isThrough nil)))
	when(lessp(length(smdPins) 36)
		return(nil)
	)
	xTbl = makeTable("qaBgaX" nil)
	yTbl = makeTable("qaBgaY" nil)
	minX = 1e12
	maxX = -1e12
	minY = 1e12
	maxY = -1e12
	foreach(p smdPins
		xy = car(errset(p->xy nil))
		when(boomflow_qa_point_p(xy)
			px = float(car(xy))
			py = float(cadr(xy))
			qx = fix(round(boomflow_qa_uu_to_mil(px) / 4.0))
			qy = fix(round(boomflow_qa_uu_to_mil(py) / 4.0))
			xTbl[qx] = t
			yTbl[qy] = t
			when(px < minX minX = px)
			when(px > maxX maxX = px)
			when(py < minY minY = py)
			when(py > maxY maxY = py)
		)
	)
	when(length(xTbl) < 4 || length(yTbl) < 4
		return(nil)
	)
	w = maxX - minX
	h = maxY - minY
	when(w <= 0.0 || h <= 0.0
		return(nil)
	)
	innerCnt = 0
	foreach(p smdPins
		xy = car(errset(p->xy nil))
		when(boomflow_qa_point_p(xy)
			px = float(car(xy))
			py = float(cadr(xy))
			when(px > (minX + w * 0.25) && px < (maxX - w * 0.25) &&
			     py > (minY + h * 0.25) && py < (maxY - h * 0.25)
				innerCnt++
			)
		)
	)
	return(innerCnt >= 4)
)
)

; Extract board outline polygons + source layer name: list(polyList layerName)
procedure( boomflow_qa_board_outline_polys(dsn)
prog((lShp polys p lLines)
	foreach(lyr '("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE")
		lShp = car(errset(axlDBGetShapes(lyr) nil))
		when(lShp
			polys = '()
			foreach(p lShp
				foreach(poly or(car(errset(axlPolyFromDB(p) nil)) nil)
					when(poly && numberp(car(errset(poly->area nil))) && greaterp(poly->area 0.0)
						polys = cons(poly polys)
					)
				)
			)
			when(polys
				return(list(reverse(polys) lyr))
			)
		)
	)
	lLines = or(boomflow_qa_fp_lib_get_object_list('("LINES") '("BOARD GEOMETRY/DESIGN_OUTLINE" "BOARD GEOMETRY/OUTLINE")) nil)
	polys = '()
	foreach(p lLines
		foreach(poly or(car(errset(axlPolyFromDB(p) nil)) nil)
			when(poly && numberp(car(errset(poly->area nil))) && greaterp(poly->area 0.0)
				polys = cons(poly polys)
			)
		)
	)
	when(polys
		return(list(reverse(polys) "BOARD GEOMETRY/OUTLINE"))
	)
	return(nil)
)
)

; Minimum distance from a point to a line segment (p1 -> p2)
procedure( boomflow_qa_pt_to_seg_dist(pt p1 p2)
let((px py x1 y1 x2 y2 dx dy len2 tVal projX projY)
	px = float(car(pt))
	py = float(cadr(pt))
	x1 = float(car(p1))
	y1 = float(cadr(p1))
	x2 = float(car(p2))
	y2 = float(cadr(p2))
	dx = x2 - x1
	dy = y2 - y1
	len2 = dx * dx + dy * dy
	if(len2 <= 1e-9 then
		sqrt((px - x1) * (px - x1) + (py - y1) * (py - y1))
	else
		tVal = ((px - x1) * dx + (py - y1) * dy) / len2
		when(tVal < 0.0 tVal = 0.0)
		when(tVal > 1.0 tVal = 1.0)
		projX = x1 + tVal * dx
		projY = y1 + tVal * dy
		sqrt((px - projX) * (px - projX) + (py - projY) * (py - projY))
	)
)
)

; Safely check if an axlPolyOperation result contains any real polygon (Allegro returns `(nil)` when empty!)
procedure( boomflow_qa_poly_has_area(polys @optional (minArea 0.0))
let((found p a)
	found = nil
	foreach(p or(polys nil)
		when(p && !found
			a = car(errset(p->area nil))
			when(numberp(a) && greaterp(float(a) float(minArea))
				found = t
			)
		)
	)
	found
)
)

; Approximate minimum distance from a bbox (its 4 corners) to outline polygon boundary edges
; Handles Allegro poly->vertices format `(((x y) bulge) ...)` AND closes the polygon loop!
procedure( boomflow_qa_bbox_to_poly_edge_dist(bb polyList)
let((corners poly verts v ptCand firstPt prevPt curPt bestD c d)
	bestD = 999999.0
	when(boomflow_qa_bbox_p(bb) && polyList
		corners = list(
			list(float(caar(bb)) float(cadar(bb)))
			list(float(caadr(bb)) float(cadar(bb)))
			list(float(caadr(bb)) float(cadadr(bb)))
			list(float(caar(bb)) float(cadadr(bb)))
		)
		foreach(poly polyList
			verts = or(car(errset(poly->vertices nil)) nil)
			when(listp(verts) && length(verts) >= 2
				firstPt = nil
				prevPt = nil
				foreach(v verts
					ptCand = if(listp(v) && boomflow_qa_point_p(car(v)) then car(v) else v)
					curPt = when(boomflow_qa_point_p(ptCand) list(float(car(ptCand)) float(cadr(ptCand))))
					when(curPt
						unless(firstPt firstPt = curPt)
						when(prevPt
							foreach(c corners
								d = boomflow_qa_pt_to_seg_dist(c prevPt curPt)
								when(d < bestD bestD = d)
							)
						)
						prevPt = curPt
					)
				)
				; Close final edge back to firstPt
				when(firstPt && prevPt && (firstPt != prevPt)
					foreach(c corners
						d = boomflow_qa_pt_to_seg_dist(c prevPt firstPt)
						when(d < bestD bestD = d)
					)
				)
			)
		)
	)
	bestD
)
)

; -- [31/40] design_antipad_clearance  <-  KBEDA Negative-Plane AntiPad Check -
procedure( boomflow_qa_func_antipad_clearance(dsn cfg maxItems)
prog((minClearMil etchSubs negLayers etchIdxTbl idx maxIdx drillCache psCheckCache
     lObjs pv psName dInfo dW dH dMax plating span s1 s2 negLyr lyrIdx fullLyr
     apDims clearMil worstClearMil checkedPs checkedHoles seen items total
     boxObj lObjLayers netName refName sInfo detail key emitted metricsJson)
	minClearMil = max(1.0 boomflow_qa_cfg_float(cfg "minAntipadClearMil" 10.0))
	etchSubs = boomflow_qa_ordered_etch_subclasses()
	etchIdxTbl = makeTable("qaApIdx" nil)
	negLayers = '()
	idx = 1
	foreach(sub etchSubs
		etchIdxTbl[upperCase(sub)] = idx
		when(boomflow_qa_is_etch_negative(sub)
			negLayers = cons(list(sub idx) negLayers)
		)
		idx++
	)
	negLayers = reverse(negLayers)
	maxIdx = max(1 length(etchSubs))

	when(!negLayers
		metricsJson = sprintf(nil "{\"negativePlanes\":0,\"minClearMil\":%.2f,\"worstClearMil\":0.0,\"checkedPadstacks\":0}" minClearMil)
		return(list("design" "pass" 0 '() metricsJson))
	)

	drillCache = makeTable("qaApDrill" nil)
	psCheckCache = makeTable("qaApPs" nil)
	lObjs = or(boomflow_qa_fp_lib_get_object_list('("vias" "pins") nil) nil)
	seen = makeTable("qaSeenAp" nil)
	items = '()
	total = 0
	worstClearMil = 999999.0
	checkedHoles = 0

	foreach(pv lObjs
		when(equal(pv->objType "via") || car(errset(pv->isThrough nil))
			psName = or(car(errset(pv->name nil)) "")
			dInfo = boomflow_qa_padstack_drill_info(psName drillCache)
			dW = nth(0 dInfo)
			dH = nth(1 dInfo)
			dMax = nth(2 dInfo)
			when(greaterp(dMax 0.0001)
				checkedHoles++
				span = boomflow_qa_via_layer_span_idx(pv etchIdxTbl maxIdx)
				s1 = car(span)
				s2 = cadr(span)
				foreach(nl negLayers
					negLyr = car(nl)
					lyrIdx = cadr(nl)
					when(lyrIdx >= s1 && lyrIdx <= s2
						fullLyr = strcat("ETCH/" negLyr)
						apDims = boomflow_qa_get_pad_dims(pv fullLyr "ANTIPAD")
						when(apDims
							psCheckCache[strcat(psName "@" negLyr)] = t
							clearMil = boomflow_qa_uu_to_mil(min(nth(0 apDims) - dW nth(1 apDims) - dH))
							when(clearMil < worstClearMil worstClearMil = clearMil)
							when(clearMil < (minClearMil - 0.05)
								boxObj = car(errset(pv->bBox nil))
								unless(boomflow_qa_bbox_p(boxObj)
									boxObj = nth(2 apDims)
								)
								netName = or(when(car(errset(pv->net nil)) pv->net->name) "")
								refName = or(when(car(errset(pv->component nil)) pv->component->name) "")
								lObjLayers = list(fullLyr strcat("PIN/" negLyr) strcat("VIA CLASS/" negLyr) "BOARD GEOMETRY/OUTLINE")
								sInfo = sprintf(nil "AntiPad %s: %.2f mil < %.1f mil (%s)" psName clearMil minClearMil negLyr)
								key = boomflow_qa_fp_dedup_key(boxObj sInfo)
								unless(seen[key]
									seen[key] = t
									total++
									when(total <= maxItems
										detail = sprintf(nil "Negative plane %s antipad clearance %.2f mil (radial %.2f mil) on padstack %s is below %.1f mil (Net: %s)."
											fullLyr clearMil (clearMil / 2.0) psName minClearMil netName)
										emitted = boomflow_qa_emit_fp_item(
											"design_antipad_clearance" "fail" sInfo detail
											boxObj lObjLayers refName netName pv nil total
										)
										items = cons(cadr(emitted) items)
									)
								)
							)
						)
					)
				)
			)
		)
	)
	checkedPs = length(psCheckCache)
	when(checkedPs == 0 worstClearMil = 0.0)
	metricsJson = sprintf(nil "{\"negativePlanes\":%d,\"minClearMil\":%.2f,\"worstClearMil\":%.2f,\"checkedPadstacks\":%d}"
		length(negLayers) minClearMil worstClearMil checkedPs)
	return(list("design" if(total > 0 then "fail" else "pass") total items metricsJson))
)
)

; -- [32/40] electrical_two_pin_same_net  <-  YepStudy 2-Pin Shorted Net Check
procedure( boomflow_qa_func_two_pin_same_net(dsn cfg maxItems)
let((ignorePat comps c sym refName elecPins p n1 n2 pref sev
     side lObjLayers boxObj sInfo detail seen items total emitted hasFail)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern"
		"MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	comps = or(car(errset(dsn->components nil)) nil)
	seen = makeTable("qaSeen2PinNet" nil)
	items = '()
	total = 0
	hasFail = nil

	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			elecPins = setof(p or(car(errset(sym->pins nil)) nil)
				!equal(upperCase(sprintf(nil "%s" or(car(errset(p->use nil)) ""))) "MECHANICAL"))
			when(equal(length(elecPins) 2)
				n1 = boomflow_qa_trim(or(when(car(errset(nth(0 elecPins)->net nil)) nth(0 elecPins)->net->name) ""))
				n2 = boomflow_qa_trim(or(when(car(errset(nth(1 elecPins)->net nil)) nth(1 elecPins)->net->name) ""))
				when(strlen(n1) > 0 && n1 != "Dummy Net" && n1 != "Not a Net" && equal(n1 n2)
					refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
					pref = boomflow_qa_refdes_alpha_prefix(refName)
					sev = if(member(pref '("J" "JP" "P" "CON" "CN" "SW" "KEY" "BTN" "K" "S")) then "warn" else "fail")
					when(sev == "fail" hasFail = t)
					side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")
					boxObj = boomflow_qa_fp_lib_get_sym_box(sym t)
					lObjLayers = list(
						strcat("PIN/" side)
						strcat("ETCH/" side)
						strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
						strcat("REF DES/SILKSCREEN_" side)
						"BOARD GEOMETRY/OUTLINE"
					)
					sInfo = sprintf(nil "2-Pin Short: %s -> %s" refName n1)
					unless(seen[refName]
						seen[refName] = t
						total++
						when(total <= maxItems
							detail = sprintf(nil "2-pin component %s (%s) has both pins connected to the same net %s."
								refName or(car(errset(sym->name nil)) "") n1)
							emitted = boomflow_qa_emit_fp_item(
								"electrical_two_pin_same_net" sev sInfo detail
								boxObj lObjLayers refName n1 sym nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("electrical" if(total == 0 then "pass" else if(hasFail then "fail" else "warn")) total items nil)
)
)

; -- [33/40] electrical_same_val_diff_pkg  <-  YepStudy BOM/Package Audit -----
procedure( boomflow_qa_func_same_val_diff_pkg(dsn cfg maxItems)
let((ignorePat skipValList skipPrefList comps c sym refName pref rawVal uVal pkgName
     grpKey grpTbl pkgTbl entry items total
     k pkgEntries bestPkg bestCnt pe pName pRefs pCnt pFirstSym
     sampleRefs sampleStr side boxObj lObjLayers sInfo detail emitted)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern"
		"MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	skipValList = '("" "NC" "DNI" "DNP" "NM" "NA" "N/A" "NONE" "NULL" "TBD" "-" "NF" "OPEN")
	skipPrefList = '("J" "JP" "P" "CON" "CN" "TP" "MH" "H" "FID" "MK" "M" "SW" "KEY" "S")
	comps = or(car(errset(dsn->components nil)) nil)
	grpTbl = makeTable("qaValPkgGrp" nil)

	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
			pref = boomflow_qa_refdes_alpha_prefix(refName)
			unless(strlen(pref) == 0 || member(pref skipPrefList)
				rawVal = boomflow_qa_trim(or(
					car(errset(c->compdef->prop->VALUE nil))
					car(errset(c->prop->VALUE nil))
					""
				))
				uVal = upperCase(rawVal)
				pkgName = boomflow_qa_trim(or(car(errset(sym->name nil)) ""))
				when(strlen(uVal) > 0 && strlen(pkgName) > 0 && !member(uVal skipValList)
					grpKey = strcat(pref "::" uVal)
					pkgTbl = grpTbl[grpKey]
					unless(pkgTbl
						pkgTbl = makeTable("qaValPkgSub" nil)
						grpTbl[grpKey] = list(pref rawVal pkgTbl)
					)
					pkgTbl = nth(2 grpTbl[grpKey])
					entry = pkgTbl[upperCase(pkgName)]
					if(entry then
						pkgTbl[upperCase(pkgName)] = list(nth(0 entry) cons(refName nth(1 entry)) (nth(2 entry) + 1) nth(3 entry))
					else
						pkgTbl[upperCase(pkgName)] = list(pkgName list(refName) 1 sym)
					)
				)
			)
		)
	)

	items = '()
	total = 0
	foreach(k grpTbl
		pref = nth(0 grpTbl[k])
		rawVal = nth(1 grpTbl[k])
		pkgTbl = nth(2 grpTbl[k])
		when(length(pkgTbl) > 1
			pkgEntries = '()
			bestPkg = ""
			bestCnt = -1
			foreach(pName pkgTbl
				pe = pkgTbl[pName]
				pkgEntries = cons(pe pkgEntries)
				when(nth(2 pe) > bestCnt
					bestCnt = nth(2 pe)
					bestPkg = nth(0 pe)
				)
			)
			foreach(pe pkgEntries
				pName = nth(0 pe)
				unless(equal(upperCase(pName) upperCase(bestPkg))
					pRefs = reverse(nth(1 pe))
					pCnt = nth(2 pe)
					pFirstSym = nth(3 pe)
					sampleRefs = if(length(pRefs) > 6 then
						list(nth(0 pRefs) nth(1 pRefs) nth(2 pRefs) nth(3 pRefs) nth(4 pRefs) nth(5 pRefs) "...")
					else
						pRefs
					)
					sampleStr = buildString(sampleRefs ", ")
					side = if(car(errset(pFirstSym->isMirrored nil)) then "BOTTOM" else "TOP")
					boxObj = boomflow_qa_fp_lib_get_sym_box(pFirstSym t)
					lObjLayers = list(
						strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
						strcat("REF DES/SILKSCREEN_" side)
						strcat("PIN/" side)
						"BOARD GEOMETRY/OUTLINE"
					)
					total++
					when(total <= maxItems
						sInfo = sprintf(nil "Same Value Diff Pkg: %s %s (%s vs %s)" pref rawVal pName bestPkg)
						detail = sprintf(nil "Value '%s' (%s) uses minority package %s (x%d: %s) vs majority %s (x%d)."
							rawVal pref pName pCnt sampleStr bestPkg bestCnt)
						emitted = boomflow_qa_emit_fp_item(
							"electrical_same_val_diff_pkg" "warn" sInfo detail
							boxObj lObjLayers car(pRefs) "" pFirstSym nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	list("electrical" if(total > 0 then "warn" else "pass") total items nil)
)
)

; -- [34/40] process_annular_ring  <-  KBEDA + JLCPCB Plated Annular Ring -----
procedure( boomflow_qa_func_annular_ring(dsn cfg maxItems)
let((minRingMil etchSubs etchIdxTbl idx maxIdx drillCache psResCache
     lObjs pv psName dInfo dW dH dMax plating span s1 s2 spanKey
     worstForPs sub lyrIdx fullLyr padDims ringUu ringMil
     worstRingMil checkedHoles checkedPs seen items total
     boxObj badLyr badRingMil badPadMil drillMil lObjLayers netName refName sInfo detail key emitted metricsJson)
	minRingMil = max(0.5 boomflow_qa_cfg_float(cfg "minAnnularRingMil" 3.0))
	etchSubs = boomflow_qa_ordered_etch_subclasses()
	etchIdxTbl = makeTable("qaRingIdx" nil)
	idx = 1
	foreach(sub etchSubs
		etchIdxTbl[upperCase(sub)] = idx
		idx++
	)
	maxIdx = max(1 length(etchSubs))

	drillCache = makeTable("qaRingDrill" nil)
	psResCache = makeTable("qaRingPs" nil)
	lObjs = or(boomflow_qa_fp_lib_get_object_list('("vias" "pins") nil) nil)
	seen = makeTable("qaSeenRing" nil)
	items = '()
	total = 0
	worstRingMil = 999999.0
	checkedHoles = 0

	foreach(pv lObjs
		when(equal(pv->objType "via") || car(errset(pv->isThrough nil))
			psName = or(car(errset(pv->name nil)) "")
			dInfo = boomflow_qa_padstack_drill_info(psName drillCache)
			dW = nth(0 dInfo)
			dH = nth(1 dInfo)
			dMax = nth(2 dInfo)
			plating = nth(3 dInfo)
			when(greaterp(dMax 0.0001) && plating != "NON_PLATED"
				checkedHoles++
				span = boomflow_qa_via_layer_span_idx(pv etchIdxTbl maxIdx)
				s1 = car(span)
				s2 = cadr(span)
				spanKey = sprintf(nil "%s|%d|%d" psName s1 s2)
				worstForPs = psResCache[spanKey]
				unless(worstForPs
					badRingMil = 999999.0
					badLyr = ""
					badPadMil = 0.0
					lyrIdx = 1
					foreach(sub etchSubs
						when(lyrIdx >= s1 && lyrIdx <= s2
							fullLyr = strcat("ETCH/" sub)
							padDims = boomflow_qa_get_pad_dims(pv fullLyr "REGULAR")
							when(padDims
								ringUu = min((nth(0 padDims) - dW) / 2.0 (nth(1 padDims) - dH) / 2.0)
								ringMil = boomflow_qa_uu_to_mil(ringUu)
								when(ringMil < badRingMil
									badRingMil = ringMil
									badLyr = sub
									badPadMil = boomflow_qa_uu_to_mil(min(nth(0 padDims) nth(1 padDims)))
								)
							)
						)
						lyrIdx++
					)
					worstForPs = list(badRingMil badLyr badPadMil)
					psResCache[spanKey] = worstForPs
				)
				badRingMil = nth(0 worstForPs)
				badLyr = nth(1 worstForPs)
				badPadMil = nth(2 worstForPs)
				when(badRingMil < 999990.0
					when(badRingMil < worstRingMil worstRingMil = badRingMil)
					when(badRingMil < (minRingMil - 0.05)
						boxObj = car(errset(pv->bBox nil))
						when(boomflow_qa_bbox_p(boxObj)
							drillMil = boomflow_qa_uu_to_mil(dMax)
							netName = or(when(car(errset(pv->net nil)) pv->net->name) "")
							refName = or(when(car(errset(pv->component nil)) pv->component->name) "")
							lObjLayers = list(
								strcat("ETCH/" badLyr)
								strcat("PIN/" badLyr)
								strcat("VIA CLASS/" badLyr)
								"BOARD GEOMETRY/OUTLINE"
							)
							sInfo = sprintf(nil "Annular Ring %.2f mil < %.1f mil (%s)" badRingMil minRingMil psName)
							key = boomflow_qa_fp_dedup_key(boxObj sInfo)
							unless(seen[key]
								seen[key] = t
								total++
								when(total <= maxItems
									detail = sprintf(nil "Padstack %s on ETCH/%s has annular ring %.2f mil (pad %.1f mil, drill %.1f mil) < %.1f mil (Net: %s)."
										psName badLyr badRingMil badPadMil drillMil minRingMil netName)
									emitted = boomflow_qa_emit_fp_item(
										"process_annular_ring" "fail" sInfo detail
										boxObj lObjLayers refName netName pv nil total
									)
									items = cons(cadr(emitted) items)
								)
							)
						)
					)
				)
			)
		)
	)
	checkedPs = length(psResCache)
	when(checkedPs == 0 || worstRingMil > 999990.0 worstRingMil = 0.0)
	metricsJson = sprintf(nil "{\"minRingMil\":%.2f,\"worstRingMil\":%.2f,\"checkedPadstacks\":%d,\"checkedHoles\":%d}"
		minRingMil worstRingMil checkedPs checkedHoles)
	list("process" if(total > 0 then "fail" else "pass") total items metricsJson)
)
)

; -- [35/40] si_cross_plane  <-  EDA365 + KBEDA + YepStudy Split-Plane Check --
; Detects signal traces crossing reference plane splits (island A -> island B) or
; running over unreferenced/large-void gaps >= crossPlaneMinMil while ignoring tiny
; pin/via antipads (<= 65 mil) and dual-plane unbroken stripline return paths.
procedure( boomflow_qa_func_cross_plane(dsn cfg maxItems)
prog((minSpanMil minSpanUu antipadMaxUu powerPat boardInfo boardArea
     etchSubs planeByLyr planeNames sub isNeg lyrParam isPlaneType shps shp
     shpArea shpPolys poly totArea qualShps voids largeVoids v vbb vw vh netN
     seen items total checkedSegs i curSub adjPlanes pSub
     lSegs seg netName se p1 p2 segLen stepUu nSteps k tFrac px py pt
     pEntry pName pShps matchedShp shEntry
     hasContinuousBridge someUncovRun maxUncovRun
     splitFound splitPlane splitNetA splitNetB uncovPlane firstShp
     inSmallAntipad boxObj lObjLayers sInfo detail key emitted metricsJson)
	minSpanMil = max(2.0 boomflow_qa_cfg_float(cfg "crossPlaneMinMil" 15.0))
	minSpanUu = boomflow_qa_mil_to_uu(minSpanMil)
	antipadMaxUu = boomflow_qa_mil_to_uu(65.0)
	powerPat = boomflow_qa_cfg_str(cfg "powerNetPattern"
		"GND|VCC|VDD|VSS|VEE|PWR|POWER|VBUS|VBAT|VTT|VREF|VIN|VOUT|3V3|5V|12V|24V|1V8|1V2|2V5|3P3|5P0|1P8|1P5|1P2|1P0|2P5|AGND|PGND|DGND|AVDD|DVDD|PVDD|SW|BST|PH")

	boardInfo = boomflow_qa_board_area_uu(dsn)
	boardArea = if(boardInfo then float(car(boardInfo)) else 0.0)
	etchSubs = boomflow_qa_ordered_etch_subclasses()
	planeByLyr = makeTable("qaPlaneShps" nil)
	planeNames = '()

	; 1. Discover reference plane layers:
	;    - On 4+ layer boards: inner layers that are negative/PLANE, plane-named (GND/PWR/POWER/VCC/VDD/PLANE),
	;      or have >= 50% board copper area with light signal routing (< 150 non-power cline segs).
	;    - On 2-layer boards: outer layers with >= 30% board copper pour area.
	let((nLayers subIdx isOuter isNamedPlane sigSegCnt lLayerSegs)
		nLayers = length(etchSubs)
		subIdx = 0
		foreach(sub etchSubs
			isOuter = (subIdx == 0 || subIdx == (nLayers - 1))
			subIdx++
			isNeg = boomflow_qa_is_etch_negative(sub)
			lyrParam = car(errset(axlGetParam(strcat("paramLayerGroup:ETCH/paramLayer:" sub)) nil))
			isPlaneType = isNeg || equal(upperCase(sprintf(nil "%s" or(when(lyrParam car(errset(lyrParam->subclassType nil))) ""))) "PLANE")
			isNamedPlane = boomflow_qa_token_match_p(sub "GND|PWR|POWER|VCC|VDD|PLANE|PGND|AGND" nil)
			shps = or(car(errset(axlDBGetShapes(strcat("ETCH/" sub)) nil)) nil)
			totArea = 0.0
			qualShps = '()
			foreach(shp shps
				when(boomflow_qa_bbox_p(car(errset(shp->bBox nil)))
					shpArea = 0.0
					shpPolys = car(errset(axlPolyFromDB(shp) nil))
					foreach(poly or(shpPolys nil)
						when(numberp(car(errset(poly->area nil))) && greaterp(poly->area 0.0)
							shpArea = shpArea + float(poly->area)
						)
					)
					netN = or(when(car(errset(shp->net nil)) shp->net->name) "")
					when(greaterp(shpArea 0.0) &&
					     (isPlaneType ||
					      (boardArea > 0.0 && shpArea >= (boardArea * 0.10)) ||
					      (boomflow_qa_token_match_p(netN powerPat nil) &&
					       shpArea >= max(boomflow_qa_mm_to_uu(2.0) * boomflow_qa_mm_to_uu(2.0) boardArea * 0.01)))
						totArea = totArea + shpArea
						; Pre-collect small antipad void bboxes (<= 65 mil) to ignore pin/via antipads
						voids = or(car(errset(shp->voids nil)) nil)
						largeVoids = '()
						foreach(v voids
							vbb = car(errset(v->bBox nil))
							when(boomflow_qa_bbox_p(vbb)
								vw = abs(float(caadr(vbb)) - float(caar(vbb)))
								vh = abs(float(cadadr(vbb)) - float(cadar(vbb)))
								when(vw <= antipadMaxUu && vh <= antipadMaxUu
									largeVoids = cons(vbb largeVoids)
								)
							)
						)
						; Entry: list(shp shpBBox netName smallAntipadVoidBBoxes)
						qualShps = cons(list(shp shp->bBox netN largeVoids) qualShps)
					)
				)
			)
			when(qualShps
				let((qualifies)
					qualifies = nil
					if(nLayers <= 2 then
						qualifies = (isPlaneType || (boardArea > 0.0 && totArea >= (boardArea * 0.30)))
					else
						when(!isOuter
							if(isPlaneType || isNamedPlane then
								qualifies = (isPlaneType || (boardArea > 0.0 && totArea >= (boardArea * 0.20)))
							else
								when(boardArea > 0.0 && totArea >= (boardArea * 0.50)
									lLayerSegs = or(boomflow_qa_fp_lib_get_object_list('("CLINESEGS") list(strcat("ETCH/" sub))) nil)
									sigSegCnt = 0
									foreach(seg lLayerSegs
										let((sn)
											sn = boomflow_qa_trim(or(when(car(errset(seg->net nil)) seg->net->name) ""))
											when(strlen(sn) > 0 && !boomflow_qa_token_match_p(sn powerPat nil)
												sigSegCnt++
											)
										)
									)
									when(sigSegCnt < 150
										qualifies = t
									)
								)
							)
						)
					)
					when(qualifies
						planeByLyr[sub] = reverse(qualShps)
						planeNames = cons(sub planeNames)
					)
				)
			)
		)
	)
	planeNames = reverse(planeNames)

	when(!planeNames
		metricsJson = sprintf(nil "{\"planeLayers\":[],\"checkedSegs\":0,\"crossPlaneMinMil\":%.1f}" minSpanMil)
		return(list("si" "pass" 0 '() metricsJson))
	)

	seen = makeTable("qaSeenXPlane" nil)
	items = '()
	total = 0
	checkedSegs = 0

	; 2. Scan signal cline segments on each etch layer against adjacent reference plane(s)
	for(i 0 (length(etchSubs) - 1)
		curSub = nth(i etchSubs)
		adjPlanes = '()
		when(i > 0
			pSub = nth(i - 1 etchSubs)
			when(planeByLyr[pSub] adjPlanes = cons(list(pSub planeByLyr[pSub]) adjPlanes))
		)
		when(i < (length(etchSubs) - 1)
			pSub = nth(i + 1 etchSubs)
			when(planeByLyr[pSub] adjPlanes = cons(list(pSub planeByLyr[pSub]) adjPlanes))
		)
		adjPlanes = reverse(adjPlanes)

		when(adjPlanes
			lSegs = or(boomflow_qa_fp_lib_get_object_list('("CLINESEGS") list(strcat("ETCH/" curSub))) nil)
			foreach(seg lSegs
				netName = boomflow_qa_trim(or(when(car(errset(seg->net nil)) seg->net->name) ""))
				; Exempt power/ground nets and tiny fanout stubs
				when(strlen(netName) > 0 && !boomflow_qa_token_match_p(netName powerPat nil)
					se = car(errset(seg->startEnd nil))
					when(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se))
						p1 = car(se)
						p2 = cadr(se)
						segLen = boomflow_qa_dist(p1 p2)
						when(segLen >= min(minSpanUu boomflow_qa_mil_to_uu(8.0))
							checkedSegs++
							stepUu = min(minSpanUu * 0.5 boomflow_qa_mil_to_uu(10.0))
							nSteps = max(2 min(60 fix(ceiling(segLen / max(stepUu 0.1)))))

							; Evaluate coverage per adjacent plane along sampled points
							hasContinuousBridge = nil
							splitFound = nil
							splitPlane = ""
							splitNetA = ""
							splitNetB = ""
							uncovPlane = car(car(adjPlanes))

							; Track whether each sample point k is covered (or inside small antipad) on ANY adjacent plane
							let((covArr kIdx)
								covArr = makeVector((nSteps + 1) nil)
								foreach(pEntry adjPlanes
									unless(hasContinuousBridge
										pName = car(pEntry)
										pShps = cadr(pEntry)
										firstShp = nil
										let((planeAllSame planeHasSplit planeSplitA planeSplitB)
											planeAllSame = t
											planeHasSplit = nil
											planeSplitA = ""
											planeSplitB = ""
											for(k 0 nSteps
												tFrac = float(k) / float(nSteps)
												px = float(car(p1)) + (float(car(p2)) - float(car(p1))) * tFrac
												py = float(cadr(p1)) + (float(cadr(p2)) - float(cadr(p1))) * tFrac
												pt = list(px py)
												matchedShp = nil
												inSmallAntipad = nil
												foreach(shEntry pShps
													unless(matchedShp
														when(boomflow_qa_pt_in_bbox_p(pt nth(1 shEntry))
															if(car(errset(axlGeoPointInShape(pt nth(0 shEntry)) nil)) then
																matchedShp = shEntry
															else
																; Check if point sits in a small via/pin antipad void of this plane
																foreach(vbb nth(3 shEntry)
																	when(!inSmallAntipad && boomflow_qa_pt_in_bbox_p(pt vbb)
																		inSmallAntipad = shEntry
																	)
																)
															)
														)
													)
												)
												cond(
													(matchedShp
														covArr[k] = t
														if(!firstShp then
															firstShp = matchedShp
														else
															when(nth(0 matchedShp) != nth(0 firstShp)
																planeAllSame = nil
																unless(planeHasSplit
																	planeHasSplit = t
																	planeSplitA = or(nth(2 firstShp) pName)
																	planeSplitB = or(nth(2 matchedShp) pName)
																)
															)
														)
													)
													(inSmallAntipad
														; Grazing a small via antipad inside a continuous plane is NOT a split
														covArr[k] = t
														when(!firstShp firstShp = inSmallAntipad)
														when(firstShp && nth(0 inSmallAntipad) != nth(0 firstShp)
															planeAllSame = nil
														)
													)
													(t
														planeAllSame = nil
													)
												)
											)
											if(planeAllSame && firstShp then
												hasContinuousBridge = t
											else
												when(planeHasSplit && !splitFound
													splitFound = t
													splitPlane = pName
													splitNetA = planeSplitA
													splitNetB = planeSplitB
												)
											)
										)
									)
								)

								unless(hasContinuousBridge
									; Compute longest continuous uncovered run across ALL adjacent planes
									someUncovRun = 0
									maxUncovRun = 0
									for(kIdx 0 nSteps
										if(covArr[kIdx] then
											someUncovRun = 0
										else
											someUncovRun++
											when(someUncovRun > maxUncovRun maxUncovRun = someUncovRun)
										)
									)
									let((uncovLenUu uncovLenMil hitKind)
										uncovLenUu = (float(maxUncovRun) / float(nSteps)) * segLen
										uncovLenMil = boomflow_qa_uu_to_mil(uncovLenUu)
										hitKind = cond(
											(splitFound && (!equal(upperCase(splitNetA) upperCase(splitNetB)) || uncovLenUu >= minSpanUu) "split")
											(uncovLenUu >= minSpanUu "void")
											(t nil)
										)
										when(hitKind
											boxObj = seg->bBox
											when(boomflow_qa_bbox_p(boxObj)
												lObjLayers = list(
													strcat("ETCH/" curSub)
													strcat("ETCH/" if(hitKind == "split" then splitPlane else uncovPlane))
													"BOARD GEOMETRY/OUTLINE"
												)
												if(hitKind == "split" then
													sInfo = sprintf(nil "Cross Plane Split: %s (%s / %s)" netName splitNetA splitNetB)
													detail = sprintf(nil "Trace on ETCH/%s (Net: %s) crosses reference plane split on ETCH/%s (%s -> %s)."
														curSub netName splitPlane splitNetA splitNetB)
												else
													sInfo = sprintf(nil "Cross Plane Gap: %s (%.1f mil)" netName uncovLenMil)
													detail = sprintf(nil "Trace on ETCH/%s (Net: %s) runs %.1f mil (>= %.1f mil) without adjacent reference plane on ETCH/%s."
														curSub netName uncovLenMil minSpanMil uncovPlane)
												)
												key = boomflow_qa_fp_dedup_key(boxObj sInfo)
												unless(seen[key]
													seen[key] = t
													total++
													when(total <= maxItems
														emitted = boomflow_qa_emit_fp_item(
															"si_cross_plane" "fail" sInfo detail
															boxObj lObjLayers "" netName seg nil total
														)
														items = cons(cadr(emitted) items)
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
			)
		)
	)
	metricsJson = sprintf(nil "{\"planeLayers\":%s,\"checkedSegs\":%d,\"crossPlaneMinMil\":%.1f}"
		boomflow_qa_json_str_list(planeNames) checkedSegs minSpanMil)
	return(list("si" if(total > 0 then "fail" else "pass") total items metricsJson))
)
)

; Helper: total geometric length of an Allegro cline path
procedure( boomflow_qa_path_length_uu(pathObj)
let((tot seg se)
	tot = 0.0
	foreach(seg or(car(errset(pathObj->segments nil)) nil)
		se = car(errset(seg->startEnd nil))
		when(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se))
			tot = tot + boomflow_qa_dist(car(se) cadr(se))
		)
	)
	tot
)
)

; -- [36/40] si_testpoint_stub  <-  Motorola wdz_mot_find_stubs2 --------------
procedure( boomflow_qa_func_testpoint_stub(dsn cfg maxItems)
let((maxStubMil powerPat tpObjs lVias v comps c sym pins p refName entry key
     tpObj netName conns hasShape paths stubPath stubLenUu stubMil
     boxObj lObjLayers sub lyr sInfo detail seen items total checkedTps emitted metricsJson)
	maxStubMil = max(5.0 boomflow_qa_cfg_float(cfg "testpointStubMaxMil" 300.0))
	powerPat = boomflow_qa_cfg_str(cfg "powerNetPattern"
		"GND|VCC|VDD|VSS|VEE|PWR|POWER|VBUS|VBAT|VTT|VREF|VIN|VOUT|3V3|5V|12V|24V|1V8|1V2|2V5|3P3|5P0|1P8|1P5|1P2|1P0|2P5|AGND|PGND|DGND|AVDD|DVDD|PVDD|SW|BST|PH")

	; Collect testpoint vias AND single-pin TP*/TEST* testpoint pads
	tpObjs = '()
	lVias = or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil)
	foreach(v lVias
		when(car(errset(v->testPoint nil))
			tpObjs = cons(list(v "") tpObjs)
		)
	)
	comps = or(car(errset(dsn->components nil)) nil)
	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym
			pins = or(car(errset(sym->pins nil)) nil)
			refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
			when(equal(length(pins) 1) &&
			     (boomflow_qa_token_match_p(refName "TP|TEST" t) || car(errset(car(pins)->testPoint nil)))
				tpObjs = cons(list(car(pins) refName) tpObjs)
			)
		)
	)

	seen = makeTable("qaSeenTpStub" nil)
	items = '()
	total = 0
	checkedTps = 0

	foreach(entry tpObjs
		tpObj = car(entry)
		refName = cadr(entry)
		netName = boomflow_qa_trim(or(when(car(errset(tpObj->net nil)) tpObj->net->name) ""))
		when(strlen(netName) > 0 && !boomflow_qa_token_match_p(netName powerPat nil)
			checkedTps++
			conns = or(car(errset(axlDBGetConnect(tpObj t) nil)) nil)
			hasShape = nil
			paths = '()
			foreach(obj conns
				cond(
					(equal(car(errset(obj->objType nil)) "shape") hasShape = t)
					(equal(car(errset(obj->objType nil)) "path") paths = cons(obj paths))
				)
			)
			when(!hasShape && equal(length(paths) 1)
				stubPath = car(paths)
				stubLenUu = boomflow_qa_path_length_uu(stubPath)
				stubMil = boomflow_qa_uu_to_mil(stubLenUu)
				when(stubMil > maxStubMil
					boxObj = car(errset(stubPath->bBox nil))
					unless(boomflow_qa_bbox_p(boxObj) boxObj = car(errset(tpObj->bBox nil)))
					lyr = or(car(errset(stubPath->layer nil)) "ETCH/TOP")
					sub = or(nth(1 parseString(lyr "/")) "TOP")
					lObjLayers = list(lyr strcat("VIA CLASS/" sub) strcat("PIN/" sub) "BOARD GEOMETRY/OUTLINE")
					sInfo = sprintf(nil "Testpoint Stub %.1f mil > %.1f mil (%s)" stubMil maxStubMil netName)
					key = boomflow_qa_fp_dedup_key(boxObj sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							detail = sprintf(nil "Testpoint%s on net %s has stub length %.1f mil (> %.1f mil) on %s."
								if(strlen(refName) > 0 then strcat(" " refName) else "")
								netName stubMil maxStubMil lyr)
							emitted = boomflow_qa_emit_fp_item(
								"si_testpoint_stub" "fail" sInfo detail
								boxObj lObjLayers refName netName list(tpObj stubPath) nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	metricsJson = sprintf(nil "{\"maxStubMil\":%.1f,\"checkedTestpoints\":%d}" maxStubMil checkedTps)
	list("si" if(total > 0 then "fail" else "pass") total items metricsJson)
)
)

; -- [37/40] dfa_refdes_proximity  <-  Tait autosilkUtils Quantitative Check --
procedure( boomflow_qa_func_refdes_proximity(dsn cfg maxItems)
let((ignorePat marginUu comps c sym refName side pbBox maxH minH
     topSyms botSyms symList lTexts txt txtBox ownSym ownRef ownEntry ownGap ownCtr
     nbr bestNbr bestGap nbrBox nbrMinH ownMaxH
     lObjLayers sInfo detail seen items total emitted)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern"
		"MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	marginUu = boomflow_qa_mil_to_uu(2.0)

	; Pre-index placed components by side with PLACE_BOUND bbox and height bounds
	topSyms = '()
	botSyms = '()
	comps = or(car(errset(dsn->components nil)) nil)
	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
			pbBox = boomflow_qa_fp_lib_get_sym_box(sym t)
			when(strlen(refName) > 0 && boomflow_qa_bbox_p(pbBox)
				maxH = boomflow_qa_parse_leading_float(or(car(errset(sym->prop->PACKAGE_HEIGHT_MAX nil)) "") 0.0)
				minH = boomflow_qa_parse_leading_float(or(car(errset(sym->prop->PACKAGE_HEIGHT_MIN nil)) "") 0.0)
				if(car(errset(sym->isMirrored nil)) then
					botSyms = cons(list(sym refName pbBox minH maxH) botSyms)
				else
					topSyms = cons(list(sym refName pbBox minH maxH) topSyms)
				)
			)
		)
	)

	seen = makeTable("qaSeenRefProx" nil)
	items = '()
	total = 0

	foreach(sidePair list(list("TOP" topSyms) list("BOTTOM" botSyms))
		side = car(sidePair)
		symList = cadr(sidePair)
		when(symList
			lTexts = or(boomflow_qa_fp_lib_get_object_list('("TEXT") list(strcat("REF DES/SILKSCREEN_" side))) nil)
			foreach(txt lTexts
				ownSym = car(errset(txt->parent nil))
				when(ownSym && equal(car(errset(ownSym->objType nil)) "symbol")
					ownRef = or(car(errset(ownSym->refdes nil)) "")
					when(strlen(ownRef) > 0 && equal(boomflow_qa_trim(or(txt->text "")) ownRef)
						txtBox = boomflow_qa_fp_lib_get_text_box(txt)
						when(boomflow_qa_bbox_p(txtBox)
							ownEntry = nil
							foreach(e symList
								when(!ownEntry && nth(0 e) == ownSym ownEntry = e)
							)
							when(ownEntry
								ownGap = boomflow_qa_bbox_gap(txtBox nth(2 ownEntry))
								when(greaterp(ownGap marginUu)
									ownCtr = boomflow_qa_bbox_center(nth(2 ownEntry))
									ownMaxH = nth(4 ownEntry)
									bestNbr = nil
									bestGap = ownGap
									foreach(nbr symList
										when(nth(0 nbr) != ownSym
											nbrBox = nth(2 nbr)
											nbrMinH = nth(3 nbr)
											; Ignore enclosing shields/frames containing own component center and overhanging tall connectors
											when(!boomflow_qa_pt_in_bbox_p(ownCtr nbrBox) &&
											     (ownMaxH <= 0.0 || nbrMinH <= ownMaxH)
												when(boomflow_qa_bbox_overlaps_p(txtBox nbrBox bestGap)
													let((g)
														g = boomflow_qa_bbox_gap(txtBox nbrBox)
														when(g < bestGap
															bestGap = g
															bestNbr = nbr
														)
													)
												)
											)
										)
									)
									when(bestNbr && (bestGap + marginUu) < ownGap
										lObjLayers = list(
											strcat("REF DES/SILKSCREEN_" side)
											strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
											strcat("PACKAGE GEOMETRY/PLACE_BOUND_" side)
											"BOARD GEOMETRY/OUTLINE"
										)
										sInfo = sprintf(nil "RefDes '%s' closer to %s" ownRef nth(1 bestNbr))
										unless(seen[ownRef]
											seen[ownRef] = t
											total++
											when(total <= maxItems
												detail = sprintf(nil "RefDes '%s' on %s is closer to neighbor %s (%.1f mil) than its own component (%.1f mil)."
													ownRef side nth(1 bestNbr)
													boomflow_qa_uu_to_mil(bestGap) boomflow_qa_uu_to_mil(ownGap))
												emitted = boomflow_qa_emit_fp_item(
													"dfa_refdes_proximity" "warn" sInfo detail
													txtBox lObjLayers ownRef "" list(txt ownSym nth(0 bestNbr)) nil total
												)
												items = cons(cadr(emitted) items)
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
	)
	list("dfa" if(total > 0 then "warn" else "pass") total items nil)
)
)

; -- [38/40] dfa_board_edge_clear  <-  ead-tools + KBEDA Edge & NPTH Keepout --
procedure( boomflow_qa_func_board_edge_clear(dsn cfg maxItems)
let((edgeClearMm edgeClearUu overhangTolUu ignorePat outInfo outPolys outLyr
     safePolys poly expPoly comps c sym refName symBox symPoly outsidePolys violPolys
     side distMm lObjLayers sInfo detail seen items total emitted
     drillCache npthHoles p h dInfo dMax plating holeR holeCtr
     bestHole bestHoleDistMm)
	edgeClearMm = max(0.2 boomflow_qa_cfg_float(cfg "dfaEdgeClearMm" 2.5))
	edgeClearUu = boomflow_qa_mm_to_uu(edgeClearMm)
	overhangTolUu = boomflow_qa_mm_to_uu(0.15)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern"
		"MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")

	outInfo = boomflow_qa_board_outline_polys(dsn)
	outPolys = when(outInfo car(outInfo))
	outLyr = if(outInfo then cadr(outInfo) else "BOARD GEOMETRY/OUTLINE")
	safePolys = '()
	foreach(poly or(outPolys nil)
		expPoly = car(errset(axlPolyExpand(poly (-edgeClearUu) 'NONE) nil))
		foreach(ep or(expPoly nil)
			when(ep && numberp(car(errset(ep->area nil))) && greaterp(ep->area 0.0)
				safePolys = cons(ep safePolys)
			)
		)
	)
	safePolys = reverse(safePolys)

	; Collect NPTH mounting holes (drill >= 1.5 mm)
	drillCache = makeTable("qaEdgeDrill" nil)
	npthHoles = '()
	foreach(p or(boomflow_qa_fp_lib_get_object_list('("pins") nil) nil)
		when(car(errset(p->isThrough nil))
			dInfo = boomflow_qa_padstack_drill_info(or(car(errset(p->name nil)) "") drillCache)
			dMax = nth(2 dInfo)
			plating = nth(3 dInfo)
			when(equal(plating "NON_PLATED") && boomflow_qa_uu_to_mm(dMax) >= 1.5 && boomflow_qa_point_p(car(errset(p->xy nil)))
				npthHoles = cons(list(p p->xy (dMax / 2.0) or(when(car(errset(p->component nil)) p->component->name) "NPTH")) npthHoles)
			)
		)
	)

	seen = makeTable("qaSeenEdge" nil)
	items = '()
	total = 0
	comps = or(car(errset(dsn->components nil)) nil)

	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
			symBox = boomflow_qa_fp_lib_get_sym_box(sym t)
			when(strlen(refName) > 0 && boomflow_qa_bbox_p(symBox)
				side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")
				lObjLayers = list(
					strcat("PACKAGE GEOMETRY/PLACE_BOUND_" side)
					strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
					outLyr
					"BOARD GEOMETRY/OUTLINE"
				)
				; Part A: Board edge clearance (skip overhanging edge connectors that protrude outside outline)
				when(outPolys && safePolys
					symPoly = boomflow_qa_bbox_to_poly(symBox 0.0)
					when(symPoly
						outsidePolys = car(errset(axlPolyOperation(symPoly outPolys 'ANDNOT) nil))
						; Only check components wholly inside the outline (protruding edge connectors are intentional)
						unless(boomflow_qa_poly_has_area(outsidePolys (overhangTolUu * overhangTolUu))
							violPolys = car(errset(axlPolyOperation(symPoly safePolys 'ANDNOT) nil))
							when(boomflow_qa_poly_has_area(violPolys 0.0)
								distMm = boomflow_qa_uu_to_mm(boomflow_qa_bbox_to_poly_edge_dist(symBox outPolys))
								when(distMm < (edgeClearMm - 0.05) && distMm > 0.05
									unless(seen[strcat("edge:" refName)]
										seen[strcat("edge:" refName)] = t
										total++
										when(total <= maxItems
											sInfo = sprintf(nil "Board Edge: %s (%.2f mm < %.1f mm)" refName distMm edgeClearMm)
											detail = sprintf(nil "Component %s (%s) is %.2f mm from board edge (< %.1f mm assembly clearance)."
												refName side distMm edgeClearMm)
											emitted = boomflow_qa_emit_fp_item(
												"dfa_board_edge_clear" "warn" sInfo detail
												symBox lObjLayers refName "" sym nil total
											)
											items = cons(cadr(emitted) items)
										)
									)
								)
							)
						)
					)
				)

				; Part B: NPTH mounting hole clearance
				when(npthHoles
					bestHole = nil
					bestHoleDistMm = edgeClearMm
					foreach(h npthHoles
						holeCtr = nth(1 h)
						holeR = nth(2 h)
						let((holeBb gapUu gapMm)
							holeBb = list(
								list(float(car(holeCtr)) - holeR float(cadr(holeCtr)) - holeR)
								list(float(car(holeCtr)) + holeR float(cadr(holeCtr)) + holeR)
							)
							gapUu = boomflow_qa_bbox_gap(symBox holeBb)
							gapMm = boomflow_qa_uu_to_mm(gapUu)
							when(gapMm < (bestHoleDistMm - 0.05)
								bestHoleDistMm = gapMm
								bestHole = h
							)
						)
					)
					when(bestHole && !seen[strcat("npth:" refName)]
						seen[strcat("npth:" refName)] = t
						total++
						when(total <= maxItems
							sInfo = sprintf(nil "Mounting Hole: %s (%.2f mm < %.1f mm)" refName bestHoleDistMm edgeClearMm)
							detail = sprintf(nil "Component %s (%s) is %.2f mm from NPTH mounting hole %s (< %.1f mm)."
								refName side bestHoleDistMm nth(3 bestHole) edgeClearMm)
							emitted = boomflow_qa_emit_fp_item(
								"dfa_board_edge_clear" "warn" sInfo detail
								symBox lObjLayers refName "" list(sym nth(0 bestHole)) nil total
							)
							items = cons(cadr(emitted) items)
						)
					)
				)
			)
		)
	)
	list("dfa" if(total > 0 then "warn" else "pass") total items nil)
)
)

; -- [39/40] dfa_bga_rework_clear  <-  ead-tools + KBEDA BGA Rework Keepout ---
procedure( boomflow_qa_func_bga_rework_clear(dsn cfg maxItems)
prog((bgaClearMm bgaClearUu ignorePat comps c sym refName side pbBox
     bgaList allComps bga bgaSym bgaRef bgaSide bgaBox nbr nbrSym nbrRef nbrBox
     gapUu gapMm lObjLayers sInfo detail seen items total emitted metricsJson)
	bgaClearMm = max(0.2 boomflow_qa_cfg_float(cfg "dfaBgaClearMm" 2.5))
	bgaClearUu = boomflow_qa_mm_to_uu(bgaClearMm)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern"
		"MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")

	bgaList = '()
	allComps = '()
	comps = or(car(errset(dsn->components nil)) nil)
	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
			pbBox = boomflow_qa_fp_lib_get_sym_box(sym t)
			when(strlen(refName) > 0 && boomflow_qa_bbox_p(pbBox)
				side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")
				allComps = cons(list(sym refName side pbBox) allComps)
				when(boomflow_qa_is_bga_symbol(sym)
					bgaList = cons(list(sym refName side pbBox) bgaList)
				)
			)
		)
	)

	when(!bgaList
		metricsJson = sprintf(nil "{\"bgaCount\":0,\"bgaClearMm\":%.2f}" bgaClearMm)
		return(list("dfa" "pass" 0 '() metricsJson))
	)

	seen = makeTable("qaSeenBgaClr" nil)
	items = '()
	total = 0

	foreach(bga bgaList
		bgaSym = nth(0 bga)
		bgaRef = nth(1 bga)
		bgaSide = nth(2 bga)
		bgaBox = nth(3 bga)
		foreach(nbr allComps
			nbrSym = nth(0 nbr)
			nbrRef = nth(1 nbr)
			when(nbrSym != bgaSym && equal(nth(2 nbr) bgaSide)
				nbrBox = nth(3 nbr)
				when(boomflow_qa_bbox_overlaps_p(bgaBox nbrBox bgaClearUu)
					gapUu = boomflow_qa_bbox_gap(bgaBox nbrBox)
					gapMm = boomflow_qa_uu_to_mm(gapUu)
					when(gapMm < (bgaClearMm - 0.05)
						let((k)
							k = strcat(bgaRef "::" nbrRef)
							unless(seen[k]
								seen[k] = t
								total++
								when(total <= maxItems
									lObjLayers = list(
										strcat("PACKAGE GEOMETRY/PLACE_BOUND_" bgaSide)
										strcat("PACKAGE GEOMETRY/SILKSCREEN_" bgaSide)
										strcat("PIN/" bgaSide)
										"BOARD GEOMETRY/OUTLINE"
									)
									sInfo = sprintf(nil "BGA Rework: %s -> %s (%.2f mm < %.1f mm)" bgaRef nbrRef gapMm bgaClearMm)
									detail = sprintf(nil "Component %s is %.2f mm from BGA %s on %s (< %.1f mm rework clearance)."
										nbrRef gapMm bgaRef bgaSide bgaClearMm)
									emitted = boomflow_qa_emit_fp_item(
										"dfa_bga_rework_clear" "warn" sInfo detail
										nbrBox lObjLayers nbrRef "" list(bgaSym nbrSym) nil total
									)
									items = cons(cadr(emitted) items)
								)
							)
						)
					)
				)
			)
		)
	)
	metricsJson = sprintf(nil "{\"bgaCount\":%d,\"bgaClearMm\":%.2f}" length(bgaList) bgaClearMm)
	return(list("dfa" if(total > 0 then "warn" else "pass") total items metricsJson))
)
)

; -- [40/40] dfa_wave_solder_clear  <-  ead-tools + quick_chSmd2ThrP ----------
procedure( boomflow_qa_func_wave_solder_clear(dsn cfg maxItems)
let((waveClearMm waveClearUu ignorePat drillCache comps c sym refName pins
     hasThru allSmd p dInfo waveSide pthTopPins pthBotPins smdTopComps smdBotComps
     sidePair side smdList pthList smd smdSym smdRef smdBox bestPin bestGapMm
     pthEntry pthPin pthBox pthLabel gapMm lObjLayers sInfo detail seen items total emitted)
	waveClearMm = max(0.2 boomflow_qa_cfg_float(cfg "dfaWaveClearMm" 3.0))
	waveClearUu = boomflow_qa_mm_to_uu(waveClearMm)
	ignorePat = boomflow_qa_cfg_str(cfg "ignoreCompPattern"
		"MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH")
	drillCache = makeTable("qaWaveDrill" nil)

	pthTopPins = '()
	pthBotPins = '()
	smdTopComps = '()
	smdBotComps = '()
	comps = or(car(errset(dsn->components nil)) nil)

	foreach(c comps
		sym = car(errset(c->symbol nil))
		when(sym && !boomflow_qa_is_ignored_comp(c sym ignorePat)
			refName = or(car(errset(c->name nil)) car(errset(sym->refdes nil)) "")
			pins = or(car(errset(sym->pins nil)) nil)
			when(strlen(refName) > 0 && pins
				hasThru = nil
				allSmd = t
				foreach(p pins
					if(car(errset(p->isThrough nil)) then
						dInfo = boomflow_qa_padstack_drill_info(or(car(errset(p->name nil)) "") drillCache)
						when(nth(3 dInfo) != "NON_PLATED" && greaterp(nth(2 dInfo) 0.0001)
							hasThru = t
							allSmd = nil
						)
					)
				)
				cond(
					(hasThru
						; Wave-solder side is the opposite side of PTH component mounting
						waveSide = if(car(errset(sym->isMirrored nil)) then "TOP" else "BOTTOM")
						foreach(p pins
							when(car(errset(p->isThrough nil)) && boomflow_qa_bbox_p(car(errset(p->bBox nil)))
								dInfo = boomflow_qa_padstack_drill_info(or(car(errset(p->name nil)) "") drillCache)
								when(nth(3 dInfo) != "NON_PLATED" && greaterp(nth(2 dInfo) 0.0001)
									pthLabel = sprintf(nil "%s.%s" refName or(car(errset(p->number nil)) ""))
									if(waveSide == "TOP" then
										pthTopPins = cons(list(p p->bBox pthLabel) pthTopPins)
									else
										pthBotPins = cons(list(p p->bBox pthLabel) pthBotPins)
									)
								)
							)
						)
					)
					(allSmd
						let((sb)
							sb = boomflow_qa_fp_lib_get_sym_box(sym t)
							when(boomflow_qa_bbox_p(sb)
								if(car(errset(sym->isMirrored nil)) then
									smdBotComps = cons(list(sym refName sb) smdBotComps)
								else
									smdTopComps = cons(list(sym refName sb) smdTopComps)
								)
							)
						)
					)
				)
			)
		)
	)

	seen = makeTable("qaSeenWave" nil)
	items = '()
	total = 0

	foreach(sidePair list(list("BOTTOM" smdBotComps pthBotPins) list("TOP" smdTopComps pthTopPins))
		side = nth(0 sidePair)
		smdList = nth(1 sidePair)
		pthList = nth(2 sidePair)
		when(smdList && pthList
			foreach(smd smdList
				smdSym = nth(0 smd)
				smdRef = nth(1 smd)
				smdBox = nth(2 smd)
				bestPin = nil
				bestGapMm = waveClearMm
				foreach(pthEntry pthList
					pthBox = nth(1 pthEntry)
					when(boomflow_qa_bbox_overlaps_p(smdBox pthBox waveClearUu)
						gapMm = boomflow_qa_uu_to_mm(boomflow_qa_bbox_gap(smdBox pthBox))
						when(gapMm < (bestGapMm - 0.05)
							bestGapMm = gapMm
							bestPin = pthEntry
						)
					)
				)
				when(bestPin && !seen[smdRef]
					seen[smdRef] = t
					total++
					when(total <= maxItems
						pthPin = nth(0 bestPin)
						pthLabel = nth(2 bestPin)
						lObjLayers = list(
							strcat("PIN/" side)
							strcat("PACKAGE GEOMETRY/PLACE_BOUND_" side)
							strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
							"BOARD GEOMETRY/OUTLINE"
						)
						sInfo = sprintf(nil "Wave Solder: %s -> %s (%.2f mm < %.1f mm)" smdRef pthLabel bestGapMm waveClearMm)
						detail = sprintf(nil "Wave-side SMD %s on %s is %.2f mm from PTH pin %s (< %.1f mm wave solder clearance)."
							smdRef side bestGapMm pthLabel waveClearMm)
						emitted = boomflow_qa_emit_fp_item(
							"dfa_wave_solder_clear" "warn" sInfo detail
							smdBox lObjLayers smdRef "" list(smdSym pthPin) nil total
						)
						items = cons(cadr(emitted) items)
					)
				)
			)
		)
	)
	list("dfa" if(total > 0 then "warn" else "pass") total items nil)
)
)

; ============================================================================
; Public Entrypoint 2: Run Single Rule (with Visibility Protection & Isolation)
; ============================================================================

procedure( boomflow_QA_RunRule(ruleId cfgStr)
prog((dsn cfg maxItems visSaved ffEn ffOn res cat status total items metrics errMsg)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_qa_json_err("No Allegro board design is currently open."))
	)
	unless(car(errset(axlOKToProceed() nil))
		errset(axlShell("done") nil)
	)
	cfg = boomflow_qa_parse_cfg(cfgStr)
	maxItems = max(10 min(5000 boomflow_qa_cfg_int(cfg "maxItems" 500)))
	; Purge stale cached specs/layers/anchors for this ruleId before re-running
	let((pref k)
		pref = strcat(ruleId ":")
		when(boomflow_qa_state->issueSpecs
			foreach(k boomflow_qa_state->issueSpecs
				when(equal(nindex(k pref) 1) remove(k boomflow_qa_state->issueSpecs))
			)
		)
		when(boomflow_qa_state->issueLayers
			foreach(k boomflow_qa_state->issueLayers
				when(equal(nindex(k pref) 1) remove(k boomflow_qa_state->issueLayers))
			)
		)
		when(boomflow_qa_state->issueAnchors
			foreach(k boomflow_qa_state->issueAnchors
				when(equal(nindex(k pref) 1) remove(k boomflow_qa_state->issueAnchors))
			)
		)
	)
	visSaved = car(errset(axlVisibleGet() nil))
	ffEn = car(errset(axlGetFindFilter(nil) nil))
	ffOn = car(errset(axlGetFindFilter(t) nil))

	res = errset(
		cond(
			; 1. general (2)
			(ruleId == "general_design_unit"          boomflow_qa_func_design_unit(dsn cfg maxItems))
			(ruleId == "general_check_drc"            boomflow_qa_func_check_drc(dsn cfg maxItems))
			; 2. package (6)
			(ruleId == "package_no_refdes"            boomflow_qa_func_no_refdes(dsn cfg maxItems))
			(ruleId == "package_symbol_orient"        boomflow_qa_func_symbol_orient(dsn cfg maxItems))
			(ruleId == "package_comp_origin"          boomflow_qa_func_comp_origin(dsn cfg maxItems))
			(ruleId == "package_no_place_bound"       boomflow_qa_func_no_place_bound(dsn cfg maxItems))
			(ruleId == "package_pad_no_solder"        boomflow_qa_func_pad_no_solder(dsn cfg maxItems))
			(ruleId == "package_pad_no_paste"         boomflow_qa_func_pad_no_paste(dsn cfg maxItems))
			; 3. design (9)
			(ruleId == "design_cline_acute"           boomflow_qa_func_cline_acute(dsn cfg maxItems))
			(ruleId == "design_dangling_cline"        boomflow_qa_func_dangling_cline(dsn cfg maxItems))
			(ruleId == "design_dangling_via"          boomflow_qa_func_dangling_via(dsn cfg maxItems))
			(ruleId == "design_dup_shape"             boomflow_qa_func_dup_shape(dsn cfg maxItems))
			(ruleId == "design_via_overlap"           boomflow_qa_func_via_overlap(dsn cfg maxItems))
			(ruleId == "design_short_cline"           boomflow_qa_func_short_cline(dsn cfg maxItems))
			(ruleId == "design_anti_etch_via"         boomflow_qa_func_anti_etch_via(dsn cfg maxItems))
			(ruleId == "design_invalid_symbol"        boomflow_qa_func_invalid_symbol(dsn cfg maxItems))
			(ruleId == "design_antipad_clearance"     boomflow_qa_func_antipad_clearance(dsn cfg maxItems))
			; 4. electrical (4)
			(ruleId == "electrical_single_net"        boomflow_qa_func_single_net(dsn cfg maxItems))
			(ruleId == "electrical_single_pin_comp"   boomflow_qa_func_single_pin_comp(dsn cfg maxItems))
			(ruleId == "electrical_two_pin_same_net"  boomflow_qa_func_two_pin_same_net(dsn cfg maxItems))
			(ruleId == "electrical_same_val_diff_pkg" boomflow_qa_func_same_val_diff_pkg(dsn cfg maxItems))
			; 5. process (13)
			(ruleId == "process_via_kind"             boomflow_qa_func_via_kind(dsn cfg maxItems))
			(ruleId == "process_etch_on_solder"       boomflow_qa_func_etch_on_solder(dsn cfg maxItems))
			(ruleId == "process_check_silk_width"     boomflow_qa_func_check_silk_width(dsn cfg maxItems))
			(ruleId == "process_text_direction"       boomflow_qa_func_text_direction(dsn cfg maxItems))
			(ruleId == "process_refdes_no_same_layer" boomflow_qa_func_refdes_no_same_layer(dsn cfg maxItems))
			(ruleId == "process_line_to_pin_acute"    boomflow_qa_func_line_to_pin_acute(dsn cfg maxItems))
			(ruleId == "process_text_to_solder_mask"  boomflow_qa_func_text_to_solder_mask(dsn cfg maxItems))
			(ruleId == "process_text_mirror"          boomflow_qa_func_text_mirror(dsn cfg maxItems))
			(ruleId == "process_copper_rate"          boomflow_qa_func_copper_rate(dsn cfg maxItems))
			(ruleId == "process_nc_route_path_check"  boomflow_qa_func_nc_route_path_check(dsn cfg maxItems))
			(ruleId == "process_aspect_ratio"         boomflow_qa_func_aspect_ratio(dsn cfg maxItems))
			(ruleId == "process_copper_trace_cap"     boomflow_qa_func_copper_trace_cap(dsn cfg maxItems))
			(ruleId == "process_annular_ring"         boomflow_qa_func_annular_ring(dsn cfg maxItems))
			; 6. si (2)
			(ruleId == "si_cross_plane"               boomflow_qa_func_cross_plane(dsn cfg maxItems))
			(ruleId == "si_testpoint_stub"            boomflow_qa_func_testpoint_stub(dsn cfg maxItems))
			; 7. dfa (4)
			(ruleId == "dfa_refdes_proximity"         boomflow_qa_func_refdes_proximity(dsn cfg maxItems))
			(ruleId == "dfa_board_edge_clear"         boomflow_qa_func_board_edge_clear(dsn cfg maxItems))
			(ruleId == "dfa_bga_rework_clear"         boomflow_qa_func_bga_rework_clear(dsn cfg maxItems))
			(ruleId == "dfa_wave_solder_clear"        boomflow_qa_func_wave_solder_clear(dsn cfg maxItems))
			(t list("unknown" "error" 0 '() nil sprintf(nil "Unknown FP_QA ruleId: %s" ruleId)))
		)
		nil
	)

	errset(axlClearSelSet() nil)
	when(visSaved
		errset(axlVisibleSet(visSaved) nil)
	)
	when(ffEn
		errset(axlSetFindFilter(?enabled cons("noall" ffEn) ?onButtons cons("noall" or(ffOn nil))) nil)
	)

	if(!res then
		errMsg = sprintf(nil "SKILL runtime error in %s: %L" ruleId errset.errset)
		return(boomflow_qa_make_rule_result(ruleId "unknown" "error" 0 '() nil 0 errMsg))
	)

	res = car(res)
	cat = nth(0 res)
	status = nth(1 res)
	total = nth(2 res)
	items = nth(3 res)
	metrics = nth(4 res)
	errMsg = if(length(res) >= 6 then nth(5 res) else nil)
	return(boomflow_qa_make_rule_result(ruleId cat status total items metrics 0 errMsg))
)
)

; ============================================================================
; Public Entrypoint 3: Focus Item (Uses Exact FP_QA vlayer_list + Saved View)
; ============================================================================

procedure( boomflow_qa_ensure_saved_view(dsn)
let((curName)
	curName = or(car(errset(dsn->name nil)) "")
	when(boomflow_qa_state->savedVis == nil || boomflow_qa_state->savedDesignName != curName
		boomflow_qa_state->savedVis = car(errset(axlVisibleGet() nil))
		boomflow_qa_state->savedWinBox = car(errset(axlWindowBoxGet() nil))
		boomflow_qa_state->savedDesignName = curName
	)
)
)

procedure( boomflow_qa_switch_to_layer_list(layerList fallbackLayer)
let((lyr uLyr parts cls sub)
	errset(progn(
		axlVisibleDesign(nil)
		errset(axlVisibleLayer("BOARD GEOMETRY/DESIGN_OUTLINE" t) nil)
		errset(axlVisibleLayer("BOARD GEOMETRY/OUTLINE" t) nil)
		if(listp(layerList) && length(layerList) > 0 then
			foreach(lyr layerList
				when(stringp(lyr) && strlen(lyr) > 0 && axlIsLayer(lyr)
					errset(axlVisibleLayer(lyr t) nil)
				)
			)
		else
			uLyr = upperCase(boomflow_qa_trim(if(stringp(fallbackLayer) then fallbackLayer else "")))
			when(strlen(uLyr) > 0
				errset(axlVisibleLayer(fallbackLayer t) nil)
				parts = parseString(uLyr "/")
				cls = car(parts)
				sub = cadr(parts)
				when(cls == "ETCH" && sub
					errset(axlVisibleLayer(strcat("PIN/" sub) t) nil)
					errset(axlVisibleLayer(strcat("VIA CLASS/" sub) t) nil)
				)
			)
		)
		axlVisibleUpdate(t)
	) nil)
)
)

procedure( boomflow_qa_resolve_live_via(vx vy)
let((tol box vis sel best bestD v vxy d)
	tol = boomflow_qa_mil_to_uu(2.0)
	box = list(list(float(vx) - tol float(vy) - tol) list(float(vx) + tol float(vy) + tol))
	vis = car(errset(axlVisibleGet() nil))
	sel = nil
	errset(progn(
		axlClearSelSet()
		axlVisibleDesign(t)
		axlSetFindFilter(?enabled '("noall" "vias") ?onButtons '("noall" "vias"))
		axlSingleSelectBox(box)
		sel = or(axlGetSelSet() nil)
		axlClearSelSet()
	) nil)
	when(vis errset(axlVisibleSet(vis) nil))
	best = nil
	bestD = tol * 2.0
	foreach(v sel
		vxy = car(errset(v->xy nil))
		when(boomflow_qa_point_p(vxy)
			d = boomflow_qa_dist(vxy list(float(vx) float(vy)))
			when(d <= bestD
				bestD = d
				best = v
			)
		)
	)
	best
)
)

procedure( boomflow_qa_resolve_live_pin(ref num px py)
let((comp sym best bestD p pNum pxy d exactBest exactD)
	comp = when(stringp(ref) && strlen(ref) > 0 car(errset(axlDBFindByName('refdes ref) nil)))
	sym = when(comp car(errset(comp->symbol nil)))
	best = nil
	bestD = 1e12
	exactBest = nil
	exactD = 1e12
	foreach(p or(when(sym car(errset(sym->pins nil))) nil)
		pxy = car(errset(p->xy nil))
		d = if(boomflow_qa_point_p(pxy) then boomflow_qa_dist(pxy list(float(px) float(py))) else 1e9)
		pNum = sprintf(nil "%s" or(car(errset(p->number nil)) ""))
		when(stringp(num) && strlen(num) > 0 && pNum == num && d < exactD
			exactD = d
			exactBest = p
		)
		when(d < bestD
			bestD = d
			best = p
		)
	)
	or(exactBest best)
)
)

procedure( boomflow_qa_resolve_live_symbol(dsn ref sx sy)
let((comp best bestD s sxy d tol)
	if(stringp(ref) && strlen(ref) > 0 then
		comp = car(errset(axlDBFindByName('refdes ref) nil))
		when(comp or(car(errset(comp->symbol nil)) comp))
	else
		tol = boomflow_qa_mil_to_uu(5.0)
		best = nil
		bestD = tol
		foreach(s or(when(dsn car(errset(dsn->symbols nil))) nil)
			sxy = car(errset(s->xy nil))
			when(boomflow_qa_point_p(sxy)
				d = boomflow_qa_dist(sxy list(float(sx) float(sy)))
				when(d <= bestD
					bestD = d
					best = s
				)
			)
		)
		best
	)
)
)

procedure( boomflow_qa_resolve_live_drc(dsn drcName drcLayer dx dy)
let((tol best bestScore d dxy dbb dist score out v)
	tol = boomflow_qa_mil_to_uu(5.0)
	best = nil
	bestScore = 1e12
	foreach(d or(when(dsn car(errset(dsn->drcs nil))) nil)
		dxy = car(errset(d->xy nil))
		unless(boomflow_qa_point_p(dxy)
			dbb = car(errset(d->bBox nil))
			dxy = when(boomflow_qa_bbox_p(dbb) boomflow_qa_bbox_center(dbb))
		)
		when(boomflow_qa_point_p(dxy)
			dist = boomflow_qa_dist(dxy list(float(dx) float(dy)))
			when(dist <= tol
				score = dist
				when(stringp(drcName) && strlen(drcName) > 0 && or(car(errset(d->name nil)) "") != drcName
					score = score + tol * 0.5
				)
				when(stringp(drcLayer) && strlen(drcLayer) > 0 && or(car(errset(d->layer nil)) "") != drcLayer
					score = score + tol * 0.25
				)
				when(score < bestScore
					bestScore = score
					best = d
				)
			)
		)
	)
	out = '()
	when(best
		out = cons(best out)
		; Also highlight the violating partner objects (e.g., colliding packages/pads/clines)
		foreach(v or(car(errset(best->violations nil)) nil)
			when(v && car(errset(v->objType nil))
				out = cons(v out)
			)
		)
	)
	reverse(out)
)
)

procedure( boomflow_qa_resolve_live_text(textStr layerStr tx ty)
let((tol box vis ffEn ffOn sel best bestScore o oxy obb dist score)
	tol = boomflow_qa_mil_to_uu(8.0)
	box = list(list(float(tx) - tol float(ty) - tol) list(float(tx) + tol float(ty) + tol))
	vis = car(errset(axlVisibleGet() nil))
	ffEn = car(errset(axlGetFindFilter(nil) nil))
	ffOn = car(errset(axlGetFindFilter(t) nil))
	sel = nil
	errset(progn(
		axlClearSelSet()
		if(stringp(layerStr) && strlen(layerStr) > 0 && axlIsLayer(layerStr) then
			axlVisibleDesign(nil)
			axlVisibleLayer(layerStr t)
		else
			axlVisibleDesign(t)
		)
		axlSetFindFilter(?enabled '("noall" "TEXT") ?onButtons '("noall" "TEXT"))
		axlSingleSelectBox(box)
		sel = or(axlGetSelSet() nil)
		axlClearSelSet()
	) nil)
	when(vis errset(axlVisibleSet(vis) nil))
	when(ffEn errset(axlSetFindFilter(?enabled cons("noall" ffEn) ?onButtons cons("noall" or(ffOn nil))) nil))
	best = nil
	bestScore = 1e12
	foreach(o sel
		oxy = car(errset(o->xy nil))
		unless(boomflow_qa_point_p(oxy)
			obb = car(errset(o->bBox nil))
			oxy = when(boomflow_qa_bbox_p(obb) boomflow_qa_bbox_center(obb))
		)
		when(boomflow_qa_point_p(oxy)
			dist = boomflow_qa_dist(oxy list(float(tx) float(ty)))
			score = dist
			when(stringp(textStr) && strlen(textStr) > 0 && or(car(errset(o->text nil)) "") != textStr
				score = score + tol * 2.0
			)
			when(score < bestScore
				bestScore = score
				best = o
			)
		)
	)
	best
)
)

procedure( boomflow_qa_resolve_live_shape(layerStr netName x1 y1 x2 y2)
let((pad box vis ffEn ffOn sel best bestScore o obb cx cy ocx ocy oNet score)
	pad = boomflow_qa_mil_to_uu(2.0)
	box = list(
		list(min(float(x1) float(x2)) - pad min(float(y1) float(y2)) - pad)
		list(max(float(x1) float(x2)) + pad max(float(y1) float(y2)) + pad)
	)
	cx = (float(x1) + float(x2)) / 2.0
	cy = (float(y1) + float(y2)) / 2.0
	vis = car(errset(axlVisibleGet() nil))
	ffEn = car(errset(axlGetFindFilter(nil) nil))
	ffOn = car(errset(axlGetFindFilter(t) nil))
	sel = nil
	errset(progn(
		axlClearSelSet()
		if(stringp(layerStr) && strlen(layerStr) > 0 && axlIsLayer(layerStr) then
			axlVisibleDesign(nil)
			axlVisibleLayer(layerStr t)
		else
			axlVisibleDesign(t)
		)
		axlSetFindFilter(?enabled '("noall" "SHAPES") ?onButtons '("noall" "SHAPES"))
		axlSingleSelectBox(box)
		sel = or(axlGetSelSet() nil)
		axlClearSelSet()
	) nil)
	when(vis errset(axlVisibleSet(vis) nil))
	when(ffEn errset(axlSetFindFilter(?enabled cons("noall" ffEn) ?onButtons cons("noall" or(ffOn nil))) nil))
	best = nil
	bestScore = 1e12
	foreach(o sel
		obb = car(errset(o->bBox nil))
		when(boomflow_qa_bbox_p(obb)
			ocx = (float(caar(obb)) + float(caadr(obb))) / 2.0
			ocy = (float(cadar(obb)) + float(cadadr(obb))) / 2.0
			score = abs(float(caar(obb)) - float(x1)) + abs(float(cadar(obb)) - float(y1)) +
			        abs(float(caadr(obb)) - float(x2)) + abs(float(cadadr(obb)) - float(y2)) +
			        boomflow_qa_dist(list(ocx ocy) list(cx cy))
			oNet = or(when(car(errset(o->net nil)) o->net->name) "")
			when(stringp(netName) && strlen(netName) > 0 && oNet != netName
				score = score + boomflow_qa_mil_to_uu(50.0)
			)
			when(score < bestScore
				bestScore = score
				best = o
			)
		)
	)
	best
)
)

procedure( boomflow_qa_resolve_live_seg(layerStr p1 p2)
let((tol box vis ffEn ffOn sel best bestScore o se sp1 sp2 dFwd dRev d)
	if(!boomflow_qa_point_p(p1) || !boomflow_qa_point_p(p2) then
		nil
	else
		tol = boomflow_qa_mil_to_uu(2.5)
		; Query around p1 (always lies on both straight and arc segments)
		box = list(
			list(float(car(p1)) - tol float(cadr(p1)) - tol)
			list(float(car(p1)) + tol float(cadr(p1)) + tol)
		)
		vis = car(errset(axlVisibleGet() nil))
		ffEn = car(errset(axlGetFindFilter(nil) nil))
		ffOn = car(errset(axlGetFindFilter(t) nil))
		sel = nil
		errset(progn(
			axlClearSelSet()
			if(stringp(layerStr) && strlen(layerStr) > 0 && axlIsLayer(layerStr) then
				axlVisibleDesign(nil)
				axlVisibleLayer(layerStr t)
			else
				axlVisibleDesign(t)
			)
			axlSetFindFilter(?enabled '("noall" "CLINESEGS" "LINESEGS") ?onButtons '("noall" "CLINESEGS" "LINESEGS"))
			axlSingleSelectBox(box)
			sel = or(axlGetSelSet() nil)
			axlClearSelSet()
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		when(ffEn errset(axlSetFindFilter(?enabled cons("noall" ffEn) ?onButtons cons("noall" or(ffOn nil))) nil))
		best = nil
		bestScore = tol * 4.0
		foreach(o sel
			se = car(errset(o->startEnd nil))
			when(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se))
				sp1 = car(se)
				sp2 = cadr(se)
				dFwd = boomflow_qa_dist(sp1 p1) + boomflow_qa_dist(sp2 p2)
				dRev = boomflow_qa_dist(sp1 p2) + boomflow_qa_dist(sp2 p1)
				d = min(dFwd dRev)
				when(d <= bestScore
					bestScore = d
					best = o
				)
			)
		)
		best
	)
)
)

procedure( boomflow_qa_resolve_live_path(layerStr p1 p2 x1 y1 x2 y2)
let((tol qx qy box vis ffEn ffOn sel best bestScore o obb score)
	tol = boomflow_qa_mil_to_uu(3.0)
	if(boomflow_qa_point_p(p1) then
		qx = float(car(p1))
		qy = float(cadr(p1))
	else
		qx = (float(x1) + float(x2)) / 2.0
		qy = (float(y1) + float(y2)) / 2.0
	)
	box = list(list(qx - tol qy - tol) list(qx + tol qy + tol))
	vis = car(errset(axlVisibleGet() nil))
	ffEn = car(errset(axlGetFindFilter(nil) nil))
	ffOn = car(errset(axlGetFindFilter(t) nil))
	sel = nil
	errset(progn(
		axlClearSelSet()
		if(stringp(layerStr) && strlen(layerStr) > 0 && axlIsLayer(layerStr) then
			axlVisibleDesign(nil)
			axlVisibleLayer(layerStr t)
		else
			axlVisibleDesign(t)
		)
		axlSetFindFilter(?enabled '("noall" "CLINES" "LINES") ?onButtons '("noall" "CLINES" "LINES"))
		axlSingleSelectBox(box)
		sel = or(axlGetSelSet() nil)
		axlClearSelSet()
	) nil)
	when(vis errset(axlVisibleSet(vis) nil))
	when(ffEn errset(axlSetFindFilter(?enabled cons("noall" ffEn) ?onButtons cons("noall" or(ffOn nil))) nil))
	best = nil
	bestScore = 1e12
	foreach(o sel
		obb = car(errset(o->bBox nil))
		when(boomflow_qa_bbox_p(obb)
			score = abs(float(caar(obb)) - float(x1)) + abs(float(cadar(obb)) - float(y1)) +
			        abs(float(caadr(obb)) - float(x2)) + abs(float(cadadr(obb)) - float(y2))
			when(score < bestScore
				bestScore = score
				best = o
			)
		)
	)
	best
)
)

procedure( boomflow_qa_resolve_hl_specs(dsn specs)
let((out sp kind obj multi o)
	out = '()
	foreach(sp or(specs nil)
		kind = when(listp(sp) car(sp))
		obj = nil
		multi = nil
		cond(
			(kind == "pin"
				obj = boomflow_qa_resolve_live_pin(nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp))
			)
			(kind == "via"
				obj = boomflow_qa_resolve_live_via(nth(1 sp) nth(2 sp))
			)
			(kind == "symbol"
				obj = boomflow_qa_resolve_live_symbol(dsn nth(1 sp) nth(2 sp) nth(3 sp))
			)
			(kind == "drc"
				multi = boomflow_qa_resolve_live_drc(dsn nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp))
			)
			(kind == "text"
				obj = boomflow_qa_resolve_live_text(nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp))
			)
			(kind == "shape"
				obj = boomflow_qa_resolve_live_shape(nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp) nth(5 sp) nth(6 sp))
			)
			(kind == "seg"
				if(stringp(nth(1 sp)) then
					obj = boomflow_qa_resolve_live_seg(nth(1 sp) nth(2 sp) nth(3 sp))
				else
					obj = boomflow_qa_resolve_live_seg("" nth(1 sp) nth(2 sp))
				)
			)
			(kind == "path"
				obj = boomflow_qa_resolve_live_path(nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp) nth(5 sp) nth(6 sp) nth(7 sp))
			)
		)
		when(obj && car(errset(obj->objType nil))
			out = cons(obj out)
		)
		foreach(o or(multi nil)
			when(o && car(errset(o->objType nil))
				out = cons(o out)
			)
		)
	)
	reverse(out)
)
)

procedure( boomflow_qa_clear_highlights(@optional (clearAll nil) (redraw t))
let((dsn liveIds d validDbids)
	dsn = car(errset(axlDBGetDesign() nil))
	; Fast-path: dehighlight cached live DBIDs first (preserves user's own permanent net colors)
	when(boomflow_qa_state->lastHlDbids
		validDbids = '()
		foreach(d boomflow_qa_state->lastHlDbids
			when(d && car(errset(d->objType nil))
				validDbids = cons(d validDbids)
			)
		)
		when(validDbids
			errset(axlDehighlightObject(validDbids nil) nil)
			when(clearAll
				errset(axlDehighlightObject(validDbids t) nil)
			)
		)
		boomflow_qa_state->lastHlDbids = nil
	)
	; Fallback: re-resolve lastHlSpecs if DBIDs went stale across commands
	when(boomflow_qa_state->lastHlSpecs
		liveIds = boomflow_qa_resolve_hl_specs(dsn boomflow_qa_state->lastHlSpecs)
		when(liveIds
			errset(axlDehighlightObject(liveIds nil) nil)
			when(clearAll
				errset(axlDehighlightObject(liveIds t) nil)
			)
		)
		boomflow_qa_state->lastHlSpecs = nil
	)
	errset(axlClearSelSet() nil)
	errset(axlClearDynamics() nil)
	when(redraw
		errset(axlVisibleUpdate(t) nil)
		errset(axlFlushDisplay() nil)
	)
	t
)
)

procedure( boomflow_qa_pick_marker_color()
let((bestIdx bestDist i rgb r g b dist)
	if(numberp(boomflow_qa_state->markerColorIdx) then
		boomflow_qa_state->markerColorIdx
	else
		bestIdx = 1
		bestDist = 999999
		for(i 1 192
			rgb = car(errset(axlColorGet(i) nil))
			when(listp(rgb) && length(rgb) == 3
				r = car(rgb)
				g = cadr(rgb)
				b = caddr(rgb)
				dist = abs(r - 255) + abs(g - 255) + abs(b - 0)
				when(dist < bestDist
					bestDist = dist
					bestIdx = i
				)
			)
		)
		boomflow_qa_state->markerColorIdx = bestIdx
		bestIdx
	)
)
)

procedure( boomflow_qa_collect_created(res acc)
let((out o)
	out = acc
	cond(
		(!res nil)
		(listp(res)
			foreach(o res
				when(o
					out = boomflow_qa_collect_created(o out)
				)
			)
		)
		(car(errset(res->objType nil))
			out = cons(res out)
		)
	)
	out
)
)

; Sweep any legacy BF_QA_MARKER shapes left over from older sessions (never creates new DB markers)
procedure( boomflow_qa_delete_focus_marker(@optional (forceSweep nil))
let((cnt obj markerLayer vis stray)
	cnt = 0
	markerLayer = "BOARD GEOMETRY/BF_QA_MARKER"
	when((forceSweep || boomflow_qa_state->hasFocusMarker) && boomflow_qa_layer_exists(markerLayer)
		vis = car(errset(axlVisibleGet() nil))
		errset(progn(
			axlClearSelSet()
			axlVisibleDesign(nil)
			axlVisibleLayer(markerLayer t)
			axlSetFindFilter(?enabled '("noall" "lines" "shapes" "text") ?onButtons '("noall" "lines" "shapes" "text"))
			axlAddSelectAll()
			stray = or(axlGetSelSet() nil)
			axlClearSelSet()
			foreach(obj stray
				when(obj && car(errset(obj->objType nil))
					when(car(errset(axlDeleteObject(obj) nil))
						cnt++
					)
				)
			)
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		errset(axlVisibleLayer(markerLayer nil) nil)
	)
	boomflow_qa_state->hasFocusMarker = nil
	cnt
)
)

procedure( boomflow_qa_find_specs_by_anchor(x y layerStr refdesStr)
let((uLyr uRef tol bestId bestScore k anch ax ay aLyr aRef d score)
	bestId = nil
	bestScore = 1e12
	when(boomflow_qa_state->issueAnchors && boomflow_qa_state->issueSpecs
		uLyr = upperCase(boomflow_qa_trim(if(stringp(layerStr) then layerStr else "")))
		uRef = boomflow_qa_trim(if(stringp(refdesStr) then refdesStr else ""))
		tol = boomflow_qa_mil_to_uu(2.0)
		foreach(k boomflow_qa_state->issueAnchors
			when(boomflow_qa_state->issueSpecs[k]
				anch = boomflow_qa_state->issueAnchors[k]
				ax = nth(0 anch)
				ay = nth(1 anch)
				aLyr = nth(2 anch)
				aRef = nth(3 anch)
				d = boomflow_qa_dist(list(float(x) float(y)) list(float(ax) float(ay)))
				when(d <= tol
					score = d
					when(strlen(uLyr) > 0 && aLyr != uLyr score = score + tol * 0.5)
					when(strlen(uRef) > 0 && aRef != uRef score = score + tol * 0.5)
					when(score < bestScore
						bestScore = score
						bestId = k
					)
				)
			)
		)
	)
	when(bestId boomflow_qa_state->issueSpecs[bestId])
)
)

procedure( boomflow_QA_FocusItem(xVal yVal bboxCsv layerStr refdesStr netStr autoSwitchLayer @optional (issueId "") (spotlightDim t))
prog((dsn x y padUU x1 y1 x2 y2 bbParts winBox specs hlSpecs sp kind hlTargets doSwitch doSpotlight idKey vLayers uLyr refTrim)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_qa_json_err("No Allegro board design is currently open."))
	)

	x = boomflow_qa_to_float(xVal 0.0)
	y = boomflow_qa_to_float(yVal 0.0)
	doSwitch = boomflow_qa_to_bool(autoSwitchLayer t)
	doSpotlight = boomflow_qa_to_bool(spotlightDim t)
	padUU = boomflow_qa_mil_to_uu(65.0)
	idKey = if(stringp(issueId) then boomflow_qa_trim(issueId) else "")
	vLayers = when(boomflow_qa_state->issueLayers && strlen(idKey) > 0
		boomflow_qa_state->issueLayers[idKey]
	)

	; One-time cleanup if a legacy BF_QA_MARKER existed from an earlier session
	when(!boomflow_qa_state->qaSessionClean
		boomflow_qa_delete_focus_marker(t)
		boomflow_qa_state->qaSessionClean = t
	)
	boomflow_qa_clear_highlights(nil nil)

	when(doSwitch && ((listp(vLayers) && length(vLayers) > 0) || (stringp(layerStr) && strlen(boomflow_qa_trim(layerStr)) > 0))
		boomflow_qa_ensure_saved_view(dsn)
		boomflow_qa_switch_to_layer_list(vLayers layerStr)
	)

	winBox = nil
	when(stringp(bboxCsv) && strlen(boomflow_qa_trim(bboxCsv)) > 0
		bbParts = parseString(bboxCsv ",")
		when(length(bbParts) == 4
			x1 = boomflow_qa_to_float(nth(0 bbParts) x)
			y1 = boomflow_qa_to_float(nth(1 bbParts) y)
			x2 = boomflow_qa_to_float(nth(2 bbParts) x)
			y2 = boomflow_qa_to_float(nth(3 bbParts) y)
			let((w h m)
				w = abs(x2 - x1)
				h = abs(y2 - y1)
				m = max(padUU max(w h) * 0.85)
				winBox = list(list(min(x1 x2) - m min(y1 y2) - m) list(max(x1 x2) + m max(y1 y2) + m))
			)
		)
	)
	unless(winBox
		winBox = list(list(x - padUU y - padUU) list(x + padUU y + padUU))
	)

	specs = when(boomflow_qa_state->issueSpecs && strlen(idKey) > 0
		boomflow_qa_state->issueSpecs[idKey]
	)
	unless(specs
		specs = boomflow_qa_find_specs_by_anchor(x y layerStr refdesStr)
	)

	hlSpecs = '()
	foreach(sp or(specs nil)
		kind = when(listp(sp) car(sp))
		when(member(kind '("pin" "via" "symbol" "drc" "text" "shape" "seg" "path"))
			hlSpecs = cons(sp hlSpecs)
		)
	)
	hlSpecs = reverse(hlSpecs)

	when(!hlSpecs && stringp(refdesStr) && strlen(boomflow_qa_trim(refdesStr)) > 0
		uLyr = upperCase(boomflow_qa_trim(if(stringp(layerStr) then layerStr else "")))
		refTrim = boomflow_qa_trim(refdesStr)
		if(nindex(uLyr "PIN/") == 1 then
			hlSpecs = list(list("pin" refTrim "" x y))
		else
			hlSpecs = list(list("symbol" refTrim x y))
		)
	)

	hlTargets = when(hlSpecs boomflow_qa_resolve_hl_specs(dsn hlSpecs))

	; Configure native Shadow Mode spotlight (dim background + active layer, keep temp-highlighted targets bright)
	if(doSpotlight && hlTargets then
		boomflow_qa_ensure_saved_view(dsn)
		boomflow_qa_enable_shadow_dimming(38 t)
	else
		when(or(boomflow_qa_state->refLinkSide "OFF") == "OFF"
			boomflow_qa_restore_shadow_dimming()
		)
	)

	; Update viewport & visibility first, then paint native Temporary Highlight (zero DB dirtying, zero box)
	errset(axlWindowBoxSet(winBox) nil)
	errset(axlVisibleUpdate(t) nil)
	when(hlTargets
		boomflow_qa_state->lastHlSpecs = hlSpecs
		boomflow_qa_state->lastHlDbids = hlTargets
		errset(axlHighlightObject(hlTargets nil) nil)
	)
	errset(axlFlushDisplay() nil)

	return(strcat(
		"{"
		"\"ok\":true,"
		"\"hasSavedView\":" boomflow_qa_json_bool(boomflow_qa_state->savedVis != nil) ","
		"\"switchedLayer\":" boomflow_qa_json_str(if(doSwitch then or(layerStr "") else ""))
		"}"
	))
)
)

; -- Public Entrypoint 4: Restore Saved View ----------------------------------

procedure( boomflow_QA_RestoreView()
let((restored)
	restored = nil
	boomflow_qa_delete_focus_marker(t)
	boomflow_qa_clear_highlights(t nil)
	boomflow_qa_restore_shadow_dimming()
	when(boomflow_qa_state->savedVis
		errset(axlVisibleSet(boomflow_qa_state->savedVis) nil)
		when(boomflow_qa_state->savedWinBox
			errset(axlWindowBoxSet(boomflow_qa_state->savedWinBox) nil)
		)
		boomflow_qa_state->savedVis = nil
		boomflow_qa_state->savedWinBox = nil
		boomflow_qa_state->savedDesignName = nil
		restored = t
	)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	strcat("{\"ok\":true,\"restored\":" boomflow_qa_json_bool(restored) ",\"hasSavedView\":false}")
)
)

; -- Public Entrypoint 5: RefDes Misplacement Link Overlay ---------------------

procedure( boomflow_qa_enable_shadow_dimming(@optional (pct 38) (dimActive t))
	unless(boomflow_qa_state->shadowSaved
		boomflow_qa_state->savedShadowMode = car(errset(axlColorShadowGet('mode) nil))
		boomflow_qa_state->savedShadowActive = car(errset(axlColorShadowGet('activeLayer) nil))
		boomflow_qa_state->savedShadowHighlight = car(errset(axlColorShadowGet('highlight) nil))
		boomflow_qa_state->savedShadowCustomColor = car(errset(axlColorShadowGet('customColor) nil))
		boomflow_qa_state->savedShadowPct = car(errset(axlColorShadowGet('percent) nil))
		boomflow_qa_state->shadowSaved = t
	)
	errset(axlColorShadowSet('mode t) nil)
	errset(axlColorShadowSet('activeLayer if(dimActive then t else nil)) nil)
	; Verified on Allegro SPB 17.2+: 'highlight nil keeps temp-highlighted targets at 100% brightness,
	; while 'customColor t checks "Dim color assignments" so custom-colored nets also dim cleanly.
	errset(axlColorShadowSet('highlight nil) nil)
	errset(axlColorShadowSet('customColor t) nil)
	errset(axlColorShadowSet('percent fix(pct)) nil)
)

procedure( boomflow_qa_restore_shadow_dimming()
	when(boomflow_qa_state->shadowSaved
		errset(axlColorShadowSet('mode boomflow_qa_state->savedShadowMode) nil)
		errset(axlColorShadowSet('activeLayer boomflow_qa_state->savedShadowActive) nil)
		errset(axlColorShadowSet('highlight boomflow_qa_state->savedShadowHighlight) nil)
		errset(axlColorShadowSet('customColor boomflow_qa_state->savedShadowCustomColor) nil)
		when(numberp(boomflow_qa_state->savedShadowPct)
			errset(axlColorShadowSet('percent boomflow_qa_state->savedShadowPct) nil)
		)
		boomflow_qa_state->shadowSaved = nil
		boomflow_qa_state->savedShadowMode = nil
		boomflow_qa_state->savedShadowActive = nil
		boomflow_qa_state->savedShadowHighlight = nil
		boomflow_qa_state->savedShadowCustomColor = nil
		boomflow_qa_state->savedShadowPct = nil
	)
)

procedure( boomflow_qa_delete_overlay_lines()
let((cnt obj overlayLayer vis stray)
	cnt = 0
	overlayLayer = "BOARD GEOMETRY/BF_QA_REFLINK"
	when(boomflow_qa_state->overlayDbids
		foreach(obj boomflow_qa_state->overlayDbids
			when(obj && car(errset(obj->objType nil))
				when(car(errset(axlDeleteObject(obj) nil))
					cnt++
				)
			)
		)
		boomflow_qa_state->overlayDbids = nil
	)
	when(boomflow_qa_layer_exists(overlayLayer)
		vis = car(errset(axlVisibleGet() nil))
		errset(progn(
			axlClearSelSet()
			axlVisibleDesign(nil)
			axlVisibleLayer(overlayLayer t)
			axlSetFindFilter(?enabled '("noall" "lines" "shapes" "text") ?onButtons '("noall" "lines" "shapes" "text"))
			axlAddSelectAll()
			stray = or(axlGetSelSet() nil)
			axlClearSelSet()
			foreach(obj stray
				when(obj && car(errset(obj->objType nil))
					when(car(errset(axlDeleteObject(obj) nil))
						cnt++
					)
				)
			)
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
		errset(axlVisibleLayer(overlayLayer nil) nil)
	)
	boomflow_qa_restore_shadow_dimming()
	boomflow_qa_state->refLinkSide = "OFF"
	cnt
)
)

procedure( boomflow_QA_ToggleRefDesLinks(sideStr)
prog((dsn side overlayLayer created cnt sym sType ref symBox symCtr ch lyr uLyr wantTop wantBot txtCtr ln wUU)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_qa_json_err("No Allegro board design is currently open."))
	)

	side = upperCase(boomflow_qa_trim(if(stringp(sideStr) then sideStr else "OFF")))
	boomflow_qa_delete_overlay_lines()

	when(side == "OFF" || side == "" || side == "NONE"
		errset(axlVisibleUpdate(t) nil)
		return("{\"ok\":true,\"side\":\"OFF\",\"linkCount\":0}")
	)

	wantTop = (side == "TOP" || side == "BOTH")
	wantBot = (side == "BOTTOM" || side == "BOTH")
	overlayLayer = "BOARD GEOMETRY/BF_QA_REFLINK"
	unless(boomflow_qa_layer_exists(overlayLayer)
		errset(axlLayerCreateNonConductor(overlayLayer) nil)
	)
	errset(axlVisibleLayer(overlayLayer t) nil)

	created = '()
	cnt = 0
	wUU = boomflow_qa_mil_to_uu(2.0)

	foreach(sym or(car(errset(dsn->symbols nil)) nil)
		when(sym
			sType = upperCase(sprintf(nil "%s" or(car(errset(sym->type nil)) "")))
			ref = boomflow_qa_trim(or(car(errset(sym->refdes nil)) ""))
			when(sType == "PACKAGE" && strlen(ref) > 0
				symBox = boomflow_qa_fp_lib_get_sym_box(sym t)
				symCtr = or(when(boomflow_qa_bbox_p(symBox) boomflow_qa_bbox_center(symBox)) car(errset(sym->xy nil)))
				when(boomflow_qa_point_p(symCtr)
					foreach(ch or(car(errset(sym->children nil)) nil)
						when(car(errset(ch->objType nil)) == "text"
							lyr = or(car(errset(ch->layer nil)) "")
							uLyr = upperCase(lyr)
							when((wantTop && uLyr == "REF DES/SILKSCREEN_TOP") ||
							     (wantBot && uLyr == "REF DES/SILKSCREEN_BOTTOM")
								txtCtr = if(boomflow_qa_bbox_p(car(errset(ch->bBox nil))) then
									boomflow_qa_bbox_center(ch->bBox)
								else
									car(errset(ch->xy nil))
								)
								when(boomflow_qa_point_p(txtCtr) && boomflow_qa_dist(symCtr txtCtr) > boomflow_qa_mil_to_uu(1.0)
									ln = car(errset(axlDBCreateLine(list(symCtr txtCtr) wUU overlayLayer) nil))
									when(ln
										created = boomflow_qa_collect_created(ln created)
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

	boomflow_qa_state->overlayDbids = created
	boomflow_qa_state->refLinkSide = side
	errset(axlSetActiveLayer(overlayLayer) nil)
	boomflow_qa_enable_shadow_dimming(25 nil)
	errset(axlVisibleUpdate(t) nil)

	return(strcat(
		"{"
		"\"ok\":true,"
		"\"side\":" boomflow_qa_json_str(side) ","
		"\"linkCount\":" boomflow_qa_json_int(cnt)
		"}"
	))
)
)

; -- Public Entrypoint 6: Clear All QA Overlays & Highlights ------------------

procedure( boomflow_QA_ClearOverlay(restoreViewFlag)
let((removed restored)
	removed = boomflow_qa_delete_focus_marker(t) + boomflow_qa_delete_overlay_lines()
	boomflow_qa_clear_highlights(t nil)
	restored = nil
	when(boomflow_qa_to_bool(restoreViewFlag nil) && boomflow_qa_state->savedVis
		errset(axlVisibleSet(boomflow_qa_state->savedVis) nil)
		when(boomflow_qa_state->savedWinBox
			errset(axlWindowBoxSet(boomflow_qa_state->savedWinBox) nil)
		)
		boomflow_qa_state->savedVis = nil
		boomflow_qa_state->savedWinBox = nil
		boomflow_qa_state->savedDesignName = nil
		restored = t
	)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)
	strcat(
		"{"
		"\"ok\":true,"
		"\"removedOverlays\":" boomflow_qa_json_int(removed) ","
		"\"restoredView\":" boomflow_qa_json_bool(restored) ","
		"\"hasSavedView\":" boomflow_qa_json_bool(boomflow_qa_state->savedVis != nil)
		"}"
	)
)
)

; -- Public Entrypoint 7: Safe Transactional Dangling Cleanup -----------------

procedure( boomflow_qa_resolve_dangling_spec(dsn spec)
prog((kind lyr mx my nName tol net br ch segs firstSeg se p1 p2 cmx cmy bb ctr)
	unless(listp(spec) return(nil))
	kind = car(spec)
	when(kind == "via"
		return(boomflow_qa_resolve_live_via(nth(1 spec) nth(2 spec)))
	)
	when(kind == "cline"
		lyr = nth(1 spec)
		mx = float(nth(2 spec))
		my = float(nth(3 spec))
		nName = nth(4 spec)
		tol = boomflow_qa_mil_to_uu(1.0)
		foreach(net or(car(errset(dsn->nets nil)) nil)
			when(net && or(car(errset(net->name nil)) "") == nName
				foreach(br or(car(errset(net->branches nil)) nil)
					foreach(ch or(car(errset(br->children nil)) nil)
						when(car(errset(ch->objType nil)) == "path" && !car(errset(ch->isFixed nil))
							segs = or(car(errset(ch->segments nil)) nil)
							firstSeg = car(segs)
							when(firstSeg && upperCase(or(car(errset(firstSeg->layer nil)) "")) == lyr
								se = car(errset(firstSeg->startEnd nil))
								if(listp(se) && length(se) >= 2 && boomflow_qa_point_p(car(se)) && boomflow_qa_point_p(cadr(se)) then
									p1 = car(se)
									p2 = cadr(se)
									cmx = (float(car(p1)) + float(car(p2))) / 2.0
									cmy = (float(cadr(p1)) + float(cadr(p2))) / 2.0
								else
									bb = or(car(errset(ch->bBox nil)) car(errset(firstSeg->bBox nil)))
									ctr = boomflow_qa_bbox_center(bb)
									cmx = car(ctr)
									cmy = cadr(ctr)
								)
								when(boomflow_qa_dist(list(cmx cmy) list(mx my)) <= tol
									return(ch)
								)
							)
						)
					)
				)
			)
		)
	)
	return(nil)
)
)

procedure( boomflow_QA_FixDangling(itemIdsCsv)
prog((dsn dMap ids deleted skipped mark id key spec obj delOk)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_qa_json_err("No Allegro board design is currently open."))
	)

	dMap = boomflow_qa_state->danglingMap
	unless(dMap
		return(boomflow_qa_json_err("No dangling items cached. Please run Dangling Line / Via check first."))
	)

	ids = if(stringp(itemIdsCsv) && strlen(boomflow_qa_trim(itemIdsCsv)) > 0 then
		parseString(itemIdsCsv "|")
	else
		nil
	)
	unless(ids && length(ids) > 0
		return(boomflow_qa_json_err("No dangling item IDs selected for deletion."))
	)

	deleted = 0
	skipped = 0
	mark = car(errset(axlDBTransactionStart() nil))
	foreach(id ids
		key = boomflow_qa_trim(id)
		spec = dMap[key]
		obj = when(spec boomflow_qa_resolve_dangling_spec(dsn spec))
		if(obj then
			delOk = car(errset(axlDeleteObject(obj) nil))
			if(delOk then
				deleted++
				dMap[key] = nil
			else
				skipped++
			)
		else
			skipped++
		)
	)
	when(mark
		errset(axlDBTransactionCommit(mark) nil)
	)
	errset(axlVisibleUpdate(t) nil)

	return(strcat(
		"{"
		"\"ok\":true,"
		"\"deleted\":" boomflow_qa_json_int(deleted) ","
		"\"skipped\":" boomflow_qa_json_int(skipped)
		"}"
	))
)
)
