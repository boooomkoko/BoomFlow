; BoomFlow Allegro SKILL Plugin SDK v1 (Pure ASCII, SPB 16.6 - 25.1)
; Provides:
;   - Bounded recursive-descent JSON parser and serializer (ZERO evalstring)
;   - Plugin registry and Request Drop-box dispatcher (boomflow_plugin_dispatch)
;   - Interactive Undo trampoline (boomflow_plugin_tx_runner)
;   - Bidirectional design unit conversion (bf_to_db_units / bf_from_db_units)
;   - Out-of-band cancel polling and progress events (bf_should_cancel / bf_progress)
;   - Safe memory snapshot backup and re-entrant DB transactions
;   - SPB API matrix introspection helper (bf_introspect_api_matrix)

unless(boundp('boomflow_sdk_version)
	boomflow_sdk_version = 1
)
unless(boundp('boomflow_plugin_max_json_bytes)
	boomflow_plugin_max_json_bytes = 4194304
)
unless(boundp('boomflow_plugin_max_json_depth)
	boomflow_plugin_max_json_depth = 32
)
unless(boundp('boomflow_plugin_max_consumed_reqs)
	boomflow_plugin_max_consumed_reqs = 4096
)
unless(boundp('boomflow_plugin_inline_response_max_bytes)
	boomflow_plugin_inline_response_max_bytes = 32768
)
unless(boundp('boomflow_internal_save_op_id)
	defvar(boomflow_internal_save_op_id nil)
)

procedure( bf_sdk_ensure_state()
	unless(boundp('boomflow_global) && listp(boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	unless(boomflow_global->PluginRegistry && tablep(boomflow_global->PluginRegistry)
		boomflow_global->PluginRegistry = makeTable('bfPluginRegistry nil)
	)
	unless(boomflow_global->PluginConsumedReqs && tablep(boomflow_global->PluginConsumedReqs)
		boomflow_global->PluginConsumedReqs = makeTable('bfPluginConsumed nil)
		boomflow_global->PluginConsumedOrder = nil
		boomflow_global->PluginConsumedCount = 0
	)
	unless(boomflow_global->HostDispatchTable && tablep(boomflow_global->HostDispatchTable)
		let((ht)
			ht = makeTable('bfHostDispatch nil)
			ht["bf_host_export_board_ir_v1"] = 'bf_host_export_board_ir_v1
			ht["bf_host_apply_mutations_v1"] = 'bf_host_apply_mutations_v1
			ht["bf_host_pick_start_v1"] = 'bf_host_pick_start_v1
			ht["bf_host_pick_cancel_v1"] = 'bf_host_pick_cancel_v1
			ht["bf_host_virtual_form_draft_v1"] = 'bf_host_virtual_form_draft_v1
			boomflow_global->HostDispatchTable = ht
		)
	)
	unless(fixp(boomflow_global->DocumentEpoch) && boomflow_global->DocumentEpoch > 0
		boomflow_global->DocumentEpoch = 1
	)
	unless(fixp(boomflow_global->DesignRevision) && boomflow_global->DesignRevision > 0
		boomflow_global->DesignRevision = 1
	)
	boomflow_global
)

procedure( bf_sdk_fn_defined(sym)
	if(sym && getd(sym) then t else nil)
)

procedure( bf_sdk_has_non_ascii(str)
prog((i len ch codeRes c)
	unless(stringp(str)
		return(nil)
	)
	len = strlen(str)
	for(i 1 len
		ch = getchar(str i)
		codeRes = errset(charToInt(ch) nil)
		c = if(codeRes && fixp(car(codeRes)) then car(codeRes) else -1)
		when(c < 0 || c > 127
			return(t)
		)
	)
	return(nil)
)
)

procedure( bf_sdk_char_code_at(str idx)
let((ch codeRes c)
	ch = getchar(str idx)
	codeRes = errset(charToInt(ch) nil)
	c = if(codeRes && fixp(car(codeRes)) then car(codeRes) else -1)
	when(c < 0
		c = c + 256
	)
	c
)
)

procedure( bf_sdk_norm_path(rawPath)
let((p len)
	if(stringp(rawPath) && rawPath != "" then
		p = if(bf_sdk_fn_defined('axlOSSlash) then
			or(car(errset(axlOSSlash(rawPath) nil)) rawPath)
		else
			buildString(parseString(rawPath "\\") "/")
		)
		len = strlen(p)
		while(len > 1 && substring(p len 1) == "/"
			p = substring(p 1 (len - 1))
			len = strlen(p)
		)
		p
	else
		""
	)
)
)

procedure( bf_sdk_path_has_traversal(pathStr)
prog((norm parts seg)
	unless(stringp(pathStr)
		return(t)
	)
	norm = bf_sdk_norm_path(pathStr)
	parts = parseString(norm "/")
	foreach(seg parts
		when(seg == ".."
			return(t)
		)
	)
	return(nil)
)
)

procedure( bf_sdk_is_valid_handle(handle)
prog((i c)
	unless(stringp(handle) && strlen(handle) == 36
		return(nil)
	)
	unless(equal(substring(handle 1 4) "req_")
		return(nil)
	)
	for(i 5 36
		c = bf_sdk_char_code_at(handle i)
		unless((c >= 48 && c <= 57) || (c >= 97 && c <= 102)
			return(nil)
		)
	)
	return(t)
)
)

procedure( bf_sdk_is_valid_req_id(reqId)
prog((len i c)
	unless(stringp(reqId)
		return(nil)
	)
	len = strlen(reqId)
	when(len < 1 || len > 128
		return(nil)
	)
	when(bf_sdk_char_code_at(reqId 1) == 46 || bf_sdk_char_code_at(reqId len) == 46
		return(nil)
	)
	when(rexMatchp("\\.\\." reqId)
		return(nil)
	)
	for(i 1 len
		c = bf_sdk_char_code_at(reqId i)
		unless((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45 || c == 46 || c == 95
			return(nil)
		)
	)
	return(t)
)
)

procedure( bf_sdk_is_valid_plugin_id(pluginId)
prog((len i c)
	unless(stringp(pluginId)
		return(nil)
	)
	len = strlen(pluginId)
	when(len < 3 || len > 128
		return(nil)
	)
	for(i 1 len
		c = bf_sdk_char_code_at(pluginId i)
		unless((c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c == 45 || c == 46 || c == 95
			return(nil)
		)
	)
	when(rexMatchp("\\.\\." pluginId)
		return(nil)
	)
	return(t)
)
)

procedure( bf_sdk_is_valid_func_name(fnName)
prog((len i c lower)
	unless(stringp(fnName)
		return(nil)
	)
	len = strlen(fnName)
	when(len < 1 || len > 128
		return(nil)
	)
	c = bf_sdk_char_code_at(fnName 1)
	unless((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
		return(nil)
	)
	for(i 2 len
		c = bf_sdk_char_code_at(fnName i)
		unless((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
			return(nil)
		)
	)
	lower = lowerCase(fnName)
	when(member(lower '("eval" "evalstring" "load" "loadi" "loadstring" "shell" "sh" "system" "csh" "axlshell" "ipcbeginprocess"))
		return(nil)
	)
	return(t)
)
)

procedure( bf_sdk_now_epoch_ms()
let((tStr secsRet)
	tStr = car(errset(getCurrentTime() nil))
	if(stringp(tStr) && bf_sdk_fn_defined('stringToTime) then
		secsRet = errset(stringToTime(tStr) nil)
		if(secsRet && numberp(car(secsRet)) then
			float(car(secsRet)) * 1000.0
		else
			nil
		)
	else
		nil
	)
)
)

; =============================================================================
; Structured JSON Serializer and Envelope Helpers
; =============================================================================

procedure( bf_json_escape(s)
prog((str len buf parts runStart i c esc out)
	str = cond(
		(stringp(s) s)
		(symbolp(s) symbolToString(s))
		(s == nil "")
		(t or(car(errset(sprintf(nil "%L" s) nil)) ""))
	)
	len = strlen(str)
	when(len == 0
		return("")
	)
	buf = if(bf_sdk_fn_defined('outstring) && bf_sdk_fn_defined('getOutstring) then
		car(errset(outstring() nil))
	else
		nil
	)
	parts = nil
	runStart = 1
	for(i 1 len
		c = bf_sdk_char_code_at(str i)
		if(c >= 32 && c <= 126 && c != 34 && c != 92 then
			t
		else
			when(i > runStart
				let((span)
					span = substring(str runStart (i - runStart))
					if(buf then fprintf(buf "%s" span) else parts = cons(span parts))
				)
			)
			esc = cond(
				(c == 34 "\\\"")
				(c == 92 "\\\\")
				(c == 8 "\\b")
				(c == 12 "\\f")
				(c == 10 "\\n")
				(c == 13 "\\r")
				(c == 9 "\\t")
				(c >= 0 && c < 32 sprintf(nil "\\u%04x" c))
				(c >= 127 && c <= 255 sprintf(nil "\\u%04x" c))
				(t "")
			)
			if(buf then fprintf(buf "%s" esc) else parts = cons(esc parts))
			runStart = i + 1
		)
	)
	when(runStart <= len
		let((tailSpan)
			tailSpan = substring(str runStart (len - runStart + 1))
			if(buf then fprintf(buf "%s" tailSpan) else parts = cons(tailSpan parts))
		)
	)
	if(buf then
		out = or(car(errset(getOutstring(buf) nil)) "")
		errset(close(buf) nil)
		return(out)
	else
		return(buildString(reverse(parts) ""))
	)
)
)

procedure( bf_json_encode_string(s)
	strcat("\"" bf_json_escape(s) "\"")
)

procedure( bf_json_encode_value(val @optional depth)
prog((d first parts k keys item)
	d = if(fixp(depth) then depth else 0)
	when(d > boomflow_plugin_max_json_depth
		return("null")
	)
	return(cond(
		(val == nil "null")
		(val == t "true")
		(val == 'bf_json_false "false")
		(val == 'bf_json_null "null")
		(fixp(val) sprintf(nil "%d" val))
		(floatp(val)
			if(val == val && val < 1.0e308 && val > -1.0e308 then
				sprintf(nil "%.12g" val)
			else
				"null"
			)
		)
		(stringp(val) bf_json_encode_string(val))
		(symbolp(val) bf_json_encode_string(symbolToString(val)))
		(tablep(val)
			parts = list("{")
			first = t
			foreach(k val
				when(val[k] != '__bf_json_missing__
					unless(first
						parts = cons("," parts)
					)
					first = nil
					parts = cons(
						strcat(bf_json_encode_string(k) ":" bf_json_encode_value(val[k] (d + 1)))
						parts
					)
				)
			)
			parts = cons("}" parts)
			buildString(reverse(parts) "")
		)
		(listp(val)
			parts = list("[")
			first = t
			foreach(item val
				unless(first
					parts = cons("," parts)
				)
				first = nil
				parts = cons(bf_json_encode_value(item (d + 1)) parts)
			)
			parts = cons("]" parts)
			buildString(reverse(parts) "")
		)
		(t bf_json_encode_string(or(car(errset(sprintf(nil "%L" val) nil)) "")))
	))
)
)

procedure( bf_ok(dataJson)
let((body)
	body = cond(
		(dataJson == nil "null")
		(stringp(dataJson)
			if(dataJson == "" then "null" else dataJson)
		)
		(t bf_json_encode_value(dataJson 0))
	)
	strcat("{\"ok\":true,\"code\":\"OK\",\"data\":" body ",\"error\":null}")
)
)

procedure( bf_err(code msg @optional detail)
let((codeStr msgStr detailJson errObj)
	codeStr = if(stringp(code) && code != "" then code else "ERROR")
	msgStr = if(stringp(msg) then msg else "")
	if(detail != nil then
		detailJson = if(stringp(detail) then bf_json_encode_string(detail) else bf_json_encode_value(detail 0))
		errObj = strcat(
			"{\"code\":" bf_json_encode_string(codeStr)
			",\"message\":" bf_json_encode_string(msgStr)
			",\"detail\":" detailJson "}"
		)
	else
		errObj = strcat(
			"{\"code\":" bf_json_encode_string(codeStr)
			",\"message\":" bf_json_encode_string(msgStr) "}"
		)
	)
	strcat("{\"ok\":false,\"code\":" bf_json_encode_string(codeStr) ",\"data\":null,\"error\":" errObj "}")
)
)

; =============================================================================
; Bounded Recursive-Descent JSON Parser (ZERO evalstring!)
; =============================================================================

procedure( bf_json_obj_has(obj key)
	and(tablep(obj) stringp(key) obj[key] != '__bf_json_missing__)
)

procedure( bf_json_obj_get(obj key @optional defaultVal)
	if(bf_json_obj_has(obj key) then
		obj[key]
	else
		defaultVal
	)
)

procedure( bf_json_obj_keys(obj)
let((out k)
	out = nil
	when(tablep(obj)
		foreach(k obj
			when(obj[k] != '__bf_json_missing__
				out = cons(k out)
			)
		)
	)
	reverse(out)
)
)

procedure( bf_json_set_err(st code msg)
	unless(st->errCode
		st->errCode = code
		st->errMsg = sprintf(nil "%s (at pos %d)" msg st->pos)
	)
	nil
)

procedure( bf_json_skip_ws(st)
let((done c)
	done = nil
	while(!done && st->pos <= st->len
		c = bf_sdk_char_code_at(st->src st->pos)
		if(c == 32 || c == 9 || c == 10 || c == 13 then
			st->pos = st->pos + 1
		else
			done = t
		)
	)
	t
)
)

procedure( bf_json_hex_digit(c)
	cond(
		(c >= 48 && c <= 57 (c - 48))
		(c >= 65 && c <= 70 (c - 55))
		(c >= 97 && c <= 102 (c - 87))
		(t nil)
	)
)

procedure( bf_json_parse_hex4(st)
prog((i c d acc)
	when((st->pos + 3) > st->len
		bf_json_set_err(st "JSON_INVALID_ESCAPE" "Truncated \\uXXXX escape")
		return(nil)
	)
	acc = 0
	for(i 0 3
		c = bf_sdk_char_code_at(st->src (st->pos + i))
		d = bf_json_hex_digit(c)
		unless(fixp(d)
			bf_json_set_err(st "JSON_INVALID_ESCAPE" "Invalid hex digit in \\uXXXX escape")
			return(nil)
		)
		acc = (acc * 16) + d
	)
	st->pos = st->pos + 4
	return(acc)
)
)

procedure( bf_json_byte_to_str(b)
let((r)
	r = errset(symbolToString(intToChar(b)) nil)
	if(r && stringp(car(r)) && strlen(car(r)) == 1 then
		car(r)
	else
		nil
	)
)
)

procedure( bf_json_codepoint_to_str(st cp)
prog((s1 s2 s3 s4 b1 b2 b3 b4)
	when(cp == 0
		bf_json_set_err(st "JSON_INVALID_ESCAPE" "NUL character \\u0000 is not supported")
		return(nil)
	)
	when(cp > 0 && cp <= 127
		s1 = bf_json_byte_to_str(cp)
		unless(s1
			bf_json_set_err(st "ENCODING_UNSUPPORTED" "Failed to encode ASCII codepoint")
			return(nil)
		)
		return(s1)
	)
	when(cp >= 128 && cp <= 2047
		b1 = 192 + (cp / 64)
		b2 = 128 + mod(cp 64)
		s1 = bf_json_byte_to_str(b1)
		s2 = bf_json_byte_to_str(b2)
		if(s1 && s2 then
			return(strcat(s1 s2))
		else
			bf_json_set_err(st "ENCODING_UNSUPPORTED" "Runtime cannot represent non-ASCII Unicode escape")
			return(nil)
		)
	)
	when(cp >= 2048 && cp <= 65535
		b1 = 224 + (cp / 4096)
		b2 = 128 + mod((cp / 64) 64)
		b3 = 128 + mod(cp 64)
		s1 = bf_json_byte_to_str(b1)
		s2 = bf_json_byte_to_str(b2)
		s3 = bf_json_byte_to_str(b3)
		if(s1 && s2 && s3 then
			return(strcat(s1 s2 s3))
		else
			bf_json_set_err(st "ENCODING_UNSUPPORTED" "Runtime cannot represent non-ASCII Unicode escape")
			return(nil)
		)
	)
	when(cp >= 65536 && cp <= 1114111
		b1 = 240 + (cp / 262144)
		b2 = 128 + mod((cp / 4096) 64)
		b3 = 128 + mod((cp / 64) 64)
		b4 = 128 + mod(cp 64)
		s1 = bf_json_byte_to_str(b1)
		s2 = bf_json_byte_to_str(b2)
		s3 = bf_json_byte_to_str(b3)
		s4 = bf_json_byte_to_str(b4)
		if(s1 && s2 && s3 && s4 then
			return(strcat(s1 s2 s3 s4))
		else
			bf_json_set_err(st "ENCODING_UNSUPPORTED" "Runtime cannot represent non-ASCII Unicode escape")
			return(nil)
		)
	)
	bf_json_set_err(st "JSON_INVALID_ESCAPE" "Codepoint out of range")
	return(nil)
)
)

procedure( bf_json_parse_string(st)
prog((buf parts runStart done c escChar u1 u2 cp decoded out)
	when(st->pos > st->len || bf_sdk_char_code_at(st->src st->pos) != 34
		bf_json_set_err(st "JSON_EXPECTED_STRING" "Expected opening quote")
		return(nil)
	)
	st->pos = st->pos + 1
	buf = if(bf_sdk_fn_defined('outstring) && bf_sdk_fn_defined('getOutstring) then
		car(errset(outstring() nil))
	else
		nil
	)
	parts = nil
	runStart = st->pos
	done = nil
	while(!done && !st->errCode && st->pos <= st->len
		c = bf_sdk_char_code_at(st->src st->pos)
		cond(
			(c == 34
				when(st->pos > runStart
					let((span)
						span = substring(st->src runStart (st->pos - runStart))
						if(buf then fprintf(buf "%s" span) else parts = cons(span parts))
					)
				)
				st->pos = st->pos + 1
				done = t
			)
			(c == 92
				when(st->pos > runStart
					let((span)
						span = substring(st->src runStart (st->pos - runStart))
						if(buf then fprintf(buf "%s" span) else parts = cons(span parts))
					)
				)
				st->pos = st->pos + 1
				when(st->pos > st->len
					bf_json_set_err(st "JSON_UNTERMINATED_STRING" "Unterminated escape sequence")
				)
				unless(st->errCode
					escChar = bf_sdk_char_code_at(st->src st->pos)
					st->pos = st->pos + 1
					decoded = nil
					cond(
						(escChar == 34 decoded = "\"")
						(escChar == 92 decoded = "\\")
						(escChar == 47 decoded = "/")
						(escChar == 98 decoded = bf_json_byte_to_str(8))
						(escChar == 102 decoded = bf_json_byte_to_str(12))
						(escChar == 110 decoded = "\n")
						(escChar == 114 decoded = "\r")
						(escChar == 116 decoded = "\t")
						(escChar == 117
							u1 = bf_json_parse_hex4(st)
							when(fixp(u1) && !st->errCode
								cond(
									(u1 >= 55296 && u1 <= 56319
										; High surrogate: must be followed by \uDC00..\uDFFF
										if((st->pos + 1) <= st->len &&
										   bf_sdk_char_code_at(st->src st->pos) == 92 &&
										   bf_sdk_char_code_at(st->src (st->pos + 1)) == 117 then
											st->pos = st->pos + 2
											u2 = bf_json_parse_hex4(st)
											if(fixp(u2) && u2 >= 56320 && u2 <= 57343 then
												cp = 65536 + ((u1 - 55296) * 1024) + (u2 - 56320)
												decoded = bf_json_codepoint_to_str(st cp)
											else
												bf_json_set_err(st "JSON_INVALID_ESCAPE" "Invalid low surrogate in \\uXXXX pair")
											)
										else
											bf_json_set_err(st "JSON_INVALID_ESCAPE" "Lone high surrogate in \\uXXXX escape")
										)
									)
									(u1 >= 56320 && u1 <= 57343
										bf_json_set_err(st "JSON_INVALID_ESCAPE" "Lone low surrogate in \\uXXXX escape")
									)
									(t
										decoded = bf_json_codepoint_to_str(st u1)
									)
								)
							)
						)
						(t
							bf_json_set_err(st "JSON_INVALID_ESCAPE" "Unsupported escape character")
						)
					)
					when(stringp(decoded) && !st->errCode
						if(buf then fprintf(buf "%s" decoded) else parts = cons(decoded parts))
					)
					runStart = st->pos
				)
			)
			(c >= 0 && c < 32
				bf_json_set_err(st "JSON_INVALID_STRING" "Unescaped control character in string")
			)
			(t
				st->pos = st->pos + 1
			)
		)
	)
	unless(done || st->errCode
		bf_json_set_err(st "JSON_UNTERMINATED_STRING" "Unterminated string literal")
	)
	if(buf then
		out = or(car(errset(getOutstring(buf) nil)) "")
		errset(close(buf) nil)
		if(st->errCode then return(nil) else return(out))
	else
		if(st->errCode then return(nil) else return(buildString(reverse(parts) "")))
	)
)
)

procedure( bf_json_parse_number(st)
prog((startPos c isFloat intDigits expDigits numStr val)
	startPos = st->pos
	isFloat = nil
	intDigits = 0
	when(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) == 45
		st->pos = st->pos + 1
	)
	when(st->pos > st->len
		bf_json_set_err(st "JSON_INVALID_NUMBER" "Incomplete number")
		return(nil)
	)
	c = bf_sdk_char_code_at(st->src st->pos)
	if(c == 48 then
		st->pos = st->pos + 1
		intDigits = 1
		when(st->pos <= st->len
			let((nextC)
				nextC = bf_sdk_char_code_at(st->src st->pos)
				when(nextC >= 48 && nextC <= 57
					bf_json_set_err(st "JSON_INVALID_NUMBER" "Leading zeros are not allowed in JSON numbers")
					return(nil)
				)
			)
		)
	else
		if(c >= 49 && c <= 57 then
			while(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) >= 48 && bf_sdk_char_code_at(st->src st->pos) <= 57
				st->pos = st->pos + 1
				intDigits = intDigits + 1
			)
		else
			bf_json_set_err(st "JSON_INVALID_NUMBER" "Expected digit in number")
			return(nil)
		)
	)
	; Fractional part
	when(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) == 46
		isFloat = t
		st->pos = st->pos + 1
		let((fracDigits)
			fracDigits = 0
			while(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) >= 48 && bf_sdk_char_code_at(st->src st->pos) <= 57
				st->pos = st->pos + 1
				fracDigits = fracDigits + 1
			)
			when(fracDigits == 0
				bf_json_set_err(st "JSON_INVALID_NUMBER" "Expected digit after decimal point")
				return(nil)
			)
		)
	)
	; Exponent part
	when(st->pos <= st->len
		c = bf_sdk_char_code_at(st->src st->pos)
		when(c == 101 || c == 69
			isFloat = t
			st->pos = st->pos + 1
			when(st->pos <= st->len
				c = bf_sdk_char_code_at(st->src st->pos)
				when(c == 43 || c == 45
					st->pos = st->pos + 1
				)
			)
			expDigits = 0
			while(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) >= 48 && bf_sdk_char_code_at(st->src st->pos) <= 57
				st->pos = st->pos + 1
				expDigits = expDigits + 1
			)
			when(expDigits == 0
				bf_json_set_err(st "JSON_INVALID_NUMBER" "Expected digit in exponent")
				return(nil)
			)
		)
	)
	numStr = substring(st->src startPos (st->pos - startPos))
	; Use atof for floats and >=10-digit integers to avoid 32-bit SKILL fixnum overflow (e.g. deadlineMs)
	if(!isFloat && intDigits <= 9 then
		val = atoi(numStr)
	else
		val = atof(numStr)
	)
	unless(numberp(val) && val == val && val < 1.0e308 && val > -1.0e308
		bf_json_set_err(st "JSON_NUMBER_OUT_OF_RANGE" "Number out of finite range")
		return(nil)
	)
	return(val)
)
)

procedure( bf_json_parse_object(st depth)
prog((tbl done key val c)
	when(depth > st->maxDepth
		bf_json_set_err(st "JSON_MAX_DEPTH_EXCEEDED" "Maximum JSON nesting depth exceeded")
		return(nil)
	)
	st->pos = st->pos + 1
	bf_json_skip_ws(st)
	tbl = makeTable('bfJsonObj '__bf_json_missing__)
	when(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) == 125
		st->pos = st->pos + 1
		return(tbl)
	)
	done = nil
	while(!done && !st->errCode
		bf_json_skip_ws(st)
		when(st->pos > st->len || bf_sdk_char_code_at(st->src st->pos) != 34
			bf_json_set_err(st "JSON_EXPECTED_KEY" "Expected string key in object")
			return(nil)
		)
		key = bf_json_parse_string(st)
		when(st->errCode
			return(nil)
		)
		when(tbl[key] != '__bf_json_missing__
			bf_json_set_err(st "JSON_DUPLICATE_KEY" sprintf(nil "Duplicate JSON object key: %s" key))
			return(nil)
		)
		bf_json_skip_ws(st)
		when(st->pos > st->len || bf_sdk_char_code_at(st->src st->pos) != 58
			bf_json_set_err(st "JSON_EXPECTED_COLON" "Expected ':' after object key")
			return(nil)
		)
		st->pos = st->pos + 1
		val = bf_json_parse_value(st depth)
		when(st->errCode
			return(nil)
		)
		tbl[key] = val
		bf_json_skip_ws(st)
		when(st->pos > st->len
			bf_json_set_err(st "JSON_UNTERMINATED_OBJECT" "Unterminated JSON object")
			return(nil)
		)
		c = bf_sdk_char_code_at(st->src st->pos)
		cond(
			(c == 44
				st->pos = st->pos + 1
			)
			(c == 125
				st->pos = st->pos + 1
				done = t
			)
			(t
				bf_json_set_err(st "JSON_EXPECTED_COMMA_OR_BRACE" "Expected ',' or '}' in object")
				return(nil)
			)
		)
	)
	return(tbl)
)
)

procedure( bf_json_parse_array(st depth)
prog((items done val c)
	when(depth > st->maxDepth
		bf_json_set_err(st "JSON_MAX_DEPTH_EXCEEDED" "Maximum JSON nesting depth exceeded")
		return(nil)
	)
	st->pos = st->pos + 1
	bf_json_skip_ws(st)
	items = nil
	when(st->pos <= st->len && bf_sdk_char_code_at(st->src st->pos) == 93
		st->pos = st->pos + 1
		return(nil)
	)
	done = nil
	while(!done && !st->errCode
		val = bf_json_parse_value(st depth)
		when(st->errCode
			return(nil)
		)
		items = cons(val items)
		bf_json_skip_ws(st)
		when(st->pos > st->len
			bf_json_set_err(st "JSON_UNTERMINATED_ARRAY" "Unterminated JSON array")
			return(nil)
		)
		c = bf_sdk_char_code_at(st->src st->pos)
		cond(
			(c == 44
				st->pos = st->pos + 1
			)
			(c == 93
				st->pos = st->pos + 1
				done = t
			)
			(t
				bf_json_set_err(st "JSON_EXPECTED_COMMA_OR_BRACKET" "Expected ',' or ']' in array")
				return(nil)
			)
		)
	)
	return(reverse(items))
)
)

procedure( bf_json_parse_value(st depth)
prog((c)
	bf_json_skip_ws(st)
	when(st->pos > st->len
		bf_json_set_err(st "JSON_UNEXPECTED_EOF" "Unexpected end of JSON input")
		return(nil)
	)
	c = bf_sdk_char_code_at(st->src st->pos)
	cond(
		(c == 123
			return(bf_json_parse_object(st (depth + 1)))
		)
		(c == 91
			return(bf_json_parse_array(st (depth + 1)))
		)
		(c == 34
			return(bf_json_parse_string(st))
		)
		(c == 116
			if((st->pos + 3) <= st->len && equal(substring(st->src st->pos 4) "true") then
				st->pos = st->pos + 4
				return(t)
			else
				bf_json_set_err(st "JSON_INVALID_LITERAL" "Invalid literal; expected true")
				return(nil)
			)
		)
		(c == 102
			if((st->pos + 4) <= st->len && equal(substring(st->src st->pos 5) "false") then
				st->pos = st->pos + 5
				return(nil)
			else
				bf_json_set_err(st "JSON_INVALID_LITERAL" "Invalid literal; expected false")
				return(nil)
			)
		)
		(c == 110
			if((st->pos + 3) <= st->len && equal(substring(st->src st->pos 4) "null") then
				st->pos = st->pos + 4
				return(nil)
			else
				bf_json_set_err(st "JSON_INVALID_LITERAL" "Invalid literal; expected null")
				return(nil)
			)
		)
		(c == 45 || (c >= 48 && c <= 57)
			return(bf_json_parse_number(st))
		)
		(t
			bf_json_set_err(st "JSON_UNEXPECTED_TOKEN" "Unexpected token in JSON input")
			return(nil)
		)
	)
)
)

procedure( bf_json_parse_result(text)
prog((st val res)
	res = ncons(nil)
	unless(stringp(text)
		res->ok = nil
		res->code = "JSON_INVALID_INPUT"
		res->error = "JSON input must be a string"
		return(res)
	)
	when(strlen(text) > boomflow_plugin_max_json_bytes
		res->ok = nil
		res->code = "JSON_TOO_LARGE"
		res->error = "JSON input exceeds maximum size limit"
		return(res)
	)
	st = ncons(nil)
	st->src = text
	st->len = strlen(text)
	st->pos = 1
	st->maxDepth = boomflow_plugin_max_json_depth
	st->errCode = nil
	st->errMsg = nil
	val = bf_json_parse_value(st 0)
	unless(st->errCode
		bf_json_skip_ws(st)
		when(st->pos <= st->len
			bf_json_set_err(st "JSON_TRAILING_DATA" "Unexpected trailing characters after JSON value")
		)
	)
	if(st->errCode then
		res->ok = nil
		res->code = st->errCode
		res->error = st->errMsg
		res->value = nil
	else
		res->ok = t
		res->code = "OK"
		res->error = nil
		res->value = val
	)
	return(res)
)
)

procedure( bf_json_parse(text)
let((res)
	res = bf_json_parse_result(text)
	if(res->ok then
		res->value
	else
		error(sprintf(nil "%s: %s" or(res->code "JSON_PARSE_ERROR") or(res->error "Invalid JSON")))
	)
)
)

; =============================================================================
; Out-of-Band Cancel & Progress Events
; =============================================================================

procedure( bf_should_cancel()
prog((flagPath nowSec lastSec cnt)
	bf_sdk_ensure_state()
	flagPath = boomflow_global->ActivePluginCancelFlag
	when(stringp(flagPath) && flagPath != "" && isFile(flagPath)
		return(t)
	)
	; Rate-limited UI pump to keep Allegro responsive during long loops
	cnt = or(boomflow_global->ActivePluginPollCount 0) + 1
	boomflow_global->ActivePluginPollCount = cnt
	when(bf_sdk_fn_defined('axlUIWUpdate) && mod(cnt 16) == 0
		nowSec = car(errset(stringToTime(getCurrentTime()) nil))
		lastSec = or(boomflow_global->ActivePluginLastUiUpdate 0)
		when(!fixp(nowSec) || (nowSec - lastSec) >= 1
			when(fixp(nowSec)
				boomflow_global->ActivePluginLastUiUpdate = nowSec
			)
			errset(axlUIWUpdate(nil) nil)
		)
	)
	return(nil)
)
)

procedure( bf_progress(pct msg)
let((clamped cid reqId pluginId payload)
	bf_sdk_ensure_state()
	clamped = cond(
		(!numberp(pct) 0)
		(pct < 0 0)
		(pct > 100 100)
		(t pct)
	)
	reqId = or(boomflow_global->ActivePluginReqId "")
	pluginId = or(boomflow_global->ActivePluginId "")
	payload = strcat(
		"{\"requestId\":" bf_json_encode_string(reqId)
		",\"pluginId\":" bf_json_encode_string(pluginId)
		",\"percent\":" bf_json_encode_value(clamped 0)
		",\"message\":" bf_json_encode_string(or(msg ""))
		"}"
	)
	cid = boomflow_global->BridgeTcpServerCid
	if(cid && bf_sdk_fn_defined('boomflow_bridge_write_ipc) then
		boomflow_bridge_write_ipc(cid strcat("EVENT:plugin.progress:" payload "\n"))
	else
		nil
	)
)
)

; =============================================================================
; Bidirectional Design Unit Conversion
; =============================================================================

procedure( bf_sdk_normalize_unit(unit)
let((u)
	u = lowerCase(if(stringp(unit) then unit else ""))
	cond(
		(u == "mil" || u == "mils" "mil")
		(u == "mm" || u == "millimeter" || u == "millimeters" "mm")
		(u == "inch" || u == "inches" || u == "in" "inch")
		(u == "um" || u == "micron" || u == "microns" "um")
		(u == "cm" || u == "centimeter" || u == "centimeters" "cm")
		(t nil)
	)
)
)

procedure( bf_sdk_unit_to_mils_factor(normUnit)
	cond(
		(normUnit == "mil" 1.0)
		(normUnit == "inch" 1000.0)
		(normUnit == "mm" (1000.0 / 25.4))
		(normUnit == "um" (1.0 / 25.4))
		(normUnit == "cm" (10000.0 / 25.4))
		(t nil)
	)
)

procedure( bf_get_design_units()
let((uRet rawUnit rawAcc normUnit acc)
	uRet = if(bf_sdk_fn_defined('axlDBGetDesignUnits) then
		errset(axlDBGetDesignUnits() nil)
	else
		nil
	)
	rawUnit = if(uRet && listp(car(uRet)) then car(car(uRet)) else "mils")
	rawAcc = if(uRet && listp(car(uRet)) then cadr(car(uRet)) else 2)
	normUnit = or(bf_sdk_normalize_unit(rawUnit) "mil")
	acc = if(fixp(rawAcc) && rawAcc >= 0 && rawAcc <= 6 then rawAcc else 2)
	list(normUnit acc)
)
)

procedure( bf_sdk_round_to_accuracy(val acc)
let((clampedAcc fmt res)
	clampedAcc = cond(
		(!fixp(acc) 2)
		(acc < 0 0)
		(acc > 8 8)
		(t acc)
	)
	fmt = sprintf(nil "%%.%df" clampedAcc)
	res = atof(sprintf(nil fmt float(val)))
	when(res == 0.0
		res = 0.0
	)
	res
)
)

procedure( bf_to_db_units(val unit)
prog((srcUnit du dbUnit acc srcFactor dbFactor rawDb)
	unless(numberp(val) && val == val && val < 1.0e100 && val > -1.0e100
		error("BF_UNIT_ERROR: val must be a finite number")
	)
	srcUnit = bf_sdk_normalize_unit(unit)
	unless(srcUnit
		error(sprintf(nil "BF_UNIT_ERROR: unsupported source unit: %L" unit))
	)
	du = bf_get_design_units()
	dbUnit = car(du)
	acc = cadr(du)
	srcFactor = bf_sdk_unit_to_mils_factor(srcUnit)
	dbFactor = bf_sdk_unit_to_mils_factor(dbUnit)
	rawDb = (float(val) * srcFactor) / dbFactor
	return(bf_sdk_round_to_accuracy(rawDb acc))
)
)

procedure( bf_from_db_units(dbVal targetUnit @optional accuracy)
prog((dstUnit du dbUnit acc srcFactor dstFactor rawVal)
	unless(numberp(dbVal) && dbVal == dbVal && dbVal < 1.0e100 && dbVal > -1.0e100
		error("BF_UNIT_ERROR: dbVal must be a finite number")
	)
	dstUnit = bf_sdk_normalize_unit(targetUnit)
	unless(dstUnit
		error(sprintf(nil "BF_UNIT_ERROR: unsupported target unit: %L" targetUnit))
	)
	du = bf_get_design_units()
	dbUnit = car(du)
	acc = if(fixp(accuracy) && accuracy >= 0 && accuracy <= 8 then accuracy else cadr(du))
	srcFactor = bf_sdk_unit_to_mils_factor(dbUnit)
	dstFactor = bf_sdk_unit_to_mils_factor(dstUnit)
	rawVal = (float(dbVal) * srcFactor) / dstFactor
	return(bf_sdk_round_to_accuracy(rawVal acc))
)
)

; =============================================================================
; Safe Memory Snapshot, Transactions, and Interactive Cleanup
; =============================================================================

procedure( bf_cleanup_interactive_state()
	bf_sdk_ensure_state()
	when(boomflow_global->PluginOwnedEnterFun
		when(bf_sdk_fn_defined('axlCancelEnterFun)
			errset(axlCancelEnterFun() nil)
		)
		boomflow_global->PluginOwnedEnterFun = nil
	)
	when(boomflow_global->PluginSavedAppMode
		when(bf_sdk_fn_defined('axlApplicationModeSet)
			errset(axlApplicationModeSet(boomflow_global->PluginSavedAppMode) nil)
		)
		boomflow_global->PluginSavedAppMode = nil
	)
	when(boomflow_global->PluginTempHighlights
		when(bf_sdk_fn_defined('axlDehighlightObject)
			errset(axlDehighlightObject(boomflow_global->PluginTempHighlights) nil)
		)
		boomflow_global->PluginTempHighlights = nil
	)
	t
)

procedure( bf_with_transaction(fn)
prog((mark ret errInfo errMsg commitRet)
	bf_sdk_ensure_state()
	unless(fn
		error("BF_TX_ERROR: transaction callback is nil")
	)
	; Re-entrant guard: if already inside an active transaction, run inline
	when(boomflow_global->PluginInTransaction
		ret = errset(funcall(fn) t)
		if(ret then
			return(car(ret))
		else
			errInfo = errset.errset
			errMsg = or(car(errset(sprintf(nil "%L" errInfo) nil)) "nested transaction callback failed")
			error(sprintf(nil "BF_TX_ERROR: %s" errMsg))
		)
	)
	unless(bf_sdk_fn_defined('axlDBTransactionStart) &&
	       bf_sdk_fn_defined('axlDBTransactionCommit) &&
	       bf_sdk_fn_defined('axlDBTransactionRollback)
		error("BF_TX_UNAVAILABLE: Allegro transaction APIs are not available")
	)
	mark = nil
	boomflow_global->PluginInTransaction = t
	mark = car(errset(axlDBTransactionStart() t))
	unless(mark
		boomflow_global->PluginInTransaction = nil
		error("BF_TX_START_FAILED: axlDBTransactionStart failed")
	)
	ret = errset(funcall(fn) t)
	if(ret then
		commitRet = errset(axlDBTransactionCommit(mark) t)
		if(commitRet && car(commitRet) then
			boomflow_global->PluginInTransaction = nil
			return(car(ret))
		else
			errset(axlDBTransactionRollback(mark) nil)
			boomflow_global->PluginInTransaction = nil
			error("BF_TX_COMMIT_FAILED: axlDBTransactionCommit failed; transaction rolled back")
		)
	else
		errInfo = errset.errset
		errset(axlDBTransactionRollback(mark) nil)
		boomflow_global->PluginInTransaction = nil
		errMsg = or(car(errset(sprintf(nil "%L" errInfo) nil)) "transaction callback failed")
		error(sprintf(nil "BF_TX_ROLLED_BACK: %s" errMsg))
	)
)
)

procedure( bf_sdk_safe_win_backup_path_p(p)
prog((len i c)
	unless(stringp(p) && p != ""
		return(nil)
	)
	len = strlen(p)
	for(i 1 len
		c = bf_sdk_char_code_at(p i)
		; Allow only A-Z, a-z, 0-9, space, _, -, ., /, :, and backslash
		unless((c >= 48 && c <= 57) ||
		       (c >= 65 && c <= 90) ||
		       (c >= 97 && c <= 122) ||
		       c == 32 || c == 45 || c == 46 || c == 47 || c == 58 || c == 92 || c == 95
			return(nil)
		)
	)
	return(t)
)
)

procedure( bf_sdk_to_win_path(p)
let((parts)
	parts = parseString(bf_sdk_norm_path(p) "/")
	if(parts then buildString(parts "\\") else "")
)
)

procedure( bf_snapshot_backup(backupPath @optional operationId)
prog((normBackup winBackup origDesign origPath normOrigDesign normOrigPath copyCmd saveRet lastErr rc afterDesign fileLen opId errDetail dataJson)
	bf_sdk_ensure_state()
	unless(stringp(backupPath) && backupPath != ""
		return(bf_err("INVALID_BACKUP_PATH" "Backup path must be a non-empty string"))
	)
	when(bf_sdk_has_non_ascii(backupPath)
		return(bf_err("ENCODING_UNSUPPORTED" "Backup path must be pure ASCII"))
	)
	when(bf_sdk_path_has_traversal(backupPath)
		return(bf_err("INVALID_BACKUP_PATH" "Backup path must not contain path traversal segments"))
	)
	unless(bf_sdk_safe_win_backup_path_p(backupPath)
		return(bf_err("INVALID_BACKUP_PATH" "Backup path contains disallowed shell characters"))
	)
	when(boomflow_global->PluginInTransaction
		return(bf_err("SNAPSHOT_IN_TRANSACTION" "Cannot invoke bf_snapshot_backup inside an active DB transaction"))
	)
	unless(bf_sdk_fn_defined('axlRunBatchDBProgram)
		return(bf_err("SNAPSHOT_UNSUPPORTED" "axlRunBatchDBProgram is not available in this environment"))
	)
	normBackup = bf_sdk_norm_path(backupPath)
	winBackup = bf_sdk_to_win_path(normBackup)
	origDesign = if(bf_sdk_fn_defined('axlCurrentDesign) then car(errset(axlCurrentDesign() nil)) else nil)
	origPath = if(bf_sdk_fn_defined('axlGetDrawingName) then car(errset(axlGetDrawingName() nil)) else nil)
	unless(stringp(origPath) && origPath != ""
		origPath = origDesign
	)
	normOrigDesign = lowerCase(bf_sdk_norm_path(or(origDesign "")))
	normOrigPath = lowerCase(bf_sdk_norm_path(or(origPath "")))
	when(lowerCase(normBackup) == normOrigPath || lowerCase(normBackup) == normOrigDesign
		return(bf_err("SNAPSHOT_PATH_CONFLICT" "Backup path must differ from the current active design path"))
	)
	opId = if(stringp(operationId) && operationId != "" then operationId else "internal_snapshot")
	boomflow_internal_save_op_id = opId
	boomflow_global->InternalSnapshotOpId = opId
	boomflow_global->InternalSnapshotPath = normBackup
	boomflow_global->InternalSnapshotTriggered = nil
	boomflow_global->InternalSnapshotTriggeredOpId = nil
	; Non-destructive in-memory DB snapshot via axlRunBatchDBProgram(?noUnload nil ?reloadDB nil):
	; Allegro writes the complete in-memory DB (including unsaved edits) to a temp file %s
	; and copies it to backupPath WITHOUT changing axlCurrentDesign(), MRU, or the user's .brd!
	; Note: Allegro substitutes %s with forward slashes on Windows, which cmd.exe `copy` rejects
	; as switches; PowerShell Copy-Item handles both / and \ cleanly and safely.
	copyCmd = strcat("cmd /c copy /Y \"%s\" \"" winBackup "\"")
	saveRet = errset(axlRunBatchDBProgram("bf_snapshot" copyCmd ?noUnload nil ?reloadDB nil ?noLogview t ?silent t) t)
	lastErr = errset.errset
	unless(saveRet
		; Fallback for older SPB 16.6 builds where ?noLogview may not exist
		saveRet = errset(axlRunBatchDBProgram("bf_snapshot" copyCmd ?noUnload nil ?reloadDB nil ?silent t) t)
		lastErr = errset.errset
	)
	boomflow_internal_save_op_id = nil
	boomflow_global->InternalSnapshotOpId = nil
	boomflow_global->InternalSnapshotPath = nil
	; Invalidate cached handles defensively so callers always re-resolve fresh DBIDs
	boomflow_global->HandlesInvalidated = t
	boomflow_global->PluginHandleCache = nil
	rc = if(saveRet then car(saveRet) else nil)
	unless(saveRet && (rc == t || rc == 0 || rc == 1)
		errDetail = or(car(errset(sprintf(nil "rc=%L err=%L cmd=%s" rc lastErr copyCmd) nil)) "axlRunBatchDBProgram failed")
		return(bf_err("SNAPSHOT_SAVE_FAILED" errDetail errDetail))
	)
	unless(isFile(normBackup)
		return(bf_err("SNAPSHOT_FILE_MISSING" sprintf(nil "Snapshot backup file missing after rc=%L cmd=%s" rc copyCmd)))
	)
	fileLen = car(errset(fileLength(normBackup) nil))
	when(!fixp(fileLen) || fileLen <= 0
		return(bf_err("SNAPSHOT_FILE_EMPTY" "Snapshot backup file on disk is empty"))
	)
	afterDesign = if(bf_sdk_fn_defined('axlCurrentDesign) then car(errset(axlCurrentDesign() nil)) else nil)
	when(stringp(origDesign) && origDesign != "" && !equal(origDesign afterDesign)
		return(bf_err(
			"SNAPSHOT_DESIGN_CHANGED"
			"Current active design changed unexpectedly during snapshot backup"
			strcat("before=" origDesign ", after=" or(afterDesign ""))
		))
	)
	dataJson = strcat(
		"{\"backupPath\":" bf_json_encode_string(normBackup)
		",\"operationId\":" bf_json_encode_string(opId)
		",\"byteLength\":" sprintf(nil "%d" fileLen)
		",\"design\":" bf_json_encode_string(or(afterDesign ""))
		",\"dbidsInvalidated\":true"
		",\"selectionCleared\":false"
		",\"note\":\"Non-destructive in-memory DB snapshot captured via axlRunBatchDBProgram without altering active design.\"}"
	)
	return(bf_ok(dataJson))
)
)

procedure( bf_sdk_maybe_spill_response(reqId dataJson @optional maxInlineBytes dropboxDirOverride)
prog((limit dataLen dir safeReqId respPath tmpPath port writtenLen)
	bf_sdk_ensure_state()
	limit = if(fixp(maxInlineBytes) && maxInlineBytes > 0 then
		maxInlineBytes
	else
		or(boomflow_plugin_inline_response_max_bytes 32768)
	)
	unless(stringp(dataJson)
		return(bf_ok("null"))
	)
	dataLen = strlen(dataJson)
	when(dataLen <= limit
		return(bf_ok(dataJson))
	)
	dir = cond(
		(stringp(dropboxDirOverride) && dropboxDirOverride != "" dropboxDirOverride)
		(stringp(boomflow_global->ActivePluginDropboxDir) && boomflow_global->ActivePluginDropboxDir != "" boomflow_global->ActivePluginDropboxDir)
		(stringp(boomflow_global->PluginDropboxDir) && boomflow_global->PluginDropboxDir != "" boomflow_global->PluginDropboxDir)
		(t nil)
	)
	unless(stringp(dir) && dir != "" && isDir(dir)
		return(bf_err("DROPBOX_NOT_CONFIGURED" "Cannot spill large response: dropboxDir is not configured"))
	)
	when(bf_sdk_has_non_ascii(dir) || bf_sdk_path_has_traversal(dir)
		return(bf_err("INVALID_DROPBOX_DIR" "Invalid dropboxDir for response spill"))
	)
	safeReqId = if(stringp(reqId) && bf_sdk_is_valid_req_id(reqId) then reqId else "resp")
	respPath = strcat(bf_sdk_norm_path(dir) "/resp_" safeReqId ".json")
	tmpPath = strcat(bf_sdk_norm_path(dir) "/resp_" safeReqId ".tmp")
	port = outfile(tmpPath "w")
	unless(port
		return(bf_err("RESPONSE_SPILL_FAILED" "Unable to open response spill file for writing" respPath))
	)
	fprintf(port "%s" dataJson)
	close(port)
	if(bf_sdk_fn_defined('renameFile) then
		when(isFile(respPath)
			errset(deleteFile(respPath) nil)
		)
		unless(car(errset(renameFile(tmpPath respPath) nil))
			; Fallback direct write if renameFile failed on this OS/SPB build
			errset(deleteFile(tmpPath) nil)
			port = outfile(respPath "w")
			unless(port
				return(bf_err("RESPONSE_SPILL_FAILED" "Unable to finalize response spill file" respPath))
			)
			fprintf(port "%s" dataJson)
			close(port)
		)
	else
		errset(deleteFile(tmpPath) nil)
		port = outfile(respPath "w")
		unless(port
			return(bf_err("RESPONSE_SPILL_FAILED" "Unable to open response spill file" respPath))
		)
		fprintf(port "%s" dataJson)
		close(port)
	)
	writtenLen = car(errset(fileLength(respPath) nil))
	unless(isFile(respPath) && fixp(writtenLen) && writtenLen > 0
		return(bf_err("RESPONSE_SPILL_FAILED" "Response spill file verification failed" respPath))
	)
	return(bf_ok(strcat(
		"{\"responseFile\":" bf_json_encode_string(respPath)
		",\"byteLength\":" sprintf(nil "%d" writtenLen)
		"}"
	)))
)
)

procedure( bf_sdk_ensure_ir_applier_loaded()
prog((applierPath)
	bf_sdk_ensure_state()
	when(bf_sdk_fn_defined('bf_host_export_board_ir_v1) &&
	     bf_sdk_fn_defined('bf_host_apply_mutations_v1) &&
	     bf_sdk_fn_defined('bf_host_pick_start_v1) &&
	     bf_sdk_fn_defined('bf_host_pick_cancel_v1) &&
	     bf_sdk_fn_defined('bf_host_virtual_form_draft_v1)
		return(t)
	)
	when(stringp(boomflow_global->InstallPath) && boomflow_global->InstallPath != ""
		applierPath = strcat(bf_sdk_norm_path(boomflow_global->InstallPath) "/Cadence/allegro/tools/bf_ir_applier.il")
		when(isFile(applierPath)
			if(bf_sdk_fn_defined('boomflow_ensure_tool_loaded) then
				boomflow_ensure_tool_loaded(applierPath 'bf_host_export_board_ir_v1)
			else
				errset(load(applierPath) nil)
			)
		)
	)
	return(bf_sdk_fn_defined('bf_host_export_board_ir_v1))
)
)

; =============================================================================
; Plugin Registry, Interactive Undo Trampoline & Request Drop-box Dispatcher
; =============================================================================

procedure( boomflow_plugin_set_dropbox_dir(dirPath)
prog((normDir)
	bf_sdk_ensure_state()
	unless(stringp(dirPath) && dirPath != ""
		return(bf_err("INVALID_DROPBOX_DIR" "Drop-box directory path must be a non-empty string"))
	)
	when(bf_sdk_has_non_ascii(dirPath)
		return(bf_err("ENCODING_UNSUPPORTED" "Drop-box directory path must be pure ASCII"))
	)
	when(bf_sdk_path_has_traversal(dirPath)
		return(bf_err("INVALID_DROPBOX_DIR" "Drop-box directory path must not contain traversal segments"))
	)
	normDir = bf_sdk_norm_path(dirPath)
	unless(isDir(normDir)
		errset(createDir(normDir) nil)
	)
	unless(isDir(normDir)
		return(bf_err("DROPBOX_DIR_NOT_FOUND" "Drop-box directory does not exist and could not be created" normDir))
	)
	boomflow_global->PluginDropboxDir = normDir
	return(bf_ok(strcat("{\"dropboxDir\":" bf_json_encode_string(normDir) "}")))
)
)

procedure( boomflow_plugin_register(pluginId version pluginDir funcListJson)
prog((normDir parsed funcNames funcTbl fn entry fnCount)
	bf_sdk_ensure_state()
	unless(bf_sdk_is_valid_plugin_id(pluginId)
		return(bf_err("INVALID_PLUGIN_ID" "Invalid pluginId format"))
	)
	unless(stringp(version) && version != "" && !bf_sdk_has_non_ascii(version)
		return(bf_err("INVALID_VERSION" "Version must be a non-empty ASCII string"))
	)
	normDir = ""
	when(stringp(pluginDir) && pluginDir != ""
		when(bf_sdk_has_non_ascii(pluginDir)
			return(bf_err("ENCODING_UNSUPPORTED" "pluginDir must be pure ASCII"))
		)
		when(bf_sdk_path_has_traversal(pluginDir)
			return(bf_err("INVALID_PLUGIN_DIR" "pluginDir must not contain traversal segments"))
		)
		normDir = bf_sdk_norm_path(pluginDir)
	)
	cond(
		(stringp(funcListJson)
			parsed = bf_json_parse_result(funcListJson)
			unless(parsed->ok
				return(bf_err(or(parsed->code "INVALID_FUNC_LIST") or(parsed->error "Failed to parse funcListJson")))
			)
			funcNames = parsed->value
		)
		(listp(funcListJson)
			funcNames = funcListJson
		)
		(t
			return(bf_err("INVALID_FUNC_LIST" "funcListJson must be a JSON array string or list"))
		)
	)
	unless(listp(funcNames)
		return(bf_err("INVALID_FUNC_LIST" "funcListJson must decode to a list of function names"))
	)
	funcTbl = makeTable('bfPluginFuncs nil)
	fnCount = 0
	foreach(fn funcNames
		unless(bf_sdk_is_valid_func_name(fn)
			return(bf_err("INVALID_FUNC_NAME" "Invalid or forbidden plugin entry function name" or(fn "")))
		)
		when(rexMatchp("^bf_host_" lowerCase(fn))
			return(bf_err("RESERVED_HOST_PREFIX" "Plugins may not register reserved bf_host_* function names" fn))
		)
		unless(funcTbl[fn]
			funcTbl[fn] = t
			fnCount = fnCount + 1
		)
	)
	entry = ncons(nil)
	entry->pluginId = pluginId
	entry->version = version
	entry->pluginDir = normDir
	entry->functions = funcTbl
	entry->functionList = funcNames
	boomflow_global->PluginRegistry[pluginId] = entry
	return(bf_ok(strcat(
		"{\"pluginId\":" bf_json_encode_string(pluginId)
		",\"version\":" bf_json_encode_string(version)
		",\"functionCount\":" sprintf(nil "%d" fnCount)
		"}"
	)))
)
)

procedure( boomflow_plugin_unregister(pluginId)
prog((existed)
	bf_sdk_ensure_state()
	unless(stringp(pluginId) && pluginId != ""
		return(bf_err("INVALID_PLUGIN_ID" "pluginId must be a non-empty string"))
	)
	existed = if(boomflow_global->PluginRegistry[pluginId] then t else nil)
	when(existed
		remove(pluginId boomflow_global->PluginRegistry)
	)
	return(bf_ok(strcat(
		"{\"pluginId\":" bf_json_encode_string(pluginId)
		",\"unregistered\":" if(existed then "true" else "false")
		"}"
	)))
)
)

procedure( boomflow_plugin_list()
let((items k entry first parts)
	bf_sdk_ensure_state()
	parts = list("[")
	first = t
	foreach(k boomflow_global->PluginRegistry
		entry = boomflow_global->PluginRegistry[k]
		when(entry
			unless(first
				parts = cons("," parts)
			)
			first = nil
			parts = cons(
				strcat(
					"{\"pluginId\":" bf_json_encode_string(entry->pluginId)
					",\"version\":" bf_json_encode_string(entry->version)
					",\"pluginDir\":" bf_json_encode_string(or(entry->pluginDir ""))
					",\"functions\":" bf_json_encode_value(entry->functionList 0)
					"}"
				)
				parts
			)
		)
	)
	parts = cons("]" parts)
	items = buildString(reverse(parts) "")
	bf_ok(strcat("{\"plugins\":" items "}"))
)
)

procedure( bf_sdk_read_file_bounded(filePath maxBytes)
prog((sz port buf parts total line chunkLen out)
	unless(stringp(filePath) && isFile(filePath)
		return(list(nil "REQUEST_NOT_FOUND" "Request file not found"))
	)
	sz = car(errset(fileLength(filePath) nil))
	when(fixp(sz) && sz > maxBytes
		return(list(nil "REQUEST_TOO_LARGE" "Request file exceeds maximum size limit"))
	)
	port = infile(filePath)
	unless(port
		return(list(nil "REQUEST_OPEN_FAILED" "Unable to open request file"))
	)
	buf = if(bf_sdk_fn_defined('outstring) && bf_sdk_fn_defined('getOutstring) then
		car(errset(outstring() nil))
	else
		nil
	)
	parts = nil
	total = 0
	while(gets(line port)
		chunkLen = strlen(line)
		total = total + chunkLen
		when(total > maxBytes
			errset(close(port) nil)
			when(buf errset(close(buf) nil))
			return(list(nil "REQUEST_TOO_LARGE" "Request payload exceeded maximum byte budget while reading"))
		)
		if(buf then fprintf(buf "%s" line) else parts = cons(line parts))
	)
	errset(close(port) nil)
	if(buf then
		out = or(car(errset(getOutstring(buf) nil)) "")
		errset(close(buf) nil)
	else
		out = buildString(reverse(parts) "")
	)
	return(list(t "OK" out))
)
)

procedure( bf_sdk_record_consumed_req(reqId)
let((tbl order cnt oldId)
	bf_sdk_ensure_state()
	tbl = boomflow_global->PluginConsumedReqs
	tbl[reqId] = t
	order = tconc(boomflow_global->PluginConsumedOrder reqId)
	cnt = or(boomflow_global->PluginConsumedCount 0) + 1
	while(cnt > boomflow_plugin_max_consumed_reqs && order && car(order)
		oldId = car(car(order))
		if(cdr(car(order)) then
			rplaca(order cdr(car(order)))
		else
			order = nil
		)
		when(oldId && !equal(oldId reqId)
			remove(oldId tbl)
		)
		cnt = cnt - 1
	)
	boomflow_global->PluginConsumedOrder = order
	boomflow_global->PluginConsumedCount = cnt
	t
)
)

procedure( bf_sdk_design_matches_p(expectedDesign)
prog((expNorm expBase curDesign curPath curName candList cand candNorm candBase)
	unless(stringp(expectedDesign) && expectedDesign != ""
		return(t)
	)
	expNorm = lowerCase(bf_sdk_norm_path(expectedDesign))
	expBase = car(last(parseString(expNorm "/")))
	curDesign = if(bf_sdk_fn_defined('axlCurrentDesign) then car(errset(axlCurrentDesign() nil)) else nil)
	curPath = if(bf_sdk_fn_defined('axlGetDrawingName) then car(errset(axlGetDrawingName() nil)) else nil)
	curName = if(bf_sdk_fn_defined('boomflow_bridge_current_design_name) then car(errset(boomflow_bridge_current_design_name() nil)) else nil)
	candList = list(curDesign curPath curName)
	foreach(cand candList
		when(stringp(cand) && cand != "" && cand != "unnamed.brd"
			candNorm = lowerCase(bf_sdk_norm_path(cand))
			candBase = car(last(parseString(candNorm "/")))
			when(equal(candNorm expNorm) || (expBase && candBase && equal(candBase expBase))
				return(t)
			)
		)
	)
	return(nil)
)
)

procedure( bf_sdk_invoke_plugin_fn(fnSym argsVal ctxVal)
let((al hasFlex reqCount a)
	al = car(errset(arglist(fnSym) nil))
	hasFlex = nil
	reqCount = 0
	when(listp(al)
		foreach(a al
			if(member(a '(@optional @rest @key)) then
				hasFlex = t
			else
				unless(hasFlex
					reqCount = reqCount + 1
				)
			)
		)
	)
	cond(
		(!hasFlex && reqCount == 0
			funcall(fnSym)
		)
		(!hasFlex && reqCount == 1
			funcall(fnSym argsVal)
		)
		(t
			funcall(fnSym argsVal ctxVal)
		)
	)
)
)

procedure( boomflow_plugin_tx_runner_impl()
prog((fnSym argsVal ctxVal ret errInfo errSummary)
	bf_sdk_ensure_state()
	fnSym = boomflow_global->PluginTxPendingFn
	argsVal = boomflow_global->PluginTxPendingArgs
	ctxVal = boomflow_global->PluginTxPendingCtx
	boomflow_global->PluginTxPendingFn = nil
	boomflow_global->PluginTxPendingArgs = nil
	boomflow_global->PluginTxPendingCtx = nil
	boomflow_global->PluginTxCompleted = nil
	unless(fnSym && bf_sdk_fn_defined(fnSym)
		boomflow_global->PluginTxLastResult = bf_err("TX_NO_PENDING_FN" "No pending plugin function for interactive Undo runner")
		boomflow_global->PluginTxCompleted = t
		return(nil)
	)
	ret = errset(
		bf_with_transaction(lambda(() bf_sdk_invoke_plugin_fn(fnSym argsVal ctxVal)))
	t)
	errset(bf_cleanup_interactive_state() nil)
	if(ret then
		let((resVal)
			resVal = car(ret)
			if(stringp(resVal) && rexMatchp("^{\"ok\":" resVal) then
				boomflow_global->PluginTxLastResult = resVal
			else
				boomflow_global->PluginTxLastResult = bf_ok(bf_json_encode_value(resVal 0))
			)
		)
	else
		errInfo = errset.errset
		errSummary = or(car(errset(sprintf(nil "%L" errInfo) nil)) "plugin transaction execution failed")
		boomflow_global->PluginTxLastResult = bf_err("PLUGIN_TX_EXEC_ERROR" errSummary)
	)
	boomflow_global->PluginTxCompleted = t
	return(t)
)
)

procedure( boomflow_plugin_tx_runner()
	boomflow_plugin_tx_runner_impl()
)

procedure( boomflow_plugin_dispatch(handle)
prog((dropboxDir reqFile readRes rawJson parsed reqObj jsonHandle reqId expDesign deadlineMs nowMs pluginId funcName isHostCmd hostSym entry fnSym argsVal argsParsed ctx txMode callRet resVal errInfo errSummary keepInteractive)
	bf_sdk_ensure_state()
	; 1. Strict handle format check: ^req_[0-9a-f]{32}$ (pure ASCII, no slashes/dots)
	unless(bf_sdk_is_valid_handle(handle)
		return(bf_err("INVALID_HANDLE" "Invalid drop-box request handle"))
	)
	dropboxDir = boomflow_global->PluginDropboxDir
	unless(stringp(dropboxDir) && dropboxDir != "" && isDir(dropboxDir)
		return(bf_err("DROPBOX_NOT_CONFIGURED" "Plugin drop-box directory is not configured"))
	)
	; 2. Bounded single-pass read of <dropboxDir>/<handle>.json (max 4 MB)
	reqFile = strcat(dropboxDir "/" handle ".json")
	readRes = bf_sdk_read_file_bounded(reqFile boomflow_plugin_max_json_bytes)
	unless(car(readRes)
		return(bf_err(cadr(readRes) caddr(readRes)))
	)
	rawJson = caddr(readRes)
	; 3. Parse JSON via recursive-descent parser (NEVER evalstring!)
	parsed = bf_json_parse_result(rawJson)
	unless(parsed->ok
		return(bf_err(or(parsed->code "JSON_PARSE_ERROR") or(parsed->error "Invalid request JSON")))
	)
	reqObj = parsed->value
	unless(tablep(reqObj)
		return(bf_err("INVALID_REQUEST_SHAPE" "Drop-box request root must be a JSON object"))
	)
	; Verify handle consistency when present in payload
	when(bf_json_obj_has(reqObj "handle")
		jsonHandle = bf_json_obj_get(reqObj "handle")
		unless(equal(jsonHandle handle)
			return(bf_err("HANDLE_MISMATCH" "Payload handle does not match requested drop-box handle"))
		)
	)
	; Extract and validate requestId + one-time replay protection
	reqId = bf_json_obj_get(reqObj "requestId")
	unless(bf_sdk_is_valid_req_id(reqId)
		return(bf_err("INVALID_REQUEST_ID" "Missing or invalid requestId in drop-box payload"))
	)
	when(boomflow_global->PluginConsumedReqs[reqId]
		return(bf_err("REPLAY_REJECTED" "Request ID has already been consumed"))
	)
	bf_sdk_record_consumed_req(reqId)
	; Check expectedDesign when provided
	when(bf_json_obj_has(reqObj "expectedDesign")
		expDesign = bf_json_obj_get(reqObj "expectedDesign")
		when(stringp(expDesign) && expDesign != "" && !bf_sdk_design_matches_p(expDesign)
			return(bf_err("STALE_DROPPED" "Active design does not match expectedDesign" expDesign))
		)
	)
	; Check deadlineMs when provided
	when(bf_json_obj_has(reqObj "deadlineMs")
		deadlineMs = bf_json_obj_get(reqObj "deadlineMs")
		when(numberp(deadlineMs) && deadlineMs > 0
			nowMs = bf_sdk_now_epoch_ms()
			when(numberp(nowMs) && nowMs > float(deadlineMs)
				return(bf_err("STALE_DROPPED" "Request deadline exceeded"))
			)
		)
	)
	; 4. Route fixed internal host dispatcher (bf_host_*) OR registered plugin function (fail closed!)
	pluginId = bf_json_obj_get(reqObj "pluginId")
	funcName = bf_json_obj_get(reqObj "function")
	unless(stringp(funcName) && funcName != ""
		return(bf_err("MISSING_TARGET" "Drop-box payload must specify function"))
	)
	isHostCmd = nil
	hostSym = nil
	if(rexMatchp("^bf_host_" funcName) then
		hostSym = boomflow_global->HostDispatchTable[funcName]
		unless(hostSym
			return(bf_err("HOST_FUNCTION_NOT_ALLOWED" "Unknown or disallowed bf_host_* dispatcher command" funcName))
		)
		bf_sdk_ensure_ir_applier_loaded()
		unless(bf_sdk_fn_defined(hostSym)
			return(bf_err("HOST_FUNCTION_NOT_LOADED" "Internal host IR/applier function is not loaded" funcName))
		)
		isHostCmd = t
		fnSym = hostSym
		unless(stringp(pluginId) && pluginId != ""
			pluginId = "boomflow.host"
		)
	else
		unless(stringp(pluginId) && pluginId != ""
			return(bf_err("MISSING_TARGET" "Drop-box payload must specify pluginId and function"))
		)
		entry = boomflow_global->PluginRegistry[pluginId]
		unless(entry
			return(bf_err("PLUGIN_NOT_REGISTERED" "Plugin is not registered in this session" pluginId))
		)
		unless(entry->functions && entry->functions[funcName]
			return(bf_err("FUNCTION_NOT_REGISTERED" "Function is not registered for this plugin" funcName))
		)
		fnSym = stringToSymbol(funcName)
		unless(bf_sdk_fn_defined(fnSym)
			return(bf_err("FUNCTION_NOT_LOADED" "Registered plugin function is not defined in SKILL runtime" funcName))
		)
	)
	; Extract arguments (supports both structured "args" and stringified "argsJson")
	argsVal = nil
	if(bf_json_obj_has(reqObj "args") then
		argsVal = bf_json_obj_get(reqObj "args")
	else
		when(bf_json_obj_has(reqObj "argsJson")
			let((rawArgs)
				rawArgs = bf_json_obj_get(reqObj "argsJson")
				when(stringp(rawArgs) && rawArgs != ""
					argsParsed = bf_json_parse_result(rawArgs)
					unless(argsParsed->ok
						return(bf_err(or(argsParsed->code "INVALID_ARGS_JSON") or(argsParsed->error "Failed to parse argsJson")))
					)
					argsVal = argsParsed->value
					reqObj["args"] = argsVal
				)
			)
		)
	)
	ctx = ncons(nil)
	ctx->requestId = reqId
	ctx->pluginId = pluginId
	ctx->commandId = bf_json_obj_get(reqObj "commandId" "")
	ctx->handle = handle
	ctx->expectedDesign = or(expDesign "")
	ctx->deadlineMs = deadlineMs
	ctx->operationId = bf_json_obj_get(reqObj "operationId" "")
	ctx->dropboxDir = dropboxDir
	; 5. Set active cancel/progress context and invoke inside errset
	boomflow_global->ActivePluginCancelFlag = strcat(dropboxDir "/cancel_" reqId ".flag")
	boomflow_global->ActivePluginReqId = reqId
	boomflow_global->ActivePluginId = pluginId
	boomflow_global->ActivePluginDropboxDir = dropboxDir
	boomflow_global->ActivePluginPollCount = 0
	when(bf_should_cancel()
		errset(bf_cleanup_interactive_state() nil)
		boomflow_global->ActivePluginCancelFlag = nil
		boomflow_global->ActivePluginReqId = nil
		boomflow_global->ActivePluginId = nil
		boomflow_global->ActivePluginDropboxDir = nil
		return(bf_err("CANCELLED" "Plugin request was cancelled before execution"))
	)
	if(isHostCmd then
		reqObj["_dropboxDir"] = dropboxDir
		reqObj["_requestId"] = reqId
		reqObj["_pluginId"] = pluginId
		reqObj["_handle"] = handle
		keepInteractive = equal(funcName "bf_host_pick_start_v1")
		callRet = errset(funcall(fnSym reqObj) t)
		unless(keepInteractive && boomflow_global->ActivePickLease
			errset(bf_cleanup_interactive_state() nil)
		)
		boomflow_global->ActivePluginCancelFlag = nil
		boomflow_global->ActivePluginReqId = nil
		boomflow_global->ActivePluginId = nil
		boomflow_global->ActivePluginDropboxDir = nil
		unless(callRet
			errInfo = errset.errset
			errSummary = or(car(errset(sprintf(nil "%L" errInfo) nil)) "Host IR/mutation command failed")
			when(strlen(errSummary) > 512
				errSummary = strcat(substring(errSummary 1 512) "...")
			)
			return(bf_err("HOST_EXEC_ERROR" errSummary))
		)
		resVal = car(callRet)
		if(stringp(resVal) && rexMatchp("^{\"ok\":" resVal) then
			return(resVal)
		else
			return(bf_ok(bf_json_encode_value(resVal 0)))
		)
	else
		txMode = bf_json_obj_get(reqObj "transaction" "")
		if(equal(txMode "interactive_undo") && bf_sdk_fn_defined('axlDBTransactionStart) then
			boomflow_global->PluginTxPendingFn = fnSym
			boomflow_global->PluginTxPendingArgs = argsVal
			boomflow_global->PluginTxPendingCtx = ctx
			boomflow_global->PluginTxLastResult = nil
			boomflow_global->PluginTxCompleted = nil
			callRet = errset(boomflow_plugin_tx_runner() t)
			errset(bf_cleanup_interactive_state() nil)
			boomflow_global->ActivePluginCancelFlag = nil
			boomflow_global->ActivePluginReqId = nil
			boomflow_global->ActivePluginId = nil
			boomflow_global->ActivePluginDropboxDir = nil
			if(boomflow_global->PluginTxCompleted && stringp(boomflow_global->PluginTxLastResult) then
				return(boomflow_global->PluginTxLastResult)
			else
				errInfo = errset.errset
				errSummary = or(car(errset(sprintf(nil "%L" errInfo) nil)) "Plugin transaction runner failed")
				return(bf_err("PLUGIN_TX_EXEC_ERROR" errSummary))
			)
		else
			callRet = errset(bf_sdk_invoke_plugin_fn(fnSym argsVal ctx) t)
			errset(bf_cleanup_interactive_state() nil)
			boomflow_global->ActivePluginCancelFlag = nil
			boomflow_global->ActivePluginReqId = nil
			boomflow_global->ActivePluginId = nil
			boomflow_global->ActivePluginDropboxDir = nil
			unless(callRet
				errInfo = errset.errset
				errSummary = or(car(errset(sprintf(nil "%L" errInfo) nil)) "Plugin execution failed")
				when(strlen(errSummary) > 512
					errSummary = strcat(substring(errSummary 1 512) "...")
				)
				return(bf_err("PLUGIN_EXEC_ERROR" errSummary))
			)
			resVal = car(callRet)
			if(stringp(resVal) && rexMatchp("^{\"ok\":" resVal) then
				return(resVal)
			else
				return(bf_ok(bf_json_encode_value(resVal 0)))
			)
		)
	)
)
)

; =============================================================================
; SPB API Introspection Matrix Helper
; =============================================================================

procedure( bf_introspect_api_matrix(@optional outPath)
prog((apiSyms verText fullVer isViewer items first availCount checkedCount sym fnDef argRet argText entryJson matrixJson port normOut)
	bf_sdk_ensure_state()
	apiSyms = '(
		axlSaveDesign
		axlCurrentDesign
		axlGetDrawingName
		axlDBGetDesign
		axlDBGetDesignUnits
		axlCmdRegister
		axlDBTransactionStart
		axlDBTransactionCommit
		axlDBTransactionRollback
		axlDBTransactionMark
		axlDBTransactionOops
		axlDBCloak
		axlUIWUpdate
		axlUIWTimerAdd
		axlUIWTimerRemove
		axlUIMenuFind
		axlUIMenuInsert
		axlTriggerSet
		axlTriggerClear
		axlCancelEnterFun
		axlEnterPoint
		axlEnterBox
		axlSelect
		axlGetSelSet
		axlClearSelSet
		axlSetFindFilter
		axlHighlightObject
		axlDehighlightObject
		axlVisibleUpdate
		axlFlushDisplay
		axlDBCreateVia
		axlDBCreateLine
		axlDBCreatePath
		axlDBCreateText
		axlDBChangeText
		axlDBCreateShape
		axlDeleteObject
		axlTransformObject
		axlVersion
		axlGetVariable
		axlSetVariable
		axlApplicationModeGet
		axlApplicationModeSet
		axlCNSDesignModeGet
		axlCnsDiffPairCreate
		axlRunBatchDBProgram
		axlHttp
		axlShell
		ipcBeginProcess
		ipcWriteProcess
		ipcKillProcess
		ipcIsAliveProcess
	)
	verText = or(
		(bf_sdk_fn_defined('axlVersion) && car(errset(axlVersion('version) nil)))
		"unknown"
	)
	fullVer = or(
		(bf_sdk_fn_defined('axlVersion) && car(errset(axlVersion('fullVersion) nil)))
		verText
	)
	isViewer = if(bf_sdk_fn_defined('axlVersion) && car(errset(axlVersion('isViewer) nil)) then "true" else "false")
	items = list("{")
	first = t
	availCount = 0
	checkedCount = 0
	foreach(sym apiSyms
		checkedCount = checkedCount + 1
		fnDef = getd(sym)
		if(fnDef then
			availCount = availCount + 1
			argRet = errset(arglist(sym) nil)
			argText = if(argRet then or(car(errset(sprintf(nil "%L" car(argRet)) nil)) "nil") else nil)
		else
			argText = nil
		)
		unless(first
			items = cons("," items)
		)
		first = nil
		entryJson = strcat(
			bf_json_encode_string(symbolToString(sym))
			":{\"available\":" if(fnDef then "true" else "false")
			",\"arglist\":" if(stringp(argText) then bf_json_encode_string(argText) else "null")
			"}"
		)
		items = cons(entryJson items)
	)
	items = cons("}" items)
	matrixJson = strcat(
		"{\"sdkVersion\":" sprintf(nil "%d" boomflow_sdk_version)
		",\"version\":" bf_json_encode_string(verText)
		",\"fullVersion\":" bf_json_encode_string(fullVer)
		",\"isViewer\":" isViewer
		",\"checkedCount\":" sprintf(nil "%d" checkedCount)
		",\"availableCount\":" sprintf(nil "%d" availCount)
		",\"apis\":" buildString(reverse(items) "")
		"}"
	)
	when(stringp(outPath) && outPath != ""
		when(bf_sdk_has_non_ascii(outPath)
			return(bf_err("ENCODING_UNSUPPORTED" "Output path must be pure ASCII"))
		)
		when(bf_sdk_path_has_traversal(outPath)
			return(bf_err("INVALID_OUT_PATH" "Output path must not contain traversal segments"))
		)
		normOut = bf_sdk_norm_path(outPath)
		port = outfile(normOut "w")
		unless(port
			return(bf_err("WRITE_FAILED" "Unable to open output path for writing" normOut))
		)
		fprintf(port "%s\n" matrixJson)
		close(port)
		return(bf_ok(strcat(
			"{\"outPath\":" bf_json_encode_string(normOut)
			",\"version\":" bf_json_encode_string(verText)
			",\"checkedCount\":" sprintf(nil "%d" checkedCount)
			",\"availableCount\":" sprintf(nil "%d" availCount)
			"}"
		)))
	)
	return(bf_ok(matrixJson))
)
)
