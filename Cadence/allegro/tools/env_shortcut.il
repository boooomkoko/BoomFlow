; ============================================================================
; BoomFlow Allegro ENV Shortcut Manager
; File: Cadence/allegro/tools/env_shortcut.il
;
; Capabilities:
;   - Reports live Allegro localenv / env file path / TELENV / ALLEGRO_SITE
;   - Exports active runtime funckey & alias bindings to a JSON snapshot file
;   - Applies single or batched funckey/alias set/unset operations immediately
;     in the running Allegro session via axlSetFunckey / axlSetAlias (no restart)
;   - Compatible with Cadence SPB 16.6 - 25.1 (ASCII-only SKILL, guarded APIs)
; ============================================================================

; -- Helpers -----------------------------------------------------------------

procedure( boomflow_es_json_escape(str)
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

procedure( boomflow_es_write_json_str(port str)
	fprintf(port "\"%s\"" boomflow_es_json_escape(str))
)

procedure( boomflow_es_strip_eol(line)
let((s len lastCh)
	if(!stringp(line) then
		""
	else
		s = line
		len = strlen(s)
		while(len > 0 && member(substring(s len 1) '("\n" "\r"))
			s = substring(s 1 len - 1)
			len = strlen(s)
		)
		s
	)
)
)

procedure( boomflow_es_var_str(varName)
let((raw)
	raw = car(errset(axlGetVariable(varName) nil))
	cond(
		(stringp(raw) raw)
		(listp(raw) && stringp(car(raw)) car(raw))
		(t "")
	)
)
)

procedure( boomflow_es_env_str(envName)
let((raw)
	raw = car(errset(getShellEnvVar(envName) nil))
	if(stringp(raw) then raw else "")
)
)

procedure( boomflow_es_is_funckey(key)
	if(stringp(key) && key != "" && getd('axlGetFunckey) then
		stringp(car(errset(axlGetFunckey(key) nil)))
	else
		nil
	)
)

procedure( boomflow_es_is_protected_alias(key)
	if(getd('axlIsProtectAlias) then
		car(errset(axlIsProtectAlias(key) nil)) != nil
	else
		nil
	)
)

; In Allegro 25.1+, axlIsProtectAlias(key) returns t for every funckey (internal
; guard preventing alias overwrite), even though axlSetFunckey can modify it freely.
; Only trust axlIsProtectAlias when the key is not currently bound as a funckey.
procedure( boomflow_es_is_protected(key)
	if(boomflow_es_is_funckey(key) then
		nil
	else
		boomflow_es_is_protected_alias(key)
	)
)

procedure( boomflow_es_design_name()
let((dName)
	dName = car(errset(axlDBGetDesign()->name nil))
	unless(stringp(dName) && dName != ""
		dName = car(errset(axlCurrentDesign() nil))
	)
	if(stringp(dName) then dName else "")
)
)

procedure( boomflow_es_apply_op(op key cmd)
prog((ok errMsg ret isFk)
	unless(stringp(key) && key != ""
		return(list(nil "Shortcut key cannot be empty."))
	)
	isFk = boomflow_es_is_funckey(key)
	when(!isFk && boomflow_es_is_protected_alias(key)
		return(list(nil sprintf(nil "Key '%s' is protected (read-only) in Allegro." key)))
	)
	ok = nil
	errMsg = ""
	cond(
		(op == "SET_FUNCKEY"
			; Clear any existing non-funckey alias entry sharing the same key table slot first.
			; Skip when already a funckey to avoid read-only alias warnings in SPB 25.1+.
			when(!isFk && getd('axlSetAlias)
				errset(axlSetAlias(key nil) nil)
			)
			if(getd('axlSetFunckey) then
				ret = errset(axlSetFunckey(key cmd) nil)
				ok = and(ret != nil car(ret) != nil)
			else
				errMsg = "axlSetFunckey is unavailable in this Allegro version."
			)
			unless(ok
				when(errMsg == ""
					errMsg = sprintf(nil "Failed to set funckey '%s'." key)
				)
			)
		)
		(op == "SET_ALIAS"
			when(isFk && getd('axlSetFunckey)
				errset(axlSetFunckey(key nil) nil)
			)
			if(getd('axlSetAlias) then
				ret = errset(axlSetAlias(key cmd) nil)
				ok = and(ret != nil car(ret) != nil)
			else
				errMsg = "axlSetAlias is unavailable in this Allegro version."
			)
			unless(ok
				when(errMsg == ""
					errMsg = sprintf(nil "Failed to set alias '%s'." key)
				)
			)
		)
		(op == "UNSET_FUNCKEY"
			if(isFk then
				when(getd('axlSetFunckey)
					errset(axlSetFunckey(key nil) nil)
				)
			else
				when(getd('axlSetAlias)
					errset(axlSetAlias(key nil) nil)
				)
			)
			ok = t
		)
		(op == "UNSET_ALIAS"
			if(isFk then
				when(getd('axlSetFunckey)
					errset(axlSetFunckey(key nil) nil)
				)
			else
				when(getd('axlSetAlias)
					errset(axlSetAlias(key nil) nil)
				)
			)
			ok = t
		)
		(t
			errMsg = sprintf(nil "Unsupported shortcut operation: %s" op)
		)
	)
	return(list(ok errMsg))
)
)

; -- Public Entry 1: Export Live Context + Active Funckeys & Aliases ---------
; outFilePath: absolute path where JSON context will be written

procedure( boomflow_EnvShortcut_GetContext(outFilePath)
prog((port localEnv envFile telEnv allegroSite envPcbEnv envHome designName
      fkNames aliasNames fkTable firstItem val prot)
	unless(stringp(outFilePath) && outFilePath != ""
		return("{\"ok\":false,\"error\":\"Output snapshot path is required.\"}")
	)
	port = outfile(outFilePath "w")
	unless(port
		return("{\"ok\":false,\"error\":\"Failed to open output snapshot file.\"}")
	)

	localEnv = boomflow_es_var_str("localenv")
	when(localEnv != ""
		localEnv = axlOSSlash(localEnv)
	)
	envFile = if(localEnv != "" then strcat(localEnv "/env") else "")
	telEnv = boomflow_es_var_str("TELENV")
	when(telEnv != ""
		telEnv = axlOSSlash(telEnv)
	)
	allegroSite = boomflow_es_var_str("ALLEGRO_SITE")
	when(allegroSite != ""
		allegroSite = axlOSSlash(allegroSite)
	)
	envPcbEnv = boomflow_es_env_str("ALLEGRO_PCBENV")
	envHome = boomflow_es_env_str("HOME")
	designName = boomflow_es_design_name()

	fprintf(port "{\"ok\":true,\"designName\":")
	boomflow_es_write_json_str(port designName)
	fprintf(port ",\"localenv\":")
	boomflow_es_write_json_str(port localEnv)
	fprintf(port ",\"envFile\":")
	boomflow_es_write_json_str(port envFile)
	fprintf(port ",\"telenv\":")
	boomflow_es_write_json_str(port telEnv)
	fprintf(port ",\"allegroSite\":")
	boomflow_es_write_json_str(port allegroSite)
	fprintf(port ",\"envPcbEnv\":")
	boomflow_es_write_json_str(port envPcbEnv)
	fprintf(port ",\"envHome\":")
	boomflow_es_write_json_str(port envHome)

	; Live funckeys (skip axlIsProtectAlias because Allegro 25.1+ returns t for all funckeys)
	fkTable = makeTable("bf_es_fk" nil)
	fkNames = if(getd('axlGetFunckey) then car(errset(axlGetFunckey(nil) nil)) else nil)
	fprintf(port ",\"liveFunckeys\":[")
	firstItem = t
	foreach(k fkNames
		when(stringp(k) && k != ""
			fkTable[k] = t
			val = car(errset(axlGetFunckey(k) nil))
			when(stringp(val)
				unless(firstItem
					fprintf(port ",")
				)
				firstItem = nil
				fprintf(port "{\"key\":")
				boomflow_es_write_json_str(port k)
				fprintf(port ",\"command\":")
				boomflow_es_write_json_str(port val)
				fprintf(port ",\"protected\":false}")
			)
		)
	)
	fprintf(port "]")

	; Live aliases (exclude keys already reported in liveFunckeys because
	; Allegro's axlGetAlias(nil) returns funckeys as well for compatibility)
	aliasNames = if(getd('axlGetAlias) then car(errset(axlGetAlias(nil) nil)) else nil)
	fprintf(port ",\"liveAliases\":[")
	firstItem = t
	foreach(k aliasNames
		when(stringp(k) && k != "" && !fkTable[k]
			val = car(errset(axlGetAlias(k) nil))
			when(stringp(val)
				prot = boomflow_es_is_protected_alias(k)
				unless(firstItem
					fprintf(port ",")
				)
				firstItem = nil
				fprintf(port "{\"key\":")
				boomflow_es_write_json_str(port k)
				fprintf(port ",\"command\":")
				boomflow_es_write_json_str(port val)
				fprintf(port ",\"protected\":%s}" if(prot then "true" else "false"))
			)
		)
	)
	fprintf(port "]}\n")
	close(port)

	return("{\"ok\":true}")
)
)

; -- Public Entry 2: Apply Batch of Operations from 3-line-per-op File -------
; File format (UTF-8 / ASCII, LF or CRLF):
;   Line 1: SET_FUNCKEY | SET_ALIAS | UNSET_FUNCKEY | UNSET_ALIAS
;   Line 2: exact key string (e.g. "w", " ", "~a", "F2")
;   Line 3: exact command string (empty line for UNSET)

procedure( boomflow_EnvShortcut_ApplyBatch(opsFilePath outFilePath)
prog((inPort outPort lineOp lineKey lineCmd op key cmd res applied failed errors firstErr)
	unless(stringp(opsFilePath) && isFile(opsFilePath)
		return("{\"ok\":false,\"error\":\"Operations file not found.\"}")
	)
	unless(stringp(outFilePath) && outFilePath != ""
		return("{\"ok\":false,\"error\":\"Output result path is required.\"}")
	)
	inPort = infile(opsFilePath)
	unless(inPort
		return("{\"ok\":false,\"error\":\"Failed to open operations file.\"}")
	)

	applied = 0
	failed = 0
	errors = nil

	while(gets(lineOp inPort)
		op = boomflow_es_strip_eol(lineOp)
		when(op != ""
			key = if(gets(lineKey inPort) then boomflow_es_strip_eol(lineKey) else "")
			cmd = if(gets(lineCmd inPort) then boomflow_es_strip_eol(lineCmd) else "")
			res = boomflow_es_apply_op(op key cmd)
			if(car(res) then
				applied = applied + 1
			else
				failed = failed + 1
				when(length(errors) < 12 && stringp(cadr(res)) && cadr(res) != ""
					errors = cons(cadr(res) errors)
				)
			)
		)
	)
	close(inPort)

	outPort = outfile(outFilePath "w")
	unless(outPort
		return("{\"ok\":false,\"error\":\"Failed to open result output file.\"}")
	)
	fprintf(outPort "{\"ok\":true,\"applied\":%d,\"failed\":%d,\"errors\":[" applied failed)
	firstErr = t
	foreach(msg reverse(errors)
		unless(firstErr
			fprintf(outPort ",")
		)
		firstErr = nil
		boomflow_es_write_json_str(outPort msg)
	)
	fprintf(outPort "]}\n")
	close(outPort)

	return("{\"ok\":true}")
)
)
