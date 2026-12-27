; ============================================================================
; BoomFlow Allegro Stackup & Impedance Constraint Manager Engine
; File: Cadence/allegro/tools/stackup_manager.il
;
; Strictly pure ASCII strings for full Cadence SPB 16.6 - 25.1 compatibility.
; Features:
;   - Read complete live Cross-Section (17.2+ axlXSectionGet + 16.6 axlGetXSection fallback)
;   - Read existing Physical / Spacing / Electrical CSets, NetClasses & DiffPairs
;   - Safe atomic Cross-Section reconciliation (etch-object check before delete,
;     2-pass collision-free rename, two-step material+thickness/Dk set to avoid
;     materials.dat clobbering, automatic color/visibility for new etch layers)
;   - Fast cloaked Constraint Manager batch update (axlCNSMapClear/Update +
;     strict database-accuracy rounding for axlCNSSetPhysical / axlCNSSetSpacing)
;   - Optional NetClass creation & CSet assignment + best-effort ECSet impedance
;   - Session Undo snapshot to restore previous Cross-Section & CM values
; ============================================================================

unless(boundp('boomflow_sm_state)
	defvar(boomflow_sm_state ncons(nil))
)

; -- Utility & JSON Helpers --------------------------------------------------

procedure( boomflow_sm_fn_p(sym)
	if(sym && getd(sym) then t else nil)
)

procedure( boomflow_sm_json_escape(str)
let((out ch i n)
	if(!stringp(str) then
		""
	else
		out = ""
		n = strlen(str)
		for(i 1 n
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

procedure( boomflow_sm_jstr(str)
	strcat("\"" boomflow_sm_json_escape(if(stringp(str) then str else "")) "\"")
)

procedure( boomflow_sm_jbool(val)
	if(val then "true" else "false")
)

procedure( boomflow_sm_jstr_list(items)
let((parts)
	parts = mapcar(lambda((x) boomflow_sm_jstr(x)) or(items nil))
	strcat("[" buildString(parts ",") "]")
)
)

procedure( boomflow_sm_design_key()
let((path cur dsn)
	path = car(errset(axlGetDrawingName() nil))
	cur = car(errset(axlCurrentDesign() nil))
	dsn = car(errset(axlDBGetDesign() nil))
	cond(
		(stringp(path) && path != "" path)
		(stringp(cur) && cur != "" cur)
		(dsn && stringp(dsn->name) dsn->name)
		(t "")
	)
)
)

procedure( boomflow_sm_get_units_info()
let((uPair uName acc mmPerUu uuPerMm)
	uPair = car(errset(axlDBGetDesignUnits() nil))
	uName = if(listp(uPair) && stringp(car(uPair)) then lowerCase(car(uPair)) else "mils")
	acc = if(listp(uPair) && numberp(cadr(uPair)) then round(cadr(uPair)) else 2)
	when(acc < 0 acc = 0)
	when(acc > 6 acc = 6)
	mmPerUu = cond(
		(uName == "millimeters" 1.0)
		(uName == "mils" 0.0254)
		(uName == "microns" 0.001)
		(uName == "inches" 25.4)
		(uName == "centimeters" 10.0)
		(t 0.0254)
	)
	uuPerMm = 1.0 / mmPerUu
	list(uName acc mmPerUu uuPerMm)
)
)

procedure( boomflow_sm_round_acc(val acc)
let((scale)
	if(!numberp(val) then
		0.0
	else
		scale = float(expt(10 acc))
		float(round(float(val) * scale)) / scale
	)
)
)

procedure( boomflow_sm_mm_to_uu(mmVal uInfo)
let((acc uuPerMm)
	acc = cadr(uInfo)
	uuPerMm = cadddr(uInfo)
	boomflow_sm_round_acc(float(mmVal) * uuPerMm acc)
)
)

procedure( boomflow_sm_parse_num(val fallback)
let((parts tok parsed)
	cond(
		(numberp(val) float(val))
		(stringp(val)
			parts = parseString(val " \t\r\n")
			tok = if(parts then car(parts) else "")
			parsed = errset(atof(tok) nil)
			if(parsed && numberp(car(parsed)) then float(car(parsed)) else float(fallback))
		)
		(t float(fallback))
	)
)
)

procedure( boomflow_sm_parse_thickness_mm(val uInfo)
let((low num mmPerUu)
	mmPerUu = caddr(uInfo)
	cond(
		(numberp(val) float(val) * mmPerUu)
		(stringp(val)
			low = lowerCase(val)
			num = boomflow_sm_parse_num(val 0.0)
			cond(
				(rexMatchp("mil" low) num * 0.0254)
				(rexMatchp("mm" low) num)
				(rexMatchp("um" low) || rexMatchp("micron" low) num * 0.001)
				(rexMatchp("inch" low) || rexMatchp("in$" low) num * 25.4)
				(t num * mmPerUu)
			)
		)
		(t 0.0)
	)
)
)

procedure( boomflow_sm_supports_modern_xs()
	and(
		boomflow_sm_fn_p('axlXSectionGet)
		boomflow_sm_fn_p('axlXSectionCreate)
		boomflow_sm_fn_p('axlXSectionSet)
		boomflow_sm_fn_p('axlXSectionModify)
		boomflow_sm_fn_p('axlXSectionDelete)
	)
)

procedure( boomflow_sm_count_etch_map()
let((tbl d lyr)
	tbl = makeTable("bfSmEtchCnt" 0)
	d = car(errset(axlDBGetDesign() nil))
	when(d
		foreach(net or(d->nets nil)
			foreach(br or(net->branches nil)
				foreach(ch or(br->children nil)
					when(member(ch->objType '("path" "shape")) && stringp(ch->layer)
						lyr = upperCase(ch->layer)
						when(rexMatchp("^ETCH/" lyr)
							tbl[lyr] = tbl[lyr] + 1
						)
					)
				)
			)
		)
		foreach(shp or(d->shapes nil)
			when(stringp(shp->layer)
				lyr = upperCase(shp->layer)
				when(rexMatchp("^ETCH/" lyr)
					tbl[lyr] = tbl[lyr] + 1
				)
			)
		)
	)
	tbl
)
)

procedure( boomflow_sm_count_etch(subName @optional etchMap)
let((tbl key)
	if(!stringp(subName) || subName == "" then
		0
	else
		tbl = if(tablep(etchMap) then etchMap else boomflow_sm_count_etch_map())
		key = upperCase(strcat("ETCH/" subName))
		or(tbl[key] 0)
	)
)
)

procedure( boomflow_sm_plan_get(plan key defaultVal)
let((pair)
	pair = assoc(key plan)
	if(pair then cadr(pair) else defaultVal)
)
)

procedure( boomflow_sm_assign_new_layer_color(subName idx)
let((palette colorIdx lp)
	; Distinct pleasant Allegro palette indices for newly added inner layers
	palette = list(4 6 9 11 14 17 20 23 26 29 32 35)
	colorIdx = nth(mod(idx length(palette)) palette)
	when(stringp(subName) && subName != ""
		foreach(cls list("ETCH" "PIN" "VIA CLASS" "DRC ERROR CLASS")
			let((layerPath)
				layerPath = strcat(cls "/" subName)
				when(car(errset(axlIsLayer(layerPath) nil))
					lp = car(errset(axlLayerGet(layerPath) nil))
					when(lp
						lp->color = colorIdx
						lp->visible = t
						errset(axlLayerSet(lp) nil)
					)
				)
			)
		)
	)
	t
)
)

; -- Read Live Context -------------------------------------------------------

procedure( boomflow_sm_get_context(outPath)
prog((port uInfo uName acc mmPerUu uuPerMm modern xsList legacyList layerJsons etchMap
      pcsNames pcsJsons scsNames ecsNames d ncNames dpCnt hasUndo
      dsnName dsnPath ver)
	unless(stringp(outPath) && outPath != ""
		return("{\"ok\":false,\"error\":\"Output path is empty\"}")
	)
	d = car(errset(axlDBGetDesign() nil))
	unless(d
		return("{\"ok\":false,\"error\":\"No active Allegro design is open\"}")
	)

	uInfo = boomflow_sm_get_units_info()
	uName = car(uInfo)
	acc = cadr(uInfo)
	mmPerUu = caddr(uInfo)
	uuPerMm = cadddr(uInfo)
	modern = boomflow_sm_supports_modern_xs()
	dsnName = or(car(errset(axlCurrentDesign() nil)) d->name "unnamed.brd")
	dsnPath = or(car(errset(axlGetDrawingName() nil)) "")
	ver = or(car(errset(axlVersion('fullVersion) nil)) car(errset(axlVersion('tVersion) nil)) "Allegro")
	hasUndo = and(boomflow_sm_state->undoSnap != nil boomflow_sm_state->undoDesignKey == boomflow_sm_design_key())
	etchMap = boomflow_sm_count_etch_map()

	layerJsons = nil
	xsList = if(modern then car(errset(axlXSectionGet(nil 'all) nil)) else nil)
	if(listp(xsList) && length(xsList) > 0 then
		foreach(x xsList
			let((pos nm lt lf mat thkMm dk df condVal isNeg ef etchCnt)
				pos = if(numberp(x->position) then round(x->position) else 0)
				nm = if(stringp(x->name) then x->name else "")
				lt = if(stringp(x->layerType) then x->layerType else "")
				lf = if(stringp(x->layerFunction) then x->layerFunction else lt)
				mat = if(stringp(x->material) then x->material else "")
				thkMm = boomflow_sm_parse_thickness_mm(x->thickness uInfo)
				dk = boomflow_sm_parse_num(x->dielectricConst 4.2)
				df = boomflow_sm_parse_num(x->lossTangent 0.02)
				condVal = boomflow_sm_parse_num(x->conductivity 0.0)
				isNeg = if(x->negativeArtwork then t else nil)
				ef = boomflow_sm_parse_num(x->etchFactor 90.0)
				etchCnt = if(nm != "" && (upperCase(lt) == "CONDUCTOR" || upperCase(lt) == "PLANE") then
					boomflow_sm_count_etch(nm etchMap)
				else
					0
				)
				layerJsons = cons(
					sprintf(nil
						"{\"position\":%d,\"name\":%s,\"layerType\":%s,\"layerFunction\":%s,\"material\":%s,\"thicknessMm\":%.6f,\"dk\":%.4f,\"df\":%.5f,\"conductivity\":%.1f,\"negative\":%s,\"etchFactor\":%.1f,\"etchCount\":%d}"
						pos
						boomflow_sm_jstr(nm)
						boomflow_sm_jstr(lt)
						boomflow_sm_jstr(lf)
						boomflow_sm_jstr(mat)
						thkMm
						dk
						df
						condVal
						boomflow_sm_jbool(isNeg)
						ef
						etchCnt
					)
					layerJsons
				)
			)
		)
		layerJsons = reverse(layerJsons)
	else
		; SPB 16.6 fallback via axlGetXSection()
		legacyList = car(errset(axlGetXSection() nil))
		let((idx)
			idx = 0
			foreach(row or(legacyList nil)
				when(listp(row) && length(row) >= 7
					let((nm lt mat thkMm condVal dk isNeg df etchCnt)
						nm = if(stringp(nth(0 row)) then nth(0 row) else "")
						lt = if(stringp(nth(1 row)) then nth(1 row) else "")
						mat = if(stringp(nth(2 row)) then nth(2 row) else "")
						thkMm = boomflow_sm_parse_thickness_mm(nth(3 row) uInfo)
						condVal = boomflow_sm_parse_num(nth(5 row) 0.0)
						dk = boomflow_sm_parse_num(nth(6 row) 4.2)
						isNeg = if(nth(7 row) then t else nil)
						df = if(length(row) >= 10 then boomflow_sm_parse_num(nth(9 row) 0.02) else 0.02)
						etchCnt = if(nm != "" && (upperCase(lt) == "CONDUCTOR" || upperCase(lt) == "PLANE") then
							boomflow_sm_count_etch(nm etchMap)
						else
							0
						)
						layerJsons = cons(
							sprintf(nil
								"{\"position\":%d,\"name\":%s,\"layerType\":%s,\"layerFunction\":%s,\"material\":%s,\"thicknessMm\":%.6f,\"dk\":%.4f,\"df\":%.5f,\"conductivity\":%.1f,\"negative\":%s,\"etchFactor\":90.0,\"etchCount\":%d}"
								idx
								boomflow_sm_jstr(nm)
								boomflow_sm_jstr(lt)
								boomflow_sm_jstr(lt)
								boomflow_sm_jstr(mat)
								thkMm
								dk
								df
								condVal
								boomflow_sm_jbool(isNeg)
								etchCnt
							)
							layerJsons
						)
						idx = idx + 1
					)
				)
			)
			layerJsons = reverse(layerJsons)
		)
	)

	; Physical CSets
	pcsNames = if(boomflow_sm_fn_p('axlCnsList) then or(car(errset(axlCnsList('physical) nil)) nil) else nil)
	pcsJsons = nil
	foreach(cn pcsNames
		when(stringp(cn)
			let((locked wVal gapVal wStr gapStr)
				locked = if(boomflow_sm_fn_p('axlCNSIsCsetLocked) then car(errset(axlCNSIsCsetLocked('physical cn) nil)) else nil)
				wVal = car(errset(axlCNSGetPhysical(cn "TOP" 'width_min) nil))
				gapVal = car(errset(axlCNSGetPhysical(cn "TOP" 'dp_primary_gap) nil))
				wStr = if(numberp(wVal) && wVal > 0.0 then sprintf(nil "%.3f" float(wVal) * mmPerUu / 0.0254) else "null")
				gapStr = if(numberp(gapVal) && gapVal > 0.0 then sprintf(nil "%.3f" float(gapVal) * mmPerUu / 0.0254) else "null")
				pcsJsons = cons(
					sprintf(nil "{\"name\":%s,\"locked\":%s,\"topWidthMil\":%s,\"topDpGapMil\":%s}"
						boomflow_sm_jstr(cn)
						boomflow_sm_jbool(locked)
						wStr
						gapStr
					)
					pcsJsons
				)
			)
		)
	)
	pcsJsons = reverse(pcsJsons)

	scsNames = if(boomflow_sm_fn_p('axlCnsList) then or(car(errset(axlCnsList('spacing) nil)) nil) else nil)
	ecsNames = if(boomflow_sm_fn_p('axlCnsList) then or(car(errset(axlCnsList('electrical) nil)) nil) else nil)
	ncNames = mapcar(lambda((nc) or(nc->name "")) or(d->netclass nil))
	dpCnt = if(listp(d->diffpair) then length(d->diffpair) else 0)

	port = outfile(outPath "w")
	unless(port
		return("{\"ok\":false,\"error\":\"Cannot open output path for stackup context\"}")
	)
	fprintf(port "{\"ok\":true")
	fprintf(port ",\"designName\":%s" boomflow_sm_jstr(dsnName))
	fprintf(port ",\"designPath\":%s" boomflow_sm_jstr(dsnPath))
	fprintf(port ",\"allegroVersion\":%s" boomflow_sm_jstr(ver))
	fprintf(port ",\"units\":%s" boomflow_sm_jstr(uName))
	fprintf(port ",\"accuracy\":%d" acc)
	fprintf(port ",\"mmPerUu\":%.8f" mmPerUu)
	fprintf(port ",\"uuPerMm\":%.8f" uuPerMm)
	fprintf(port ",\"supportsModernXSection\":%s" boomflow_sm_jbool(modern))
	fprintf(port ",\"hasUndo\":%s" boomflow_sm_jbool(hasUndo))
	fprintf(port ",\"layers\":[%s]" buildString(layerJsons ","))
	fprintf(port ",\"physicalCsets\":[%s]" buildString(pcsJsons ","))
	fprintf(port ",\"spacingCsets\":%s" boomflow_sm_jstr_list(scsNames))
	fprintf(port ",\"electricalCsets\":%s" boomflow_sm_jstr_list(ecsNames))
	fprintf(port ",\"netClasses\":%s" boomflow_sm_jstr_list(ncNames))
	fprintf(port ",\"diffPairCount\":%d" dpCnt)
	fprintf(port "}\n")
	close(port)
	return("{\"ok\":true}")
)
)

; -- XSection Mutation Helpers -----------------------------------------------

procedure( boomflow_sm_is_conductor_xs(xs)
let((lt)
	lt = if(xs && stringp(xs->layerType) then upperCase(xs->layerType) else "")
	or(lt == "CONDUCTOR" lt == "PLANE")
)
)

procedure( boomflow_sm_is_mask_xs(xs)
let((lt lf)
	lt = if(xs && stringp(xs->layerType) then upperCase(xs->layerType) else "")
	lf = if(xs && stringp(xs->layerFunction) then upperCase(xs->layerFunction) else "")
	or(lt == "MASK" rexMatchp("SOLDER_MASK" lf))
)
)

procedure( boomflow_sm_is_dielectric_xs(xs)
let((lt)
	lt = if(xs && stringp(xs->layerType) then upperCase(xs->layerType) else "")
	lt == "DIELECTRIC"
)
)

procedure( boomflow_sm_xs_index_of(xsList targetXs)
prog((i)
	i = 0
	foreach(x xsList
		when(x == targetXs
			return(i)
		)
		i = i + 1
	)
	return(-1)
)
)

procedure( boomflow_sm_dielectrics_between(allXs condA condB)
let((idxA idxB i out)
	idxA = boomflow_sm_xs_index_of(allXs condA)
	idxB = boomflow_sm_xs_index_of(allXs condB)
	out = nil
	when(idxA >= 0 && idxB > idxA
		i = 0
		foreach(x allXs
			when(i > idxA && i < idxB && boomflow_sm_is_dielectric_xs(x)
				out = cons(x out)
			)
			i = i + 1
		)
	)
	reverse(out)
)
)

procedure( boomflow_sm_masks_before(allXs targetXs)
let((idx i out)
	idx = boomflow_sm_xs_index_of(allXs targetXs)
	out = nil
	when(idx > 0
		i = 0
		foreach(x allXs
			when(i < idx && boomflow_sm_is_mask_xs(x)
				out = cons(x out)
			)
			i = i + 1
		)
	)
	reverse(out)
)
)

procedure( boomflow_sm_masks_after(allXs targetXs)
let((idx i out)
	idx = boomflow_sm_xs_index_of(allXs targetXs)
	out = nil
	when(idx >= 0
		i = 0
		foreach(x allXs
			when(i > idx && boomflow_sm_is_mask_xs(x)
				out = cons(x out)
			)
			i = i + 1
		)
	)
	reverse(out)
)
)

; Clean multi-step update:
;  1) Rename inner layer separately (Cadence official RenameLayer pattern)
;  2) Set material & layerType (omit ?layerFunction on CONDUCTOR/PLANE because Allegro 17.2 rejects it!)
;  3) Set exact thickness, conductivity (pure numeric string without units), Dk, Df, polarity, etchFactor
procedure( boomflow_sm_update_xs_layer(xs name ltype lfunc mat thkUu dk df condVal isNeg etchFactor renameAllowed)
let((dsRen dsMat dsProps okRen ok1 ok2 condStr dkStr dfStr)
	condStr = sprintf(nil "%.0f" float(if(condVal > 0.0 then condVal else 595900.0)))
	dkStr = sprintf(nil "%.4f" float(dk))
	dfStr = sprintf(nil "%.5f" float(df))
	okRen = nil

	when(renameAllowed && stringp(name) && name != "" && xs->name != name
		dsRen = axlXSectionModify(?name name)
		okRen = car(errset(axlXSectionSet(xs dsRen) nil))
	)

	if(ltype == "CONDUCTOR" || ltype == "PLANE" then
		dsMat = axlXSectionModify(
			?layerType ltype
			?material mat
		)
		ok1 = car(errset(axlXSectionSet(xs dsMat) nil))
		dsProps = axlXSectionModify(
			?layerType ltype
			?thickness thkUu
			?conductivity condStr
			?negativeArtwork isNeg
			?etchFactor float(etchFactor)
		)
		ok2 = car(errset(axlXSectionSet(xs dsProps) nil))
	else
		dsMat = if(stringp(lfunc) && lfunc != "" && lfunc != ltype then
			axlXSectionModify(?layerType ltype ?layerFunction lfunc ?material mat)
		else
			axlXSectionModify(?layerType ltype ?material mat)
		)
		ok1 = car(errset(axlXSectionSet(xs dsMat) nil))
		dsProps = axlXSectionModify(
			?layerType ltype
			?thickness thkUu
			?dielectricConst dkStr
			?lossTangent dfStr
		)
		ok2 = car(errset(axlXSectionSet(xs dsProps) nil))
	)
	or(ok2 ok1 okRen)
)
)

procedure( boomflow_sm_capture_snapshot()
let((uInfo xsAll xsSnap pcsSnap scsSnap routeLayers)
	uInfo = boomflow_sm_get_units_info()
	xsSnap = nil
	when(boomflow_sm_supports_modern_xs()
		xsAll = car(errset(axlXSectionGet(nil 'all) nil))
		foreach(x or(xsAll nil)
			let((lt lf mat)
				lt = if(stringp(x->layerType) then upperCase(x->layerType) else "")
				lf = if(stringp(x->layerFunction) then upperCase(x->layerFunction) else lt)
				mat = if(stringp(x->material) then x->material else "")
				unless(lt == "SURFACE" || lf == "SURFACE" || upperCase(mat) == "AIR"
					xsSnap = cons(
						list(
							if(stringp(x->name) then x->name else "")
							lt
							lf
							mat
							boomflow_sm_parse_thickness_mm(x->thickness uInfo)
							boomflow_sm_parse_num(x->dielectricConst 4.2)
							boomflow_sm_parse_num(x->lossTangent 0.02)
							boomflow_sm_parse_num(x->conductivity 0.0)
							if(x->negativeArtwork then t else nil)
							boomflow_sm_parse_num(x->etchFactor 90.0)
						)
						xsSnap
					)
				)
			)
		)
		xsSnap = reverse(xsSnap)
	)

	routeLayers = or(car(errset(axlSubclassRoute() nil)) list("TOP" "BOTTOM"))
	pcsSnap = nil
	foreach(cn or(car(errset(axlCnsList('physical) nil)) nil)
		let((lyEntries)
			lyEntries = nil
			foreach(ly routeLayers
				let((vals)
					vals = car(errset(axlCNSGetPhysical(cn ly nil) nil))
					when(vals
						lyEntries = cons(list(ly vals) lyEntries)
					)
				)
			)
			pcsSnap = cons(list(cn reverse(lyEntries)) pcsSnap)
		)
	)
	scsSnap = nil
	foreach(cn or(car(errset(axlCnsList('spacing) nil)) nil)
		let((lyEntries)
			lyEntries = nil
			foreach(ly routeLayers
				let((vals)
					vals = car(errset(axlCNSGetSpacing(cn ly nil) nil))
					when(vals
						lyEntries = cons(list(ly vals) lyEntries)
					)
				)
			)
			scsSnap = cons(list(cn reverse(lyEntries)) scsSnap)
		)
	)

	list(
		list('layers xsSnap)
		list('pcsNames or(car(errset(axlCnsList('physical) nil)) nil))
		list('scsNames or(car(errset(axlCnsList('spacing) nil)) nil))
		list('pcsSnap reverse(pcsSnap))
		list('scsSnap reverse(scsSnap))
	)
)
)

procedure( boomflow_sm_apply_xsection_layers(planLayers includeMask uInfo)
prog((modern topMasks botMasks condSpecs dielGroups curGroup sawFirstCond
      allXs curConds curInner tgtInner curInnerCnt tgtInnerCnt
      layersCreated layersUpdated layersDeleted warnings errors
      k xs targetCond dsNew dielDs tmpIdx nextCondName)
	layersCreated = 0
	layersUpdated = 0
	layersDeleted = 0
	warnings = nil
	errors = nil
	modern = boomflow_sm_supports_modern_xs()

	; Parse planLayers into topMasks, condSpecs, dielGroups[0..N-2], botMasks
	topMasks = nil
	botMasks = nil
	condSpecs = nil
	dielGroups = nil
	curGroup = nil
	sawFirstCond = nil

	foreach(spec planLayers
		let((lt)
			lt = upperCase(nth(1 spec))
			cond(
				(lt == "CONDUCTOR" || lt == "PLANE"
					if(sawFirstCond then
						dielGroups = append1(dielGroups curGroup)
						curGroup = nil
					else
						sawFirstCond = t
					)
					condSpecs = append1(condSpecs spec)
				)
				(lt == "MASK"
					if(!sawFirstCond then
						topMasks = append1(topMasks spec)
					else
						botMasks = append1(botMasks spec)
					)
				)
				(t
					; Dielectric layer: only keep between first and last conductor
					when(sawFirstCond
						curGroup = append1(curGroup spec)
					)
				)
			)
		)
	)

	when(length(condSpecs) < 2
		return(list(nil 0 0 0 warnings list("Stackup must contain at least 2 conductive layers (TOP and BOTTOM).")))
	)

	unless(modern
		; Legacy SPB 16.6 fallback
		let((existingSubs)
			existingSubs = mapcar('upperCase or(car(errset(axlSubclassRoute() nil)) nil))
			for(k 1 (length(condSpecs) - 2)
				let((sp nm lt mat pol)
					sp = nth(k condSpecs)
					nm = nth(0 sp)
					lt = upperCase(nth(1 sp))
					mat = nth(3 sp)
					pol = if(nth(8 sp) then "Negative" else "Positive")
					unless(member(upperCase(nm) existingSubs)
						when(car(errset(axlLayerCreateCrossSection("BOTTOM" lt mat nm pol) nil))
							layersCreated = layersCreated + 1
							boomflow_sm_assign_new_layer_color(nm k)
						)
						when(car(errset(axlLayerCreateCrossSection("BOTTOM" "DIELECTRIC" "FR-4") nil))
							t
						)
					)
				)
			)
			warnings = append1(warnings "Allegro 16.6 legacy Cross-Section API detected: inner layers were created, please verify exact dielectric thickness and Dk in Setup -> Cross-section.")
		)
		return(list(t layersCreated layersUpdated layersDeleted warnings errors))
	)

	; Modern Allegro 17.2+ axlXSection* reconciliation
	allXs = car(errset(axlXSectionGet(nil 'all) nil))
	curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))
	when(length(curConds) < 2
		return(list(nil 0 0 0 warnings list("Current Allegro board has fewer than 2 conductive layers.")))
	)

	curInnerCnt = length(curConds) - 2
	tgtInnerCnt = length(condSpecs) - 2

	; Safety check before deleting excess inner conductor layers
	when(curInnerCnt > tgtInnerCnt
		let((etchMap)
			etchMap = boomflow_sm_count_etch_map()
			for(k tgtInnerCnt (curInnerCnt - 1)
				let((exXs exName cnt)
					exXs = nth(k + 1 curConds)
					exName = or(exXs->name "")
					cnt = boomflow_sm_count_etch(exName etchMap)
					when(cnt > 0
						errors = append1(errors sprintf(nil "Cannot remove layer %s: contains %d etch objects (clines/shapes/lines). Clear that layer first." exName cnt))
					)
				)
			)
		)
		when(errors
			return(list(nil 0 0 0 warnings errors))
		)
		; Delete excess inner conductors from bottom up
		for(k 0 (curInnerCnt - tgtInnerCnt - 1)
			let((delIdx delXs)
				allXs = car(errset(axlXSectionGet(nil 'all) nil))
				curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))
				delIdx = length(curConds) - 2
				delXs = nth(delIdx curConds)
				if(car(errset(axlXSectionDelete(delXs) nil)) then
					layersDeleted = layersDeleted + 1
				else
					errors = append1(errors sprintf(nil "Allegro refused to delete inner layer %s (may still have objects or padstack references)." or(delXs->name "")))
				)
			)
		)
		when(errors
			return(list(nil layersCreated layersUpdated layersDeleted warnings errors))
		)
	)

	; Create missing inner conductor + dielectric pairs above BOTTOM
	when(curInnerCnt < tgtInnerCnt
		tmpIdx = 1
		for(k curInnerCnt (tgtInnerCnt - 1)
			let((sp lt mat tmpName createdXs createdDiel)
				sp = nth(k + 1 condSpecs)
				lt = upperCase(nth(1 sp))
				mat = nth(3 sp)
				tmpName = sprintf(nil "BF_TMP_LY_%d_%d" k tmpIdx)
				while(car(errset(axlXSectionGet(nil tmpName) nil))
					tmpIdx = tmpIdx + 1
					tmpName = sprintf(nil "BF_TMP_LY_%d_%d" k tmpIdx)
				)
				dsNew = make_axlXSection(?name tmpName ?layerType lt ?material mat)
				createdXs = car(errset(axlXSectionCreate(nil 'bottom dsNew) nil))
				if(createdXs then
					layersCreated = layersCreated + 1
					dielDs = make_axlXSection()
					createdDiel = car(errset(axlXSectionCreate(nil 'bottom dielDs) nil))
				else
					errors = append1(errors sprintf(nil "Failed to create inner layer %s in Allegro Cross-Section." nth(0 sp)))
				)
			)
		)
		when(errors
			return(list(nil layersCreated layersUpdated layersDeleted warnings errors))
		)
	)

	; Refresh conductive layers list (now exact length == length(condSpecs))
	allXs = car(errset(axlXSectionGet(nil 'all) nil))
	curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))

	; Pass A: Temporary rename any inner layer whose name collides with another target inner name
	let((tgtNames)
		tgtNames = nil
		for(k 1 (length(condSpecs) - 2)
			tgtNames = cons(upperCase(nth(0 nth(k condSpecs))) tgtNames)
		)
		tmpIdx = 1
		for(k 1 (length(curConds) - 2)
			let((xs curNm tgtNm)
				xs = nth(k curConds)
				curNm = upperCase(or(xs->name ""))
				tgtNm = upperCase(nth(0 nth(k condSpecs)))
				when(curNm != tgtNm && member(curNm tgtNames)
					let((safeTmp)
						safeTmp = sprintf(nil "BF_REN_%d_%d" k tmpIdx)
						while(car(errset(axlXSectionGet(nil safeTmp) nil))
							tmpIdx = tmpIdx + 1
							safeTmp = sprintf(nil "BF_REN_%d_%d" k tmpIdx)
						)
						errset(axlXSectionSet(xs axlXSectionModify(?name safeTmp)) nil)
					)
				)
			)
		)
	)

	; Pass B: Update all conductor layers (TOP, inner layers, BOTTOM) with exact properties
	allXs = car(errset(axlXSectionGet(nil 'all) nil))
	curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))
	for(k 0 (length(condSpecs) - 1)
		let((xs sp nm lt lf mat thkUu dk df condVal isNeg ef isOuter oldNm)
			xs = nth(k curConds)
			sp = nth(k condSpecs)
			nm = nth(0 sp)
			lt = upperCase(nth(1 sp))
			lf = upperCase(nth(2 sp))
			mat = nth(3 sp)
			thkUu = boomflow_sm_mm_to_uu(nth(4 sp) uInfo)
			dk = nth(5 sp)
			df = nth(6 sp)
			condVal = nth(7 sp)
			isNeg = nth(8 sp)
			ef = nth(9 sp)
			isOuter = or(k == 0 k == (length(condSpecs) - 1))
			oldNm = or(xs->name "")
			when(boomflow_sm_update_xs_layer(xs nm lt lf mat thkUu dk df condVal isNeg ef !isOuter)
				layersUpdated = layersUpdated + 1
			)
			when(!isOuter && rexMatchp("^BF_TMP_LY_" oldNm)
				boomflow_sm_assign_new_layer_color(nm k)
			)
		)
	)

	; Pass C: Reconcile dielectric layers between every adjacent pair of conductors
	; Use true list-order indices in allXs (Allegro 17.2 leaves BOTTOM->position stale after create!)
	for(k 0 (length(condSpecs) - 2)
		let((wantDiels curCond nextCond betweenDiels wantCnt curCnt j guard)
			wantDiels = nth(k dielGroups)
			when(!wantDiels || length(wantDiels) == 0
				wantDiels = list(list(sprintf(nil "DIEL_%d" k + 1) "DIELECTRIC" "DIELECTRIC" "FR-4" 0.10 4.2 0.02 0.0 nil 90.0))
			)
			allXs = car(errset(axlXSectionGet(nil 'all) nil))
			curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))
			curCond = nth(k curConds)
			nextCond = nth(k + 1 curConds)
			betweenDiels = boomflow_sm_dielectrics_between(allXs curCond nextCond)
			wantCnt = length(wantDiels)
			curCnt = length(betweenDiels)

			; Delete extra dielectrics between curCond and nextCond
			guard = 0
			while(curCnt > wantCnt && guard < 32
				guard = guard + 1
				let((dropXs)
					dropXs = car(last(betweenDiels))
					unless(car(errset(axlXSectionDelete(dropXs) nil))
						guard = 32
					)
					allXs = car(errset(axlXSectionGet(nil 'all) nil))
					curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))
					curCond = nth(k curConds)
					nextCond = nth(k + 1 curConds)
					betweenDiels = boomflow_sm_dielectrics_between(allXs curCond nextCond)
					curCnt = length(betweenDiels)
				)
			)

			; Insert missing dielectrics directly above nextCond
			nextCondName = nextCond->name
			guard = 0
			while(curCnt < wantCnt && guard < 16
				guard = guard + 1
				let((newD)
					newD = make_axlXSection()
					if(car(errset(axlXSectionCreate(nil nextCondName newD) nil)) then
						layersCreated = layersCreated + 1
					else
						guard = 16
					)
					allXs = car(errset(axlXSectionGet(nil 'all) nil))
					curConds = setof(x allXs boomflow_sm_is_conductor_xs(x))
					curCond = nth(k curConds)
					nextCond = nth(k + 1 curConds)
					betweenDiels = boomflow_sm_dielectrics_between(allXs curCond nextCond)
					curCnt = length(betweenDiels)
				)
			)

			; Update each dielectric's exact material, thickness, Dk, Df
			for(j 0 (min(length(betweenDiels) length(wantDiels)) - 1)
				let((dXs dSp lf mat thkUu dk df)
					dXs = nth(j betweenDiels)
					dSp = nth(j wantDiels)
					lf = upperCase(nth(2 dSp))
					mat = nth(3 dSp)
					thkUu = boomflow_sm_mm_to_uu(nth(4 dSp) uInfo)
					dk = nth(5 dSp)
					df = nth(6 dSp)
					when(boomflow_sm_update_xs_layer(dXs nil "DIELECTRIC" lf mat thkUu dk df 0.0 nil 90.0 nil)
						layersUpdated = layersUpdated + 1
					)
				)
			)
		)
	)

	; Pass D: Optional Solder Mask layers (above TOP & below BOTTOM)
	when(includeMask
		allXs = car(errset(axlXSectionGet(nil 'all) nil))
		let((topXs botXs curTopMasks curBotMasks)
			topXs = axlXSectionGet(nil 'top)
			botXs = axlXSectionGet(nil 'bottom)
			when(topXs && topMasks && length(topMasks) > 0
				curTopMasks = boomflow_sm_masks_before(allXs topXs)
				let((sp thkUu dk df mXs lxc)
					sp = car(topMasks)
					thkUu = boomflow_sm_mm_to_uu(nth(4 sp) uInfo)
					dk = nth(5 sp)
					df = nth(6 sp)
					if(curTopMasks then
						mXs = car(curTopMasks)
						boomflow_sm_update_xs_layer(mXs nil "MASK" "SOLDER_MASK" "SOLDERMASK" thkUu dk df 0.0 nil 90.0 nil)
					else
						lxc = car(errset(axlXSectionCopy(topXs) nil))
						when(lxc
							lxc->name = "SOLDERMASK_TOP"
							lxc->layerType = "MASK"
							lxc->layerFunction = "SOLDER_MASK"
							lxc->material = "SOLDERMASK"
							lxc->thickness = thkUu
							lxc->dielectricConst = sprintf(nil "%.4f" float(dk))
							lxc->lossTangent = sprintf(nil "%.5f" float(df))
							lxc->conductivity = "0"
							lxc->negativeArtwork = nil
							lxc->etchFactor = 90.0
							when(car(errset(axlXSectionCreate(nil 'top lxc) nil))
								layersCreated = layersCreated + 1
							)
						)
					)
				)
			)
			allXs = car(errset(axlXSectionGet(nil 'all) nil))
			botXs = axlXSectionGet(nil 'bottom)
			when(botXs && botMasks && length(botMasks) > 0
				curBotMasks = boomflow_sm_masks_after(allXs botXs)
				let((sp thkUu dk df mXs lxc)
					sp = car(botMasks)
					thkUu = boomflow_sm_mm_to_uu(nth(4 sp) uInfo)
					dk = nth(5 sp)
					df = nth(6 sp)
					if(curBotMasks then
						mXs = car(curBotMasks)
						boomflow_sm_update_xs_layer(mXs nil "MASK" "SOLDER_MASK" "SOLDERMASK" thkUu dk df 0.0 nil 90.0 nil)
					else
						lxc = car(errset(axlXSectionCopy(botXs) nil))
						when(lxc
							lxc->name = "SOLDERMASK_BOTTOM"
							lxc->layerType = "MASK"
							lxc->layerFunction = "SOLDER_MASK"
							lxc->material = "SOLDERMASK"
							lxc->thickness = thkUu
							lxc->dielectricConst = sprintf(nil "%.4f" float(dk))
							lxc->lossTangent = sprintf(nil "%.5f" float(df))
							lxc->conductivity = "0"
							lxc->negativeArtwork = nil
							lxc->etchFactor = 90.0
							when(car(errset(axlXSectionCreate(nil 'afterBottom lxc) nil))
								layersCreated = layersCreated + 1
							)
						)
					)
				)
			)
		)
	)

	return(list(t layersCreated layersUpdated layersDeleted warnings errors))
)
)

; -- Constraint Manager Batch Writer -----------------------------------------

procedure( boomflow_sm_resolve_route_layer(targetName routeLayers)
prog((up)
	up = upperCase(targetName)
	foreach(rl routeLayers
		when(upperCase(rl) == up
			return(rl)
		)
	)
	return(nil)
)
)

procedure( boomflow_sm_find_named(targetName items)
prog((up)
	up = upperCase(targetName)
	foreach(it or(items nil)
		when(stringp(it) && upperCase(it) == up
			return(it)
		)
	)
	return(nil)
)
)

; -- Constraint Manager Cloaked Runners --------------------------------------

procedure( boomflow_sm_cloak_cm_runner()
let((ctx uInfo d applyPhysical updateDefPhys applySpacing createNetClasses
     applyElectrical unlockLocked defMinWMm defNeckWMm physCsets defSpacing
     routeLayers existingPcs existingScs existingEcs existingNcs)
	ctx = boomflow_sm_state->cloakCtx
	when(ctx
		uInfo = ctx->uInfo
		d = ctx->d
		applyPhysical = ctx->applyPhysical
		updateDefPhys = ctx->updateDefPhys
		applySpacing = ctx->applySpacing
		createNetClasses = ctx->createNetClasses
		applyElectrical = ctx->applyElectrical
		unlockLocked = ctx->unlockLocked
		defMinWMm = ctx->defMinWMm
		defNeckWMm = ctx->defNeckWMm
		physCsets = ctx->physCsets
		defSpacing = ctx->defSpacing
		routeLayers = ctx->routeLayers
		existingPcs = ctx->existingPcs
		existingScs = ctx->existingScs
		existingEcs = ctx->existingEcs
		existingNcs = ctx->existingNcs

		when(boomflow_sm_fn_p('axlCNSMapClear)
			errset(axlCNSMapClear() nil)
		)

		; 2a. Update DEFAULT Physical CSet min/neck widths if requested
		when(applyPhysical && updateDefPhys
			let((wDefUu neckDefUu)
				wDefUu = boomflow_sm_mm_to_uu(defMinWMm uInfo)
				neckDefUu = boomflow_sm_mm_to_uu(defNeckWMm uInfo)
				when(wDefUu > 0.0
					errset(axlCNSSetPhysical("" nil list(list('width_min wDefUu) list('neckwidth_min neckDefUu)) nil) nil)
					ctx->pcsUpdated = ctx->pcsUpdated + 1
				)
			)
		)

		; 2b. Update DEFAULT Spacing CSet if requested
		when(applySpacing && listp(defSpacing) && car(defSpacing)
			let((spPairs llUu lsUu lvUu lsmdUu lthUu ssUu vvUu vsUu hlUu hsUu)
				llUu = boomflow_sm_mm_to_uu(nth(1 defSpacing) uInfo)
				lsUu = boomflow_sm_mm_to_uu(nth(2 defSpacing) uInfo)
				lvUu = boomflow_sm_mm_to_uu(nth(3 defSpacing) uInfo)
				lsmdUu = boomflow_sm_mm_to_uu(nth(4 defSpacing) uInfo)
				lthUu = boomflow_sm_mm_to_uu(nth(5 defSpacing) uInfo)
				ssUu = boomflow_sm_mm_to_uu(nth(6 defSpacing) uInfo)
				vvUu = boomflow_sm_mm_to_uu(nth(7 defSpacing) uInfo)
				vsUu = boomflow_sm_mm_to_uu(nth(8 defSpacing) uInfo)
				hlUu = boomflow_sm_mm_to_uu(nth(9 defSpacing) uInfo)
				hsUu = boomflow_sm_mm_to_uu(nth(10 defSpacing) uInfo)
				spPairs = list(
					list('line_line llUu)
					list('line_shape lsUu)
					list('line_via lvUu)
					list('line_smdpin lsmdUu)
					list('line_thrupin lthUu)
					list('shape_shape ssUu)
					list('via_via vvUu)
					list('via_shape vsUu)
					list('hole_line hlUu)
					list('hole_shape hsUu)
				)
				when(car(errset(axlCNSSetSpacing("" nil spPairs nil) nil))
					ctx->scsUpdated = ctx->scsUpdated + 1
				)
			)
		)

		; 2c. Per-Impedance Physical CSets, optional Spacing CSets, NetClasses, Electrical CSets
		foreach(csetSpec or(physCsets nil)
			let((cname isDiff targetOhm createScs layerSpecs cUp wasLocked existed actualPcsName actualScsName actualEcsName createdScsNow)
				cname = nth(0 csetSpec)
				isDiff = nth(1 csetSpec)
				targetOhm = nth(2 csetSpec)
				createScs = nth(3 csetSpec)
				layerSpecs = nth(5 csetSpec)
				cUp = upperCase(cname)
				createdScsNow = nil
				actualPcsName = nil
				actualScsName = nil
				actualEcsName = nil

				when(applyPhysical && cname != ""
					actualPcsName = boomflow_sm_find_named(cname existingPcs)
					existed = (actualPcsName != nil)
					unless(existed
						if(car(errset(axlCNSCreate('physical cname nil) nil)) then
							ctx->pcsCreated = ctx->pcsCreated + 1
							existingPcs = cons(cname existingPcs)
							actualPcsName = cname
						else
							ctx->warnings = append1(ctx->warnings sprintf(nil "Could not create Physical CSet %s." cname))
						)
					)
					when(actualPcsName
						wasLocked = if(boomflow_sm_fn_p('axlCNSIsCsetLocked) then car(errset(axlCNSIsCsetLocked('physical actualPcsName) nil)) else nil)
						if(wasLocked && !unlockLocked then
							ctx->warnings = append1(ctx->warnings sprintf(nil "Skipped locked Physical CSet %s." actualPcsName))
						else
							when(wasLocked && boomflow_sm_fn_p('axlCNSCsetLock)
								errset(axlCNSCsetLock('physical actualPcsName nil) nil)
							)
							foreach(lySpec or(layerSpecs nil)
								let((targetLy actualLy wUu nwUu gapUu minGapUu neckGapUu tolUu pairs)
									targetLy = nth(0 lySpec)
									actualLy = boomflow_sm_resolve_route_layer(targetLy routeLayers)
									if(actualLy then
										wUu = boomflow_sm_mm_to_uu(nth(1 lySpec) uInfo)
										nwUu = boomflow_sm_mm_to_uu(nth(2 lySpec) uInfo)
										pairs = list(
											list('width_min wUu)
											list('neckwidth_min nwUu)
										)
										when(isDiff
											gapUu = boomflow_sm_mm_to_uu(nth(3 lySpec) uInfo)
											minGapUu = boomflow_sm_mm_to_uu(nth(4 lySpec) uInfo)
											neckGapUu = boomflow_sm_mm_to_uu(nth(5 lySpec) uInfo)
											tolUu = boomflow_sm_mm_to_uu(nth(6 lySpec) uInfo)
											pairs = append(pairs list(
												list('dp_primary_gap gapUu)
												list('dp_min_gap minGapUu)
												list('dp_neck_gap neckGapUu)
												list('dp_coupled_plus tolUu)
												list('dp_coupled_minus tolUu)
											))
										)
										errset(axlCNSSetPhysical(actualPcsName actualLy pairs nil) nil)
									else
										ctx->warnings = append1(ctx->warnings sprintf(nil "Layer %s not found in Allegro route subclasses for PCS %s." targetLy actualPcsName))
									)
								)
							)
							when(existed
								ctx->pcsUpdated = ctx->pcsUpdated + 1
							)
							when(wasLocked && boomflow_sm_fn_p('axlCNSCsetLock)
								errset(axlCNSCsetLock('physical actualPcsName t) nil)
							)
						)
					)
				)

				; Per-impedance Spacing CSet (e.g. 3W rule matching PCS name)
				when(applySpacing && createScs && cname != ""
					let((sExisted sLocked)
						actualScsName = boomflow_sm_find_named(cname existingScs)
						sExisted = (actualScsName != nil)
						unless(sExisted
							when(car(errset(axlCNSCreate('spacing cname nil) nil))
								ctx->scsCreated = ctx->scsCreated + 1
								existingScs = cons(cname existingScs)
								actualScsName = cname
							)
						)
						when(actualScsName
							createdScsNow = t
							sLocked = if(boomflow_sm_fn_p('axlCNSIsCsetLocked) then car(errset(axlCNSIsCsetLocked('spacing actualScsName) nil)) else nil)
							unless(sLocked && !unlockLocked
								when(sLocked && boomflow_sm_fn_p('axlCNSCsetLock)
									errset(axlCNSCsetLock('spacing actualScsName nil) nil)
								)
								foreach(lySpec or(layerSpecs nil)
									let((actualLy llUu lsUu)
										actualLy = boomflow_sm_resolve_route_layer(nth(0 lySpec) routeLayers)
										when(actualLy
											llUu = boomflow_sm_mm_to_uu(nth(7 lySpec) uInfo)
											lsUu = boomflow_sm_mm_to_uu(nth(8 lySpec) uInfo)
											errset(axlCNSSetSpacing(actualScsName actualLy list(list('line_line llUu) list('line_shape lsUu)) nil) nil)
										)
									)
								)
								when(sExisted
									ctx->scsUpdated = ctx->scsUpdated + 1
								)
								when(sLocked && boomflow_sm_fn_p('axlCNSCsetLock)
									errset(axlCNSCsetLock('spacing actualScsName t) nil)
								)
							)
						)
					)
				)

				; Optional NetClass creation & CSet binding
				when(createNetClasses && cname != "" && boomflow_sm_fn_p('axlNetClassCreate)
					let((ncObj)
						unless(boomflow_sm_find_named(cname existingNcs)
							ncObj = car(errset(axlNetClassCreate(cname '(physical spacing)) nil))
							when(ncObj
								ctx->netClassesCreated = ctx->netClassesCreated + 1
								existingNcs = cons(cname existingNcs)
							)
						)
						foreach(nc or(d->netclass nil)
							when(upperCase(or(nc->name "")) == cUp
								when(applyPhysical && actualPcsName
									errset(axlDBAddProp(nc list("PHYSICAL_CONSTRAINT_SET" actualPcsName)) nil)
								)
								when(createdScsNow && actualScsName
									errset(axlDBAddProp(nc list("SPACING_CONSTRAINT_SET" actualScsName)) nil)
								)
							)
						)
					)
				)

				; Optional Electrical CSet Impedance target (Performance / XL / High-Speed Option)
				when(applyElectrical && cname != "" && boomflow_sm_fn_p('axlCNSEcsetCreate)
					let((ecObj impStr)
						actualEcsName = boomflow_sm_find_named(cname existingEcs)
						unless(actualEcsName
							ecObj = car(errset(axlCNSEcsetCreate(cname nil) nil))
							if(ecObj then
								existingEcs = cons(cname existingEcs)
								actualEcsName = cname
							else
								ctx->warnings = append1(ctx->warnings sprintf(nil "Electrical CSet %s skipped (requires Allegro High-Speed / Performance license)." cname))
							)
						)
						when(actualEcsName && boomflow_sm_fn_p('axlCNSEcsetValueSet)
							impStr = sprintf(nil "ALL:ALL:%.1f ohm:%.1f ohm" float(targetOhm) float(targetOhm))
							when(car(errset(axlCNSEcsetValueSet(actualEcsName 'Impedance impStr) nil))
								ctx->ecsUpdated = ctx->ecsUpdated + 1
							)
						)
					)
				)
			)
		)

		when(boomflow_sm_fn_p('axlCNSMapUpdate)
			errset(axlCNSMapUpdate() nil)
		)
	)
	t
)
)

procedure( boomflow_sm_cloak_undo_runner()
let((ctx origPcsNames origScsNames origPcsSnap origScsSnap curPcs curScs)
	ctx = boomflow_sm_state->undoCtx
	when(ctx
		origPcsNames = ctx->origPcsNames
		origScsNames = ctx->origScsNames
		origPcsSnap = ctx->origPcsSnap
		origScsSnap = ctx->origScsSnap
		when(boomflow_sm_fn_p('axlCNSMapClear)
			errset(axlCNSMapClear() nil)
		)
		curPcs = or(car(errset(axlCnsList('physical) nil)) nil)
		foreach(cn curPcs
			when(upperCase(cn) != "DEFAULT" && !member(upperCase(cn) origPcsNames)
				errset(axlCNSDelete('physical cn) nil)
			)
		)
		curScs = or(car(errset(axlCnsList('spacing) nil)) nil)
		foreach(cn curScs
			when(upperCase(cn) != "DEFAULT" && !member(upperCase(cn) origScsNames)
				errset(axlCNSDelete('spacing cn) nil)
			)
		)
		foreach(entry or(origPcsSnap nil)
			let((cn lyEntries)
				cn = car(entry)
				lyEntries = cadr(entry)
				foreach(le lyEntries
					errset(axlCNSSetPhysical(cn car(le) cadr(le) nil) nil)
				)
				ctx->restoredCsets = ctx->restoredCsets + 1
			)
		)
		foreach(entry or(origScsSnap nil)
			let((cn lyEntries)
				cn = car(entry)
				lyEntries = cadr(entry)
				foreach(le lyEntries
					errset(axlCNSSetSpacing(cn car(le) cadr(le) nil) nil)
				)
				ctx->restoredCsets = ctx->restoredCsets + 1
			)
		)
		when(boomflow_sm_fn_p('axlCNSMapUpdate)
			errset(axlCNSMapUpdate() nil)
		)
	)
	t
)
)

procedure( boomflow_sm_apply_plan(planPath outPath)
prog((uInfo plan applyStackup includeMask applyPhysical updateDefPhys applySpacing
      createNetClasses applyElectrical unlockLocked defMinWMm defNeckWMm
      planLayers physCsets defSpacing
      stackupApplied layersCreated layersUpdated layersDeleted
      pcsCreated pcsUpdated scsCreated scsUpdated netClassesCreated ecsUpdated
      warnings errors ctx d port summary)
	unless(stringp(planPath) && isFile(planPath)
		return("{\"ok\":false,\"error\":\"Execution plan file does not exist\"}")
	)
	d = car(errset(axlDBGetDesign() nil))
	unless(d
		return("{\"ok\":false,\"error\":\"No active Allegro design is open\"}")
	)

	boomflow_sm_plan = nil
	unless(car(errset(load(planPath) t)) && listp(boomflow_sm_plan)
		return("{\"ok\":false,\"error\":\"Failed to load stackup execution plan\"}")
	)
	plan = boomflow_sm_plan
	uInfo = boomflow_sm_get_units_info()

	applyStackup = boomflow_sm_plan_get(plan 'applyStackup t)
	includeMask = boomflow_sm_plan_get(plan 'includeSolderMask t)
	applyPhysical = boomflow_sm_plan_get(plan 'applyPhysical t)
	updateDefPhys = boomflow_sm_plan_get(plan 'updateDefaultPhysical t)
	applySpacing = boomflow_sm_plan_get(plan 'applySpacing t)
	createNetClasses = boomflow_sm_plan_get(plan 'createNetClasses nil)
	applyElectrical = boomflow_sm_plan_get(plan 'applyElectrical nil)
	unlockLocked = boomflow_sm_plan_get(plan 'unlockLocked t)
	defMinWMm = boomflow_sm_plan_get(plan 'defaultMinWidthMm 0.0889)
	defNeckWMm = boomflow_sm_plan_get(plan 'defaultNeckWidthMm 0.0762)
	planLayers = boomflow_sm_plan_get(plan 'layers nil)
	physCsets = boomflow_sm_plan_get(plan 'physicalCsets nil)
	defSpacing = boomflow_sm_plan_get(plan 'defaultSpacing nil)

	stackupApplied = nil
	layersCreated = 0
	layersUpdated = 0
	layersDeleted = 0
	pcsCreated = 0
	pcsUpdated = 0
	scsCreated = 0
	scsUpdated = 0
	netClassesCreated = 0
	ecsUpdated = 0
	warnings = nil
	errors = nil

	; Capture undo snapshot into local var first; only commit if mutation succeeded
	let((prevSnap mutated)
		prevSnap = boomflow_sm_capture_snapshot()

		; Phase 1: Cross-Section Stackup
		when(applyStackup && planLayers
			let((xsRes)
				xsRes = boomflow_sm_apply_xsection_layers(planLayers includeMask uInfo)
				stackupApplied = nth(0 xsRes)
				layersCreated = nth(1 xsRes)
				layersUpdated = nth(2 xsRes)
				layersDeleted = nth(3 xsRes)
				warnings = append(warnings nth(4 xsRes))
				errors = append(errors nth(5 xsRes))
			)
		)

		; Phase 2: Constraint Manager (wrapped in dedicated axlDBCloak runner + axlCNSMapClear/Update)
		when(!errors && (applyPhysical || applySpacing || createNetClasses || applyElectrical)
			ctx = ncons(nil)
			ctx->uInfo = uInfo
			ctx->d = d
			ctx->applyPhysical = applyPhysical
			ctx->updateDefPhys = updateDefPhys
			ctx->applySpacing = applySpacing
			ctx->createNetClasses = createNetClasses
			ctx->applyElectrical = applyElectrical
			ctx->unlockLocked = unlockLocked
			ctx->defMinWMm = defMinWMm
			ctx->defNeckWMm = defNeckWMm
			ctx->physCsets = physCsets
			ctx->defSpacing = defSpacing
			ctx->routeLayers = or(car(errset(axlSubclassRoute() nil)) list("TOP" "BOTTOM"))
			ctx->existingPcs = or(car(errset(axlCnsList('physical) nil)) nil)
			ctx->existingScs = or(car(errset(axlCnsList('spacing) nil)) nil)
			ctx->existingEcs = or(car(errset(axlCnsList('electrical) nil)) nil)
			ctx->existingNcs = mapcar(lambda((nc) or(nc->name "")) or(d->netclass nil))
			ctx->pcsCreated = 0
			ctx->pcsUpdated = 0
			ctx->scsCreated = 0
			ctx->scsUpdated = 0
			ctx->netClassesCreated = 0
			ctx->ecsUpdated = 0
			ctx->warnings = nil

			boomflow_sm_state->cloakCtx = ctx
			if(boomflow_sm_fn_p('axlDBCloak) then
				errset(axlDBCloak('boomflow_sm_cloak_cm_runner() '(shape)) nil)
			else
				boomflow_sm_cloak_cm_runner()
			)
			boomflow_sm_state->cloakCtx = nil

			pcsCreated = ctx->pcsCreated
			pcsUpdated = ctx->pcsUpdated
			scsCreated = ctx->scsCreated
			scsUpdated = ctx->scsUpdated
			netClassesCreated = ctx->netClassesCreated
			ecsUpdated = ctx->ecsUpdated
			warnings = append(warnings ctx->warnings)
		)

		mutated = or(
			stackupApplied
			pcsCreated > 0
			pcsUpdated > 0
			scsCreated > 0
			scsUpdated > 0
			netClassesCreated > 0
			ecsUpdated > 0
		)
		when(mutated
			boomflow_sm_state->undoDesignKey = boomflow_sm_design_key()
			boomflow_sm_state->undoSnap = prevSnap
		)
	)

	errset(axlVisibleUpdate(t) nil)

	summary = sprintf(nil
		"Stackup: +%d/%d/-%d layers | PCS: +%d/%d | SCS: +%d/%d | NetClass: +%d"
		layersCreated layersUpdated layersDeleted
		pcsCreated pcsUpdated scsCreated scsUpdated netClassesCreated
	)

	port = outfile(outPath "w")
	unless(port
		return("{\"ok\":false,\"error\":\"Cannot write stackup apply result\"}")
	)
	fprintf(port "{\"ok\":%s" boomflow_sm_jbool(errors == nil))
	fprintf(port ",\"stackupApplied\":%s" boomflow_sm_jbool(stackupApplied))
	fprintf(port ",\"layersCreated\":%d" layersCreated)
	fprintf(port ",\"layersUpdated\":%d" layersUpdated)
	fprintf(port ",\"layersDeleted\":%d" layersDeleted)
	fprintf(port ",\"pcsCreated\":%d" pcsCreated)
	fprintf(port ",\"pcsUpdated\":%d" pcsUpdated)
	fprintf(port ",\"scsCreated\":%d" scsCreated)
	fprintf(port ",\"scsUpdated\":%d" scsUpdated)
	fprintf(port ",\"netClassesCreated\":%d" netClassesCreated)
	fprintf(port ",\"ecsUpdated\":%d" ecsUpdated)
	fprintf(port ",\"hasUndo\":%s" boomflow_sm_jbool(and(boomflow_sm_state->undoSnap != nil boomflow_sm_state->undoDesignKey == boomflow_sm_design_key())))
	fprintf(port ",\"warnings\":%s" boomflow_sm_jstr_list(warnings))
	fprintf(port ",\"errors\":%s" boomflow_sm_jstr_list(errors))
	fprintf(port ",\"summary\":%s" boomflow_sm_jstr(summary))
	fprintf(port "}\n")
	close(port)
	return("{\"ok\":true}")
)
)

; -- 1-Click Session Undo ----------------------------------------------------

procedure( boomflow_sm_undo(outPath)
prog((snap uInfo origLayers restoredLayers restoredCsets warnings xsRes ctx port)
	unless(boomflow_sm_state->undoSnap && boomflow_sm_state->undoDesignKey == boomflow_sm_design_key()
		let((p)
			p = outfile(outPath "w")
			when(p
				fprintf(p "{\"ok\":false,\"error\":\"No undo snapshot available for the current design.\"}\n")
				close(p)
			)
		)
		return("{\"ok\":true}")
	)

	snap = boomflow_sm_state->undoSnap
	uInfo = boomflow_sm_get_units_info()
	origLayers = boomflow_sm_plan_get(snap 'layers nil)
	restoredLayers = 0
	restoredCsets = 0
	warnings = nil

	; 1. Restore Cross-Section
	when(origLayers && length(origLayers) >= 2 && boomflow_sm_supports_modern_xs()
		xsRes = boomflow_sm_apply_xsection_layers(origLayers t uInfo)
		restoredLayers = nth(1 xsRes) + nth(2 xsRes)
		warnings = append(warnings nth(4 xsRes))
		warnings = append(warnings nth(5 xsRes))
		; If original board had no MASK rows, remove any solder mask layers created during apply
		unless(exists(sp origLayers upperCase(nth(1 sp)) == "MASK")
			let((allXsNow)
				allXsNow = car(errset(axlXSectionGet(nil 'all) nil))
				foreach(mx setof(x allXsNow boomflow_sm_is_mask_xs(x))
					errset(axlXSectionDelete(mx) nil)
				)
			)
		)
	)

	; 2. Restore Physical & Spacing CSets via dedicated cloaked runner
	ctx = ncons(nil)
	ctx->origPcsNames = mapcar('upperCase or(boomflow_sm_plan_get(snap 'pcsNames nil) nil))
	ctx->origScsNames = mapcar('upperCase or(boomflow_sm_plan_get(snap 'scsNames nil) nil))
	ctx->origPcsSnap = boomflow_sm_plan_get(snap 'pcsSnap nil)
	ctx->origScsSnap = boomflow_sm_plan_get(snap 'scsSnap nil)
	ctx->restoredCsets = 0

	boomflow_sm_state->undoCtx = ctx
	if(boomflow_sm_fn_p('axlDBCloak) then
		errset(axlDBCloak('boomflow_sm_cloak_undo_runner() '(shape)) nil)
	else
		boomflow_sm_cloak_undo_runner()
	)
	boomflow_sm_state->undoCtx = nil
	restoredCsets = ctx->restoredCsets

	boomflow_sm_state->undoSnap = nil
	errset(axlVisibleUpdate(t) nil)

	port = outfile(outPath "w")
	when(port
		fprintf(port "{\"ok\":true,\"restoredLayers\":%d,\"restoredCsets\":%d,\"warnings\":%s,\"message\":\"Restored previous stackup & Constraint Manager snapshot.\"}\n"
			restoredLayers
			restoredCsets
			boomflow_sm_jstr_list(warnings)
		)
		close(port)
	)
	return("{\"ok\":true}")
)
)
