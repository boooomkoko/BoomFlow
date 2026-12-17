; ============================================================================
; BoomFlow PCB Design QA Engine (Faithful Port of FP_QA.cxt V2.2 — 28 Rules)
; File: Cadence/allegro/tools/design_qa.il
; Compatibility: Cadence Allegro PCB Editor SPB 16.6 - 24.1
;
; Architecture:
;   - 1:1 migration of all 28 check rules & algorithms from FP_QA.cxt + FP_Lib.cxt
;     5 categories matching QA_Config.ini:
;       1. general    (2):  DesignUnit, CheckDRC
;       2. package    (6):  NoRefdes, SymbolOrient, CompOrigin, NoPlaceBound,
;                           PadNoSolder, PadNoPaste
;       3. design     (8):  ClineAcute, DanglingCline, DanglingVia, DupShape,
;                           ViaOverlap, ShortCline, AntiEtch_Via, InvalidSymbol
;       4. electrical (2):  SingleNet, SinglePinComp
;       5. process    (10): ViaKind, EtchOnSolder, CheckSilkWidth, TextDirection,
;                           RefdesNoSameLayer, LineToPinAcute, TextToSolderMask,
;                           TextMirror, CopperRate, NcRoutePathCheck
;   - Single namespaced state DPL (`boomflow_qa_state`), zero global leaks
;   - Preserves Allegro visibility & selection set across all rule checks
;   - Uses exact per-issue vlayer_list on focus with saved view restore
; ============================================================================

