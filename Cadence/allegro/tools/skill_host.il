/* BoomFlow Custom SKILL Virtual Form Host Runtime (v2).
 *
 * Intercepts rewritten axlForm* / axlCmdRegister calls from user-uploaded
 * plain-text .il scripts, mirrors their UI state as virtual form objects in
 * Allegro memory, executes original callbacks in-process, and exports full
 * snapshots as JSON files for the BoomFlow desktop UI renderer.
 */

boomflow_vf_host_version = 7

procedure( boomflow_vf_ensure_state()
	unless(boundp('boomflow_vf_state) && listp(boomflow_vf_state)
		boomflow_vf_state = ncons(nil)
		boomflow_vf_state->forms = makeTable('bfVfForms nil)
		boomflow_vf_state->formOrder = nil
		boomflow_vf_state->nextId = 0
		boomflow_vf_state->registeredCmds = nil
		boomflow_vf_state->notices = nil
		boomflow_vf_state->currentSourceDir = nil
		boomflow_vf_state->lastError = nil
		boomflow_vf_state->depRewrites = makeTable('bfVfDepRewrites nil)
	)
	unless(boomflow_vf_state->depRewrites
		boomflow_vf_state->depRewrites = makeTable('bfVfDepRewrites nil)
	)
	boomflow_vf_state
)

procedure( boomflow_vf_is_vform(obj)
	and(obj listp(obj) obj->bf_is_vform == t)
)

procedure( boomflow_vf_to_str(val)
	cond(
		(stringp(val) val)
		(symbolp(val) symbolToString(val))
		(val == nil "")
		(t sprintf(nil "%L" val))
	)
)

procedure( boomflow_vf_field_key(field)
	lowerCase(boomflow_vf_to_str(field))
)

procedure( boomflow_vf_json_escape(text)
let((s len out i ch code codeRet)
	s = boomflow_vf_to_str(text)
	len = strlen(s)
	out = nil
	for(i 1 len
		ch = substring(s i 1)
		cond(
			(ch == "\\" out = cons("\\\\" out))
			(ch == "\"" out = cons("\\\"" out))
			(ch == "\n" out = cons("\\n" out))
			(ch == "\r" out = cons("\\r" out))
			(ch == "\t" out = cons("\\t" out))
			(t
				codeRet = errset(charToInt(stringToSymbol(ch)) t)
				code = if(codeRet then car(codeRet) else nil)
				if(fixp(code) && code >= 0 && code < 32 then
					out = cons(sprintf(nil "\\u%04x" code) out)
				else
					out = cons(ch out)
				)
			)
		)
	)
	buildString(reverse(out) "")
)
)

procedure( boomflow_vf_write_json_string(port text)
	fprintf(port "\"%s\"" boomflow_vf_json_escape(text))
)

procedure( boomflow_vf_write_json_string_array(port items)
let((first)
	fprintf(port "[")
	when(listp(items)
		first = t
		foreach(item items
			unless(first
				fprintf(port ",")
			)
			first = nil
			boomflow_vf_write_json_string(port item)
		)
	)
	fprintf(port "]")
	t
)
)

procedure( boomflow_vf_write_json_value(port val)
let((first)
	cond(
		(val == nil
			fprintf(port "null")
		)
		(val == t
			fprintf(port "true")
		)
		(fixp(val)
			fprintf(port "%d" val)
		)
		(floatp(val)
			fprintf(port "%g" val)
		)
		(stringp(val)
			boomflow_vf_write_json_string(port val)
		)
		(symbolp(val)
			boomflow_vf_write_json_string(port symbolToString(val))
		)
		(listp(val)
			fprintf(port "[")
			first = t
			foreach(item val
				unless(first
					fprintf(port ",")
				)
				first = nil
				boomflow_vf_write_json_value(port item)
			)
			fprintf(port "]")
		)
		(t
			boomflow_vf_write_json_string(port sprintf(nil "%L" val))
		)
	)
)
)

procedure( boomflow_vf_read_file_text(filePath)
prog((port line lines)
	unless(filePath && stringp(filePath) && isFile(filePath)
		return(nil)
	)
	port = infile(filePath)
	unless(port
		return(nil)
	)
	lines = nil
	while(gets(line port)
		lines = cons(line lines)
	)
	close(port)
	return(buildString(reverse(lines) ""))
)
)

procedure( boomflow_vf_write_file_text(filePath content)
prog((port)
	unless(filePath && stringp(filePath)
		return(nil)
	)
	port = outfile(filePath "w")
	unless(port
		return(nil)
	)
	when(stringp(content)
		fprintf(port "%s" content)
	)
	close(port)
	return(t)
)
)

procedure( boomflow_vf_resolve_form_text(formSpec)
prog((st dirList cand text firstLine secondLine items fp fpDirs raw)
	st = boomflow_vf_ensure_state()
	when(listp(formSpec)
		items = formSpec
		when(length(items) >= 2
			firstLine = boomflow_vf_to_str(car(items))
			secondLine = boomflow_vf_to_str(cadr(items))
			when(!rexMatchp("FILE_TYPE" firstLine) && rexMatchp("FILE_TYPE" secondLine)
				items = cdr(items)
			)
		)
		return(buildString(mapcar('boomflow_vf_to_str items) "\n"))
	)
	unless(stringp(formSpec) && formSpec != ""
		return("")
	)
	; Direct path or with .form suffix
	when(isFile(formSpec)
		text = boomflow_vf_read_file_text(formSpec)
		when(text return(text))
	)
	cand = strcat(formSpec ".form")
	when(isFile(cand)
		text = boomflow_vf_read_file_text(cand)
		when(text return(text))
	)

	; Search candidate directories: source dir, working dir, formpath
	dirList = nil
	when(st->currentSourceDir && stringp(st->currentSourceDir) && st->currentSourceDir != ""
		dirList = cons(axlOSSlash(st->currentSourceDir) dirList)
	)
	raw = errset(axlOSSlash(getWorkingDir()) t)
	when(raw && stringp(car(raw))
		dirList = cons(car(raw) dirList)
	)
	fp = errset(axlGetVariable("formpath") t)
	when(fp && car(fp)
		fpDirs = car(fp)
		cond(
			(listp(fpDirs)
				foreach(d fpDirs
					when(stringp(d) && d != ""
						dirList = cons(axlOSSlash(d) dirList)
					)
				)
			)
			(stringp(fpDirs)
				foreach(d parseString(fpDirs " ;")
					when(stringp(d) && d != ""
						dirList = cons(axlOSSlash(d) dirList)
					)
				)
			)
		)
	)
	dirList = reverse(dirList)

	foreach(d dirList
		cand = strcat(d "/" formSpec)
		when(isFile(cand)
			text = boomflow_vf_read_file_text(cand)
			when(text return(text))
		)
		cand = strcat(d "/" formSpec ".form")
		when(isFile(cand)
			text = boomflow_vf_read_file_text(cand)
			when(text return(text))
		)
	)

	; Last resort: check if formSpec itself looks like inline form content
	when(rexMatchp("FILE_TYPE" formSpec)
		return(formSpec)
	)
	return("")
)
)

procedure( boomflow_vf_record_notice(level message)
let((st)
	st = boomflow_vf_ensure_state()
	st->notices = cons(list(boomflow_vf_to_str(level) boomflow_vf_to_str(message)) st->notices)
	t
)
)

procedure( boomflow_vf_register_field_name(form field)
let((raw key)
	raw = boomflow_vf_to_str(field)
	key = lowerCase(raw)
	unless(form->bf_fieldNames[key]
		form->bf_fieldNames[key] = raw
	)
	key
)
)

procedure( boomflow_vf_normalize_field_value(form key value)
let((ftype s)
	ftype = if(form->bf_fieldTypes then form->bf_fieldTypes[key] else nil)
	if(ftype == "CHECKLIST" then
		cond(
			(value == nil nil)
			(value == t t)
			(numberp(value) if(value == 0 then nil else t))
			(stringp(value)
				s = lowerCase(boomflow_vf_to_str(value))
				if(s == "" || s == "0" || s == "nil" || s == "false" || s == "off" || s == "no" then
					nil
				else
					t
				)
			)
			(t t)
		)
	else
		value
	)
)
)

procedure( boomflow_vf_set_field_internal(form field value)
let((key normVal)
	key = boomflow_vf_register_field_name(form field)
	normVal = boomflow_vf_normalize_field_value(form key value)
	form->bf_fields[key] = list('bfv normVal)
	t
)
)

procedure( boomflow_vf_get_field_internal(form field)
let((key entry)
	key = boomflow_vf_field_key(field)
	entry = form->bf_fields[key]
	if(listp(entry) && car(entry) == 'bfv then
		cadr(entry)
	else
		nil
	)
)
)

procedure( boomflow_vf_list_get_items_raw(form field)
let((key entry)
	key = boomflow_vf_field_key(field)
	entry = form->bf_lists[key]
	if(listp(entry) && car(entry) == 'bfl then
		cadr(entry)
	else
		nil
	)
)
)

procedure( boomflow_vf_list_set_items_raw(form field items)
let((key)
	key = boomflow_vf_register_field_name(form field)
	form->bf_lists[key] = list('bfl items)
	t
)
)

procedure( boomflow_vf_list_get_sel_raw(form field)
let((key entry)
	key = boomflow_vf_field_key(field)
	entry = form->bf_listSel[key]
	if(listp(entry) && car(entry) == 'bfs then
		cadr(entry)
	else
		nil
	)
)
)

procedure( boomflow_vf_list_set_sel_raw(form field selItems)
let((key)
	key = boomflow_vf_register_field_name(form field)
	form->bf_listSel[key] = list('bfs selItems)
	t
)
)

procedure( boomflow_vf_list_index_of(items target)
prog((i item)
	i = 0
	foreach(item items
		when(item == target
			return(i)
		)
		i = i + 1
	)
	return(nil)
)
)

; =============================================================================
; Catch-all Compatibility Shim for any unimplemented axlForm* API
; =============================================================================

procedure( bf_vf_call_unknown(origSym @rest args)
	if(args && boomflow_vf_is_vform(car(args)) then
		boomflow_vf_record_notice("info" sprintf(nil "Compat shim handled %s()" origSym))
		t
	else
		if(getd(origSym) then
			apply(origSym args)
		else
			nil
		)
	)
)

; =============================================================================
; Proxied Allegro SKILL APIs (targeted by BoomFlow load-time rewriter)
; =============================================================================

procedure( boomflow_vf_clear_deps()
let((st)
	st = boomflow_vf_ensure_state()
	st->depRewrites = makeTable('bfVfDepRewrites nil)
	t
)
)

procedure( boomflow_vf_register_dep(keyStr rewrittenPath)
let((st)
	st = boomflow_vf_ensure_state()
	when(stringp(keyStr) && keyStr != "" && stringp(rewrittenPath) && rewrittenPath != ""
		st->depRewrites[lowerCase(axlOSSlash(keyStr))] = rewrittenPath
	)
	t
)
)

procedure( boomflow_vf_resolve_dep_rewrite(filePath)
prog((st norm base hit)
	unless(stringp(filePath) && filePath != ""
		return(nil)
	)
	st = boomflow_vf_ensure_state()
	unless(st->depRewrites
		return(nil)
	)
	norm = lowerCase(axlOSSlash(filePath))
	hit = st->depRewrites[norm]
	when(stringp(hit) && isFile(hit)
		return(hit)
	)
	let((parts)
		parts = parseString(norm "/")
		when(parts
			base = car(last(parts))
			hit = st->depRewrites[base]
			when(stringp(hit) && isFile(hit)
				return(hit)
			)
		)
	)
	return(nil)
)
)

procedure( bf_vf_load(filePath @optional password @rest rest)
let((rewritten)
	if(password != nil then
		apply('load cons(filePath cons(password rest)))
	else
		rewritten = boomflow_vf_resolve_dep_rewrite(filePath)
		if(rewritten then
			if(getd('boomflow_load_skill_quiet) then
				boomflow_load_skill_quiet(rewritten)
			else
				load(rewritten)
			)
		else
			load(filePath)
		)
	)
)
)

procedure( bf_vf_loadi(filePath @optional password @rest rest)
let((rewritten)
	if(password != nil then
		apply('loadi cons(filePath cons(password rest)))
	else
		rewritten = boomflow_vf_resolve_dep_rewrite(filePath)
		if(rewritten then
			loadi(rewritten)
		else
			loadi(filePath)
		)
	)
)
)

procedure( boomflow_vf_extract_cmd_type(args)
prog((cur k ks v)
	cur = args
	while(listp(cur) && cdr(cur)
		k = car(cur)
		v = cadr(cur)
		ks = lowerCase(boomflow_vf_to_str(k))
		when(ks == "?cmdtype" || ks == "cmdtype"
			return(lowerCase(boomflow_vf_to_str(v)))
		)
		cur = cdr(cur)
	)
	return("general")
)
)

procedure( boomflow_vf_record_cmd(cmdStr fnStr cmdTypeStr)
let((st cNorm fNorm tNorm updated nextList)
	st = boomflow_vf_ensure_state()
	cNorm = boomflow_vf_to_str(cmdStr)
	fNorm = boomflow_vf_to_str(fnStr)
	tNorm = if(stringp(cmdTypeStr) && cmdTypeStr != "" then lowerCase(cmdTypeStr) else "general")
	when(cNorm != ""
		updated = nil
		nextList = nil
		foreach(item st->registeredCmds
			if(lowerCase(car(item)) == lowerCase(cNorm) then
				updated = t
				nextList = cons(list(
					car(item)
					if(fNorm != "" then fNorm else cadr(item))
					if(tNorm != "general" then tNorm else or(caddr(item) "general"))
				) nextList)
			else
				nextList = cons(item nextList)
			)
		)
		if(updated then
			st->registeredCmds = reverse(nextList)
		else
			st->registeredCmds = cons(list(cNorm fNorm tNorm) st->registeredCmds)
		)
	)
	t
)
)

procedure( boomflow_vf_call_real_cmd_register(cmdName func args)
let((origFn)
	origFn = if(boundp('boomflow_vf_orig_cmd_reg) && boomflow_vf_orig_cmd_reg then
		boomflow_vf_orig_cmd_reg
	else
		getd('axlCmdRegister)
	)
	if(origFn then
		errset(apply(origFn cons(cmdName cons(func args))) t)
	else
		errset(apply('axlCmdRegister cons(cmdName cons(func args))) t)
	)
)
)

procedure( boomflow_vf_hooked_cmd_register(cmdName func @rest args)
let((cmdStr fnStr cmdType)
	cmdStr = boomflow_vf_to_str(cmdName)
	fnStr = boomflow_vf_to_str(func)
	cmdType = boomflow_vf_extract_cmd_type(args)
	boomflow_vf_record_cmd(cmdStr fnStr cmdType)
	boomflow_vf_call_real_cmd_register(cmdName func args)
	t
)
)

procedure( bf_vf_axlCmdRegister(cmdName func @rest args)
let((cmdStr fnStr cmdType)
	cmdStr = boomflow_vf_to_str(cmdName)
	fnStr = boomflow_vf_to_str(func)
	cmdType = boomflow_vf_extract_cmd_type(args)
	boomflow_vf_record_cmd(cmdStr fnStr cmdType)
	boomflow_vf_call_real_cmd_register(cmdName func args)
	t
)
)

procedure( boomflow_vf_strip_quotes(s)
let((len)
	if(stringp(s) then
		len = strlen(s)
		if(len >= 2 && substring(s 1 1) == "\"" && substring(s len 1) == "\"" then
			substring(s 2 len - 2)
		else
			s
		)
	else
		boomflow_vf_to_str(s)
	)
)
)

procedure( boomflow_vf_parse_field_types(form formText)
let((lines curField trimmed tokens kw rawFieldName)
	when(stringp(formText) && formText != ""
		lines = parseString(formText "\r\n")
		curField = nil
		foreach(ln lines
			trimmed = ln
			tokens = parseString(trimmed " \t")
			when(tokens
				kw = upperCase(car(tokens))
				cond(
					(kw == "FIELD" && length(tokens) >= 2
						rawFieldName = boomflow_vf_strip_quotes(cadr(tokens))
						curField = boomflow_vf_register_field_name(form rawFieldName)
					)
					(kw == "ENDFIELD"
						curField = nil
					)
					(curField && member(kw '("LIST" "STRFILLIN" "INTFILLIN" "REALFILLIN" "TEXTEDIT" "MENUBUTTON" "CHECKLIST" "ENUMSET" "POP" "INTSLIDEBAR" "PROGRESS" "COLOR" "GRID" "TREEVIEW"))
						unless(form->bf_fieldTypes[curField]
							form->bf_fieldTypes[curField] = kw
						)
					)
				)
			)
		)
	)
	t
)
)

procedure( bf_vf_axlFormCreate(sym formFile formType callback @optional autoLoad @rest rest)
prog((st formId form formText targetSym)
	st = boomflow_vf_ensure_state()
	st->nextId = or(st->nextId 0) + 1
	formId = sprintf(nil "vf_%d" st->nextId)
	formText = boomflow_vf_resolve_form_text(formFile)

	form = ncons(nil)
	form->bf_is_vform = t
	form->bf_id = formId
	form->bf_sym = sym
	form->bf_formFile = if(stringp(formFile) then formFile else "<inline>")
	form->bf_formText = formText
	form->bf_formType = formType
	form->bf_callback = callback
	form->bf_autoLoad = autoLoad
	form->bf_title = nil
	form->bf_displayed = nil
	form->bf_closed = nil
	form->bf_msg = ""
	form->bf_defaultButton = nil
	form->bf_activeTab = nil
	form->bf_fieldNames = makeTable('bfFieldNames nil)
	form->bf_fieldTypes = makeTable('bfFieldTypes nil)
	form->bf_fields = makeTable('bfFields nil)
	form->bf_editable = makeTable('bfEdit nil)
	form->bf_visible = makeTable('bfVis nil)
	form->bf_popups = makeTable('bfPopups nil)
	form->bf_lists = makeTable('bfLists nil)
	form->bf_listSel = makeTable('bfListSel nil)
	form->bf_limits = makeTable('bfLimits nil)
	form->bf_decimals = makeTable('bfDecimals nil)
	form->bf_maxLens = makeTable('bfMaxLens nil)
	form->bf_hints = makeTable('bfHints nil)

	; Standard Allegro form properties read by callbacks
	form->name = formId
	form->curField = nil
	form->curValue = nil
	form->curValueInt = nil
	form->doneState = 0

	; Bind handle symbol just like native axlFormCreate
	targetSym = nil
	cond(
		(symbolp(sym) targetSym = sym)
		(and(listp(sym) symbolp(car(sym))) targetSym = car(sym))
	)
	when(targetSym
		errset(set(targetSym form) t)
	)

	boomflow_vf_parse_field_types(form formText)

	st->forms[formId] = form
	st->formOrder = append(st->formOrder list(formId))
	return(form)
)
)

procedure( boomflow_vf_emit_form_event(actionName form)
let((fid)
	when(getd('boomflow_bridge_emit_event) && boomflow_vf_is_vform(form)
		fid = or(form->bf_id "")
		errset(boomflow_bridge_emit_event("skill.form.event" sprintf(nil "{\"action\":\"%s\",\"formId\":\"%s\"}" actionName fid)) t)
	)
)
)

procedure( bf_vf_axlFormDisplay(form @rest rest)
	if(boomflow_vf_is_vform(form) then
		form->bf_displayed = t
		form->bf_closed = nil
		boomflow_vf_emit_form_event("displayed" form)
		t
	else
		apply('axlFormDisplay cons(form rest))
	)
)

procedure( boomflow_vf_release_form_sym(form)
let((sym targetSym)
	when(boomflow_vf_is_vform(form)
		sym = form->bf_sym
		targetSym = nil
		cond(
			(symbolp(sym) targetSym = sym)
			(and(listp(sym) symbolp(car(sym))) targetSym = car(sym))
		)
		when(targetSym && boundp(targetSym) && eval(targetSym) == form
			errset(set(targetSym nil) t)
		)
	)
	t
)
)

procedure( boomflow_vf_purge_forms(st)
let((fid oldForm)
	foreach(fid st->formOrder
		oldForm = st->forms[fid]
		when(boomflow_vf_is_vform(oldForm)
			unless(oldForm->bf_closed
				oldForm->bf_closed = t
				oldForm->bf_displayed = nil
				boomflow_vf_emit_form_event("closed" oldForm)
			)
			boomflow_vf_release_form_sym(oldForm)
		)
	)
	st->forms = makeTable('bfVfForms nil)
	st->formOrder = nil
	t
)
)

procedure( boomflow_vf_prune_closed_forms(st)
let((fid form kept)
	kept = nil
	foreach(fid st->formOrder
		form = st->forms[fid]
		if(boomflow_vf_is_vform(form) && !form->bf_closed then
			kept = cons(fid kept)
		else
			when(boomflow_vf_is_vform(form)
				boomflow_vf_release_form_sym(form)
			)
			remove(fid st->forms)
		)
	)
	st->formOrder = reverse(kept)
	unless(st->formOrder
		st->forms = makeTable('bfVfForms nil)
	)
	t
)
)

procedure( bf_vf_axlFormClose(form @rest rest)
	if(boomflow_vf_is_vform(form) then
		form->bf_closed = t
		form->bf_displayed = nil
		boomflow_vf_emit_form_event("closed" form)
		boomflow_vf_release_form_sym(form)
		t
	else
		apply('axlFormClose cons(form rest))
	)
)

procedure( bf_vf_axlIsFormType(obj @rest rest)
	if(boomflow_vf_is_vform(obj) then
		if(obj->bf_closed then nil else t)
	else
		apply('axlIsFormType cons(obj rest))
	)
)

procedure( bf_vf_axlFormSetField(form field value @rest rest)
let((key ftype)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		ftype = if(form->bf_fieldTypes then form->bf_fieldTypes[key] else nil)
		if(ftype == "LIST" then
			cond(
				(value == nil
					boomflow_vf_list_set_sel_raw(form field nil)
				)
				(listp(value)
					bf_vf_axlFormListAddItem(form field value -1)
				)
				(t
					bf_vf_axlFormListAddItem(form field value -1)
				)
			)
		)
		boomflow_vf_set_field_internal(form field value)
		t
	else
		apply('axlFormSetField cons(form cons(field cons(value rest))))
	)
)
)

procedure( bf_vf_axlFormGetField(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		boomflow_vf_get_field_internal(form field)
	else
		apply('axlFormGetField cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormSetDecimal(form field decimals @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		when(numberp(decimals)
			form->bf_decimals[key] = list('bfv fix(decimals))
		)
		t
	else
		apply('axlFormSetDecimal cons(form cons(field cons(decimals rest))))
	)
)
)

procedure( bf_vf_axlFormSetFieldEditable(form field editable @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		form->bf_editable[key] = list('bfv if(editable then t else nil))
		t
	else
		apply('axlFormSetFieldEditable cons(form cons(field cons(editable rest))))
	)
)
)

procedure( bf_vf_axlFormIsFieldEditable(form field @rest rest)
let((key entry)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_field_key(field)
		entry = form->bf_editable[key]
		if(listp(entry) && car(entry) == 'bfv then cadr(entry) else t)
	else
		apply('axlFormIsFieldEditable cons(form cons(field rest)))
	)
)
)

procedure( bf_vf_axlFormSetFieldVisible(form field visible @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		form->bf_visible[key] = list('bfv if(visible then t else nil))
		t
	else
		apply('axlFormSetFieldVisible cons(form cons(field cons(visible rest))))
	)
)
)

procedure( bf_vf_axlFormIsFieldVisible(form field @rest rest)
let((key entry)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_field_key(field)
		entry = form->bf_visible[key]
		if(listp(entry) && car(entry) == 'bfv then cadr(entry) else t)
	else
		apply('axlFormIsFieldVisible cons(form cons(field rest)))
	)
)
)

procedure( bf_vf_axlFormGetFieldList(form @rest rest)
let((pairs out)
	if(boomflow_vf_is_vform(form) then
		out = nil
		pairs = tableToList(form->bf_fieldNames)
		foreach(pair pairs
			out = cons(cadr(pair) out)
		)
		reverse(out)
	else
		apply('axlFormGetFieldList cons(form rest))
	)
)
)

procedure( bf_vf_axlFormGetFieldType(form field @rest rest)
let((key ftype)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_field_key(field)
		ftype = if(form->bf_fieldTypes then form->bf_fieldTypes[key] else nil)
		or(ftype "STRFILLIN")
	else
		apply('axlFormGetFieldType cons(form cons(field rest)))
	)
)
)

procedure( bf_vf_axlFormSetFieldMaxLength(form field maxLen @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		when(numberp(maxLen)
			form->bf_maxLens[key] = list('bfv fix(maxLen))
		)
		t
	else
		apply('axlFormSetFieldMaxLength cons(form cons(field cons(maxLen rest))))
	)
)
)

procedure( bf_vf_axlFormSetFieldLimits(form field minVal maxVal @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		form->bf_limits[key] = list(minVal maxVal)
		t
	else
		apply('axlFormSetFieldLimits cons(form cons(field cons(minVal cons(maxVal rest)))))
	)
)
)

procedure( bf_vf_axlFormSetFieldHint(form field hint @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		form->bf_hints[key] = list('bfv boomflow_vf_to_str(hint))
		t
	else
		apply('axlFormSetFieldHint cons(form cons(field cons(hint rest))))
	)
)
)

procedure( bf_vf_axlFormSetInfo(form field info @rest rest)
let((key)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		form->bf_hints[key] = list('bfv boomflow_vf_to_str(info))
		t
	else
		apply('axlFormSetInfo cons(form cons(field cons(info rest))))
	)
)
)

procedure( bf_vf_axlFormSetTab(form tabset tabId @rest rest)
	if(boomflow_vf_is_vform(form) then
		form->bf_activeTab = boomflow_vf_to_str(tabId)
		t
	else
		apply('axlFormSetTab cons(form cons(tabset cons(tabId rest))))
	)
)

procedure( bf_vf_axlFormGetTab(form tabset @rest rest)
	if(boomflow_vf_is_vform(form) then
		or(form->bf_activeTab 0)
	else
		apply('axlFormGetTab cons(form cons(tabset rest)))
	)
)

procedure( bf_vf_axlFormBuildPopup(form field items @rest rest)
let((key normalized lbl val)
	if(boomflow_vf_is_vform(form) then
		key = boomflow_vf_register_field_name(form field)
		normalized = nil
		when(listp(items)
			foreach(entry items
				cond(
					(listp(entry) && length(entry) >= 2
						lbl = boomflow_vf_to_str(car(entry))
						val = boomflow_vf_to_str(cadr(entry))
						normalized = cons(list(lbl val) normalized)
					)
					(listp(entry) && length(entry) == 1
						lbl = boomflow_vf_to_str(car(entry))
						normalized = cons(list(lbl lbl) normalized)
					)
					(t
						lbl = boomflow_vf_to_str(entry)
						normalized = cons(list(lbl lbl) normalized)
					)
				)
			)
		)
		form->bf_popups[key] = list('bfp reverse(normalized))
		t
	else
		apply('axlFormBuildPopup cons(form cons(field cons(items rest))))
	)
)
)

procedure( bf_vf_axlFormListAddItem(form field item @optional index @rest rest)
let((cur toAdd head tail i len)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		toAdd = if(listp(item) then mapcar('boomflow_vf_to_str item) else list(boomflow_vf_to_str(item)))
		len = length(cur)
		if(fixp(index) && index >= 0 && index < len then
			head = nil
			tail = cur
			for(i 1 index
				head = cons(car(tail) head)
				tail = cdr(tail)
			)
			cur = append(reverse(head) append(toAdd tail))
		else
			cur = append(cur toAdd)
		)
		boomflow_vf_list_set_items_raw(form field cur)
		t
	else
		if(index != nil then
			apply('axlFormListAddItem cons(form cons(field cons(item cons(index rest)))))
		else
			axlFormListAddItem(form field item -1)
		)
	)
)
)

procedure( bf_vf_axlFormListDeleteAll(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		boomflow_vf_list_set_items_raw(form field nil)
		boomflow_vf_list_set_sel_raw(form field nil)
		t
	else
		apply('axlFormListDeleteAll cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormListDeleteItem(form field itemOrIdx @rest rest)
let((cur target nextList sel nextSel idx i)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		if(fixp(itemOrIdx) then
			target = if(itemOrIdx >= 0 && itemOrIdx < length(cur) then nth(itemOrIdx cur) else nil)
			nextList = nil
			i = 0
			foreach(x cur
				unless(i == itemOrIdx
					nextList = cons(x nextList)
				)
				i = i + 1
			)
			nextList = reverse(nextList)
		else
			target = boomflow_vf_to_str(itemOrIdx)
			nextList = setof(x cur x != target)
		)
		boomflow_vf_list_set_items_raw(form field nextList)
		when(target
			sel = boomflow_vf_list_get_sel_raw(form field)
			nextSel = setof(x sel x != target)
			boomflow_vf_list_set_sel_raw(form field nextSel)
		)
		t
	else
		apply('axlFormListDeleteItem cons(form cons(field cons(itemOrIdx rest))))
	)
)
)

procedure( bf_vf_axlFormListChangeItem(form field oldItemOrIdx newItem @rest rest)
let((cur newStr nextList i oldStr)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		newStr = boomflow_vf_to_str(newItem)
		nextList = nil
		if(fixp(oldItemOrIdx) then
			i = 0
			foreach(x cur
				nextList = cons(if(i == oldItemOrIdx then newStr else x) nextList)
				i = i + 1
			)
		else
			oldStr = boomflow_vf_to_str(oldItemOrIdx)
			foreach(x cur
				nextList = cons(if(x == oldStr then newStr else x) nextList)
			)
		)
		boomflow_vf_list_set_items_raw(form field reverse(nextList))
		t
	else
		apply('axlFormListChangeItem cons(form cons(field cons(oldItemOrIdx cons(newItem rest)))))
	)
)
)

procedure( bf_vf_axlFormListSelect(form field itemOrIdx @optional selectFlag @rest rest)
let((cur target sel doSel)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		doSel = if(selectFlag == nil then t else selectFlag)
		target = if(fixp(itemOrIdx) then
			if(itemOrIdx >= 0 && itemOrIdx < length(cur) then nth(itemOrIdx cur) else nil)
		else
			boomflow_vf_to_str(itemOrIdx)
		)
		when(target
			sel = boomflow_vf_list_get_sel_raw(form field)
			if(doSel then
				unless(member(target sel)
					sel = append(sel list(target))
				)
			else
				sel = setof(x sel x != target)
			)
			boomflow_vf_list_set_sel_raw(form field sel)
		)
		t
	else
		apply('axlFormListSelect cons(form cons(field cons(itemOrIdx cons(selectFlag rest)))))
	)
)
)

procedure( bf_vf_axlFormListDeselect(form field itemOrIdx @rest rest)
	if(boomflow_vf_is_vform(form) then
		bf_vf_axlFormListSelect(form field itemOrIdx nil)
	else
		apply('axlFormListDeselect cons(form cons(field cons(itemOrIdx rest))))
	)
)

procedure( bf_vf_axlFormListGetSelItems(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		boomflow_vf_list_get_sel_raw(form field)
	else
		apply('axlFormListGetSelItems cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormListGetSelCount(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		length(boomflow_vf_list_get_sel_raw(form field))
	else
		apply('axlFormListGetSelCount cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormListGetSelIndex(form field @rest rest)
let((cur sel out idx)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		sel = boomflow_vf_list_get_sel_raw(form field)
		out = nil
		foreach(s sel
			idx = boomflow_vf_list_index_of(cur s)
			when(idx != nil
				out = cons(idx out)
			)
		)
		reverse(out)
	else
		apply('axlFormListGetSelIndex cons(form cons(field rest)))
	)
)
)

procedure( bf_vf_axlFormListGetIndex(form field item @rest rest)
	if(boomflow_vf_is_vform(form) then
		boomflow_vf_list_index_of(boomflow_vf_list_get_items_raw(form field) boomflow_vf_to_str(item))
	else
		apply('axlFormListGetIndex cons(form cons(field cons(item rest))))
	)
)

procedure( bf_vf_axlFormListSelAll(form field flag @rest rest)
let((cur)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		if(flag then
			boomflow_vf_list_set_sel_raw(form field cur)
		else
			boomflow_vf_list_set_sel_raw(form field nil)
		)
		t
	else
		apply('axlFormListSelAll cons(form cons(field cons(flag rest))))
	)
)
)

procedure( bf_vf_axlFormListGetItem(form field index @rest rest)
let((cur)
	if(boomflow_vf_is_vform(form) then
		cur = boomflow_vf_list_get_items_raw(form field)
		if(fixp(index) && index >= 0 && index < length(cur) then
			nth(index cur)
		else
			nil
		)
	else
		apply('axlFormListGetItem cons(form cons(field cons(index rest))))
	)
)
)

procedure( bf_vf_axlFormListGetCount(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		length(boomflow_vf_list_get_items_raw(form field))
	else
		apply('axlFormListGetCount cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormMsg(form msgId @optional msgStr @rest args)
let((formatted)
	if(boomflow_vf_is_vform(form) then
		formatted = if(msgStr != nil then boomflow_vf_to_str(msgStr) else boomflow_vf_to_str(msgId))
		when(args
			let((ret)
				ret = errset(apply('sprintf cons(nil cons(formatted args))) t)
				when(ret && stringp(car(ret))
					formatted = car(ret)
				)
			)
		)
		form->bf_msg = formatted
		boomflow_vf_record_notice("info" formatted)
		printf(">>BoomFlow SKILL Host [%s]: %s\n" form->bf_id formatted)
		t
	else
		if(msgStr != nil then
			apply('axlFormMsg cons(form cons(msgId cons(msgStr args))))
		else
			axlFormMsg(form msgId)
		)
	)
)
)

procedure( bf_vf_axlFormTitle(form title @rest rest)
	if(boomflow_vf_is_vform(form) then
		form->bf_title = boomflow_vf_to_str(title)
		t
	else
		apply('axlFormTitle cons(form cons(title rest)))
	)
)

procedure( bf_vf_axlFormDefaultButton(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		form->bf_defaultButton = boomflow_vf_to_str(field)
		t
	else
		apply('axlFormDefaultButton cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormColorize(form field @rest args)
	if(boomflow_vf_is_vform(form) then
		t
	else
		apply('axlFormColorize cons(form cons(field args)))
	)
)

procedure( bf_vf_axlFormRestore(form @rest rest)
	if(boomflow_vf_is_vform(form) then
		t
	else
		apply('axlFormRestore cons(form rest))
	)
)

procedure( bf_vf_axlFormAutoLoad(form @optional flag @rest rest)
	if(boomflow_vf_is_vform(form) then
		form->bf_autoLoad = flag
		t
	else
		if(flag != nil then
			apply('axlFormAutoLoad cons(form cons(flag rest)))
		else
			axlFormAutoLoad(form)
		)
	)
)

procedure( bf_vf_axlFormTest(form @rest rest)
	if(boomflow_vf_is_vform(form) then
		t
	else
		apply('axlFormTest cons(form rest))
	)
)

procedure( bf_vf_axlFormSetActiveField(form field @rest rest)
	if(boomflow_vf_is_vform(form) then
		t
	else
		apply('axlFormSetActiveField cons(form cons(field rest)))
	)
)

procedure( bf_vf_axlFormInvalidate(form @rest rest)
	if(boomflow_vf_is_vform(form) then
		t
	else
		apply('axlFormInvalidate cons(form rest))
	)
)

procedure( bf_vf_axlFormRefresh(form @rest rest)
	if(boomflow_vf_is_vform(form) then
		t
	else
		apply('axlFormRefresh cons(form rest))
	)
)

procedure( bf_vf_axlUIWPrint(win msg @rest args)
let((formatted)
	formatted = boomflow_vf_to_str(msg)
	when(args
		let((ret)
			ret = errset(apply('sprintf cons(nil cons(formatted args))) t)
			when(ret && stringp(car(ret))
				formatted = car(ret)
			)
		)
	)
	if(boomflow_vf_is_vform(win) then
		win->bf_msg = formatted
		boomflow_vf_record_notice("info" formatted)
		printf(">>BoomFlow SKILL Host [%s]: %s\n" win->bf_id formatted)
		t
	else
		boomflow_vf_record_notice("info" formatted)
		if(args then
			apply('axlUIWPrint cons(win cons(msg args)))
		else
			axlUIWPrint(win msg)
		)
	)
)
)

procedure( bf_vf_axlUIWClose(win @rest rest)
	if(boomflow_vf_is_vform(win) then
		bf_vf_axlFormClose(win)
	else
		apply('axlUIWClose cons(win rest))
	)
)

; =============================================================================
; Snapshot Export & Host Lifecycle Entrypoints (called via BoomFlow TCP bridge)
; =============================================================================

procedure( boomflow_vf_export_form_json(port form formTextPath)
let((first pairs k v rawName)
	when(formTextPath && stringp(formTextPath)
		boomflow_vf_write_file_text(formTextPath or(form->bf_formText ""))
	)
	fprintf(port "{")
	fprintf(port "\"formId\":")
	boomflow_vf_write_json_string(port form->bf_id)
	fprintf(port ",\"formFile\":")
	boomflow_vf_write_json_string(port or(form->bf_formFile ""))
	fprintf(port ",\"formTextFile\":")
	boomflow_vf_write_json_string(port or(formTextPath ""))
	fprintf(port ",\"titleOverride\":")
	if(form->bf_title then
		boomflow_vf_write_json_string(port form->bf_title)
	else
		fprintf(port "null")
	)
	fprintf(port ",\"displayed\":%s" if(form->bf_displayed then "true" else "false"))
	fprintf(port ",\"closed\":%s" if(form->bf_closed then "true" else "false"))
	fprintf(port ",\"statusMessage\":")
	boomflow_vf_write_json_string(port or(form->bf_msg ""))
	fprintf(port ",\"defaultButton\":")
	if(form->bf_defaultButton then
		boomflow_vf_write_json_string(port form->bf_defaultButton)
	else
		fprintf(port "null")
	)
	fprintf(port ",\"activeTab\":")
	if(form->bf_activeTab then
		boomflow_vf_write_json_string(port form->bf_activeTab)
	else
		fprintf(port "null")
	)

	; fields
	fprintf(port ",\"fields\":{")
	first = t
	pairs = tableToList(form->bf_fields)
	foreach(pair pairs
		k = car(pair)
		v = cadr(pair)
		when(listp(v) && car(v) == 'bfv
			rawName = or(form->bf_fieldNames[k] k)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_write_json_string(port rawName)
			fprintf(port ":")
			boomflow_vf_write_json_value(port cadr(v))
		)
	)
	fprintf(port "}")

	; editable
	fprintf(port ",\"editable\":{")
	first = t
	pairs = tableToList(form->bf_editable)
	foreach(pair pairs
		k = car(pair)
		v = cadr(pair)
		when(listp(v) && car(v) == 'bfv
			rawName = or(form->bf_fieldNames[k] k)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_write_json_string(port rawName)
			fprintf(port ":%s" if(cadr(v) then "true" else "false"))
		)
	)
	fprintf(port "}")

	; visible
	fprintf(port ",\"visible\":{")
	first = t
	pairs = tableToList(form->bf_visible)
	foreach(pair pairs
		k = car(pair)
		v = cadr(pair)
		when(listp(v) && car(v) == 'bfv
			rawName = or(form->bf_fieldNames[k] k)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_write_json_string(port rawName)
			fprintf(port ":%s" if(cadr(v) then "true" else "false"))
		)
	)
	fprintf(port "}")

	; decimals
	fprintf(port ",\"decimals\":{")
	first = t
	when(form->bf_decimals
		pairs = tableToList(form->bf_decimals)
		foreach(pair pairs
			k = car(pair)
			v = cadr(pair)
			when(listp(v) && car(v) == 'bfv && fixp(cadr(v))
				rawName = or(form->bf_fieldNames[k] k)
				unless(first fprintf(port ","))
				first = nil
				boomflow_vf_write_json_string(port rawName)
				fprintf(port ":%d" cadr(v))
			)
		)
	)
	fprintf(port "}")

	; popups
	fprintf(port ",\"popups\":{")
	first = t
	pairs = tableToList(form->bf_popups)
	foreach(pair pairs
		k = car(pair)
		v = cadr(pair)
		when(listp(v) && car(v) == 'bfp
			rawName = or(form->bf_fieldNames[k] k)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_write_json_string(port rawName)
			fprintf(port ":[")
			let((pFirst)
				pFirst = t
				foreach(opt cadr(v)
					unless(pFirst fprintf(port ","))
					pFirst = nil
					fprintf(port "{\"label\":")
					boomflow_vf_write_json_string(port car(opt))
					fprintf(port ",\"value\":")
					boomflow_vf_write_json_string(port cadr(opt))
					fprintf(port "}")
				)
			)
			fprintf(port "]")
		)
	)
	fprintf(port "}")

	; lists
	fprintf(port ",\"lists\":{")
	first = t
	pairs = tableToList(form->bf_lists)
	foreach(pair pairs
		k = car(pair)
		v = cadr(pair)
		when(listp(v) && car(v) == 'bfl
			rawName = or(form->bf_fieldNames[k] k)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_write_json_string(port rawName)
			fprintf(port ":")
			boomflow_vf_write_json_string_array(port cadr(v))
		)
	)
	fprintf(port "}")

	; listSelections
	fprintf(port ",\"listSelections\":{")
	first = t
	pairs = tableToList(form->bf_listSel)
	foreach(pair pairs
		k = car(pair)
		v = cadr(pair)
		when(listp(v) && car(v) == 'bfs
			rawName = or(form->bf_fieldNames[k] k)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_write_json_string(port rawName)
			fprintf(port ":")
			boomflow_vf_write_json_string_array(port cadr(v))
		)
	)
	fprintf(port "}")

	fprintf(port "}")
	t
)
)

procedure( boomflow_vf_export_snapshot(outJsonPath activeFormId okFlag errorMsg @optional passwordStatus launchMode launchedCommand)
prog((st port first idx fid form textPath)
	st = boomflow_vf_ensure_state()
	port = outfile(outJsonPath "w")
	unless(port
		return("VF_ERROR:Failed to write snapshot file.")
	)

	fprintf(port "{")
	fprintf(port "\"ok\":%s" if(okFlag then "true" else "false"))
	fprintf(port ",\"error\":")
	if(errorMsg && errorMsg != "" then
		boomflow_vf_write_json_string(port errorMsg)
	else
		fprintf(port "null")
	)
	fprintf(port ",\"passwordStatus\":")
	if(passwordStatus && passwordStatus != "" then
		boomflow_vf_write_json_string(port passwordStatus)
	else
		fprintf(port "null")
	)
	fprintf(port ",\"launchMode\":")
	if(launchMode && launchMode != "" then
		boomflow_vf_write_json_string(port launchMode)
	else
		fprintf(port "null")
	)
	fprintf(port ",\"launchedCommand\":")
	if(launchedCommand && launchedCommand != "" then
		boomflow_vf_write_json_string(port launchedCommand)
	else
		fprintf(port "null")
	)
	fprintf(port ",\"activeFormId\":")
	if(activeFormId && activeFormId != "" then
		boomflow_vf_write_json_string(port activeFormId)
	else
		fprintf(port "null")
	)

	; registeredCommands
	fprintf(port ",\"registeredCommands\":[")
	first = t
	foreach(item reverse(st->registeredCmds)
		unless(first fprintf(port ","))
		first = nil
		fprintf(port "{\"command\":")
		boomflow_vf_write_json_string(port car(item))
		fprintf(port ",\"function\":")
		boomflow_vf_write_json_string(port cadr(item))
		fprintf(port ",\"cmdType\":")
		boomflow_vf_write_json_string(port or(caddr(item) "general"))
		fprintf(port "}")
	)
	fprintf(port "]")

	; notices
	fprintf(port ",\"notices\":[")
	first = t
	foreach(item reverse(st->notices)
		unless(first fprintf(port ","))
		first = nil
		fprintf(port "{\"level\":")
		boomflow_vf_write_json_string(port car(item))
		fprintf(port ",\"message\":")
		boomflow_vf_write_json_string(port cadr(item))
		fprintf(port "}")
	)
	fprintf(port "]")

	; forms (all displayed forms + explicit activeFormId even if closed during this call)
	fprintf(port ",\"forms\":[")
	first = t
	idx = 0
	foreach(fid st->formOrder
		form = st->forms[fid]
		when(boomflow_vf_is_vform(form) && (form->bf_displayed || fid == activeFormId)
			idx = idx + 1
			textPath = sprintf(nil "%s.form_%d.txt" outJsonPath idx)
			unless(first fprintf(port ","))
			first = nil
			boomflow_vf_export_form_json(port form textPath)
		)
	)
	fprintf(port "]")
	fprintf(port "}\n")
	close(port)
	return(outJsonPath)
)
)

procedure( boomflow_vf_invoke_callback(form)
prog((cb cbSym ret)
	cb = form->bf_callback
	unless(cb
		return(list(t nil))
	)
	cond(
		(symbolp(cb)
			ret = errset(funcall(cb form) t)
		)
		(stringp(cb)
			if(nindex(cb "(") then
				ret = errset(evalstring(cb) t)
			else
				cbSym = stringToSymbol(cb)
				ret = errset(funcall(cbSym form) t)
			)
		)
		(t
			ret = errset(funcall(cb form) t)
		)
	)
	if(ret then
		return(list(t nil))
	else
		return(list(nil sprintf(nil "%L" errset.errset)))
	)
)
)

procedure( boomflow_vf_sync_field(formId fieldName value)
let((st form)
	st = boomflow_vf_ensure_state()
	form = st->forms[formId]
	when(boomflow_vf_is_vform(form)
		boomflow_vf_set_field_internal(form fieldName value)
	)
	t
)
)

procedure( boomflow_vf_sync_list_sel(formId fieldName selItems)
let((st form)
	st = boomflow_vf_ensure_state()
	form = st->forms[formId]
	when(boomflow_vf_is_vform(form)
		boomflow_vf_list_set_sel_raw(form fieldName if(listp(selItems) then selItems else nil))
	)
	t
)
)

procedure( boomflow_vf_latest_open_form_id(st)
let((found fid form)
	found = nil
	foreach(fid st->formOrder
		form = st->forms[fid]
		when(boomflow_vf_is_vform(form) && form->bf_displayed && !form->bf_closed
			found = fid
		)
	)
	found
)
)

procedure( boomflow_vf_classify_password_error(errStr)
let((low)
	low = lowerCase(boomflow_vf_to_str(errStr))
	cond(
		(rexMatchp("password required" low) "required")
		(rexMatchp("wrong password" low) "wrong")
		(rexMatchp("invalid password" low) "wrong")
		(rexMatchp("bad password" low) "wrong")
		(t nil)
	)
)
)

procedure( boomflow_vf_load_file(filePath loadKind password)
	cond(
		(loadKind == "context"
			errset(loadContext(filePath) t)
		)
		(stringp(password) && password != ""
			errset(load(filePath password) t)
		)
		(loadKind == "encrypted"
			errset(load(filePath) t)
		)
		(getd('boomflow_load_skill_quiet)
			errset(boomflow_load_skill_quiet(filePath) t)
		)
		(t
			errset(load(filePath) t)
		)
	)
)

procedure( boomflow_vf_find_cmd(cmds needle byField)
prog((low item cand)
	unless(stringp(needle) && needle != ""
		return(nil)
	)
	low = lowerCase(needle)
	foreach(item cmds
		cand = if(byField == 'cmd then car(item) else cadr(item))
		when(stringp(cand) && lowerCase(cand) == low
			return(item)
		)
	)
	return(nil)
)
)

procedure( boomflow_vf_find_allegro_cmd(needle)
prog((allCmds low item)
	unless(stringp(needle) && needle != "" && isCallable('axlCmdList)
		return(nil)
	)
	allCmds = errset(axlCmdList() t)
	allCmds = if(allCmds then car(allCmds) else nil)
	low = lowerCase(needle)
	foreach(item allCmds
		when(listp(item) && stringp(car(item)) && lowerCase(car(item)) == low
			return(list(car(item) or(cadr(item) "") "general"))
		)
	)
	return(nil)
)
)

procedure( boomflow_vf_post_native_cmd(cmdName fnName)
	cond(
		(stringp(cmdName) && cmdName != ""
			if(isCallable('axlShellPost) then
				errset(axlShellPost(cmdName) t)
			else
				errset(axlShell(cmdName) t)
			)
		)
		(stringp(fnName) && fnName != ""
			if(isCallable('axlShellPost) then
				errset(axlShellPost(sprintf(nil "skill (%s)" fnName)) t)
			else
				errset(funcall(stringToSymbol(fnName)) t)
			)
		)
		(t nil)
	)
)

procedure( boomflow_vf_launch(filePath sourceDir loadKind password requestedCmd requestedEntry fallbackEntry execMode outJsonPath)
prog((st loadRet loadErr runRet fnSym okFlag errMsg activeId fid oldForm
      cmdBefore cmdAfter hookedCmdReg cmds openedDuringLoad
      chosen targetCmd targetFn targetCmdType useNative
      launchMode launchedCommand pwdStatus errStr)
	st = boomflow_vf_ensure_state()
	st->currentSourceDir = sourceDir
	st->registeredCmds = nil
	st->notices = nil
	st->lastError = nil

	; Close & purge all stale virtual forms from previous launches so each script starts clean
	boomflow_vf_purge_forms(st)
	when(st->lastLaunchMode == "native_allegro" && isCallable('axlCancelEnterFun)
		errset(axlCancelEnterFun() t)
	)
	st->lastLaunchMode = nil
	st->lastNativeCmd = nil

	; Ensure sourceDir is searchable for helper .il / .form files
	when(sourceDir && stringp(sourceDir) && sourceDir != ""
		let((sp normDir)
			normDir = axlOSSlash(sourceDir)
			sp = getSkillPath()
			when(listp(sp) && !member(normDir sp)
				setSkillPath(cons(normDir sp))
			)
		)
	)

	; Snapshot Allegro command table before load
	cmdBefore = if(isCallable('axlCmdList) then car(errset(axlCmdList() t)) else nil)

	; Temporarily hook axlCmdRegister (not write-protected in Allegro) so even
	; encrypted .il / .ile files reveal their registered commands and ?cmdType
	hookedCmdReg = nil
	when(isCallable('axlCmdRegister) && isCallable('putd) && isCallable('getFnWriteProtect)
		unless(getFnWriteProtect('axlCmdRegister)
			let((curFn hookFn)
				curFn = getd('axlCmdRegister)
				hookFn = getd('boomflow_vf_hooked_cmd_register)
				when(curFn && hookFn && curFn != hookFn
					boomflow_vf_orig_cmd_reg = curFn
					when(errset(putd('axlCmdRegister hookFn) t)
						hookedCmdReg = t
					)
				)
			)
		)
	)

	okFlag = t
	errMsg = ""
	loadRet = boomflow_vf_load_file(filePath loadKind password)
	loadErr = if(loadRet then nil else errset.errset)

	; Always restore native axlCmdRegister immediately after load
	when(hookedCmdReg && boundp('boomflow_vf_orig_cmd_reg) && boomflow_vf_orig_cmd_reg
		errset(putd('axlCmdRegister boomflow_vf_orig_cmd_reg) t)
	)

	unless(loadRet
		okFlag = nil
		errStr = sprintf(nil "%L" loadErr)
		pwdStatus = boomflow_vf_classify_password_error(errStr)
		if(pwdStatus then
			return(boomflow_vf_export_snapshot(outJsonPath nil nil errStr pwdStatus "password_required" ""))
		else
			errMsg = sprintf(nil "Load failed: %s" errStr)
			return(boomflow_vf_export_snapshot(outJsonPath nil nil errMsg nil "error" ""))
		)
	)

	; Capture any commands newly added to Allegro's command table (covers .cxt & edge cases)
	when(isCallable('axlCmdList)
		cmdAfter = car(errset(axlCmdList() t))
		when(listp(cmdAfter)
			foreach(entry cmdAfter
				when(listp(entry) && stringp(car(entry)) && !member(entry cmdBefore)
					boomflow_vf_record_cmd(car(entry) or(cadr(entry) "") "general")
				)
			)
		)
	)

	cmds = reverse(st->registeredCmds)
	openedDuringLoad = boomflow_vf_latest_open_form_id(st)

	; 1. If load() itself already opened a virtual form and no explicit command was requested, done!
	when(openedDuringLoad &&
		 (!stringp(requestedCmd) || requestedCmd == "") &&
		 (!stringp(requestedEntry) || requestedEntry == "" || requestedEntry == "__auto__" || requestedEntry == "__top_level__")
		return(boomflow_vf_export_snapshot(outJsonPath openedDuringLoad t "" nil "virtual_form" ""))
	)

	; 2. Explicit top-level-only mode
	when(requestedEntry == "__top_level__"
		launchMode = if(openedDuringLoad then "virtual_form" else "executed")
		return(boomflow_vf_export_snapshot(outJsonPath openedDuringLoad t "" nil launchMode ""))
	)

	; 3. Resolve which command/function to run (Virtual Allegro auto-resolution)
	chosen = nil
	targetCmd = ""
	targetFn = ""
	targetCmdType = "general"

	cond(
		; Explicit command clicked by user (e.g. from multi-command bar)
		(stringp(requestedCmd) && requestedCmd != ""
			chosen = or(boomflow_vf_find_cmd(cmds requestedCmd 'cmd)
						boomflow_vf_find_allegro_cmd(requestedCmd)
						list(requestedCmd or(requestedEntry "") "general"))
		)
		; Explicit entry function chosen
		(stringp(requestedEntry) && requestedEntry != "" && requestedEntry != "__auto__"
			chosen = or(boomflow_vf_find_cmd(cmds requestedEntry 'fn)
						boomflow_vf_find_cmd(cmds requestedEntry 'cmd)
						list("" requestedEntry "general"))
		)
		; Auto mode: exactly 1 command registered -> run it immediately!
		(length(cmds) == 1
			chosen = car(cmds)
		)
		; Auto mode: multiple commands registered
		(length(cmds) > 1
			; For plain-text virtual-form scripts where static analyzer found a clear primary UI command, auto-open it!
			if(execMode != "native" && loadKind == "plain" && stringp(fallbackEntry) && fallbackEntry != "" && fallbackEntry != "__top_level__" then
				chosen = or(boomflow_vf_find_cmd(cmds fallbackEntry 'fn)
							boomflow_vf_find_cmd(cmds fallbackEntry 'cmd))
				unless(chosen
					return(boomflow_vf_export_snapshot(outJsonPath nil t "" nil "choose_command" ""))
				)
			else
				return(boomflow_vf_export_snapshot(outJsonPath nil t "" nil "choose_command" ""))
			)
		)
		; Auto mode: no axlCmdRegister commands -> try fallback command or zero-arg entry if defined
		(t
			when(stringp(fallbackEntry) && fallbackEntry != "" && fallbackEntry != "__top_level__"
				chosen = boomflow_vf_find_allegro_cmd(fallbackEntry)
				unless(chosen
					fnSym = stringToSymbol(fallbackEntry)
					when(getd(fnSym)
						chosen = list("" fallbackEntry "general")
					)
				)
			)
		)
	)

	unless(chosen
		launchMode = if(loadKind != "plain" then "native_allegro" else "executed")
		return(boomflow_vf_export_snapshot(outJsonPath openedDuringLoad t "" nil launchMode ""))
	)

	targetCmd = or(car(chosen) "")
	targetFn = or(cadr(chosen) "")
	targetCmdType = or(caddr(chosen) "general")
	launchedCommand = if(targetCmd != "" then targetCmd else targetFn)

	; Use native Allegro command queue (axlShellPost) for:
	;   - encrypted / .cxt scripts
	;   - explicit native mode
	;   - ?cmdType "interactive" commands (axlSelect / axlEnterPoint / right-click menus)
	useNative = (execMode == "native") || (loadKind != "plain") || (lowerCase(targetCmdType) == "interactive")

	if(useNative then
		runRet = boomflow_vf_post_native_cmd(targetCmd targetFn)
		if(runRet then
			st->lastLaunchMode = "native_allegro"
			st->lastNativeCmd = launchedCommand
			boomflow_vf_record_notice("info" sprintf(nil "Dispatched '%s' to Allegro native command loop." launchedCommand))
			return(boomflow_vf_export_snapshot(outJsonPath nil t "" nil "native_allegro" launchedCommand))
		else
			okFlag = nil
			errMsg = sprintf(nil "Failed to invoke '%s' in Allegro: %L" launchedCommand errset.errset)
			return(boomflow_vf_export_snapshot(outJsonPath nil nil errMsg nil "error" launchedCommand))
		)
	else
		fnSym = if(targetFn != "" then stringToSymbol(targetFn) else nil)
		if(fnSym && getd(fnSym) then
			runRet = errset(funcall(fnSym) t)
			unless(runRet
				okFlag = nil
				errMsg = sprintf(nil "Entry '%s' failed: %L" launchedCommand errset.errset)
			)
		else
			if(targetCmd != "" then
				runRet = boomflow_vf_post_native_cmd(targetCmd "")
				if(runRet then
					st->lastLaunchMode = "native_allegro"
					st->lastNativeCmd = targetCmd
					return(boomflow_vf_export_snapshot(outJsonPath nil t "" nil "native_allegro" targetCmd))
				else
					okFlag = nil
					errMsg = sprintf(nil "Command '%s' failed to start in Allegro." targetCmd)
				)
			else
				okFlag = nil
				errMsg = sprintf(nil "Entry function '%s' is not defined after loading script." targetFn)
			)
		)
	)

	activeId = boomflow_vf_latest_open_form_id(st)
	launchMode = cond(
		(!okFlag "error")
		(activeId "virtual_form")
		(t "executed")
	)
	st->lastLaunchMode = launchMode
	return(boomflow_vf_export_snapshot(outJsonPath activeId okFlag errMsg nil launchMode launchedCommand))
)
)

procedure( boomflow_vf_dispatch(formId syncFilePath curField curValue curValueInt doneState outJsonPath)
prog((st form cbRes okFlag errMsg nextActiveId)
	st = boomflow_vf_ensure_state()
	st->notices = nil
	form = st->forms[formId]
	unless(boomflow_vf_is_vform(form)
		return(boomflow_vf_export_snapshot(outJsonPath nil nil sprintf(nil "Virtual form '%s' not found." formId)))
	)

	when(syncFilePath && stringp(syncFilePath) && isFile(syncFilePath)
		errset(load(syncFilePath) t)
	)

	form->curField = if(curField && curField != "" then curField else nil)
	form->curValue = curValue
	form->curValueInt = curValueInt
	form->doneState = if(fixp(doneState) then doneState else 0)

	when(form->curField
		boomflow_vf_set_field_internal(form form->curField curValue)
	)

	cbRes = boomflow_vf_invoke_callback(form)
	okFlag = car(cbRes)
	errMsg = cadr(cbRes)

	; If caller requested close (doneState == 3) and callback did not close it, close automatically
	when(form->doneState == 3 && !form->bf_closed
		form->bf_closed = t
		form->bf_displayed = nil
		boomflow_vf_emit_form_event("closed" form)
		boomflow_vf_release_form_sym(form)
	)

	nextActiveId = formId
	when(form->bf_closed
		let((other)
			other = boomflow_vf_latest_open_form_id(st)
			if(other then
				nextActiveId = other
			else
				nextActiveId = nil
			)
		)
	)
	let((snapPath)
		snapPath = boomflow_vf_export_snapshot(outJsonPath nextActiveId okFlag errMsg)
		when(form->bf_closed
			boomflow_vf_prune_closed_forms(st)
		)
		return(snapPath)
	)
)
)

procedure( boomflow_vf_cleanup_session(@optional outJsonPath)
let((st)
	st = boomflow_vf_ensure_state()
	boomflow_vf_purge_forms(st)
	when(st->lastLaunchMode == "native_allegro" && isCallable('axlCancelEnterFun)
		errset(axlCancelEnterFun() t)
	)
	st->registeredCmds = nil
	st->notices = nil
	st->lastError = nil
	st->currentSourceDir = nil
	st->depRewrites = makeTable('bfVfDepRewrites nil)
	st->lastLaunchMode = nil
	st->lastNativeCmd = nil
	if(stringp(outJsonPath) && outJsonPath != "" then
		boomflow_vf_export_snapshot(outJsonPath nil t "")
	else
		t
	)
)
)

procedure( boomflow_vf_close_all(outJsonPath)
	boomflow_vf_cleanup_session(outJsonPath)
)
