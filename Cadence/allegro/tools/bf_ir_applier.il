; BoomFlow Allegro Canonical Board IR v1 Exporter, Frozen MutationOps Applier,
; Async Canvas Picker, and Virtual Form Draft Exporter (Pure ASCII, SPB 16.6 - 25.1)
;
; Fixed host dispatcher commands (invoked ONLY via bf_sdk.il PLUGIN: Drop-box channel):
;   - bf_host_export_board_ir_v1(reqTable)
;   - bf_host_apply_mutations_v1(reqTable)
;   - bf_host_pick_start_v1(reqTable)
;   - bf_host_pick_cancel_v1(reqTable)
;   - bf_host_virtual_form_draft_v1(reqTable)
;
; Safety invariants:
;   - 100% pure 7-bit ASCII (SPB 16.6 safe)
;   - ZERO evalstring / eval
;   - axlSaveDesign backup strictly OUTSIDE any axlDBTransactionStart / Undo command,
;     with boomflow_internal_save_op_id suppression guard and mandatory dbid re-resolution
;   - No raw dbids ever leave IR, receipts, pick events, or drafts

unless(boundp('boomflow_ir_version)
	boomflow_ir_version = 1
)
unless(boundp('boomflow_ir_default_max_vias)
	boomflow_ir_default_max_vias = 10000
)
unless(boundp('boomflow_ir_default_max_tracks)
	boomflow_ir_default_max_tracks = 20000
)
unless(boundp('boomflow_internal_save_op_id)
	defvar(boomflow_internal_save_op_id nil)
)

; =============================================================================
; Shared JSON & Metadata Helpers
; =============================================================================

procedure( bf_ir_finite_num_p(val)
	and(numberp(val) val == val val < 1.0e100 val > -1.0e100)
)

procedure( bf_ir_point_p(pt)
	and(listp(pt) length(pt) >= 2 bf_ir_finite_num_p(car(pt)) bf_ir_finite_num_p(cadr(pt)))
)

procedure( bf_ir_bbox_p(bb)
	and(listp(bb) length(bb) >= 2 bf_ir_point_p(car(bb)) bf_ir_point_p(cadr(bb)))
)

procedure( bf_ir_json_bool(val)
	if(val then "true" else "false")
)

procedure( bf_ir_json_num(val)
	cond(
		(fixp(val) sprintf(nil "%d" val))
		(bf_ir_finite_num_p(val) sprintf(nil "%.12g" float(val)))
		(t "null")
	)
)

procedure( bf_ir_json_nullable_str(val)
	if(stringp(val) && val != "" then
		bf_json_encode_string(val)
	else
		"null"
	)
)

procedure( bf_ir_json_str_array(items)
let((parts item)
	parts = nil
	foreach(item or(items nil)
		when(stringp(item)
			parts = cons(bf_json_encode_string(item) parts)
		)
	)
	strcat("[" buildString(reverse(parts) ",") "]")
)
)

procedure( bf_ir_trim(str)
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

procedure( bf_ir_sanitize_key_seg(raw)
prog((s len out i c prevSlash prevDot)
	s = bf_ir_trim(if(stringp(raw) then raw else ""))
	len = strlen(s)
	when(len == 0
		return("_")
	)
	out = nil
	prevSlash = t
	prevDot = nil
	for(i 1 len
		c = bf_sdk_char_code_at(s i)
		cond(
			(c == 47 || c == 92
				unless(prevSlash
					out = cons("_" out)
					prevSlash = t
				)
				prevDot = nil
			)
			(c == 46
				if(prevDot then
					out = cons("_" out)
					prevDot = nil
				else
					out = cons("." out)
					prevDot = t
				)
				prevSlash = nil
			)
			(c <= 32 || c >= 127
				out = cons("_" out)
				prevSlash = nil
				prevDot = nil
			)
			(t
				out = cons(substring(s i 1) out)
				prevSlash = nil
				prevDot = nil
			)
		)
	)
	s = buildString(reverse(out) "")
	when(s == "" || s == "."
		s = "_"
	)
	return(s)
)
)

procedure( bf_ir_req_args(reqTable)
let((a)
	if(tablep(reqTable) then
		a = bf_json_obj_get(reqTable "args" nil)
		if(tablep(a) then a else reqTable)
	else
		nil
	)
)
)

procedure( bf_ir_req_field(reqTable argsTable key @optional defaultVal)
	cond(
		(tablep(argsTable) && bf_json_obj_has(argsTable key) bf_json_obj_get(argsTable key defaultVal))
		(tablep(reqTable) && bf_json_obj_has(reqTable key) bf_json_obj_get(reqTable key defaultVal))
		(t defaultVal)
	)
)

procedure( bf_ir_session_id(reqTable)
let((s)
	bf_sdk_ensure_state()
	s = if(tablep(reqTable) then bf_json_obj_get(reqTable "sessionId" nil) else nil)
	cond(
		(stringp(s) && s != "" s)
		(stringp(boomflow_global->BridgeInstanceId) && boomflow_global->BridgeInstanceId != "" boomflow_global->BridgeInstanceId)
		(t "allegro-local")
	)
)
)

procedure( bf_ir_document_epoch(reqTable)
let((ep)
	bf_sdk_ensure_state()
	ep = boomflow_global->DocumentEpoch
	unless(fixp(ep) && ep > 0
		ep = if(tablep(reqTable) then bf_json_obj_get(reqTable "documentEpoch" 1) else 1)
		unless(fixp(ep) && ep > 0
			ep = 1
		)
		boomflow_global->DocumentEpoch = ep
	)
	ep
)
)

procedure( bf_ir_design_revision()
	bf_sdk_ensure_state()
	unless(fixp(boomflow_global->DesignRevision) && boomflow_global->DesignRevision > 0
		boomflow_global->DesignRevision = 1
	)
	boomflow_global->DesignRevision
)

procedure( bf_ir_bump_revision()
	bf_sdk_ensure_state()
	boomflow_global->DesignRevision = or(boomflow_global->DesignRevision 0) + 1
	boomflow_global->DesignRevision
)

procedure( bf_ir_design_name()
let((cur dsn)
	cur = if(bf_sdk_fn_defined('axlCurrentDesign) then car(errset(axlCurrentDesign() nil)) else nil)
	dsn = if(bf_sdk_fn_defined('axlDBGetDesign) then car(errset(axlDBGetDesign() nil)) else nil)
	cond(
		(stringp(cur) && cur != "" cur)
		(dsn && stringp(dsn->name) && dsn->name != "" dsn->name)
		(t "unnamed.brd")
	)
)
)

procedure( bf_ir_design_path()
let((p)
	p = if(bf_sdk_fn_defined('axlGetDrawingName) then car(errset(axlGetDrawingName() nil)) else nil)
	if(stringp(p) && p != "" then bf_sdk_norm_path(p) else "")
)
)

procedure( bf_ir_design_identity()
let((p nm)
	p = bf_ir_design_path()
	nm = bf_ir_design_name()
	if(p != "" then
		lowerCase(p)
	else
		strcat("unsaved:" lowerCase(nm))
	)
)
)

procedure( bf_ir_units_mm_per_db(normUnit)
	cond(
		(normUnit == "mm" 1.0)
		(normUnit == "mil" 0.0254)
		(normUnit == "um" 0.001)
		(normUnit == "inch" 25.4)
		(normUnit == "cm" 10.0)
		(t 0.0254)
	)
)

; Parse thickness into millimeters; returns nil if missing/unparseable/<=0 (NEVER 0!)
procedure( bf_ir_parse_thickness_mm_nullable(val normUnit)
prog((mmPerDb num low parts tok parsed mmVal)
	mmPerDb = bf_ir_units_mm_per_db(normUnit)
	cond(
		(bf_ir_finite_num_p(val)
			mmVal = float(val) * mmPerDb
			return(if(mmVal > 0.0 then mmVal else nil))
		)
		(stringp(val)
			tok = bf_ir_trim(val)
			when(tok == ""
				return(nil)
			)
			parts = parseString(tok " \t\r\n")
			unless(parts && stringp(car(parts)) && rexMatchp("^[-+]?[0-9]" car(parts))
				return(nil)
			)
			parsed = errset(atof(car(parts)) nil)
			unless(parsed && bf_ir_finite_num_p(car(parsed))
				return(nil)
			)
			num = float(car(parsed))
			when(num <= 0.0
				return(nil)
			)
			low = lowerCase(tok)
			mmVal = cond(
				(rexMatchp("mil" low) num * 0.0254)
				(rexMatchp("mm" low) num)
				(rexMatchp("um" low) || rexMatchp("micron" low) num * 0.001)
				(rexMatchp("inch" low) || rexMatchp("in$" low) num * 25.4)
				(rexMatchp("cm" low) num * 10.0)
				(t num * mmPerDb)
			)
			return(if(bf_ir_finite_num_p(mmVal) && mmVal > 0.0 then mmVal else nil))
		)
		(t
			return(nil)
		)
	)
)
)

procedure( bf_ir_unwrap_dbid(val)
let((cur)
	cur = val
	while(listp(cur) && cur != nil
		cur = car(cur)
	)
	cur
)
)

procedure( bf_ir_extents_json(dsn)
let((bb)
	bb = when(dsn car(errset(dsn->bBox nil)))
	unless(bf_ir_bbox_p(bb)
		when(bf_sdk_fn_defined('axlDBGetExtents)
			bb = car(errset(axlDBGetExtents() nil))
		)
	)
	if(bf_ir_bbox_p(bb) then
		strcat(
			"{\"minX\":" bf_ir_json_num(float(caar(bb)))
			",\"minY\":" bf_ir_json_num(float(cadar(bb)))
			",\"maxX\":" bf_ir_json_num(float(caadr(bb)))
			",\"maxY\":" bf_ir_json_num(float(cadadr(bb)))
			"}"
		)
	else
		"null"
	)
)
)

procedure( bf_ir_design_meta_json(dsn normUnit acc)
let((nm dPath extJson)
	nm = bf_ir_design_name()
	dPath = bf_ir_design_path()
	extJson = bf_ir_extents_json(dsn)
	strcat(
		"{\"name\":" bf_json_encode_string(nm)
		",\"path\":" bf_json_encode_string(dPath)
		",\"units\":" bf_json_encode_string(normUnit)
		",\"accuracy\":" sprintf(nil "%d" acc)
		",\"extentsDb\":" extJson
		"}"
	)
)
)

procedure( bf_ir_find_sym_refdes_text(sym @optional preferredLayer)
prog((side silkLyr assyLyr prefUp bestExact bestSilk bestAssy bestAny ch oType lyr uLyr)
	unless(sym
		return(nil)
	)
	side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")
	silkLyr = strcat("REF DES/SILKSCREEN_" side)
	assyLyr = strcat("REF DES/ASSEMBLY_" side)
	prefUp = if(stringp(preferredLayer) && preferredLayer != "" then upperCase(preferredLayer) else nil)
	bestExact = nil
	bestSilk = nil
	bestAssy = nil
	bestAny = nil
	foreach(ch or(car(errset(sym->children nil)) nil)
		oType = car(errset(ch->objType nil))
		when(oType == "text"
			lyr = car(errset(ch->layer nil))
			when(stringp(lyr)
				uLyr = upperCase(lyr)
				when(prefUp && uLyr == prefUp && !bestExact
					bestExact = ch
				)
				when(rexMatchp("^REF DES/" uLyr)
					cond(
						(uLyr == silkLyr && !bestSilk bestSilk = ch)
						(uLyr == assyLyr && !bestAssy bestAssy = ch)
						(!bestAny bestAny = ch)
					)
				)
			)
		)
	)
	when(prefUp
		return(bestExact)
	)
	return(or(bestSilk bestAssy bestAny))
)
)

procedure( bf_ir_serialize_refdes_text(refdes txt)
let((xy rot mir lyr locked tb just txtStr)
	if(!txt then
		"null"
	else
		xy = car(errset(txt->xy nil))
		rot = car(errset(txt->rotation nil))
		mir = car(errset(txt->isMirrored nil)) != nil
		lyr = or(car(errset(txt->layer nil)) "")
		locked = if(bf_sdk_fn_defined('axlDBIsFixed) then
			car(errset(axlDBIsFixed(txt) nil)) != nil
		else
			nil
		)
		tb = or(car(errset(sprintf(nil "%s" or(txt->textBlock "")) nil)) "")
		just = upperCase(or(car(errset(txt->justify nil)) "LEFT"))
		txtStr = or(car(errset(txt->text nil)) refdes)
		strcat(
			"{\"objectKey\":" bf_json_encode_string(strcat("comp/" refdes "/refdes"))
			",\"text\":" bf_json_encode_string(txtStr)
			",\"xDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(car(xy))) else "null")
			",\"yDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(cadr(xy))) else "null")
			",\"rotation\":" bf_ir_json_num(if(bf_ir_finite_num_p(rot) then float(rot) else 0.0))
			",\"mirrored\":" bf_ir_json_bool(mir)
			",\"layer\":" bf_json_encode_string(lyr)
			",\"locked\":" bf_ir_json_bool(locked)
			",\"textBlock\":" bf_json_encode_string(tb)
			",\"justify\":" bf_json_encode_string(just)
			"}"
		)
	)
)
)

procedure( bf_ir_serialize_selection_items(selList)
let((parts obj oType ref netName xy lyr num padName)
	parts = nil
	foreach(obj or(selList nil)
		oType = car(errset(obj->objType nil))
		cond(
			(oType == "symbol"
				ref = bf_ir_trim(or(car(errset(obj->refdes nil)) ""))
				when(ref != ""
					parts = cons(
						strcat(
							"{\"kind\":\"component\",\"objectKey\":" bf_json_encode_string(strcat("comp/" ref))
							",\"refdes\":" bf_json_encode_string(ref)
							",\"footprint\":" bf_json_encode_string(or(car(errset(obj->name nil)) ""))
							"}"
						)
						parts
					)
				)
			)
			(oType == "text"
				lyr = or(car(errset(obj->layer nil)) "")
				ref = bf_ir_trim(or(
					when(car(errset(obj->parent nil)) car(errset(obj->parent->refdes nil)))
					car(errset(obj->text nil))
					""
				))
				if(rexMatchp("^REF DES/" upperCase(lyr)) && ref != "" then
					parts = cons(
						strcat(
							"{\"kind\":\"refdesText\",\"objectKey\":" bf_json_encode_string(strcat("comp/" ref "/refdes"))
							",\"refdes\":" bf_json_encode_string(ref)
							",\"layer\":" bf_json_encode_string(lyr)
							"}"
						)
						parts
					)
				else
					parts = cons(
						strcat(
							"{\"kind\":\"text\",\"text\":" bf_json_encode_string(or(car(errset(obj->text nil)) ""))
							",\"layer\":" bf_json_encode_string(lyr)
							"}"
						)
						parts
					)
				)
			)
			(oType == "net"
				netName = bf_ir_trim(or(car(errset(obj->name nil)) ""))
				when(netName != ""
					parts = cons(
						strcat(
							"{\"kind\":\"net\",\"objectKey\":" bf_json_encode_string(strcat("net/" netName))
							",\"name\":" bf_json_encode_string(netName)
							"}"
						)
						parts
					)
				)
			)
			(oType == "via"
				netName = bf_ir_trim(or(when(car(errset(obj->net nil)) car(errset(obj->net->name nil))) ""))
				xy = car(errset(obj->xy nil))
				padName = or(car(errset(obj->name nil)) "")
				parts = cons(
					strcat(
						"{\"kind\":\"via\",\"net\":" bf_json_encode_string(netName)
						",\"padstack\":" bf_json_encode_string(padName)
						",\"xDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(car(xy))) else "null")
						",\"yDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(cadr(xy))) else "null")
						"}"
					)
					parts
				)
			)
			(oType == "pin"
				ref = bf_ir_trim(or(
					when(car(errset(obj->component nil)) car(errset(obj->component->name nil)))
					when(car(errset(obj->parent nil)) car(errset(obj->parent->refdes nil)))
					""
				))
				num = sprintf(nil "%s" or(car(errset(obj->number nil)) ""))
				netName = bf_ir_trim(or(when(car(errset(obj->net nil)) car(errset(obj->net->name nil))) ""))
				parts = cons(
					strcat(
						"{\"kind\":\"pin\",\"refdes\":" bf_json_encode_string(ref)
						",\"pinNumber\":" bf_json_encode_string(num)
						",\"net\":" bf_json_encode_string(netName)
						"}"
					)
					parts
				)
			)
			(stringp(oType) && oType != ""
				lyr = or(car(errset(obj->layer nil)) "")
				netName = bf_ir_trim(or(when(car(errset(obj->net nil)) car(errset(obj->net->name nil))) ""))
				parts = cons(
					strcat(
						"{\"kind\":" bf_json_encode_string(oType)
						",\"layer\":" bf_json_encode_string(lyr)
						",\"net\":" bf_json_encode_string(netName)
						"}"
					)
					parts
				)
			)
		)
	)
	strcat("[" buildString(reverse(parts) ",") "]")
)
)

procedure( bf_ir_strip_etch_prefix(layerName)
let((s)
	s = if(stringp(layerName) then layerName else "")
	if(strlen(s) > 5 && upperCase(substring(s 1 5)) == "ETCH/" then
		substring(s 6 (strlen(s) - 5))
	else
		s
	)
)
)

procedure( bf_ir_arc_sweep_deg(x1 y1 x2 y2 cx cy isCw)
prog((a1 a2 radToDeg d1 d2 diff)
	unless(bf_sdk_fn_defined('atan2)
		return(nil)
	)
	a1 = car(errset(atan2((float(y1) - float(cy)) (float(x1) - float(cx))) nil))
	a2 = car(errset(atan2((float(y2) - float(cy)) (float(x2) - float(cx))) nil))
	unless(bf_ir_finite_num_p(a1) && bf_ir_finite_num_p(a2)
		return(nil)
	)
	radToDeg = 180.0 / 3.141592653589793
	d1 = float(a1) * radToDeg
	d2 = float(a2) * radToDeg
	if(isCw then
		diff = d1 - d2
		while(diff <= 0.0
			diff = diff + 360.0
		)
		while(diff > 360.0
			diff = diff - 360.0
		)
		return(-diff)
	else
		diff = d2 - d1
		while(diff <= 0.0
			diff = diff + 360.0
		)
		while(diff > 360.0
			diff = diff - 360.0
		)
		return(diff)
	)
)
)

procedure( bf_ir_projection_enabled_p(projList fieldName)
	cond(
		(!listp(projList) || projList == nil t)
		(member(fieldName projList) t)
		(member("all" projList) t)
		(member("*" projList) t)
		(t nil)
	)
)

; =============================================================================
; 1. Canonical Board IR v1 Exporter: bf_host_export_board_ir_v1(reqTable)
; =============================================================================

procedure( bf_ir_collect_stackup_json(normUnit)
prog((xsList legacyList items idx x row nm lt subName mat thkMm isNeg)
	items = nil
	xsList = if(bf_sdk_fn_defined('axlXSectionGet) then
		car(errset(axlXSectionGet(nil 'all) nil))
	else
		nil
	)
	if(listp(xsList) && length(xsList) > 0 then
		idx = 0
		foreach(x xsList
			nm = if(stringp(car(errset(x->name nil))) then x->name else "")
			lt = if(stringp(car(errset(x->layerType nil))) then x->layerType else "")
			mat = if(stringp(car(errset(x->material nil))) then x->material else "")
			thkMm = bf_ir_parse_thickness_mm_nullable(car(errset(x->thickness nil)) normUnit)
			isNeg = car(errset(x->negativeArtwork nil)) != nil
			subName = if(nm != "" && (upperCase(lt) == "CONDUCTOR" || upperCase(lt) == "PLANE") then
				strcat("ETCH/" nm)
			else
				if(nm != "" then nm else nil)
			)
			items = cons(
				strcat(
					"{\"index\":" sprintf(nil "%d" idx)
					",\"name\":" bf_json_encode_string(nm)
					",\"layerType\":" bf_json_encode_string(lt)
					",\"subclass\":" bf_ir_json_nullable_str(subName)
					",\"material\":" bf_ir_json_nullable_str(mat)
					",\"thicknessMm\":" if(thkMm then bf_ir_json_num(thkMm) else "null")
					",\"negative\":" bf_ir_json_bool(isNeg)
					"}"
				)
				items
			)
			idx = idx + 1
		)
	else
		legacyList = if(bf_sdk_fn_defined('axlGetXSection) then
			car(errset(axlGetXSection() nil))
		else
			nil
		)
		idx = 0
		foreach(row or(legacyList nil)
			when(listp(row) && length(row) >= 4
				nm = if(stringp(nth(0 row)) then nth(0 row) else "")
				lt = if(stringp(nth(1 row)) then nth(1 row) else "")
				mat = if(stringp(nth(2 row)) then nth(2 row) else "")
				thkMm = bf_ir_parse_thickness_mm_nullable(nth(3 row) normUnit)
				isNeg = if(length(row) >= 8 && nth(7 row) then t else nil)
				subName = if(nm != "" && (upperCase(lt) == "CONDUCTOR" || upperCase(lt) == "PLANE") then
					strcat("ETCH/" nm)
				else
					if(nm != "" then nm else nil)
				)
				items = cons(
					strcat(
						"{\"index\":" sprintf(nil "%d" idx)
						",\"name\":" bf_json_encode_string(nm)
						",\"layerType\":" bf_json_encode_string(lt)
						",\"subclass\":" bf_ir_json_nullable_str(subName)
						",\"material\":" bf_ir_json_nullable_str(mat)
						",\"thicknessMm\":" if(thkMm then bf_ir_json_num(thkMm) else "null")
						",\"negative\":" bf_ir_json_bool(isNeg)
						"}"
					)
					items
				)
				idx = idx + 1
			)
		)
	)
	return(strcat("[" buildString(reverse(items) ",") "]"))
)
)

procedure( bf_host_export_board_ir_v1(reqTable)
prog((args dsn du normUnit acc sessionId designId docEpoch designRev reqId dropboxDir
      projList wantStackup wantNets wantComps wantVias wantTracks wantDiffPairs wantSel
      maxVias maxTracks complete supportedFields
      stackupJson netsJson compsJson viasJson tracksJson diffPairsJson selJson
      netItems compItems viaItems trackItems dpItems
      viaTotal trackTotal pollCounter cancelled
      net netName br ch oType pinCnt viaCnt netViaIdx
      sym ref fp xy rot mir lyr locked txt refTxtJson
      se p1 p2 isArc isCw arcXy cx cy sweepDeg w segLyr
      dp dpName members n1 n2 n1Name n2Name
      irJson)
	bf_sdk_ensure_state()
	when(bf_should_cancel()
		return(bf_err("CANCELLED" "Board IR export cancelled before start"))
	)
	dsn = if(bf_sdk_fn_defined('axlDBGetDesign) then car(errset(axlDBGetDesign() nil)) else nil)
	unless(dsn
		return(bf_err("NO_ACTIVE_DESIGN" "No active Allegro design is open"))
	)

	args = bf_ir_req_args(reqTable)
	reqId = bf_ir_req_field(reqTable args "requestId"
		bf_ir_req_field(reqTable args "_requestId" "board_ir"))
	dropboxDir = bf_ir_req_field(reqTable args "_dropboxDir" nil)
	projList = bf_ir_req_field(reqTable args "projections" nil)
	unless(listp(projList)
		projList = nil
	)

	maxVias = bf_ir_req_field(reqTable args "maxVias" boomflow_ir_default_max_vias)
	unless(fixp(maxVias) && maxVias > 0
		maxVias = boomflow_ir_default_max_vias
	)
	maxTracks = bf_ir_req_field(reqTable args "maxTracks" boomflow_ir_default_max_tracks)
	unless(fixp(maxTracks) && maxTracks > 0
		maxTracks = boomflow_ir_default_max_tracks
	)

	wantStackup = bf_ir_projection_enabled_p(projList "stackup")
	wantNets = bf_ir_projection_enabled_p(projList "nets")
	wantComps = bf_ir_projection_enabled_p(projList "components")
	wantVias = bf_ir_projection_enabled_p(projList "vias")
	wantTracks = bf_ir_projection_enabled_p(projList "tracks")
	wantDiffPairs = bf_ir_projection_enabled_p(projList "diffPairs")
	wantSel = bf_ir_projection_enabled_p(projList "selection")

	du = bf_get_design_units()
	normUnit = car(du)
	acc = cadr(du)
	sessionId = bf_ir_session_id(reqTable)
	designId = bf_ir_design_identity()
	docEpoch = bf_ir_document_epoch(reqTable)
	designRev = bf_ir_design_revision()

	complete = t
	cancelled = nil
	pollCounter = 0
	supportedFields = list("designMeta")

	; 1. Stackup
	if(wantStackup then
		stackupJson = bf_ir_collect_stackup_json(normUnit)
		supportedFields = cons("stackup" supportedFields)
	else
		stackupJson = "[]"
	)
	when(bf_should_cancel()
		return(bf_err("CANCELLED" "Board IR export cancelled during stackup collection"))
	)

	; 2. Single pass over nets for nets + vias + tracks
	netItems = nil
	viaItems = nil
	trackItems = nil
	viaTotal = 0
	trackTotal = 0
	when(wantNets || wantVias || wantTracks
		when(wantNets supportedFields = cons("nets" supportedFields))
		when(wantVias supportedFields = cons("vias" supportedFields))
		when(wantTracks supportedFields = cons("tracks" supportedFields))
		foreach(net or(car(errset(dsn->nets nil)) nil)
			unless(cancelled
				pollCounter = pollCounter + 1
				when(mod(pollCounter 32) == 0 && bf_should_cancel()
					cancelled = t
				)
				unless(cancelled
					netName = bf_ir_trim(or(car(errset(net->name nil)) ""))
					pinCnt = 0
					viaCnt = 0
					netViaIdx = 0
					foreach(br or(car(errset(net->branches nil)) nil)
						unless(cancelled
							foreach(ch or(car(errset(br->children nil)) nil)
								unless(cancelled
									oType = car(errset(ch->objType nil))
									cond(
										(oType == "pin"
											pinCnt = pinCnt + 1
										)
										(oType == "via"
											viaCnt = viaCnt + 1
											when(wantVias
												if(viaTotal < maxVias then
													xy = car(errset(ch->xy nil))
													se = car(errset(ch->startEnd nil))
													let((sLyr eLyr padName vKey)
														sLyr = if(listp(se) && stringp(car(se)) then bf_ir_strip_etch_prefix(car(se)) else "")
														eLyr = if(listp(se) && length(se) >= 2 && stringp(cadr(se)) then bf_ir_strip_etch_prefix(cadr(se)) else "")
														padName = or(car(errset(ch->name nil)) "")
														vKey = sprintf(nil "via/%s/%d" bf_ir_sanitize_key_seg(netName) netViaIdx)
														viaItems = cons(
															strcat(
																"{\"objectKey\":" bf_json_encode_string(vKey)
																",\"net\":" bf_json_encode_string(netName)
																",\"xDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(car(xy))) else "null")
																",\"yDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(cadr(xy))) else "null")
																",\"startLayer\":" bf_json_encode_string(sLyr)
																",\"endLayer\":" bf_json_encode_string(eLyr)
																",\"padstack\":" bf_json_encode_string(padName)
																"}"
															)
															viaItems
														)
														viaTotal = viaTotal + 1
														netViaIdx = netViaIdx + 1
													)
												else
													complete = nil
												)
											)
										)
										(oType == "path" && wantTracks
											foreach(seg or(car(errset(ch->segments nil)) nil)
												unless(cancelled
													pollCounter = pollCounter + 1
													when(mod(pollCounter 128) == 0 && bf_should_cancel()
														cancelled = t
													)
													unless(cancelled
														if(trackTotal < maxTracks then
															se = car(errset(seg->startEnd nil))
															when(listp(se) && length(se) >= 2 && bf_ir_point_p(car(se)) && bf_ir_point_p(cadr(se))
																p1 = car(se)
																p2 = cadr(se)
																w = car(errset(seg->width nil))
																segLyr = or(car(errset(seg->layer nil)) car(errset(ch->layer nil)) "")
																isArc = car(errset(seg->isArc nil)) != nil
																if(isArc then
																	isCw = car(errset(seg->isClockwise nil)) != nil
																	arcXy = car(errset(seg->xy nil))
																	if(bf_ir_point_p(arcXy) then
																		cx = float(car(arcXy))
																		cy = float(cadr(arcXy))
																		sweepDeg = bf_ir_arc_sweep_deg(car(p1) cadr(p1) car(p2) cadr(p2) cx cy isCw)
																	else
																		cx = nil
																		cy = nil
																		sweepDeg = nil
																	)
																	trackItems = cons(
																		strcat(
																			"{\"kind\":\"arc\""
																			",\"x1Db\":" bf_ir_json_num(float(car(p1)))
																			",\"y1Db\":" bf_ir_json_num(float(cadr(p1)))
																			",\"x2Db\":" bf_ir_json_num(float(car(p2)))
																			",\"y2Db\":" bf_ir_json_num(float(cadr(p2)))
																			",\"cxDb\":" if(cx then bf_ir_json_num(cx) else "null")
																			",\"cyDb\":" if(cy then bf_ir_json_num(cy) else "null")
																			",\"sweepDeg\":" if(sweepDeg then bf_ir_json_num(sweepDeg) else "null")
																			",\"widthDb\":" bf_ir_json_num(if(bf_ir_finite_num_p(w) then float(w) else 0.0))
																			",\"net\":" bf_json_encode_string(netName)
																			",\"layer\":" bf_json_encode_string(segLyr)
																			"}"
																		)
																		trackItems
																	)
																else
																	trackItems = cons(
																		strcat(
																			"{\"kind\":\"line\""
																			",\"x1Db\":" bf_ir_json_num(float(car(p1)))
																			",\"y1Db\":" bf_ir_json_num(float(cadr(p1)))
																			",\"x2Db\":" bf_ir_json_num(float(car(p2)))
																			",\"y2Db\":" bf_ir_json_num(float(cadr(p2)))
																			",\"cxDb\":null,\"cyDb\":null,\"sweepDeg\":null"
																			",\"widthDb\":" bf_ir_json_num(if(bf_ir_finite_num_p(w) then float(w) else 0.0))
																			",\"net\":" bf_json_encode_string(netName)
																			",\"layer\":" bf_json_encode_string(segLyr)
																			"}"
																		)
																		trackItems
																	)
																)
																trackTotal = trackTotal + 1
															)
														else
															complete = nil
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
					when(wantNets && !cancelled
						netItems = cons(
							strcat(
								"{\"objectKey\":" bf_json_encode_string(strcat("net/" bf_ir_sanitize_key_seg(netName)))
								",\"name\":" bf_json_encode_string(netName)
								",\"pinCount\":" sprintf(nil "%d" pinCnt)
								",\"viaCount\":" sprintf(nil "%d" viaCnt)
								"}"
							)
							netItems
						)
					)
				)
			)
		)
	)
	when(cancelled
		return(bf_err("CANCELLED" "Board IR export cancelled during net/track traversal"))
	)
	netsJson = strcat("[" buildString(reverse(netItems) ",") "]")
	viasJson = strcat("[" buildString(reverse(viaItems) ",") "]")
	tracksJson = strcat("[" buildString(reverse(trackItems) ",") "]")

	; 3. Components & attached RefDes text
	compItems = nil
	when(wantComps
		supportedFields = cons("components" supportedFields)
		foreach(sym or(car(errset(dsn->symbols nil)) nil)
			unless(cancelled
				pollCounter = pollCounter + 1
				when(mod(pollCounter 32) == 0 && bf_should_cancel()
					cancelled = t
				)
				unless(cancelled
					ref = bf_ir_trim(or(car(errset(sym->refdes nil)) ""))
					when(ref != ""
						fp = or(car(errset(sym->name nil)) "")
						xy = car(errset(sym->xy nil))
						rot = car(errset(sym->rotation nil))
						mir = car(errset(sym->isMirrored nil)) != nil
						lyr = if(mir then "BOTTOM" else "TOP")
						locked = if(bf_sdk_fn_defined('axlDBIsFixed) then
							car(errset(axlDBIsFixed(sym) nil)) != nil
						else
							nil
						)
						txt = bf_ir_find_sym_refdes_text(sym nil)
						refTxtJson = bf_ir_serialize_refdes_text(ref txt)
						compItems = cons(
							strcat(
								"{\"objectKey\":" bf_json_encode_string(strcat("comp/" ref))
								",\"refdes\":" bf_json_encode_string(ref)
								",\"footprint\":" bf_json_encode_string(fp)
								",\"xDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(car(xy))) else "null")
								",\"yDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(cadr(xy))) else "null")
								",\"rotation\":" bf_ir_json_num(if(bf_ir_finite_num_p(rot) then float(rot) else 0.0))
								",\"mirrored\":" bf_ir_json_bool(mir)
								",\"layer\":" bf_json_encode_string(lyr)
								",\"locked\":" bf_ir_json_bool(locked)
								",\"refdesText\":" refTxtJson
								"}"
							)
							compItems
						)
					)
				)
			)
		)
	)
	when(cancelled
		return(bf_err("CANCELLED" "Board IR export cancelled during component traversal"))
	)
	compsJson = strcat("[" buildString(reverse(compItems) ",") "]")

	; 4. Diff pairs
	dpItems = nil
	when(wantDiffPairs
		supportedFields = cons("diffPairs" supportedFields)
		foreach(dp or(car(errset(dsn->diffpair nil)) nil)
			dpName = bf_ir_trim(or(car(errset(dp->name nil)) ""))
			when(dpName != ""
				members = car(errset(dp->groupMembers nil))
				n1 = if(listp(members) then car(members) else nil)
				n2 = if(listp(members) && length(members) >= 2 then cadr(members) else nil)
				n1Name = bf_ir_trim(or(when(n1 car(errset(n1->name nil))) ""))
				n2Name = bf_ir_trim(or(when(n2 car(errset(n2->name nil))) ""))
				dpItems = cons(
					strcat(
						"{\"objectKey\":" bf_json_encode_string(strcat("diffpair/" bf_ir_sanitize_key_seg(dpName)))
						",\"name\":" bf_json_encode_string(dpName)
						",\"posNet\":" bf_json_encode_string(n1Name)
						",\"negNet\":" bf_json_encode_string(n2Name)
						"}"
					)
					dpItems
				)
			)
		)
	)
	diffPairsJson = strcat("[" buildString(reverse(dpItems) ",") "]")

	; 5. Selection
	if(wantSel then
		supportedFields = cons("selection" supportedFields)
		selJson = bf_ir_serialize_selection_items(
			if(bf_sdk_fn_defined('axlGetSelSet) then car(errset(axlGetSelSet() nil)) else nil)
		)
	else
		selJson = "[]"
	)

	irJson = strcat(
		"{\"irVersion\":" sprintf(nil "%d" boomflow_ir_version)
		",\"sessionId\":" bf_json_encode_string(sessionId)
		",\"designIdentity\":" bf_json_encode_string(designId)
		",\"documentEpoch\":" sprintf(nil "%d" docEpoch)
		",\"designRevision\":" sprintf(nil "%d" designRev)
		",\"revisionSource\":\"observed\""
		",\"units\":" bf_json_encode_string(normUnit)
		",\"accuracy\":" sprintf(nil "%d" acc)
		",\"designMeta\":" bf_ir_design_meta_json(dsn normUnit acc)
		",\"stackup\":" stackupJson
		",\"nets\":" netsJson
		",\"components\":" compsJson
		",\"vias\":" viasJson
		",\"tracks\":" tracksJson
		",\"diffPairs\":" diffPairsJson
		",\"selection\":" selJson
		",\"supportedFields\":" bf_ir_json_str_array(reverse(supportedFields))
		",\"complete\":" bf_ir_json_bool(complete)
		"}"
	)
	return(bf_sdk_maybe_spill_response(reqId irJson nil dropboxDir))
)
)

; =============================================================================
; 2. Pre-Transaction Snapshot & Frozen MutationOps Applier
; =============================================================================

procedure( bf_allegro_create_snapshot(backupPath operationId)
prog((res parsed okVal)
	bf_sdk_ensure_state()
	when(boomflow_global->PluginInTransaction
		return(bf_err("SNAPSHOT_IN_TRANSACTION" "Pre-transaction backup cannot execute inside an active DB transaction"))
	)
	res = bf_snapshot_backup(backupPath operationId)
	; Re-validate that bf_snapshot_backup succeeded cleanly
	parsed = bf_json_parse_result(res)
	okVal = if(parsed->ok && tablep(parsed->value) then bf_json_obj_get(parsed->value "ok" nil) else nil)
	if(okVal then
		return(res)
	else
		return(res)
	)
)
)

procedure( bf_ir_build_mutation_envelope(isOk code statusStr planId opId backupPath designRev errCode errMsg receiptsList)
let((recJson dataJson errJson)
	recJson = strcat("[" buildString(reverse(receiptsList) ",") "]")
	dataJson = strcat(
		"{\"status\":" bf_json_encode_string(statusStr)
		",\"planId\":" bf_json_encode_string(or(planId ""))
		",\"operationId\":" bf_json_encode_string(or(opId ""))
		",\"backupPath\":" bf_ir_json_nullable_str(backupPath)
		",\"designRevision\":" sprintf(nil "%d" designRev)
		",\"receipts\":" recJson
		"}"
	)
	if(isOk then
		strcat("{\"ok\":true,\"code\":\"OK\",\"data\":" dataJson ",\"error\":null}")
	else
		errJson = strcat(
			"{\"code\":" bf_json_encode_string(or(errCode code "ERROR"))
			",\"message\":" bf_json_encode_string(or(errMsg ""))
			"}"
		)
		strcat("{\"ok\":false,\"code\":" bf_json_encode_string(or(code "ERROR")) ",\"data\":" dataJson ",\"error\":" errJson "}")
	)
)
)

procedure( bf_ir_parse_comp_refdes_key(objectKey)
prog((parts len)
	unless(stringp(objectKey) && objectKey != ""
		return(nil)
	)
	parts = parseString(objectKey "/")
	len = length(parts)
	when(len >= 2 && car(parts) == "comp"
		return(cadr(parts))
	)
	return(nil)
)
)

procedure( bf_ir_find_symbol_unique(dsn refdes)
let((matches sym r)
	matches = nil
	foreach(sym or(car(errset(dsn->symbols nil)) nil)
		r = bf_ir_trim(or(car(errset(sym->refdes nil)) ""))
		when(equal(r refdes)
			matches = cons(sym matches)
		)
	)
	cond(
		(matches == nil list('missing nil))
		(length(matches) > 1 list('ambiguous nil))
		(t list('ok car(matches)))
	)
)
)

procedure( bf_ir_find_net_by_name(dsn netName)
prog((n nm)
	unless(dsn && stringp(netName) && netName != ""
		return(nil)
	)
	foreach(n or(car(errset(dsn->nets nil)) nil)
		nm = bf_ir_trim(or(car(errset(n->name nil)) ""))
		when(equal(nm netName)
			return(n)
		)
	)
	return(nil)
)
)

procedure( bf_ir_op_param(opObj key @optional defaultVal)
let((setObj paramsObj)
	setObj = if(tablep(opObj) then bf_json_obj_get(opObj "set" nil) else nil)
	paramsObj = if(tablep(opObj) then bf_json_obj_get(opObj "params" nil) else nil)
	cond(
		(tablep(opObj) && bf_json_obj_has(opObj key) bf_json_obj_get(opObj key defaultVal))
		(tablep(setObj) && bf_json_obj_has(setObj key) bf_json_obj_get(setObj key defaultVal))
		(tablep(paramsObj) && bf_json_obj_has(paramsObj key) bf_json_obj_get(paramsObj key defaultVal))
		(t defaultVal)
	)
)
)

procedure( bf_ir_apply_move_refdes(dsn opObj opIdx tolDb)
prog((objKey refdes symRes sym expectObj setObj expLayer txt xy curX curY curRot isLocked
      expX expY expLocked targetX targetY targetRot dx dy dAng txRet afterXy afterX afterY afterRot
      recJson)
	objKey = bf_json_obj_get(opObj "objectKey" "")
	refdes = bf_ir_parse_comp_refdes_key(objKey)
	unless(stringp(refdes) && refdes != ""
		refdes = bf_ir_op_param(opObj "refdes" "")
	)
	unless(stringp(refdes) && refdes != ""
		return(list(nil "INVALID_OBJECT_KEY" "moveRefdes.v1 requires comp/<refdes>/refdes objectKey"))
	)
	symRes = bf_ir_find_symbol_unique(dsn refdes)
	when(car(symRes) == 'missing
		return(list(nil "TARGET_NOT_FOUND" sprintf(nil "Component %s not found" refdes)))
	)
	when(car(symRes) == 'ambiguous
		return(list(nil "TARGET_AMBIGUOUS" sprintf(nil "Multiple symbols match refdes %s" refdes)))
	)
	sym = cadr(symRes)
	expectObj = bf_json_obj_get(opObj "expect" nil)
	setObj = bf_json_obj_get(opObj "set" nil)
	unless(tablep(setObj)
		setObj = opObj
	)
	expLayer = if(tablep(expectObj) && bf_json_obj_has(expectObj "layer") then
		bf_json_obj_get(expectObj "layer" nil)
	else
		nil
	)
	txt = bf_ir_find_sym_refdes_text(sym expLayer)
	unless(txt
		return(list(nil "TARGET_NOT_FOUND" sprintf(nil "RefDes text not found for %s" refdes)))
	)
	xy = car(errset(txt->xy nil))
	unless(bf_ir_point_p(xy)
		return(list(nil "TARGET_INVALID_GEOMETRY" sprintf(nil "RefDes text for %s has invalid xy" refdes)))
	)
	curX = float(car(xy))
	curY = float(cadr(xy))
	curRot = float(or(car(errset(txt->rotation nil)) 0.0))
	isLocked = if(bf_sdk_fn_defined('axlDBIsFixed) then
		car(errset(axlDBIsFixed(txt) nil)) != nil
	else
		nil
	)
	; Verify expect preconditions
	when(tablep(expectObj)
		when(bf_json_obj_has(expectObj "xDb")
			expX = bf_json_obj_get(expectObj "xDb")
			unless(bf_ir_finite_num_p(expX) && abs(curX - float(expX)) <= tolDb
				return(list(nil "TARGET_CONFLICT" sprintf(nil "RefDes %s xDb mismatch (expected %L actual %.4f)" refdes expX curX)))
			)
		)
		when(bf_json_obj_has(expectObj "yDb")
			expY = bf_json_obj_get(expectObj "yDb")
			unless(bf_ir_finite_num_p(expY) && abs(curY - float(expY)) <= tolDb
				return(list(nil "TARGET_CONFLICT" sprintf(nil "RefDes %s yDb mismatch (expected %L actual %.4f)" refdes expY curY)))
			)
		)
		when(bf_json_obj_has(expectObj "locked")
			expLocked = if(bf_json_obj_get(expectObj "locked") then t else nil)
			unless(equal(isLocked expLocked)
				return(list(nil "TARGET_CONFLICT" sprintf(nil "RefDes %s locked state mismatch" refdes)))
			)
		)
	)
	when(isLocked
		return(list(nil "OBJECT_LOCKED" sprintf(nil "RefDes text for %s is fixed/locked" refdes)))
	)
	targetX = bf_json_obj_get(setObj "xDb" nil)
	targetY = bf_json_obj_get(setObj "yDb" nil)
	unless(bf_ir_finite_num_p(targetX) && bf_ir_finite_num_p(targetY)
		return(list(nil "INVALID_COORDINATES" "moveRefdes.v1 requires finite numeric set.xDb and set.yDb"))
	)
	targetRot = if(bf_json_obj_has(setObj "rotation") then bf_json_obj_get(setObj "rotation" nil) else nil)
	when(targetRot != nil && !bf_ir_finite_num_p(targetRot)
		return(list(nil "INVALID_ROTATION" "moveRefdes.v1 rotation must be a finite number"))
	)
	unless(bf_sdk_fn_defined('axlTransformObject)
		return(list(nil "CAPABILITY_UNSUPPORTED" "axlTransformObject is not available"))
	)
	dx = float(targetX) - curX
	dy = float(targetY) - curY
	dAng = if(targetRot != nil then float(targetRot) - curRot else nil)
	if(dAng != nil && abs(dAng) > 1e-6 then
		txRet = errset(axlTransformObject(txt ?move list(dx dy) ?angle dAng ?origin list(curX curY)) t)
	else
		txRet = errset(axlTransformObject(txt ?move list(dx dy)) t)
	)
	unless(txRet && car(txRet)
		return(list(nil "TRANSFORM_FAILED" sprintf(nil "axlTransformObject failed for %s" refdes)))
	)
	afterXy = car(errset(txt->xy nil))
	when(bf_ir_point_p(afterXy)
		when(abs(float(car(afterXy)) - float(targetX)) > tolDb || abs(float(cadr(afterXy)) - float(targetY)) > tolDb
			return(list(nil "READBACK_MISMATCH" sprintf(nil "RefDes %s read-back position mismatch after move" refdes)))
		)
	)
	unless(bf_ir_point_p(afterXy)
		afterXy = list(float(targetX) float(targetY))
	)
	afterX = float(car(afterXy))
	afterY = float(cadr(afterXy))
	afterRot = float(or(car(errset(txt->rotation nil)) or(targetRot curRot)))
	recJson = strcat(
		"{\"index\":" sprintf(nil "%d" opIdx)
		",\"op\":\"moveRefdes.v1\""
		",\"objectKey\":" bf_json_encode_string(strcat("comp/" refdes "/refdes"))
		",\"status\":\"APPLIED\""
		",\"before\":{\"xDb\":" bf_ir_json_num(curX) ",\"yDb\":" bf_ir_json_num(curY) ",\"rotation\":" bf_ir_json_num(curRot) "}"
		",\"after\":{\"xDb\":" bf_ir_json_num(afterX) ",\"yDb\":" bf_ir_json_num(afterY) ",\"rotation\":" bf_ir_json_num(afterRot) "}"
		"}"
	)
	return(list(t "OK" recJson))
)
)

procedure( bf_ir_padstack_exists_p(padName)
prog((loaded)
	unless(stringp(padName) && padName != ""
		return(nil)
	)
	when(bf_sdk_fn_defined('axlLoadPadstack)
		loaded = car(errset(axlLoadPadstack(padName) nil))
		when(loaded
			return(t)
		)
	)
	when(bf_sdk_fn_defined('axlDBGetPadstack)
		loaded = car(errset(axlDBGetPadstack(padName) nil))
		when(loaded
			return(t)
		)
	)
	return(nil)
)
)

procedure( bf_ir_apply_create_via(dsn opObj opIdx)
prog((netName padName xDb yDb netObj viaRes viaDbid se sLyr eLyr recJson)
	netName = bf_ir_trim(or(bf_ir_op_param(opObj "net" "") ""))
	padName = bf_ir_trim(or(bf_ir_op_param(opObj "padstack" "") ""))
	xDb = bf_ir_op_param(opObj "xDb" nil)
	yDb = bf_ir_op_param(opObj "yDb" nil)
	unless(padName != ""
		return(list(nil "INVALID_PADSTACK" "createVia.v1 requires padstack name"))
	)
	unless(bf_ir_finite_num_p(xDb) && bf_ir_finite_num_p(yDb)
		return(list(nil "INVALID_COORDINATES" "createVia.v1 requires finite numeric xDb and yDb"))
	)
	unless(netName != ""
		return(list(nil "INVALID_NET" "createVia.v1 requires target net name"))
	)
	netObj = bf_ir_find_net_by_name(dsn netName)
	unless(netObj
		return(list(nil "NET_NOT_FOUND" sprintf(nil "Net %s does not exist" netName)))
	)
	unless(bf_ir_padstack_exists_p(padName)
		return(list(nil "PADSTACK_NOT_FOUND" sprintf(nil "Padstack %s is not available" padName)))
	)
	unless(bf_sdk_fn_defined('axlDBCreateVia)
		return(list(nil "CAPABILITY_UNSUPPORTED" "axlDBCreateVia is not available"))
	)
	viaRes = errset(axlDBCreateVia(padName list(float(xDb) float(yDb)) netName) t)
	viaDbid = if(viaRes then bf_ir_unwrap_dbid(car(viaRes)) else nil)
	unless(viaDbid
		return(list(nil "CREATE_VIA_FAILED" sprintf(nil "axlDBCreateVia failed for padstack %s on net %s" padName netName)))
	)
	se = car(errset(viaDbid->startEnd nil))
	sLyr = if(listp(se) && stringp(car(se)) then bf_ir_strip_etch_prefix(car(se)) else "")
	eLyr = if(listp(se) && length(se) >= 2 && stringp(cadr(se)) then bf_ir_strip_etch_prefix(cadr(se)) else "")
	recJson = strcat(
		"{\"index\":" sprintf(nil "%d" opIdx)
		",\"op\":\"createVia.v1\""
		",\"status\":\"APPLIED\""
		",\"created\":{\"kind\":\"via\",\"net\":" bf_json_encode_string(netName)
		",\"padstack\":" bf_json_encode_string(padName)
		",\"xDb\":" bf_ir_json_num(float(xDb))
		",\"yDb\":" bf_ir_json_num(float(yDb))
		",\"startLayer\":" bf_json_encode_string(sLyr)
		",\"endLayer\":" bf_json_encode_string(eLyr)
		"}}"
	)
	return(list(t "OK" recJson))
)
)

procedure( bf_ir_extract_keepout_vertices(opObj)
prog((polyRaw boxRaw pts pt x y minX minY maxX maxY)
	polyRaw = or(bf_ir_op_param(opObj "polygon" nil) bf_ir_op_param(opObj "polygonDb" nil))
	when(listp(polyRaw) && length(polyRaw) >= 3
		pts = nil
		foreach(pt polyRaw
			cond(
				(bf_ir_point_p(pt)
					pts = cons(list(float(car(pt)) float(cadr(pt))) pts)
				)
				(tablep(pt)
					x = bf_json_obj_get(pt "xDb" bf_json_obj_get(pt "x" nil))
					y = bf_json_obj_get(pt "yDb" bf_json_obj_get(pt "y" nil))
					unless(bf_ir_finite_num_p(x) && bf_ir_finite_num_p(y)
						return(nil)
					)
					pts = cons(list(float(x) float(y)) pts)
				)
				(t
					return(nil)
				)
			)
		)
		return(reverse(pts))
	)
	boxRaw = bf_ir_op_param(opObj "box" nil)
	when(tablep(boxRaw)
		minX = bf_json_obj_get(boxRaw "minX" nil)
		minY = bf_json_obj_get(boxRaw "minY" nil)
		maxX = bf_json_obj_get(boxRaw "maxX" nil)
		maxY = bf_json_obj_get(boxRaw "maxY" nil)
		when(bf_ir_finite_num_p(minX) && bf_ir_finite_num_p(minY) && bf_ir_finite_num_p(maxX) && bf_ir_finite_num_p(maxY) &&
		     float(maxX) > float(minX) && float(maxY) > float(minY)
			return(list(
				list(float(minX) float(minY))
				list(float(maxX) float(minY))
				list(float(maxX) float(maxY))
				list(float(minX) float(maxY))
			))
		)
	)
	return(nil)
)
)

procedure( bf_ir_apply_add_keepout(opObj opIdx)
prog((rawLayer keepoutClass targetLayer pts myPath firstPt pt shpRes shpDbid allowVias allowRoutes recJson)
	rawLayer = bf_ir_trim(or(bf_ir_op_param(opObj "layer" "") bf_ir_op_param(opObj "subclass" "") ""))
	unless(rawLayer != ""
		return(list(nil "INVALID_LAYER" "addKeepout.v1 requires layer or subclass"))
	)
	if(nindex(rawLayer "/") then
		targetLayer = upperCase(rawLayer)
	else
		keepoutClass = upperCase(bf_ir_trim(or(
		bf_ir_op_param(opObj "keepoutClass" nil)
		bf_ir_op_param(opObj "keepoutType" "ROUTE KEEPOUT")
		"ROUTE KEEPOUT"
	)))
	keepoutClass = buildString(parseString(keepoutClass "_") " ")
		targetLayer = strcat(keepoutClass "/" upperCase(rawLayer))
	)
	when(bf_sdk_fn_defined('axlIsLayer)
		unless(car(errset(axlIsLayer(targetLayer) nil))
			return(list(nil "LAYER_NOT_FOUND" sprintf(nil "Target keepout layer %s does not exist" targetLayer)))
		)
	)
	pts = bf_ir_extract_keepout_vertices(opObj)
	unless(listp(pts) && length(pts) >= 3
		return(list(nil "INVALID_GEOMETRY" "addKeepout.v1 requires polygon (>=3 finite vertices) or valid box"))
	)
	unless(bf_sdk_fn_defined('axlDBCreateShape) && bf_sdk_fn_defined('axlPathStart) && bf_sdk_fn_defined('axlPathLine)
		return(list(nil "CAPABILITY_UNSUPPORTED" "axlDBCreateShape or axlPath* APIs are unavailable"))
	)
	firstPt = car(pts)
	myPath = car(errset(axlPathStart(list(firstPt)) nil))
	unless(myPath
		return(list(nil "CREATE_KEEPOUT_FAILED" "axlPathStart failed"))
	)
	foreach(pt cdr(pts)
		myPath = car(errset(axlPathLine(myPath 0.0 pt) nil))
		unless(myPath
			return(list(nil "CREATE_KEEPOUT_FAILED" "axlPathLine failed"))
		)
	)
	myPath = car(errset(axlPathLine(myPath 0.0 firstPt) nil))
	unless(myPath
		return(list(nil "CREATE_KEEPOUT_FAILED" "Failed to close keepout path"))
	)
	shpRes = errset(axlDBCreateShape(myPath t targetLayer) t)
	shpDbid = if(shpRes then bf_ir_unwrap_dbid(car(shpRes)) else nil)
	unless(shpDbid
		return(list(nil "CREATE_KEEPOUT_FAILED" sprintf(nil "axlDBCreateShape failed on %s" targetLayer)))
	)
	allowVias = bf_ir_op_param(opObj "allowVias" nil)
	allowRoutes = bf_ir_op_param(opObj "allowRoutes" nil)
	when(allowVias && bf_sdk_fn_defined('axlDBAddProp)
		errset(axlDBAddProp(shpDbid list("vias_allowed" t)) nil)
	)
	when(allowRoutes && bf_sdk_fn_defined('axlDBAddProp)
		errset(axlDBAddProp(shpDbid list("routes_allowed" t)) nil)
	)
	recJson = strcat(
		"{\"index\":" sprintf(nil "%d" opIdx)
		",\"op\":\"addKeepout.v1\""
		",\"status\":\"APPLIED\""
		",\"created\":{\"kind\":\"keepout\",\"layer\":" bf_json_encode_string(targetLayer)
		",\"vertexCount\":" sprintf(nil "%d" length(pts))
		"}}"
	)
	return(list(t "OK" recJson))
)
)

procedure( bf_ir_apply_create_diff_pair(dsn opObj opIdx)
prog((dpName posNet negNet posObj negObj dp existingName members m mName
      hasSetDp hasDesignCreate hasCnsCreate createRet freshDsn verified recJson)
	dpName = bf_ir_trim(or(bf_ir_op_param(opObj "name" "") ""))
	posNet = bf_ir_trim(or(bf_ir_op_param(opObj "posNet" "") ""))
	negNet = bf_ir_trim(or(bf_ir_op_param(opObj "negNet" "") ""))
	unless(dpName != "" && posNet != "" && negNet != ""
		return(list(nil "INVALID_DIFFPAIR" "createDiffPair.v1 requires name, posNet, and negNet"))
	)
	when(equal(posNet negNet)
		return(list(nil "INVALID_DIFFPAIR" "posNet and negNet must be distinct nets"))
	)
	posObj = bf_ir_find_net_by_name(dsn posNet)
	unless(posObj
		return(list(nil "NET_NOT_FOUND" sprintf(nil "Positive net %s not found" posNet)))
	)
	negObj = bf_ir_find_net_by_name(dsn negNet)
	unless(negObj
		return(list(nil "NET_NOT_FOUND" sprintf(nil "Negative net %s not found" negNet)))
	)
	; Check existing diff pair name or membership conflict
	foreach(dp or(car(errset(dsn->diffpair nil)) nil)
		existingName = bf_ir_trim(or(car(errset(dp->name nil)) ""))
		when(equal(upperCase(existingName) upperCase(dpName))
			return(list(nil "DIFFPAIR_CONFLICT" sprintf(nil "Diff pair %s already exists" dpName)))
		)
		members = car(errset(dp->groupMembers nil))
		foreach(m or(members nil)
			mName = bf_ir_trim(or(car(errset(m->name nil)) ""))
			when(equal(mName posNet) || equal(mName negNet)
				return(list(nil "DIFFPAIR_CONFLICT" sprintf(nil "Net %s already belongs to diff pair %s" mName existingName)))
			)
		)
	)
	; Capability check BEFORE any write (never create half-pair!)
	hasSetDp = bf_sdk_fn_defined('axlCNSSetDiffPair)
	hasDesignCreate = bf_sdk_fn_defined('axlCNSDesignCreateDiffPair)
	hasCnsCreate = bf_sdk_fn_defined('axlCnsDiffPairCreate)
	unless(hasSetDp || hasDesignCreate || hasCnsCreate
		return(list(nil "CAPABILITY_UNSUPPORTED" "Constraint Manager diff-pair creation API is unavailable in this Allegro version/license"))
	)
	createRet = nil
	cond(
		(hasDesignCreate
			createRet = errset(axlCNSDesignCreateDiffPair(dpName posNet negNet) t)
		)
		(hasSetDp
			createRet = errset(axlCNSSetDiffPair(dpName posNet negNet) t)
		)
		(hasCnsCreate
			createRet = errset(axlCnsDiffPairCreate(dpName posNet negNet) t)
		)
	)
	unless(createRet && car(createRet)
		return(list(nil "CREATE_DIFFPAIR_FAILED" sprintf(nil "Failed to create diff pair %s (%s / %s)" dpName posNet negNet)))
	)
	; Post-condition verify both members exist (no half-pair!)
	verified = nil
	freshDsn = if(bf_sdk_fn_defined('axlDBGetDesign) then car(errset(axlDBGetDesign() nil)) else dsn)
	foreach(dp or(car(errset(freshDsn->diffpair nil)) nil)
		when(equal(bf_ir_trim(or(car(errset(dp->name nil)) "")) dpName)
			let((memNames m1)
				memNames = nil
				foreach(m1 or(car(errset(dp->groupMembers nil)) nil)
					memNames = cons(bf_ir_trim(or(car(errset(m1->name nil)) "")) memNames)
				)
				when(member(posNet memNames) && member(negNet memNames)
					verified = t
				)
			)
		)
	)
	unless(verified
		return(list(nil "DIFFPAIR_POSTCONDITION_FAILED" sprintf(nil "Diff pair %s could not be verified with both %s and %s" dpName posNet negNet)))
	)
	recJson = strcat(
		"{\"index\":" sprintf(nil "%d" opIdx)
		",\"op\":\"createDiffPair.v1\""
		",\"objectKey\":" bf_json_encode_string(strcat("diffpair/" dpName))
		",\"status\":\"APPLIED\""
		",\"name\":" bf_json_encode_string(dpName)
		",\"posNet\":" bf_json_encode_string(posNet)
		",\"negNet\":" bf_json_encode_string(negNet)
		"}"
	)
	return(list(t "OK" recJson))
)
)

procedure( bf_ir_resolve_highlight_targets(dsn itemList)
let((dbids item keyStr parts kind targetName symRes txt netObj dp)
	dbids = nil
	foreach(item or(itemList nil)
		keyStr = cond(
			(stringp(item) item)
			(tablep(item) bf_json_obj_get(item "objectKey" ""))
			(t "")
		)
		when(stringp(keyStr) && keyStr != ""
			parts = parseString(keyStr "/")
			kind = if(parts then car(parts) else "")
			targetName = if(length(parts) >= 2 then cadr(parts) else "")
			cond(
				(kind == "comp" && length(parts) >= 3 && caddr(parts) == "refdes"
					symRes = bf_ir_find_symbol_unique(dsn targetName)
					when(car(symRes) == 'ok
						txt = bf_ir_find_sym_refdes_text(cadr(symRes) nil)
						when(txt dbids = cons(txt dbids))
					)
				)
				(kind == "comp" && targetName != ""
					symRes = bf_ir_find_symbol_unique(dsn targetName)
					when(car(symRes) == 'ok
						dbids = cons(cadr(symRes) dbids)
					)
				)
				(kind == "net" && targetName != ""
					netObj = bf_ir_find_net_by_name(dsn targetName)
					when(netObj dbids = cons(netObj dbids))
				)
				(kind == "diffpair" && targetName != ""
					foreach(dp or(car(errset(dsn->diffpair nil)) nil)
						when(equal(bf_ir_trim(or(car(errset(dp->name nil)) "")) targetName)
							foreach(m or(car(errset(dp->groupMembers nil)) nil)
								when(m dbids = cons(m dbids))
							)
						)
					)
				)
				(kind == "via" && targetName != "" && length(parts) >= 3
					let((targetViaIdx curViaIdx br ch netObj2)
						targetViaIdx = atoi(caddr(parts))
						netObj2 = bf_ir_find_net_by_name(dsn targetName)
						when(netObj2 && fixp(targetViaIdx) && targetViaIdx >= 0
							curViaIdx = 0
							foreach(br or(car(errset(netObj2->branches nil)) nil)
								foreach(ch or(car(errset(br->children nil)) nil)
									when(car(errset(ch->objType nil)) == "via"
										when(curViaIdx == targetViaIdx
											dbids = cons(ch dbids)
										)
										curViaIdx = curViaIdx + 1
									)
								)
							)
						)
					)
				)
			)
		)
	)
	reverse(dbids)
)
)

procedure( bf_ir_apply_highlight_items(dsn opObj opIdx)
prog((clearPrev items rawSingle dbids recJson)
	bf_sdk_ensure_state()
	clearPrev = if(tablep(opObj) && bf_json_obj_has(opObj "clearPrevious") then
		bf_json_obj_get(opObj "clearPrevious" nil)
	else
		t
	)
	when(clearPrev && boomflow_global->PluginTempHighlights && bf_sdk_fn_defined('axlDehighlightObject)
		errset(axlDehighlightObject(boomflow_global->PluginTempHighlights) nil)
		boomflow_global->PluginTempHighlights = nil
	)
	items = bf_ir_op_param(opObj "items" nil)
	unless(items && listp(items)
		items = bf_ir_op_param(opObj "objectKeys" nil)
	)
	unless(items && listp(items)
		rawSingle = bf_ir_op_param(opObj "objectKey" nil)
		when(stringp(rawSingle) && rawSingle != ""
			items = list(rawSingle)
		)
	)
	dbids = bf_ir_resolve_highlight_targets(dsn items)
	when(dbids && bf_sdk_fn_defined('axlHighlightObject)
		errset(axlHighlightObject(dbids t) nil)
		boomflow_global->PluginTempHighlights = append(or(boomflow_global->PluginTempHighlights nil) dbids)
	)
	recJson = strcat(
		"{\"index\":" sprintf(nil "%d" opIdx)
		",\"op\":\"highlightItems.v1\""
		",\"status\":\"APPLIED\""
		",\"highlightedCount\":" sprintf(nil "%d" length(dbids))
		"}"
	)
	return(list(t "OK" recJson))
)
)

procedure( bf_host_apply_mutations_v1(reqTable)
prog((args planId opId backupMode backupPath ops tolDb du acc
      mutatingOps viewOps idx opObj opType
      snapRes snapParsed snapOk snapErrCode snapErrMsg appliedBackupPath
      mark dsn receipts failed failedCode failedMsg opRes commitRet
      entryIdx entryOp rolledReceipts item)
	bf_sdk_ensure_state()
	args = bf_ir_req_args(reqTable)
	planId = bf_ir_req_field(reqTable args "planId" "")
	opId = bf_ir_req_field(reqTable args "operationId" "")
	backupMode = bf_ir_req_field(reqTable args "backupMode" "none")
	backupPath = bf_ir_req_field(reqTable args "backupPath" "")
	ops = bf_ir_req_field(reqTable args "operations" nil)

	unless(stringp(backupMode)
		backupMode = "none"
	)
	unless(member(backupMode '("none" "on_first_write"))
		return(bf_ir_build_mutation_envelope(nil "INVALID_BACKUP_MODE" "ERROR" planId opId nil bf_ir_design_revision()
			"INVALID_BACKUP_MODE" "backupMode must be on_first_write or none" nil))
	)
	unless(bf_sdk_fn_defined('axlDBGetDesign) && car(errset(axlDBGetDesign() nil))
		return(bf_ir_build_mutation_envelope(nil "NO_ACTIVE_DESIGN" "ERROR" planId opId nil bf_ir_design_revision()
			"NO_ACTIVE_DESIGN" "No active Allegro design is open" nil))
	)

	; Pre-validate all operations BEFORE any backup or DB writes
	mutatingOps = nil
	viewOps = nil
	idx = 0
	foreach(opObj or(ops nil)
		unless(tablep(opObj)
			return(bf_ir_build_mutation_envelope(nil "INVALID_OPERATION" "ERROR" planId opId nil bf_ir_design_revision()
				"INVALID_OPERATION" sprintf(nil "Operation at index %d must be a JSON object" idx) nil))
		)
		opType = bf_json_obj_get(opObj "op" "")
		cond(
			(member(opType '("moveRefdes.v1" "createVia.v1" "addKeepout.v1" "createDiffPair.v1"))
				mutatingOps = cons(list(idx opObj opType) mutatingOps)
			)
			(opType == "highlightItems.v1"
				viewOps = cons(list(idx opObj opType) viewOps)
			)
			(t
				return(bf_ir_build_mutation_envelope(nil "UNSUPPORTED_OPERATION" "ERROR" planId opId nil bf_ir_design_revision()
					"UNSUPPORTED_OPERATION" sprintf(nil "Unsupported mutation op: %L" opType) nil))
			)
		)
		idx = idx + 1
	)
	mutatingOps = reverse(mutatingOps)
	viewOps = reverse(viewOps)

	du = bf_get_design_units()
	acc = cadr(du)
	tolDb = bf_ir_req_field(reqTable args "toleranceDb" nil)
	unless(bf_ir_finite_num_p(tolDb) && float(tolDb) >= 0.0
		tolDb = max(0.01 (float(expt(10 (-acc))) * 2.0))
	)
	tolDb = float(tolDb)

	; Step A: Pre-transaction backup strictly OUTSIDE any DB transaction
	appliedBackupPath = nil
	when(mutatingOps && backupMode == "on_first_write"
		unless(stringp(backupPath) && backupPath != ""
			return(bf_ir_build_mutation_envelope(nil "BACKUP_FAILED" "ERROR" planId opId nil bf_ir_design_revision()
				"INVALID_BACKUP_PATH" "backupPath is required when backupMode is on_first_write" nil))
		)
		snapRes = car(errset(bf_allegro_create_snapshot(backupPath opId) t))
		snapParsed = if(stringp(snapRes) then bf_json_parse_result(snapRes) else nil)
		snapOk = if(snapParsed && snapParsed->ok && tablep(snapParsed->value) then bf_json_obj_get(snapParsed->value "ok" nil) else nil)
		unless(snapOk
			snapErrCode = if(snapParsed && snapParsed->ok && tablep(snapParsed->value) then bf_json_obj_get(snapParsed->value "code" "BACKUP_FAILED") else "BACKUP_FAILED")
			snapErrMsg = if(stringp(snapRes) then
				sprintf(nil "Pre-transaction backup failed (raw=%s)" substring(snapRes 1 min(strlen(snapRes) 240)))
			else
				sprintf(nil "Pre-transaction backup raised error: %L" errset.errset)
			)
			when(snapParsed && snapParsed->ok && tablep(snapParsed->value) && tablep(bf_json_obj_get(snapParsed->value "error" nil))
				snapErrMsg = bf_json_obj_get(bf_json_obj_get(snapParsed->value "error" nil) "message" snapErrMsg)
			)
			return(bf_ir_build_mutation_envelope(nil "BACKUP_FAILED" "ERROR" planId opId nil bf_ir_design_revision()
				snapErrCode snapErrMsg nil))
		)
		appliedBackupPath = bf_sdk_norm_path(backupPath)
	)

	; Step B: Atomic DB transaction for mutating ops (re-resolving all targets fresh!)
	receipts = nil
	when(mutatingOps
		unless(bf_sdk_fn_defined('axlDBTransactionStart) &&
		       bf_sdk_fn_defined('axlDBTransactionCommit) &&
		       bf_sdk_fn_defined('axlDBTransactionRollback)
			return(bf_ir_build_mutation_envelope(nil "TX_UNAVAILABLE" "ERROR" planId opId appliedBackupPath bf_ir_design_revision()
				"TX_UNAVAILABLE" "Allegro DB transaction APIs are not available" nil))
		)
		when(boomflow_global->PluginInTransaction
			return(bf_ir_build_mutation_envelope(nil "TX_REENTRANT_CONFLICT" "ERROR" planId opId appliedBackupPath bf_ir_design_revision()
				"TX_REENTRANT_CONFLICT" "Another DB transaction is already active" nil))
		)
		; Always fetch fresh design dbid AFTER snapshot backup
		dsn = car(errset(axlDBGetDesign() nil))
		unless(dsn
			return(bf_ir_build_mutation_envelope(nil "NO_ACTIVE_DESIGN" "ERROR" planId opId appliedBackupPath bf_ir_design_revision()
				"NO_ACTIVE_DESIGN" "Active Allegro design lost after snapshot" nil))
		)
		boomflow_global->PluginInTransaction = t
		mark = car(errset(axlDBTransactionStart() t))
		unless(mark
			boomflow_global->PluginInTransaction = nil
			return(bf_ir_build_mutation_envelope(nil "TX_START_FAILED" "ERROR" planId opId appliedBackupPath bf_ir_design_revision()
				"TX_START_FAILED" "axlDBTransactionStart failed" nil))
		)
		when(bf_sdk_fn_defined('axlDBTransactionMark)
			errset(axlDBTransactionMark(mark) nil)
		)

		failed = nil
		failedCode = nil
		failedMsg = nil
		rolledReceipts = nil

		foreach(item mutatingOps
			entryIdx = car(item)
			opObj = cadr(item)
			entryOp = caddr(item)
			if(failed then
				rolledReceipts = cons(
					strcat(
						"{\"index\":" sprintf(nil "%d" entryIdx)
						",\"op\":" bf_json_encode_string(entryOp)
						",\"status\":\"SKIPPED\"}"
					)
					rolledReceipts
				)
			else
				if(bf_should_cancel() then
					failed = t
					failedCode = "CANCELLED"
					failedMsg = "Mutation batch cancelled by host"
					rolledReceipts = cons(
						strcat(
							"{\"index\":" sprintf(nil "%d" entryIdx)
							",\"op\":" bf_json_encode_string(entryOp)
							",\"status\":\"CANCELLED\""
							",\"errorCode\":\"CANCELLED\""
							",\"message\":\"Mutation batch cancelled by host\"}"
						)
						rolledReceipts
					)
				else
					opRes = cond(
						(entryOp == "moveRefdes.v1" bf_ir_apply_move_refdes(dsn opObj entryIdx tolDb))
						(entryOp == "createVia.v1" bf_ir_apply_create_via(dsn opObj entryIdx))
						(entryOp == "addKeepout.v1" bf_ir_apply_add_keepout(opObj entryIdx))
						(entryOp == "createDiffPair.v1" bf_ir_apply_create_diff_pair(dsn opObj entryIdx))
						(t list(nil "UNSUPPORTED_OPERATION" sprintf(nil "Unsupported op %s" entryOp)))
					)
					if(car(opRes) then
						receipts = cons(caddr(opRes) receipts)
						rolledReceipts = cons(
							strcat(
								"{\"index\":" sprintf(nil "%d" entryIdx)
								",\"op\":" bf_json_encode_string(entryOp)
								",\"status\":\"ROLLED_BACK\"}"
							)
							rolledReceipts
						)
					else
						failed = t
						failedCode = cadr(opRes)
						failedMsg = caddr(opRes)
						rolledReceipts = cons(
							strcat(
								"{\"index\":" sprintf(nil "%d" entryIdx)
								",\"op\":" bf_json_encode_string(entryOp)
								",\"status\":\"FAILED\""
								",\"errorCode\":" bf_json_encode_string(or(failedCode "OP_FAILED"))
								",\"message\":" bf_json_encode_string(or(failedMsg "Operation failed"))
								"}"
							)
							rolledReceipts
						)
					)
				)
			)
		)

		if(failed then
			errset(axlDBTransactionRollback(mark) nil)
			boomflow_global->PluginInTransaction = nil
			return(bf_ir_build_mutation_envelope(nil "ROLLED_BACK" "ROLLED_BACK" planId opId appliedBackupPath bf_ir_design_revision()
				failedCode failedMsg rolledReceipts))
		else
			commitRet = errset(axlDBTransactionCommit(mark) t)
			boomflow_global->PluginInTransaction = nil
			unless(commitRet && car(commitRet)
				errset(axlDBTransactionRollback(mark) nil)
				return(bf_ir_build_mutation_envelope(nil "ROLLED_BACK" "ROLLED_BACK" planId opId appliedBackupPath bf_ir_design_revision()
					"TX_COMMIT_FAILED" "axlDBTransactionCommit failed; transaction rolled back" rolledReceipts))
			)
			bf_ir_bump_revision()
			when(bf_sdk_fn_defined('axlFlushDisplay)
				errset(axlFlushDisplay() nil)
			)
		)
	)

	; Step C: Non-mutating view effects (highlightItems.v1) strictly OUTSIDE DB transaction
	when(viewOps
		dsn = car(errset(axlDBGetDesign() nil))
		foreach(item viewOps
			entryIdx = car(item)
			opObj = cadr(item)
			opRes = bf_ir_apply_highlight_items(dsn opObj entryIdx)
			receipts = cons(caddr(opRes) receipts)
		)
	)

	return(bf_ir_build_mutation_envelope(t "OK" "COMMITTED" planId opId appliedBackupPath bf_ir_design_revision()
		nil nil receipts))
)
)

; =============================================================================
; 3. Async Canvas Picking: bf_host_pick_start_v1 / bf_host_pick_cancel_v1
; =============================================================================

procedure( bf_ir_emit_pick_event(lease statusStr payloadJson)
let((eventJson)
	when(lease
		eventJson = strcat(
			"{\"event\":\"plugin.pick.result\""
			",\"pickId\":" bf_json_encode_string(or(lease->pickId ""))
			",\"sessionId\":" bf_json_encode_string(or(lease->sessionId ""))
			",\"documentEpoch\":" sprintf(nil "%d" or(lease->documentEpoch 1))
			",\"pluginId\":" bf_json_encode_string(or(lease->pluginId ""))
			",\"mode\":" bf_json_encode_string(or(lease->mode ""))
			",\"status\":" bf_json_encode_string(statusStr)
			",\"payload\":" or(payloadJson "null")
			"}"
		)
		if(bf_sdk_fn_defined('boomflow_bridge_emit_event) then
			boomflow_bridge_emit_event("plugin.pick.result" eventJson)
		else
			nil
		)
	)
)
)

procedure( bf_ir_cleanup_pick_lease(lease)
	bf_sdk_ensure_state()
	when(lease
		when(lease->timerId && bf_sdk_fn_defined('axlUIWTimerRemove)
			errset(axlUIWTimerRemove(lease->timerId) nil)
			lease->timerId = nil
		)
		when(lease->tempHighlights && bf_sdk_fn_defined('axlDehighlightObject)
			errset(axlDehighlightObject(lease->tempHighlights) nil)
			lease->tempHighlights = nil
		)
		when(lease->savedFindFilter && listp(lease->savedFindFilter) && length(lease->savedFindFilter) >= 2 && bf_sdk_fn_defined('axlSetFindFilter)
			errset(axlSetFindFilter(
				?enabled cons("noall" or(car(lease->savedFindFilter) '()))
				?onButtons cons("noall" or(cadr(lease->savedFindFilter) '()))
			) nil)
			lease->savedFindFilter = nil
		)
		when(lease->savedAppMode && bf_sdk_fn_defined('axlUIAppMode)
			errset(axlUIAppMode('set lease->savedAppMode) nil)
			lease->savedAppMode = nil
		)
		when(bf_sdk_fn_defined('axlClearSelSet)
			errset(axlClearSelSet() nil)
		)
	)
	when(boomflow_global->PluginOwnedEnterFun
		boomflow_global->PluginOwnedEnterFun = nil
	)
	t
)

procedure( bf_ir_cancel_active_pick(@optional reason)
prog((lease why)
	bf_sdk_ensure_state()
	lease = boomflow_global->ActivePickLease
	unless(lease
		errset(bf_cleanup_interactive_state() nil)
		return(nil)
	)
	why = if(stringp(reason) && reason != "" then reason else "CANCELLED")
	lease->cancelled = t
	when(lease->timerId && bf_sdk_fn_defined('axlUIWTimerRemove)
		errset(axlUIWTimerRemove(lease->timerId) nil)
		lease->timerId = nil
	)
	when(boomflow_global->PluginOwnedEnterFun && bf_sdk_fn_defined('axlCancelEnterFun)
		errset(axlCancelEnterFun() nil)
	)
	bf_ir_cleanup_pick_lease(lease)
	boomflow_global->ActivePickLease = nil
	unless(lease->resultEmitted
		lease->resultEmitted = t
		bf_ir_emit_pick_event(lease "cancelled" strcat("{\"reason\":" bf_json_encode_string(why) "}"))
	)
	return(t)
)
)

procedure( bf_ir_pick_timer_cb(@optional window timerId elapsedTime)
prog((lease mode prompt curEpoch pt sel obj payloadJson statusStr ref netName lyr xy)
	bf_sdk_ensure_state()
	lease = boomflow_global->ActivePickLease
	unless(lease
		return(nil)
	)
	lease->timerId = nil
	when(lease->cancelled
		bf_ir_cleanup_pick_lease(lease)
		boomflow_global->ActivePickLease = nil
		return(nil)
	)
	curEpoch = or(boomflow_global->DocumentEpoch 1)
	when(curEpoch != lease->documentEpoch
		bf_ir_cancel_active_pick("DESIGN_CHANGED")
		return(nil)
	)
	mode = lease->mode
	prompt = lease->prompt
	; Save Find Filter and AppMode for deterministic cleanup
	when(bf_sdk_fn_defined('axlGetFindFilter)
		lease->savedFindFilter = list(
			car(errset(axlGetFindFilter(nil) nil))
			car(errset(axlGetFindFilter(t) nil))
		)
	)
	when(bf_sdk_fn_defined('axlUIAppMode)
		let((am)
			am = car(errset(axlUIAppMode('mode) nil))
			when(stringp(am) && am != ""
				lease->savedAppMode = am
				errset(axlUIAppMode('none) nil)
			)
		)
	)
	boomflow_global->PluginOwnedEnterFun = t
	lease->started = t
	statusStr = "cancelled"
	payloadJson = "{\"reason\":\"USER_CANCELLED\"}"

	cond(
		(mode == "point"
			when(bf_sdk_fn_defined('axlEnterPoint)
				pt = car(errset(axlEnterPoint(?prompts list(prompt)) nil))
				when(!lease->cancelled && bf_ir_point_p(pt)
					statusStr = "picked"
					payloadJson = strcat(
						"{\"kind\":\"point\",\"xDb\":" bf_ir_json_num(float(car(pt)))
						",\"yDb\":" bf_ir_json_num(float(cadr(pt)))
						"}"
					)
				)
			)
		)
		(mode == "symbol"
			when(bf_sdk_fn_defined('axlSelect)
				errset(axlClearSelSet() nil)
				errset(axlSetFindFilter(?enabled '("noall" "symbols") ?onButtons '("noall" "symbols")) nil)
				errset(axlSelect(?prompt prompt) nil)
				sel = if(bf_sdk_fn_defined('axlGetSelSet) then car(errset(axlGetSelSet() nil)) else nil)
				when(!lease->cancelled && listp(sel) && car(sel)
					obj = car(sel)
					ref = bf_ir_trim(or(car(errset(obj->refdes nil)) ""))
					xy = car(errset(obj->xy nil))
					when(ref != ""
						statusStr = "picked"
						payloadJson = strcat(
							"{\"kind\":\"symbol\",\"objectKey\":" bf_json_encode_string(strcat("comp/" ref))
							",\"refdes\":" bf_json_encode_string(ref)
							",\"footprint\":" bf_json_encode_string(or(car(errset(obj->name nil)) ""))
							",\"xDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(car(xy))) else "null")
							",\"yDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(cadr(xy))) else "null")
							"}"
						)
					)
				)
			)
		)
		(mode == "net"
			when(bf_sdk_fn_defined('axlSelect)
				errset(axlClearSelSet() nil)
				errset(axlSetFindFilter(?enabled '("noall" "nets" "clines" "clinesegs" "pins" "vias") ?onButtons '("noall" "nets" "clines" "pins" "vias")) nil)
				errset(axlSelect(?prompt prompt) nil)
				sel = if(bf_sdk_fn_defined('axlGetSelSet) then car(errset(axlGetSelSet() nil)) else nil)
				when(!lease->cancelled && listp(sel) && car(sel)
					obj = car(sel)
					netName = bf_ir_trim(or(
						if(car(errset(obj->objType nil)) == "net" then car(errset(obj->name nil)) else nil)
						when(car(errset(obj->net nil)) car(errset(obj->net->name nil)))
						""
					))
					when(netName != ""
						statusStr = "picked"
						payloadJson = strcat(
							"{\"kind\":\"net\",\"objectKey\":" bf_json_encode_string(strcat("net/" netName))
							",\"name\":" bf_json_encode_string(netName)
							"}"
						)
					)
				)
			)
		)
		(mode == "refdes"
			when(bf_sdk_fn_defined('axlSelect)
				errset(axlClearSelSet() nil)
				errset(axlSetFindFilter(?enabled '("noall" "text" "symbols") ?onButtons '("noall" "text" "symbols")) nil)
				errset(axlSelect(?prompt prompt) nil)
				sel = if(bf_sdk_fn_defined('axlGetSelSet) then car(errset(axlGetSelSet() nil)) else nil)
				when(!lease->cancelled && listp(sel) && car(sel)
					obj = car(sel)
					if(car(errset(obj->objType nil)) == "symbol" then
						ref = bf_ir_trim(or(car(errset(obj->refdes nil)) ""))
						obj = bf_ir_find_sym_refdes_text(obj nil)
					else
						ref = bf_ir_trim(or(
							when(car(errset(obj->parent nil)) car(errset(obj->parent->refdes nil)))
							car(errset(obj->text nil))
							""
						))
					)
					when(ref != ""
						xy = when(obj car(errset(obj->xy nil)))
						lyr = or(when(obj car(errset(obj->layer nil))) "")
						statusStr = "picked"
						payloadJson = strcat(
							"{\"kind\":\"refdes\",\"objectKey\":" bf_json_encode_string(strcat("comp/" ref "/refdes"))
							",\"refdes\":" bf_json_encode_string(ref)
							",\"layer\":" bf_json_encode_string(lyr)
							",\"xDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(car(xy))) else "null")
							",\"yDb\":" if(bf_ir_point_p(xy) then bf_ir_json_num(float(cadr(xy))) else "null")
							"}"
						)
					)
				)
			)
		)
	)

	bf_ir_cleanup_pick_lease(lease)
	when(boomflow_global->ActivePickLease == lease
		boomflow_global->ActivePickLease = nil
	)
	unless(lease->resultEmitted
		lease->resultEmitted = t
		if(lease->cancelled then
			bf_ir_emit_pick_event(lease "cancelled" "{\"reason\":\"CANCELLED\"}")
		else
			bf_ir_emit_pick_event(lease statusStr payloadJson)
		)
	)
	return(t)
)
)

procedure( bf_host_pick_start_v1(reqTable)
prog((args pickId mode prompt sessionId docEpoch pluginId existing lease timerId)
	bf_sdk_ensure_state()
	args = bf_ir_req_args(reqTable)
	pickId = bf_ir_trim(or(bf_ir_req_field(reqTable args "pickId" "") ""))
	when(pickId == ""
		pickId = strcat("pick_" or(bf_ir_req_field(reqTable args "requestId" "1") "1"))
	)
	mode = lowerCase(bf_ir_trim(or(bf_ir_req_field(reqTable args "mode" "") "")))
	unless(member(mode '("point" "symbol" "net" "refdes"))
		return(bf_err("INVALID_PICK_MODE" "Pick mode must be one of: point, symbol, net, refdes" mode))
	)
	prompt = bf_ir_trim(or(bf_ir_req_field(reqTable args "prompt" "") ""))
	when(prompt == ""
		prompt = sprintf(nil "BoomFlow: Pick %s (right-click Cancel to abort)" mode)
	)
	existing = boomflow_global->ActivePickLease
	when(existing
		if(equal(existing->pickId pickId) then
			return(bf_ok(strcat(
				"{\"status\":\"picking\",\"pickId\":" bf_json_encode_string(pickId)
				",\"mode\":" bf_json_encode_string(existing->mode)
				",\"sessionId\":" bf_json_encode_string(existing->sessionId)
				",\"documentEpoch\":" sprintf(nil "%d" existing->documentEpoch)
				"}"
			)))
		else
			return(bf_err("PICK_LEASE_BUSY" "Another canvas pick operation is already active" existing->pickId))
		)
	)

	sessionId = bf_ir_session_id(reqTable)
	docEpoch = bf_ir_document_epoch(reqTable)
	pluginId = bf_ir_req_field(reqTable args "pluginId"
		bf_ir_req_field(reqTable args "_pluginId" "boomflow.host"))

	lease = ncons(nil)
	lease->pickId = pickId
	lease->mode = mode
	lease->prompt = prompt
	lease->sessionId = sessionId
	lease->documentEpoch = docEpoch
	lease->pluginId = pluginId
	lease->cancelled = nil
	lease->started = nil
	lease->resultEmitted = nil
	lease->timerId = nil
	lease->savedFindFilter = nil
	lease->savedAppMode = nil
	lease->tempHighlights = nil
	boomflow_global->ActivePickLease = lease

	when(bf_sdk_fn_defined('axlUIWTimerAdd)
		timerId = car(errset(axlUIWTimerAdd(nil 30 t 'bf_ir_pick_timer_cb) nil))
		lease->timerId = timerId
	)

	return(bf_ok(strcat(
		"{\"status\":\"picking\""
		",\"pickId\":" bf_json_encode_string(pickId)
		",\"mode\":" bf_json_encode_string(mode)
		",\"sessionId\":" bf_json_encode_string(sessionId)
		",\"documentEpoch\":" sprintf(nil "%d" docEpoch)
		"}"
	)))
)
)

procedure( bf_host_pick_cancel_v1(reqTable)
prog((args pickId reason lease)
	bf_sdk_ensure_state()
	args = bf_ir_req_args(reqTable)
	pickId = bf_ir_trim(or(bf_ir_req_field(reqTable args "pickId" "") ""))
	reason = bf_ir_trim(or(bf_ir_req_field(reqTable args "reason" "USER_CANCELLED") "USER_CANCELLED"))
	lease = boomflow_global->ActivePickLease
	unless(lease
		errset(bf_cleanup_interactive_state() nil)
		return(bf_ok(strcat(
			"{\"cancelled\":false,\"pickId\":" bf_json_encode_string(pickId) ",\"reason\":\"NO_ACTIVE_PICK\"}"
		)))
	)
	when(pickId != "" && !equal(lease->pickId pickId)
		return(bf_ok(strcat(
			"{\"cancelled\":false,\"pickId\":" bf_json_encode_string(pickId)
			",\"activePickId\":" bf_json_encode_string(lease->pickId)
			",\"reason\":\"PICK_ID_MISMATCH\"}"
		)))
	)
	pickId = lease->pickId
	bf_ir_cancel_active_pick(reason)
	return(bf_ok(strcat(
		"{\"cancelled\":true,\"pickId\":" bf_json_encode_string(pickId)
		",\"reason\":" bf_json_encode_string(reason)
		"}"
	)))
)
)

; =============================================================================
; 4. Virtual Form Draft Export: bf_host_virtual_form_draft_v1(reqTable)
; =============================================================================

procedure( bf_ir_grid_first_num(val)
	cond(
		(bf_ir_finite_num_p(val) float(val))
		(listp(val) && bf_ir_finite_num_p(car(val)) float(car(val)))
		(t nil)
	)
)

procedure( bf_ir_collect_grid_json(activeLayer normUnit)
let((gridSub gridObj xVal yVal)
	gridSub = bf_ir_strip_etch_prefix(activeLayer)
	when(gridSub == ""
		gridSub = "TOP"
	)
	gridObj = nil
	when(bf_sdk_fn_defined('axlDBGridGet)
		gridObj = car(errset(axlDBGridGet(gridSub) nil))
		unless(gridObj
			gridObj = car(errset(axlDBGridGet("TOP") nil))
		)
	)
	xVal = when(gridObj bf_ir_grid_first_num(car(errset(gridObj->xGrids nil))))
	yVal = when(gridObj bf_ir_grid_first_num(car(errset(gridObj->yGrids nil))))
	strcat(
		"{\"layer\":" bf_json_encode_string(gridSub)
		",\"xGridDb\":" if(xVal then bf_ir_json_num(xVal) else "null")
		",\"yGridDb\":" if(yVal then bf_ir_json_num(yVal) else "null")
		",\"units\":" bf_json_encode_string(normUnit)
		"}"
	)
)
)

procedure( bf_host_virtual_form_draft_v1(reqTable)
prog((args reqId dropboxDir dsn du normUnit acc sessionId designId docEpoch designRev
      activeLayer gridJson selList selJson compRefs netNames viaCnt refTxtCnt obj oType ref netName lyr
      etchLayers draftJson)
	bf_sdk_ensure_state()
	args = bf_ir_req_args(reqTable)
	reqId = bf_ir_req_field(reqTable args "requestId"
		bf_ir_req_field(reqTable args "_requestId" "draft"))
	dropboxDir = bf_ir_req_field(reqTable args "_dropboxDir" nil)

	dsn = if(bf_sdk_fn_defined('axlDBGetDesign) then car(errset(axlDBGetDesign() nil)) else nil)
	unless(dsn
		return(bf_err("NO_ACTIVE_DESIGN" "No active Allegro design is open"))
	)
	du = bf_get_design_units()
	normUnit = car(du)
	acc = cadr(du)
	sessionId = bf_ir_session_id(reqTable)
	designId = bf_ir_design_identity()
	docEpoch = bf_ir_document_epoch(reqTable)
	designRev = bf_ir_design_revision()

	activeLayer = if(bf_sdk_fn_defined('axlGetActiveLayer) then
		or(car(errset(axlGetActiveLayer() nil)) "")
	else
		""
	)
	gridJson = bf_ir_collect_grid_json(activeLayer normUnit)
	selList = if(bf_sdk_fn_defined('axlGetSelSet) then or(car(errset(axlGetSelSet() nil)) nil) else nil)
	selJson = bf_ir_serialize_selection_items(selList)

	compRefs = nil
	netNames = nil
	viaCnt = 0
	refTxtCnt = 0
	foreach(obj selList
		oType = car(errset(obj->objType nil))
		cond(
			(oType == "symbol"
				ref = bf_ir_trim(or(car(errset(obj->refdes nil)) ""))
				when(ref != "" && !member(ref compRefs)
					compRefs = cons(ref compRefs)
				)
			)
			(oType == "net"
				netName = bf_ir_trim(or(car(errset(obj->name nil)) ""))
				when(netName != "" && !member(netName netNames)
					netNames = cons(netName netNames)
				)
			)
			(oType == "via"
				viaCnt = viaCnt + 1
			)
			(oType == "text"
				lyr = or(car(errset(obj->layer nil)) "")
				when(rexMatchp("^REF DES/" upperCase(lyr))
					refTxtCnt = refTxtCnt + 1
				)
			)
		)
	)
	etchLayers = if(bf_sdk_fn_defined('axlSubclasses) then
		or(car(errset(axlSubclasses("ETCH") nil)) nil)
	else
		nil
	)

	draftJson = strcat(
		"{\"draftVersion\":1"
		",\"host\":\"allegro\""
		",\"sessionId\":" bf_json_encode_string(sessionId)
		",\"designIdentity\":" bf_json_encode_string(designId)
		",\"documentEpoch\":" sprintf(nil "%d" docEpoch)
		",\"designRevision\":" sprintf(nil "%d" designRev)
		",\"designMeta\":" bf_ir_design_meta_json(dsn normUnit acc)
		",\"activeLayer\":" bf_json_encode_string(activeLayer)
		",\"grid\":" gridJson
		",\"availableLayers\":" bf_ir_json_str_array(etchLayers)
		",\"selection\":" selJson
		",\"selectionSummary\":{\"total\":" sprintf(nil "%d" length(selList))
		",\"components\":" bf_ir_json_str_array(reverse(compRefs))
		",\"nets\":" bf_ir_json_str_array(reverse(netNames))
		",\"viaCount\":" sprintf(nil "%d" viaCnt)
		",\"refdesTextCount\":" sprintf(nil "%d" refTxtCnt)
		"}}"
	)
	return(bf_sdk_maybe_spill_response(reqId draftJson nil dropboxDir))
)
)