unless(boundp('boomflow_qa_state)
	defvar(boomflow_qa_state ncons(nil))
)

; ── JSON & String Helpers ────────────────────────────────────────────────────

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

; ── Unit & Geometry Helpers ──────────────────────────────────────────────────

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

; Resolve configured artwork film name (case-insensitive) -> groupMembers list or nil
procedure( boomflow_qa_fp_get_artwork_layers(filmName stripOutlines)
prog((want artParam rawFilms matched p fParam layers out u)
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
				u = upperCase(l)
				unless(u == "BOARD GEOMETRY/OUTLINE" || u == "MANUFACTURING/PHOTOPLOT_OUTLINE"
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

; ── Issue Pure-Value Spec Cache (survives Allegro cross-RPC DBID invalidation) ─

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
let((oType ref num xy bb segs out segCnt st)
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
		(oType == "line"
			boomflow_qa_serialize_seg(obj)
		)
		(oType == "path"
			segs = or(car(errset(obj->segments nil)) nil)
			out = '()
			segCnt = 0
			foreach(seg segs
				when(segCnt < 32
					st = boomflow_qa_serialize_seg(seg)
					when(st
						out = cons(st out)
						segCnt++
					)
				)
			)
			when(out list("segs" reverse(out)))
		)
		(oType == "shape"
			segs = or(car(errset(obj->segments nil)) nil)
			if(segs && length(segs) > 0 && length(segs) <= 64 then
				out = '()
				foreach(seg segs
					st = boomflow_qa_serialize_seg(seg)
					when(st out = cons(st out))
				)
				when(out list("segs" reverse(out)))
			else
				bb = car(errset(obj->bBox nil))
				when(boomflow_qa_bbox_p(bb)
					list("bbox" float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)))
				)
			)
		)
		(oType == "text" || oType == "drc"
			bb = car(errset(obj->bBox nil))
			when(boomflow_qa_bbox_p(bb)
				list("bbox" float(caar(bb)) float(cadar(bb)) float(caadr(bb)) float(cadadr(bb)))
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

; ── Issue Item & Rule Result JSON Builders ───────────────────────────────────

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

; ── Public Entrypoint 1: Get Board Context ───────────────────────────────────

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
; 28 Check Rules — Exact 1:1 Port of FP_QA.cxt
; ============================================================================

; ── [1/28] general_design_unit  <-  FP_QA_FUNC_DesignUnit ────────────────────
procedure( boomflow_qa_func_design_unit(dsn cfg maxItems)
let((units sUnit iAcc items id)
	units = axlDBGetDesignUnits()
	sUnit = nth(0 units)
	iAcc = nth(1 units)
	if(equal(sUnit "mils") && greaterp(iAcc 1) then
		list("general" "pass" 0 '() sprintf(nil "{\"unit\":%s,\"accuracy\":%d}" boomflow_qa_json_str(or(sUnit "")) fix(or(iAcc 0))))
	else
		id = sprintf(nil "general_design_unit:%s:%d" or(sUnit "") fix(or(iAcc 0)))
		items = list(boomflow_qa_make_item_json(
			id "general_design_unit" "fail"
			sprintf(nil "Unit=%s, Accuracy=%d (requires mils & accuracy >= 2)" or(sUnit "") fix(or(iAcc 0)))
			sprintf(nil "FP_QA_FUNC_DesignUnit: Current unit is %s, accuracy is %d. Expected unit='mils' with accuracy > 1." or(sUnit "") fix(or(iAcc 0)))
			"" "" "" 0.0 0.0 nil nil
		))
		list("general" "fail" 1 items sprintf(nil "{\"unit\":%s,\"accuracy\":%d}" boomflow_qa_json_str(or(sUnit "")) fix(or(iAcc 0))))
	)
)
)

; ── [2/28] general_check_drc  <-  FP_QA_FUNC_CheckDRC ────────────────────────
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

; ── [3/28] package_no_refdes  <-  FP_QA_FUNC_NoRefdes ────────────────────────
procedure( boomflow_qa_func_no_refdes(dsn cfg maxItems)
let((lComps seen items total comps bRefOk sym rt boxObj lObjLayers sInfo key emitted)
	lComps = or(dsn->components nil)
	seen = makeTable("qaSeenNoRef" nil)
	items = '()
	total = 0

	foreach(comps lComps
		bRefOk = nil
		sym = comps->symbol
		when(sym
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

; ── [4/28] package_symbol_orient  <-  FP_QA_FUNC_SymbolOrient ────────────────
procedure( boomflow_qa_func_symbol_orient(dsn cfg maxItems)
let((lComps seen items total c sym boxSymbol ptSymbol lObjLayers sInfo key emitted)
	lComps = or(dsn->components nil)
	seen = makeTable("qaSeenSymOri" nil)
	items = '()
	total = 0

	foreach(c lComps
		sym = c->symbol
		when(sym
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

; ── [5/28] package_comp_origin  <-  FP_QA_FUNC_CompOrigin ────────────────────
procedure( boomflow_qa_func_comp_origin(dsn cfg maxItems)
let((originMil fOriginOffset lOrigin lCenter originTbl centerTbl p c comp sym
     oPt cPt dist boxObj lObjLayers sInfo key seen items total emitted)
	originMil = boomflow_qa_cfg_float(cfg "originOffsetMil" 5.0)
	fOriginOffset = axlMKSConvert(originMil "mils")
	seen = makeTable("qaSeenCompOrg" nil)
	items = '()
	total = 0

	errset(deleteFile("temp_placement_o.txt") nil)
	errset(deleteFile("temp_placement_c.txt") nil)
	axlRunBatchDBProgram("plctxt" "plctxt %s %s temp_placement_o.txt" ?startMsg "Export Placement" ?noLogview t ?noProgress t ?reloadDB nil)
	axlRunBatchDBProgram("plctxt" "plctxt -c %s %s temp_placement_c.txt" ?startMsg "Export Placement" ?noLogview t ?noProgress t ?reloadDB nil)

	lOrigin = boomflow_qa_fp_lib_get_file_content("temp_placement_o.txt")
	lCenter = boomflow_qa_fp_lib_get_file_content("temp_placement_c.txt")
	when(lOrigin && lCenter
		originTbl = makeTable("qaPlOrigin" nil)
		foreach(p lOrigin
			c = parseString(p " !\t\n")
			when(greaterp(length(c) 4)
				originTbl[nth(0 c)] = list(atof(nth(1 c)) atof(nth(2 c)))
			)
		)
		centerTbl = makeTable("qaPlCenter" nil)
		foreach(p lCenter
			c = parseString(p " !\t\n")
			when(greaterp(length(c) 4)
				centerTbl[nth(0 c)] = list(atof(nth(1 c)) atof(nth(2 c)))
			)
		)
		foreach(comp or(dsn->components nil)
			when(comp && comp->name && comp->symbol
				oPt = originTbl[comp->name]
				cPt = centerTbl[comp->name]
				when(oPt && cPt
					dist = axlMPythag(oPt cPt)
					when(greaterp(dist fOriginOffset)
						sym = comp->symbol
						boxObj = boomflow_qa_fp_lib_get_sym_box(sym)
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
									sprintf(nil "Origin-to-body-center offset %.4f exceeds %.4f (%.2f mil) via plctxt." float(dist) float(fOriginOffset) originMil)
									boxObj lObjLayers comp->name "" sym nil total
								)
								items = cons(cadr(emitted) items)
							)
						)
					)
				)
			)
		)
	)
	errset(deleteFile("temp_placement_o.txt") nil)
	errset(deleteFile("temp_placement_c.txt") nil)
	list("package" if(total > 0 then "fail" else "pass") total items nil)
)
)

; ── [6/28] package_no_place_bound  <-  FP_QA_FUNC_NoPlaceBound ───────────────
procedure( boomflow_qa_func_no_place_bound(dsn cfg maxItems)
let((lSymbols seen items total sym lFilter lPinBox boxObj sInfo lObjLayers key emitted)
	lSymbols = getSGq(or(dsn->components nil) symbol)
	seen = makeTable("qaSeenNoPB" nil)
	items = '()
	total = 0

	foreach(sym lSymbols
		when(sym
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

; ── [7/28] package_pad_no_solder  <-  FP_QA_FUNC_PadNoSolder ─────────────────
procedure( boomflow_qa_func_pad_no_solder(dsn cfg maxItems)
let((lSMDPins seen items total pin se pad boxObj lObjLayers sInfo ref key emitted)
	lSMDPins = or(boomflow_qa_fp_lib_get_object_list('("PINS") nil) nil)
	seen = makeTable("qaSeenNoSm" nil)
	items = '()
	total = 0

	foreach(pin lSMDPins
		se = pin->startEnd
		when(!pin->isMech && listp(se) && equal(car(se) cadr(se))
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

; ── [8/28] package_pad_no_paste  <-  FP_QA_FUNC_PadNoPaste ───────────────────
procedure( boomflow_qa_func_pad_no_paste(dsn cfg maxItems)
let((lSMDPins seen items total pin se pad boxObj lObjLayers sInfo ref key emitted)
	lSMDPins = or(boomflow_qa_fp_lib_get_object_list('("PINS") nil) nil)
	seen = makeTable("qaSeenNoPm" nil)
	items = '()
	total = 0

	foreach(pin lSMDPins
		se = pin->startEnd
		when(!pin->isMech && listp(se) && equal(car(se) cadr(se))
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

; ── [9/28] design_cline_acute  <-  FP_QA_FUNC_ClineAcute ─────────────────────
procedure( boomflow_qa_func_cline_acute(dsn cfg maxItems)
let((lClines seen items total p_children all_seg i cl next_cl
     cl_start cl_end next_cl_start next_cl_end pa pb pc a b c
     mycos seg_angle pad50 lx ly rx ry boxObj layer lObjLayers sInfo key emitted netName)
	lClines = or(boomflow_qa_fp_lib_get_object_list('("CLINES") nil) nil)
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
							when(greaterp(seg_angle 1.0) && leqp(seg_angle 89.0)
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

; ── [10/28] design_dangling_cline  <-  FP_QA_FUNC_DanglingCline ──────────────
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

; ── [11/28] design_dangling_via  <-  FP_QA_FUNC_DanglingVia ──────────────────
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

; ── [12/28] design_dup_shape  <-  FP_QA_FUNC_DupShape ────────────────────────
procedure( boomflow_qa_func_dup_shape(dsn cfg maxItems)
let((lEtchLayers lShapes seen items total Shape lCts lCtPinVias allConnected pv boxObj sNetName uNet sTemp lObjLayers sInfo key emitted)
	lEtchLayers = mapcar(lambda((p) strcat("ETCH/" p)) boomflow_qa_ordered_etch_subclasses())
	lShapes = or(boomflow_qa_fp_lib_get_object_list('("shapes") lEtchLayers) nil)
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
				uNet = upperCase(sNetName)
				when(!index(uNet "VCC") && !index(uNet "VDD") && !index(uNet "GND") && !index(uNet "VTT") && !index(uNet "VREF")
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

; ── [13/28] design_via_overlap  <-  FP_QA_FUNC_ViaOverlap ────────────────────
procedure( boomflow_qa_func_via_overlap(dsn cfg maxItems)
let((lVias etchMembers lObjLayers buckets seen items total v xy bKey group v1 v2 boxObj sInfo netName key emitted)
	lVias = or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil)
	etchMembers = boomflow_qa_ordered_etch_subclasses()
	lObjLayers = cons("BOARD GEOMETRY/OUTLINE" mapcar(lambda((p) sprintf(nil "VIA CLASS/%s" p)) etchMembers))
	buckets = makeTable("qaViaXy" nil)
	seen = makeTable("qaSeenViaOv" nil)
	items = '()
	total = 0

	; Hash bucket by exact XY — 100% identical match criterion to FP_QA_FUNC_ViaOverlap (v1!=v2 && net== && xy==)
	foreach(v lVias
		xy = v->xy
		when(equal(v->objType "via") && boomflow_qa_point_p(xy)
			bKey = sprintf(nil "%.6f,%.6f" float(car(xy)) float(cadr(xy)))
			buckets[bKey] = cons(v buckets[bKey])
		)
	)
	foreach(bKey buckets
		group = buckets[bKey]
		when(length(group) > 1
			foreach(v1 group
				foreach(v2 group
					when(neq(v1 v2) && equal(v1->net v2->net) && equal(v1->xy v2->xy)
						boxObj = v2->bBox
						netName = or(when(v2->net v2->net->name) "")
						sInfo = sprintf(nil "Net: %s" netName)
						key = boomflow_qa_fp_dedup_key(boxObj sInfo)
						unless(seen[key]
							seen[key] = t
							total++
							when(total <= maxItems
								emitted = boomflow_qa_emit_fp_item(
									"design_via_overlap" "fail" sInfo
									sprintf(nil "Overlapping vias at identical coordinate on net %s." netName)
									boxObj lObjLayers "" netName list(v1 v2) nil total
								)
								items = cons(cadr(emitted) items)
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

; ── [14/28] design_short_cline  <-  FP_QA_FUNC_ShortCline ────────────────────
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

; ── [15/28] design_anti_etch_via  <-  FP_QA_FUNC_AntiEtch_Via ────────────────
procedure( boomflow_qa_func_anti_etch_via(dsn cfg maxItems)
let((lPinVia add6mil seen items total v def drill drillVal vd vclist vr vs vx vy
     vp1 vp2 vp3 vp4 vp5 vp6 vp7 vp8 s boxObj sub sVlayer lObjLayers sInfo netName key emitted)
	lPinVia = or(boomflow_qa_fp_lib_get_object_list('("VIAS" "PINS") nil) nil)
	add6mil = axlMKSConvert(6.0 "mils")
	seen = makeTable("qaSeenAntiEtch" nil)
	items = '()
	total = 0

	foreach(v lPinVia
		when(member(v->objType '("via" "pin"))
		def = v->definition
		drill = when(def def->drillDiameter)
		drillVal = if(numberp(drill) then float(drill) else 0.0)
		vd = drillVal + float(add6mil)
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

; ── [16/28] design_invalid_symbol  <-  FP_QA_FUNC_InvalidSymbol ──────────────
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

; ── [17/28] electrical_single_net  <-  FP_QA_FUNC_SingleNet ──────────────────
procedure( boomflow_qa_func_single_net(dsn cfg maxItems)
let((lNets seen items total n lPins pin boxObj lObjLayers sInfo netName ref key emitted)
	lNets = or(dsn->nets nil)
	seen = makeTable("qaSeenSNet" nil)
	items = '()
	total = 0

	foreach(n lNets
		lPins = axlPinsOfNet(n 'pins)
		when(leqp(length(lPins) 1) && car(lPins)
			pin = car(lPins)
			boxObj = pin->bBox
			when(boomflow_qa_bbox_p(boxObj) && nequal(nth(0 boxObj) nth(1 boxObj))
				if(pin->isMirrored then
					lObjLayers = '("PIN/BOTTOM" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/OUTLINE")
				else
					lObjLayers = '("PIN/TOP" "PACKAGE GEOMETRY/SILKSCREEN_TOP" "BOARD GEOMETRY/OUTLINE")
				)
				netName = or(when(pin->net pin->net->name) n->name "")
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
	list("electrical" if(total > 0 then "fail" else "pass") total items nil)
)
)

; ── [18/28] electrical_single_pin_comp  <-  FP_QA_FUNC_SinglePinComp ─────────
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

; ── [19/28] process_via_kind  <-  FP_QA_FUNC_ViaKind ─────────────────────────
procedure( boomflow_qa_func_via_kind(dsn cfg maxItems)
let((lVias lDefs lViasDia diaTbl nameCountTbl nameDiaTbl v def dName dia
     metricsParts items total id idx)
	lVias = or(boomflow_qa_fp_lib_get_object_list('("vias") nil) nil)
	diaTbl = makeTable("qaViaDia" nil)
	nameCountTbl = makeTable("qaViaCnt" 0)
	nameDiaTbl = makeTable("qaViaNDia" 0.0)
	foreach(v lVias
		when(equal(v->objType "via")
			def = v->definition
			when(def
				dName = or(def->name "")
				dia = def->drillDiameter
				diaTbl[sprintf(nil "%.6f" float(or(dia 0.0)))] = t
				nameCountTbl[dName] = (nameCountTbl[dName] || 0) + 1
				nameDiaTbl[dName] = float(or(dia 0.0))
			)
		)
	)
	lViasDia = '()
	foreach(k diaTbl lViasDia = cons(k lViasDia))

	metricsParts = '()
	foreach(dName nameCountTbl
		metricsParts = cons(
			sprintf(nil "{\"name\":%s,\"count\":%d,\"drill\":%.4f,\"through\":true}"
				boomflow_qa_json_str(dName) nameCountTbl[dName] nameDiaTbl[dName])
			metricsParts
		)
	)
	if(lessp(length(lViasDia) 3) then
		list("process" "pass" 0 '() strcat("{\"drillTypeCount\":" boomflow_qa_json_int(length(lViasDia)) ",\"viaTypes\":[" buildString(metricsParts ",") "]}"))
	else
		items = '()
		total = 0
		idx = 0
		foreach(dName nameCountTbl
			idx++
			total++
			when(total <= maxItems
				id = sprintf(nil "process_via_kind:%s" dName)
				items = cons(boomflow_qa_make_item_json(
					id "process_via_kind" "fail"
					sprintf(nil "VIA: %s  Drill: %.4f (x%d)" dName nameDiaTbl[dName] nameCountTbl[dName])
					sprintf(nil "Design has %d distinct via drill diameters (> 2). Padstack %s drill=%.4f, count=%d."
						length(lViasDia) dName nameDiaTbl[dName] nameCountTbl[dName])
					"" "" "" 0.0 0.0 nil nil
				) items)
			)
		)
		list("process" "fail" total items strcat("{\"drillTypeCount\":" boomflow_qa_json_int(length(lViasDia)) ",\"viaTypes\":[" buildString(metricsParts ",") "]}"))
	)
)
)

; Helper for FP_QA_FUNC_EtchOnSolder (one side: TOP or BOTTOM)
procedure( boomflow_qa_fp_etch_on_solder_side(sideStr solderLayers seen items total maxItems)
let((pad1mil etchLayer viaLayer pinLayer lSolder p bb old_lx old_ly old_rx old_ry
     s lSelect lPinVia pv pv_sel lEtch mask_poly etch etch_poly ok_poly
     boxObj lObjLayers sInfo netName key emitted outItems)
	outItems = items
	pad1mil = axlMKSConvert(1.0 "MILS")
	etchLayer = strcat("ETCH/" sideStr)
	viaLayer = strcat("VIA CLASS/" sideStr)
	pinLayer = strcat("PIN/" sideStr)
	lSolder = or(boomflow_qa_fp_lib_get_object_list('("SHAPES" "LINESEGS" "TEXT") solderLayers) nil)

	foreach(p lSolder
		bb = p->bBox
		when(boomflow_qa_bbox_p(bb)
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
				lPinVia = setof(s lSelect (equal(s->objType "pin") || equal(s->objType "via")))
				when(lPinVia
					axlVisibleDesign(nil)
					foreach(s solderLayers
						when(axlIsLayer(s) axlVisibleLayer(s t))
					)
					axlSetFindFilter(?enabled '("noall" "SHAPES" "LINESEGS" "TEXT") ?onButtons '("noall" "SHAPES" "LINESEGS" "TEXT"))
					foreach(pv lPinVia
						when(boomflow_qa_bbox_p(pv->bBox)
							axlSingleSelectBox(pv->bBox)
							pv_sel = axlGetSelSet()
							axlClearSelSet()
							when(pv_sel
								boxObj = pv->bBox
								lObjLayers = append(solderLayers list(etchLayer viaLayer pinLayer "BOARD GEOMETRY/OUTLINE"))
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
					mask_poly = car(errset(axlPolyFromDB(p) nil))
					when(mask_poly
						foreach(etch lEtch
							etch_poly = car(errset(axlPolyFromDB(etch) nil))
							when(etch_poly
								ok_poly = car(errset(axlPolyOperation(etch_poly mask_poly 'AND) nil))
								when(ok_poly && axlIsPolyType(car(ok_poly))
									boxObj = etch->bBox
									lObjLayers = append(solderLayers list(etchLayer viaLayer pinLayer "BOARD GEOMETRY/OUTLINE"))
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
	)
	list(outItems total)
)
)

; ── [20/28] process_etch_on_solder  <-  FP_QA_FUNC_EtchOnSolder ──────────────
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

; ── [21/28] process_check_silk_width  <-  FP_QA_FUNC_CheckSilkWidth ──────────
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

; ── [22/28] process_text_direction  <-  FP_QA_FUNC_TextDirection ─────────────
procedure( boomflow_qa_func_text_direction(dsn cfg maxItems)
let((films silkTopLayers silkBotLayers seen items total r)
	films = boomflow_qa_fp_resolve_films(cfg)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) nil)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) nil)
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

; ── [23/28] process_refdes_no_same_layer  <-  FP_QA_FUNC_RefdesNoSameLayer ─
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
procedure( boomflow_qa_fp_line_to_pin_acute_ng(poly)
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
				when(greaterp(fAngle 1.0) && lessp(fAngle 50.0)
					bFind = t
				)
			)
		)
	)
	return(bFind)
)
)

; ── [24/28] process_line_to_pin_acute  <-  FP_QA_FUNC_LineToPinAcute ───────
procedure( boomflow_qa_func_line_to_pin_acute(dsn cfg maxItems)
let((lSymbols seen items total s p lConnects pc polyPin polyCline polyRes boxObj lObjLayers sInfo netName ref key emitted found)
	lSymbols = or(dsn->symbols nil)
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
								when(polyRes && car(polyRes) && boomflow_qa_fp_line_to_pin_acute_ng(car(polyRes))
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
												sprintf(nil "Acute trace exit (< 50 deg) at SMD pin %s.%s (Net: %s)." ref sprintf(nil "%s" or(p->number "")) netName)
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

; Helper for FP_QA_FUNC_TextToSolderMask (one side)
procedure( boomflow_qa_fp_text_to_solder_side(silkLayers solderLayers seen items total maxItems)
let((lSelect p boxText s lSelectRes lObjLayers sInfo key emitted outItems)
	outItems = items
	lSelect = or(boomflow_qa_fp_lib_get_object_list('("TEXT") silkLayers) nil)
	when(lSelect
		foreach(p lSelect
			boxText = boomflow_qa_fp_lib_get_text_box(p)
			when(boomflow_qa_bbox_p(boxText)
				axlVisibleDesign(nil)
				foreach(s solderLayers
					when(axlIsLayer(s) axlVisibleLayer(s t))
				)
				axlSetFindFilter(?enabled '("noall" "PINS" "VIAS" "SHAPES" "LINESEGS" "TEXT") ?onButtons '("noall" "PINS" "VIAS" "SHAPES" "LINESEGS" "TEXT"))
				axlSingleSelectBox(boxText)
				lSelectRes = axlGetSelSet()
				axlClearSelSet()
				when(lSelectRes
					lObjLayers = append(silkLayers solderLayers)
					sInfo = sprintf(nil "Text: %s" or(p->text ""))
					key = boomflow_qa_fp_dedup_key(boxText sInfo)
					unless(seen[key]
						seen[key] = t
						total++
						when(total <= maxItems
							emitted = boomflow_qa_emit_fp_item(
								"process_text_to_solder_mask" "fail" sInfo
								sprintf(nil "Silkscreen text '%s' overlaps soldermask opening (%s)." or(p->text "") or(p->layer ""))
								boxText lObjLayers or(p->text "") "" p nil total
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

; ── [25/28] process_text_to_solder_mask  <-  FP_QA_FUNC_TextToSolderMask ───
procedure( boomflow_qa_func_text_to_solder_mask(dsn cfg maxItems)
let((films solderTopLayers solderBotLayers silkTopLayers silkBotLayers seen items total r)
	films = boomflow_qa_fp_resolve_films(cfg)
	solderTopLayers = boomflow_qa_fp_get_artwork_layers(nth(0 films) t)
	solderBotLayers = boomflow_qa_fp_get_artwork_layers(nth(1 films) t)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) t)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) t)
	seen = makeTable("qaSeenTxtSm" nil)
	items = '()
	total = 0

	when(silkTopLayers && solderTopLayers
		r = boomflow_qa_fp_text_to_solder_side(silkTopLayers solderTopLayers seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	when(silkBotLayers && solderBotLayers
		r = boomflow_qa_fp_text_to_solder_side(silkBotLayers solderBotLayers seen items total maxItems)
		items = car(r)
		total = cadr(r)
	)
	list("process" if(total > 0 then "fail" else "pass") total items nil)
)
)

; ── [26/28] process_text_mirror  <-  FP_QA_FUNC_TextMirror ───────────────────
procedure( boomflow_qa_func_text_mirror(dsn cfg maxItems)
let((films silkTopLayers silkBotLayers lPass lSelectText s text boxObj lObjLayers sInfo key seen items total emitted)
	films = boomflow_qa_fp_resolve_films(cfg)
	silkTopLayers = boomflow_qa_fp_get_artwork_layers(nth(2 films) nil)
	silkBotLayers = boomflow_qa_fp_get_artwork_layers(nth(3 films) nil)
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

; ── [27/28] process_copper_rate  <-  FP_QA_FUNC_CopperRate ───────────────────
procedure( boomflow_qa_func_copper_rate(dsn cfg maxItems)
prog((lRKI rkiPoly fRKI fAreaTop fAreaBottom lEtch nEtch half fAreaA fAreaB i fTemp
      fTolOuter fTolInner rTop rBot rA rB items total metricsJson)
	lRKI = axlDBGetShapes("ROUTE KEEPIN/ALL")
	unless(lRKI
		items = list(boomflow_qa_make_item_json(
			"process_copper_rate:no_rki" "process_copper_rate" "fail"
			"ROUTE KEEPIN/ALL not found"
			"FP_QA_FUNC_CopperRate: Cannot find ROUTE KEEPIN/ALL shape to compute board area."
			"ROUTE KEEPIN/ALL" "" "" 0.0 0.0 nil nil
		))
		return(list("process" "fail" 1 items nil))
	)
	rkiPoly = car(errset(axlPolyFromDB(car(lRKI)) nil))
	fRKI = when(rkiPoly && car(rkiPoly) car(rkiPoly)->area)
	unless(numberp(fRKI) && !zerop(fRKI)
		items = list(boomflow_qa_make_item_json(
			"process_copper_rate:bad_area" "process_copper_rate" "fail"
			"Cannot get copper area info"
			"FP_QA_FUNC_CopperRate: Invalid ROUTE KEEPIN/ALL area."
			"ROUTE KEEPIN/ALL" "" "" 0.0 0.0 nil nil
		))
		return(list("process" "fail" 1 items nil))
	)
	fRKI = float(fRKI)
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
	when(greaterp(fTolOuter 0.2)
		total++
		items = cons(boomflow_qa_make_item_json(
			"process_copper_rate:outer" "process_copper_rate" "fail"
			sprintf(nil "Outer copper ratio diff %.4f > 0.20 (TOP=%.4f, BOT=%.4f)" fTolOuter rTop rBot)
			sprintf(nil "FP_QA_FUNC_CopperRate: Outer layer copper ratio difference exceeds 0.2. Top=%.4f, Bottom=%.4f." rTop rBot)
			"ETCH/TOP" "" "" 0.0 0.0 nil nil
		) items)
	)
	when(greaterp(nEtch 2) && greaterp(fTolInner 0.4)
		total++
		items = cons(boomflow_qa_make_item_json(
			"process_copper_rate:inner" "process_copper_rate" "fail"
			sprintf(nil "Inner copper ratio diff %.4f > 0.40 (L2-L%d=%.4f, L%d-L%d=%.4f)" fTolInner half rA (half + 1) (nEtch - 1) rB)
			sprintf(nil "FP_QA_FUNC_CopperRate: Inner layer copper ratio difference exceeds 0.4. L2-L%d=%.4f, L%d-L%d=%.4f." half rA (half + 1) (nEtch - 1) rB)
			"" "" "" 0.0 0.0 nil nil
		) items)
	)
	metricsJson = sprintf(nil "{\"topRate\":%.4f,\"bottomRate\":%.4f,\"outerDiff\":%.4f,\"innerUpperSum\":%.4f,\"innerLowerSum\":%.4f,\"innerDiff\":%.4f,\"layerCount\":%d}"
		rTop rBot fTolOuter rA rB fTolInner nEtch)
	return(list("process" if(total > 0 then "fail" else "pass") total items metricsJson))
)
)

; ── [28/28] process_nc_route_path_check  <-  FP_QA_FUNC_NcRoutePathCheck ───
procedure( boomflow_qa_func_nc_route_path_check(dsn cfg maxItems)
let((lObjs seen items total p lObjLayers boxObj sInfo key emitted)
	lObjs = or(boomflow_qa_fp_lib_get_object_list('("LINES" "SHAPES") '("BOARD GEOMETRY/NCROUTE_PATH")) nil)
	seen = makeTable("qaSeenNc" nil)
	items = '()
	total = 0

	foreach(p lObjs
		lObjLayers = '("BOARD GEOMETRY/OUTLINE" "BOARD GEOMETRY/NCROUTE_PATH")
		boxObj = p->bBox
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
	list("process" if(total > 0 then "warn" else "pass") total items nil)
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
			; 3. design (8)
			(ruleId == "design_cline_acute"           boomflow_qa_func_cline_acute(dsn cfg maxItems))
			(ruleId == "design_dangling_cline"        boomflow_qa_func_dangling_cline(dsn cfg maxItems))
			(ruleId == "design_dangling_via"          boomflow_qa_func_dangling_via(dsn cfg maxItems))
			(ruleId == "design_dup_shape"             boomflow_qa_func_dup_shape(dsn cfg maxItems))
			(ruleId == "design_via_overlap"           boomflow_qa_func_via_overlap(dsn cfg maxItems))
			(ruleId == "design_short_cline"           boomflow_qa_func_short_cline(dsn cfg maxItems))
			(ruleId == "design_anti_etch_via"         boomflow_qa_func_anti_etch_via(dsn cfg maxItems))
			(ruleId == "design_invalid_symbol"        boomflow_qa_func_invalid_symbol(dsn cfg maxItems))
			; 4. electrical (2)
			(ruleId == "electrical_single_net"        boomflow_qa_func_single_net(dsn cfg maxItems))
			(ruleId == "electrical_single_pin_comp"   boomflow_qa_func_single_pin_comp(dsn cfg maxItems))
			; 5. process (10)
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

procedure( boomflow_qa_resolve_hl_specs(dsn specs)
let((out sp kind obj)
	out = '()
	foreach(sp or(specs nil)
		kind = when(listp(sp) car(sp))
		obj = cond(
			(kind == "pin"
				boomflow_qa_resolve_live_pin(nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp))
			)
			(kind == "via"
				boomflow_qa_resolve_live_via(nth(1 sp) nth(2 sp))
			)
			(kind == "symbol"
				boomflow_qa_resolve_live_symbol(dsn nth(1 sp) nth(2 sp) nth(3 sp))
			)
			(t nil)
		)
		when(obj && car(errset(obj->objType nil))
			out = cons(obj out)
		)
	)
	reverse(out)
)
)

procedure( boomflow_qa_clear_highlights(@optional (clearAll nil) (redraw t))
let((dsn liveIds vis pvSel)
	dsn = car(errset(axlDBGetDesign() nil))
	when(boomflow_qa_state->lastHlSpecs
		liveIds = boomflow_qa_resolve_hl_specs(dsn boomflow_qa_state->lastHlSpecs)
		when(liveIds
			errset(axlDehighlightObject(liveIds t) nil)
			errset(axlDehighlightObject(liveIds nil) nil)
		)
		boomflow_qa_state->lastHlSpecs = nil
	)
	errset(axlClearSelSet() nil)
	errset(axlClearDynamics() nil)
	when(clearAll && dsn
		when(car(errset(dsn->nets nil))
			errset(axlDehighlightObject(dsn->nets t) nil)
			errset(axlDehighlightObject(dsn->nets nil) nil)
		)
		when(car(errset(dsn->symbols nil))
			errset(axlDehighlightObject(dsn->symbols t) nil)
			errset(axlDehighlightObject(dsn->symbols nil) nil)
		)
		when(car(errset(dsn->components nil))
			errset(axlDehighlightObject(dsn->components t) nil)
			errset(axlDehighlightObject(dsn->components nil) nil)
		)
		vis = car(errset(axlVisibleGet() nil))
		errset(progn(
			axlClearSelSet()
			axlVisibleDesign(t)
			axlSetFindFilter(?enabled '("noall" "pins" "vias") ?onButtons '("noall" "pins" "vias"))
			axlAddSelectAll()
			pvSel = or(axlGetSelSet() nil)
			axlClearSelSet()
			when(pvSel
				errset(axlDehighlightObject(pvSel t) nil)
				errset(axlDehighlightObject(pvSel nil) nil)
			)
		) nil)
		when(vis errset(axlVisibleSet(vis) nil))
	)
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

procedure( boomflow_qa_draw_bbox_outline_xy(x1 y1 x2 y2 widthUU layerStr acc)
let((out pad ax1 ay1 ax2 ay2 p1 p2 p3 p4)
	out = acc
	pad = boomflow_qa_mil_to_uu(1.5)
	ax1 = min(float(x1) float(x2)) - pad
	ay1 = min(float(y1) float(y2)) - pad
	ax2 = max(float(x1) float(x2)) + pad
	ay2 = max(float(y1) float(y2)) + pad
	p1 = list(ax1 ay1)
	p2 = list(ax2 ay1)
	p3 = list(ax2 ay2)
	p4 = list(ax1 ay2)
	out = boomflow_qa_collect_created(car(errset(axlDBCreateLine(list(p1 p2) widthUU layerStr) nil)) out)
	out = boomflow_qa_collect_created(car(errset(axlDBCreateLine(list(p2 p3) widthUU layerStr) nil)) out)
	out = boomflow_qa_collect_created(car(errset(axlDBCreateLine(list(p3 p4) widthUU layerStr) nil)) out)
	out = boomflow_qa_collect_created(car(errset(axlDBCreateLine(list(p4 p1) widthUU layerStr) nil)) out)
	out
)
)

procedure( boomflow_qa_draw_seg_spec(segSpec layerStr acc)
let((out p1 p2 wUU isArc isCw arcXy segW path res)
	out = acc
	when(listp(segSpec) && car(segSpec) == "seg"
		p1 = nth(1 segSpec)
		p2 = nth(2 segSpec)
		wUU = boomflow_qa_to_float(nth(3 segSpec) 0.0)
		isArc = nth(4 segSpec)
		isCw = nth(5 segSpec)
		arcXy = nth(6 segSpec)
		when(boomflow_qa_point_p(p1) && boomflow_qa_point_p(p2)
			segW = if(wUU > 0.00001 then max(wUU boomflow_qa_mil_to_uu(1.5)) else boomflow_qa_mil_to_uu(2.5))
			if(isArc && boomflow_qa_point_p(arcXy) then
				res = car(errset(progn(
					path = axlPathStart(list(p1 segW))
					axlPathArcCenter(path segW p2 isCw arcXy)
					axlDBCreatePath(path layerStr)
				) nil))
				if(res then
					out = boomflow_qa_collect_created(res out)
				else
					out = boomflow_qa_collect_created(car(errset(axlDBCreateLine(list(p1 p2) segW layerStr) nil)) out)
				)
			else
				out = boomflow_qa_collect_created(car(errset(axlDBCreateLine(list(p1 p2) segW layerStr) nil)) out)
			)
		)
	)
	out
)
)

procedure( boomflow_qa_draw_focus_marker(specs)
let((markerLayer lyrObj created sp kind s needLayer)
	markerLayer = "BOARD GEOMETRY/BF_QA_MARKER"
	needLayer = nil
	foreach(sp or(specs nil)
		kind = when(listp(sp) car(sp))
		when(member(kind '("seg" "segs" "bbox"))
			needLayer = t
		)
	)
	if(!needLayer then
		when(boomflow_qa_layer_exists(markerLayer)
			errset(axlVisibleLayer(markerLayer nil) nil)
		)
		boomflow_qa_state->hasFocusMarker = nil
		0
	else
		unless(boomflow_qa_layer_exists(markerLayer)
			errset(axlLayerCreateNonConductor(markerLayer) nil)
		)
		lyrObj = car(errset(axlLayerGet(markerLayer) nil))
		when(lyrObj
			lyrObj->color = boomflow_qa_pick_marker_color()
			lyrObj->visible = t
			errset(axlLayerSet(lyrObj) nil)
		)
		errset(axlVisibleLayer(markerLayer t) nil)
		created = '()
		foreach(sp or(specs nil)
			kind = when(listp(sp) car(sp))
			cond(
				(kind == "seg"
					created = boomflow_qa_draw_seg_spec(sp markerLayer created)
				)
				(kind == "segs"
					foreach(s or(nth(1 sp) nil)
						created = boomflow_qa_draw_seg_spec(s markerLayer created)
					)
				)
				(kind == "bbox"
					created = boomflow_qa_draw_bbox_outline_xy(
						nth(1 sp) nth(2 sp) nth(3 sp) nth(4 sp)
						boomflow_qa_mil_to_uu(1.8) markerLayer created
					)
				)
			)
		)
		boomflow_qa_state->hasFocusMarker = (length(created) > 0)
		length(created)
	)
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

procedure( boomflow_QA_FocusItem(xVal yVal bboxCsv layerStr refdesStr netStr autoSwitchLayer @optional (issueId ""))
prog((dsn x y padUU x1 y1 x2 y2 bbParts winBox specs hlSpecs sp kind hlTargets doSwitch idKey vLayers uLyr refTrim)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_qa_json_err("No Allegro board design is currently open."))
	)

	x = boomflow_qa_to_float(xVal 0.0)
	y = boomflow_qa_to_float(yVal 0.0)
	doSwitch = boomflow_qa_to_bool(autoSwitchLayer t)
	padUU = boomflow_qa_mil_to_uu(65.0)
	idKey = if(stringp(issueId) then boomflow_qa_trim(issueId) else "")
	vLayers = when(boomflow_qa_state->issueLayers && strlen(idKey) > 0
		boomflow_qa_state->issueLayers[idKey]
	)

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

	boomflow_qa_delete_focus_marker(nil)
	boomflow_qa_clear_highlights(!boomflow_qa_state->qaSessionClean nil)
	boomflow_qa_state->qaSessionClean = t

	specs = when(boomflow_qa_state->issueSpecs && strlen(idKey) > 0
		boomflow_qa_state->issueSpecs[idKey]
	)
	unless(specs
		specs = boomflow_qa_find_specs_by_anchor(x y layerStr refdesStr)
	)

	hlSpecs = '()
	foreach(sp or(specs nil)
		kind = when(listp(sp) car(sp))
		when(member(kind '("pin" "via" "symbol"))
			hlSpecs = cons(sp hlSpecs)
		)
	)
	hlSpecs = reverse(hlSpecs)

	when(!specs && !hlSpecs && stringp(refdesStr) && strlen(boomflow_qa_trim(refdesStr)) > 0
		uLyr = upperCase(boomflow_qa_trim(if(stringp(layerStr) then layerStr else "")))
		refTrim = boomflow_qa_trim(refdesStr)
		if(nindex(uLyr "PIN/") == 1 then
			hlSpecs = list(list("pin" refTrim "" x y))
		else
			hlSpecs = list(list("symbol" refTrim x y))
		)
	)

	when(hlSpecs
		hlTargets = boomflow_qa_resolve_hl_specs(dsn hlSpecs)
		when(hlTargets
			boomflow_qa_state->lastHlSpecs = hlSpecs
			errset(axlHighlightObject(hlTargets t) nil)
		)
	)

	boomflow_qa_draw_focus_marker(specs)
	errset(axlWindowBoxSet(winBox) nil)
	errset(axlVisibleUpdate(t) nil)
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

; ── Public Entrypoint 4: Restore Saved View ──────────────────────────────────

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

; ── Public Entrypoint 5: RefDes Misplacement Link Overlay ─────────────────────

procedure( boomflow_qa_enable_shadow_dimming()
	unless(boomflow_qa_state->shadowSaved
		boomflow_qa_state->savedShadowMode = car(errset(axlColorShadowGet('mode) nil))
		boomflow_qa_state->savedShadowActive = car(errset(axlColorShadowGet('activeLayer) nil))
		boomflow_qa_state->savedShadowPct = car(errset(axlColorShadowGet('percent) nil))
		boomflow_qa_state->shadowSaved = t
	)
	errset(axlColorShadowSet('mode t) nil)
	errset(axlColorShadowSet('activeLayer t) nil)
	errset(axlColorShadowSet('percent 25) nil)
)

procedure( boomflow_qa_restore_shadow_dimming()
	when(boomflow_qa_state->shadowSaved
		errset(axlColorShadowSet('mode boomflow_qa_state->savedShadowMode) nil)
		when(boomflow_qa_state->savedShadowActive != nil
			errset(axlColorShadowSet('activeLayer boomflow_qa_state->savedShadowActive) nil)
		)
		when(numberp(boomflow_qa_state->savedShadowPct)
			errset(axlColorShadowSet('percent boomflow_qa_state->savedShadowPct) nil)
		)
		boomflow_qa_state->shadowSaved = nil
		boomflow_qa_state->savedShadowMode = nil
		boomflow_qa_state->savedShadowActive = nil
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
	boomflow_qa_enable_shadow_dimming()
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

; ── Public Entrypoint 6: Clear All QA Overlays & Highlights ──────────────────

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

; ── Public Entrypoint 7: Safe Transactional Dangling Cleanup ─────────────────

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
