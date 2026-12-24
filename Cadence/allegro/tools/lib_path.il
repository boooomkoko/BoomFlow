; ============================================================================
; BoomFlow Allegro Library Path Manager
; File: Cadence/allegro/tools/lib_path.il
; Ported & hardened from legacy Set_libpath SKILL script.
;
; Improvements over legacy script:
;   - Uses axlGetVariableList() safely across ALL return types:
;     multi-entry list, single-entry string (Allegro returns string instead of
;     1-element list), boolean t (empty/flag variable in SPB 16.6-25.1 env),
;     nil (unset), or malformed/improper lists
;   - Single boomflow_lp_* namespace, zero global variable leaks, zero .form files
;   - Preserves original path casing (case-insensitive dedupe on Windows)
;   - Properly quotes space-containing paths when saving via axlSetVariableFile
;   - NEVER wipes steppath/devpath when updating psmpath/padpath
;   - Respects session vs persistent ENV mode for ALL operations (add/delete/reorder)
;   - Reports live directory existence (exists) for each path entry
;   - Supports optional file-backed JSON output & CP_ACP file input for lossless
;     non-ASCII / Chinese path handling and unbounded path list sizes
;   - Supports session backup & restore (boomflow_LibPath_RestoreBackup)
;   - Compatible with Cadence SPB 16.6 - 25.1 (Pure ASCII SKILL)
; ============================================================================

unless(boundp('boomflow_lp_state)
	defvar(boomflow_lp_state ncons(nil))
)

; -- Helpers -----------------------------------------------------------------

procedure( boomflow_lp_json_escape(str)
let((out ch len i)
	if(!stringp(str) then
		""
	else
		out = ""
		len = strlen(str)
		for(i 1 len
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

procedure( boomflow_lp_json_str(str)
	sprintf(nil "\"%s\"" boomflow_lp_json_escape(str))
)

procedure( boomflow_lp_write_json_str(port str)
	fprintf(port "\"%s\"" boomflow_lp_json_escape(str))
)

procedure( boomflow_lp_valid_var_p(varName)
	and(
		stringp(varName)
		member(lowerCase(varName) '("psmpath" "padpath" "steppath" "devpath")) != nil
	)
)

procedure( boomflow_lp_trim(str)
let((s len)
	if(!stringp(str) then
		""
	else
		s = str
		len = strlen(s)
		while(len > 0 && member(substring(s 1 1) '(" " "\t" "\r" "\n"))
			s = substring(s 2)
			len = strlen(s)
		)
		while(len > 0 && member(substring(s len 1) '(" " "\t" "\r" "\n"))
			s = substring(s 1 len - 1)
			len = strlen(s)
		)
		s
	)
)
)

procedure( boomflow_lp_normalize_path(rawPath)
let((p len)
	if(!stringp(rawPath) then
		""
	else
		p = boomflow_lp_trim(rawPath)
		len = strlen(p)
		when(len >= 2 && substring(p 1 1) == "\"" && substring(p len 1) == "\""
			p = boomflow_lp_trim(substring(p 2 len - 2))
		)
		when(p != ""
			p = axlOSSlash(p)
		)
		p
	)
)
)

procedure( boomflow_lp_split_quoted(str)
let((len i ch inQuote cur tokens)
	tokens = nil
	when(stringp(str) && str != ""
		len = strlen(str)
		inQuote = nil
		cur = ""
		for(i 1 len
			ch = substring(str i 1)
			cond(
				(ch == "\""
					inQuote = !inQuote
				)
				(!inQuote && member(ch '(" " "\t" "\r" "\n"))
					when(cur != ""
						tokens = cons(cur tokens)
						cur = ""
					)
				)
				(t
					cur = strcat(cur ch)
				)
			)
		)
		when(cur != ""
			tokens = cons(cur tokens)
		)
	)
	reverse(tokens)
)
)

procedure( boomflow_lp_is_token_path(p)
	if(!stringp(p) || p == "" then
		t
	else
		; Anything without a drive root (e.g. C:/) or UNC/POSIX root (/) is a relative/env token path
		!or(
			rexMatchp("^[a-zA-Z]:[/\\\\]" p)
			rexMatchp("^[/\\\\]" p)
		)
	)
)

procedure( boomflow_lp_path_exists(p)
let((designDir candidate)
	cond(
		(!stringp(p) || p == "" nil)
		(rexMatchp("^\\$" p) t)
		(car(errset(isDir(p) nil)) == t t)
		(boomflow_lp_is_token_path(p)
			designDir = car(errset(getWorkingDir() nil))
			if(stringp(designDir) && designDir != "" then
				candidate = strcat(axlOSSlash(designDir) "/" p)
				car(errset(isDir(candidate) nil)) == t
			else
				nil
			)
		)
		(t nil)
	)
)
)

; Cadence Allegro axlGetVariableList() returns:
;   - list of strings when >= 2 items are set
;   - a single string (NOT a 1-element list) when exactly 1 item is set
;   - boolean t when set with an empty value / flag (e.g. "set steppath" in env)
;   - nil when unset
procedure( boomflow_lp_read_list(varName)
let((hasListFn rawVal cur item cleaned trimmed)
	hasListFn = getd('axlGetVariableList) != nil
	rawVal = if(hasListFn then
		car(errset(axlGetVariableList(varName) nil))
	else
		car(errset(axlGetVariable(varName) nil))
	)
	cleaned = nil
	cond(
		(dtpr(rawVal)
			cur = rawVal
			while(dtpr(cur)
				item = car(cur)
				when(stringp(item)
					trimmed = boomflow_lp_trim(item)
					when(trimmed != ""
						cleaned = cons(trimmed cleaned)
					)
				)
				cur = cdr(cur)
			)
		)
		(stringp(rawVal)
			if(hasListFn then
				trimmed = boomflow_lp_trim(rawVal)
				when(trimmed != ""
					cleaned = cons(trimmed cleaned)
				)
			else
				foreach(tok boomflow_lp_split_quoted(rawVal)
					trimmed = boomflow_lp_trim(tok)
					when(trimmed != ""
						cleaned = cons(trimmed cleaned)
					)
				)
			)
		)
		(t
			nil
		)
	)
	reverse(cleaned)
)
)

procedure( boomflow_lp_var_str(varName)
let((raw)
	raw = car(errset(axlGetVariable(varName) nil))
	cond(
		(stringp(raw) boomflow_lp_trim(raw))
		(dtpr(raw) && stringp(car(raw)) boomflow_lp_trim(car(raw)))
		(t "")
	)
)
)

procedure( boomflow_lp_resolve_env_file()
let((dir pcbEnv homeDir)
	dir = boomflow_lp_var_str("localenv")
	when(dir == ""
		pcbEnv = car(errset(getShellEnvVar("ALLEGRO_PCBENV") nil))
		when(stringp(pcbEnv)
			dir = boomflow_lp_trim(pcbEnv)
		)
	)
	when(dir == ""
		homeDir = car(errset(getShellEnvVar("HOME") nil))
		when(stringp(homeDir) && boomflow_lp_trim(homeDir) != ""
			homeDir = axlOSSlash(boomflow_lp_trim(homeDir))
			while(strlen(homeDir) > 3 && substring(homeDir strlen(homeDir) 1) == "/"
				homeDir = substring(homeDir 1 strlen(homeDir) - 1)
			)
			dir = strcat(homeDir "/pcbenv")
		)
	)
	if(dir != "" then
		dir = axlOSSlash(dir)
		while(strlen(dir) > 3 && substring(dir strlen(dir) 1) == "/"
			dir = substring(dir 1 strlen(dir) - 1)
		)
		strcat(dir "/env")
	else
		""
	)
)
)

procedure( boomflow_lp_design_name()
let((dName)
	dName = car(errset(axlDBGetDesign()->name nil))
	unless(stringp(dName) && dName != ""
		dName = car(errset(axlCurrentDesign() nil))
	)
	if(stringp(dName) then dName else "")
)
)

procedure( boomflow_lp_dedupe_paths(pathList)
let((seen key result cur p)
	seen = makeTable("bf_lp_seen" nil)
	result = nil
	cur = pathList
	while(dtpr(cur)
		p = car(cur)
		when(stringp(p) && p != ""
			key = lowerCase(p)
			; Strip trailing slash only for dedupe comparison (keep drive root like C:/)
			when(strlen(key) > 3 && substring(key strlen(key) 1) == "/"
				key = substring(key 1 strlen(key) - 1)
			)
			unless(seen[key]
				seen[key] = t
				result = cons(p result)
			)
		)
		cur = cdr(cur)
	)
	reverse(result)
)
)

procedure( boomflow_lp_format_env_value(pathList)
let((parts cur p)
	parts = nil
	cur = pathList
	while(dtpr(cur)
		p = car(cur)
		when(stringp(p) && p != ""
			if(nindex(p " ") then
				parts = cons(sprintf(nil "\"%s\"" p) parts)
			else
				parts = cons(p parts)
			)
		)
		cur = cdr(cur)
	)
	buildString(reverse(parts) " ")
)
)

procedure( boomflow_lp_read_lines_file(inFilePath)
let((port line norm items)
	items = nil
	when(stringp(inFilePath) && isFile(inFilePath)
		port = car(errset(infile(inFilePath) nil))
		when(port
			while(gets(line port)
				norm = boomflow_lp_normalize_path(line)
				when(norm != ""
					items = cons(norm items)
				)
			)
			close(port)
		)
	)
	reverse(items)
)
)

procedure( boomflow_lp_save_backup()
	boomflow_lp_state->backup = list(
		list("psmpath" boomflow_lp_read_list("psmpath"))
		list("padpath" boomflow_lp_read_list("padpath"))
		list("steppath" boomflow_lp_read_list("steppath"))
		list("devpath" boomflow_lp_read_list("devpath"))
	)
	t
)

procedure( boomflow_lp_apply_var(varName pathList persistEnv)
let((deduped okSession okEnv formatted)
	deduped = boomflow_lp_dedupe_paths(pathList)
	okEnv = t
	when(persistEnv
		formatted = boomflow_lp_format_env_value(deduped)
		if(deduped then
			if(getd('axlSetVariableFile) then
				okEnv = car(errset(axlSetVariableFile(varName formatted) nil))
			else
				okEnv = nil
			)
		else
			if(getd('axlUnsetVariableFile) then
				okEnv = car(errset(axlUnsetVariableFile(varName) nil))
			else
				if(getd('axlSetVariableFile) then
					okEnv = car(errset(axlSetVariableFile(varName "") nil))
				else
					okEnv = nil
				)
			)
		)
	)
	; Apply in-session state after env write so space-containing single paths
	; and empty unsets stay exact in the live Allegro session.
	okSession = if(deduped then
		car(errset(axlSetVariable(varName deduped) nil))
	else
		errset(axlUnsetVariable(varName) nil)
		t
	)
	and(okSession != nil okEnv != nil)
)
)

procedure( boomflow_lp_write_entries_json(port varName)
let((items firstItem isRel exists cur p)
	items = boomflow_lp_read_list(varName)
	fprintf(port "[")
	firstItem = t
	cur = items
	while(dtpr(cur)
		p = car(cur)
		unless(firstItem
			fprintf(port ",")
		)
		firstItem = nil
		isRel = boomflow_lp_is_token_path(p)
		exists = boomflow_lp_path_exists(p)
		fprintf(port "{\"path\":")
		boomflow_lp_write_json_str(port p)
		fprintf(port ",\"exists\":%s,\"isRelative\":%s}"
			if(exists then "true" else "false")
			if(isRel then "true" else "false")
		)
		cur = cdr(cur)
	)
	fprintf(port "]")
	t
)
)

procedure( boomflow_lp_write_snapshot_port(port)
let((envFile designName hasBackup)
	envFile = boomflow_lp_resolve_env_file()
	designName = boomflow_lp_design_name()
	hasBackup = boomflow_lp_state->backup != nil
	fprintf(port "{\"ok\":true,\"designName\":")
	boomflow_lp_write_json_str(port designName)
	fprintf(port ",\"envFile\":")
	boomflow_lp_write_json_str(port envFile)
	fprintf(port ",\"hasBackup\":%s,\"paths\":{\"psmpath\":" if(hasBackup then "true" else "false"))
	boomflow_lp_write_entries_json(port "psmpath")
	fprintf(port ",\"padpath\":")
	boomflow_lp_write_entries_json(port "padpath")
	fprintf(port ",\"steppath\":")
	boomflow_lp_write_entries_json(port "steppath")
	fprintf(port ",\"devpath\":")
	boomflow_lp_write_entries_json(port "devpath")
	fprintf(port "}}")
	t
)
)

procedure( boomflow_lp_entries_json(varName)
let((items jsonItems isRel exists cur p)
	items = boomflow_lp_read_list(varName)
	jsonItems = nil
	cur = items
	while(dtpr(cur)
		p = car(cur)
		isRel = boomflow_lp_is_token_path(p)
		exists = boomflow_lp_path_exists(p)
		jsonItems = cons(
			strcat(
				"{\"path\":" boomflow_lp_json_str(p)
				",\"exists\":" if(exists then "true" else "false")
				",\"isRelative\":" if(isRel then "true" else "false")
				"}"
			)
			jsonItems
		)
		cur = cdr(cur)
	)
	strcat("[" buildString(reverse(jsonItems) ",") "]")
)
)

procedure( boomflow_lp_snapshot_json()
let((envFile designName hasBackup)
	envFile = boomflow_lp_resolve_env_file()
	designName = boomflow_lp_design_name()
	hasBackup = boomflow_lp_state->backup != nil
	strcat(
		"{\"ok\":true,\"designName\":" boomflow_lp_json_str(designName)
		",\"envFile\":" boomflow_lp_json_str(envFile)
		",\"hasBackup\":" if(hasBackup then "true" else "false")
		",\"paths\":{\"psmpath\":" boomflow_lp_entries_json("psmpath")
		",\"padpath\":" boomflow_lp_entries_json("padpath")
		",\"steppath\":" boomflow_lp_entries_json("steppath")
		",\"devpath\":" boomflow_lp_entries_json("devpath")
		"}}"
	)
)
)

procedure( boomflow_lp_emit_snapshot(@optional outFilePath)
prog((port outStr)
	when(stringp(outFilePath) && outFilePath != ""
		port = car(errset(outfile(outFilePath "w") nil))
		unless(port
			return("{\"ok\":false,\"error\":\"Failed to open library path snapshot output file.\"}")
		)
		boomflow_lp_write_snapshot_port(port)
		fprintf(port "\n")
		close(port)
		return("{\"ok\":true}")
	)
	when(getd('outstring) && getd('getOutstring)
		port = car(errset(outstring() nil))
		when(port
			boomflow_lp_write_snapshot_port(port)
			outStr = or(car(errset(getOutstring(port) nil)) "")
			errset(close(port) nil)
			return(outStr)
		)
	)
	return(boomflow_lp_snapshot_json())
)
)

procedure( boomflow_lp_parse_bool(val)
	and(val != nil val != 0 val != "false" val != "0")
)

procedure( boomflow_lp_parse_target_vars(varsEncoded)
let((varTokens addedVars cur tok)
	varTokens = if(stringp(varsEncoded) then parseString(varsEncoded ",;| ") else nil)
	addedVars = nil
	cur = varTokens
	while(dtpr(cur)
		tok = car(cur)
		when(boomflow_lp_valid_var_p(tok) && !member(lowerCase(tok) addedVars)
			addedVars = cons(lowerCase(tok) addedVars)
		)
		cur = cdr(cur)
	)
	reverse(addedVars)
)
)

; -- Public Entry 1: Get All Library Paths -----------------------------------

procedure( boomflow_LibPath_GetAll(@optional outFilePath)
	boomflow_lp_emit_snapshot(outFilePath)
)

procedure( boomflow_LibPath_GetAllToFile(outFilePath)
	boomflow_lp_emit_snapshot(outFilePath)
)

; -- Public Entry 2: Replace One Path Variable -------------------------------
; pathsEncoded: pipe-separated ("|") list of paths (preserves spaces & case)

procedure( boomflow_LibPath_SetVar(varName pathsEncoded persistEnv @optional outFilePath)
prog((key rawTokens cleaned doPersist cur norm)
	unless(boomflow_lp_valid_var_p(varName)
		return("{\"ok\":false,\"error\":\"Invalid library path variable name.\"}")
	)
	key = lowerCase(varName)
	doPersist = boomflow_lp_parse_bool(persistEnv)

	boomflow_lp_save_backup()

	cleaned = nil
	when(stringp(pathsEncoded) && pathsEncoded != ""
		rawTokens = parseString(pathsEncoded "|")
		cur = rawTokens
		while(dtpr(cur)
			norm = boomflow_lp_normalize_path(car(cur))
			when(norm != ""
				cleaned = cons(norm cleaned)
			)
			cur = cdr(cur)
		)
	)
	cleaned = reverse(cleaned)

	boomflow_lp_apply_var(key cleaned doPersist)
	return(boomflow_lp_emit_snapshot(outFilePath))
)
)

; -- Public Entry 2b: Replace One Path Variable from Line-Delimited File -----

procedure( boomflow_LibPath_SetVarFromFile(varName inFilePath persistEnv @optional outFilePath)
prog((key cleaned doPersist)
	unless(boomflow_lp_valid_var_p(varName)
		return("{\"ok\":false,\"error\":\"Invalid library path variable name.\"}")
	)
	unless(stringp(inFilePath) && isFile(inFilePath)
		return("{\"ok\":false,\"error\":\"Library path input file not found.\"}")
	)
	key = lowerCase(varName)
	doPersist = boomflow_lp_parse_bool(persistEnv)

	boomflow_lp_save_backup()
	cleaned = boomflow_lp_read_lines_file(inFilePath)
	boomflow_lp_apply_var(key cleaned doPersist)
	return(boomflow_lp_emit_snapshot(outFilePath))
)
)

; -- Public Entry 3: Batch Add Directory to Selected Variables ---------------
; varsEncoded: comma-separated subset of "psmpath,padpath,steppath,devpath"
; position: "prepend" (highest priority) or "append"

procedure( boomflow_LibPath_AddToVars(dirPath varsEncoded persistEnv position @optional outFilePath)
prog((normDir doPersist isAppend addedVars curList nextList cur v)
	normDir = boomflow_lp_normalize_path(dirPath)
	when(normDir == ""
		return("{\"ok\":false,\"error\":\"Directory path cannot be empty.\"}")
	)

	doPersist = boomflow_lp_parse_bool(persistEnv)
	isAppend = and(stringp(position) lowerCase(position) == "append")

	addedVars = boomflow_lp_parse_target_vars(varsEncoded)
	unless(addedVars
		return("{\"ok\":false,\"error\":\"Please select at least one target path variable.\"}")
	)

	boomflow_lp_save_backup()

	cur = addedVars
	while(dtpr(cur)
		v = car(cur)
		curList = boomflow_lp_read_list(v)
		nextList = if(isAppend then
			append(curList list(normDir))
		else
			cons(normDir curList)
		)
		boomflow_lp_apply_var(v nextList doPersist)
		cur = cdr(cur)
	)

	return(boomflow_lp_emit_snapshot(outFilePath))
)
)

; -- Public Entry 3b: Batch Add Directory from File --------------------------

procedure( boomflow_LibPath_AddToVarsFromFile(inFilePath varsEncoded persistEnv position @optional outFilePath)
prog((lines dirPath)
	unless(stringp(inFilePath) && isFile(inFilePath)
		return("{\"ok\":false,\"error\":\"Directory path input file not found.\"}")
	)
	lines = boomflow_lp_read_lines_file(inFilePath)
	dirPath = if(dtpr(lines) then car(lines) else "")
	return(boomflow_LibPath_AddToVars(dirPath varsEncoded persistEnv position outFilePath))
)
)

; -- Public Entry 4: Restore Last Session Backup -----------------------------

procedure( boomflow_LibPath_RestoreBackup(persistEnv @optional outFilePath)
prog((doPersist cur pair)
	unless(boomflow_lp_state->backup
		return("{\"ok\":false,\"error\":\"No library path backup available.\"}")
	)
	doPersist = boomflow_lp_parse_bool(persistEnv)
	cur = boomflow_lp_state->backup
	while(dtpr(cur)
		pair = car(cur)
		when(dtpr(pair)
			boomflow_lp_apply_var(car(pair) cadr(pair) doPersist)
		)
		cur = cdr(cur)
	)
	return(boomflow_lp_emit_snapshot(outFilePath))
)
)

procedure( boomflow_LibPath_RestoreBackupToFile(persistEnv outFilePath)
	boomflow_LibPath_RestoreBackup(persistEnv outFilePath)
)
