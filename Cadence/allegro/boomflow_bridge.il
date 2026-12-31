procedure( boomflow_ensure_runtime_loaded()
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	unless(boundp('boomflow_internal_save_op_id)
		defvar(boomflow_internal_save_op_id nil)
	)
	unless(boomflow_global->InstallPath && boomflow_global->InstallPath != ""
		boomflow_global->InstallPath = axlOSSlash(getWorkingDir())
	)
	unless(boomflow_global->RuntimeLoaded
		boomflow_global->RuntimeLoaded = t
	)
	unless(fixp(boomflow_global->DocumentEpoch) && boomflow_global->DocumentEpoch > 0
		boomflow_global->DocumentEpoch = 1
	)
	unless(fixp(boomflow_global->DesignRevision) && boomflow_global->DesignRevision > 0
		boomflow_global->DesignRevision = 1
	)
	when(!boomflow_global->PluginTxCmdRegistered && boomflow_bridge_function_defined('boomflow_bridge_register_plugin_tx_cmd)
		boomflow_bridge_register_plugin_tx_cmd()
	)
	t
)
unless(boundp('boomflow_logo_max_bmp_bytes)
	boomflow_logo_max_bmp_bytes = 20971520
)
unless(boundp('boomflow_log_verbose)
	boomflow_log_verbose = nil
)

procedure( boomflow_log_info(fmt @optional a b c d e)
	when(boomflow_log_verbose
		if(a == nil then
			printf(fmt)
		else
			printf(fmt a b c d e)
		)
	)
)

procedure( boomflow_log_critical(fmt @optional a b c d e)
	if(a == nil then
		printf(fmt)
	else
		printf(fmt a b c d e)
	)
)

procedure( boomflow_bridge_is_critical_stderr(line)
let((text)
	text = lowerCase(sprintf(nil "%L" line))
	or(
		rexMatchp("error" text)
		rexMatchp("fail" text)
		rexMatchp("exception" text)
		rexMatchp("timeout" text)
	)
)
)
procedure( boomflow_bridge_is_ipc_connect_timeout(line)
let((text)
	text = lowerCase(sprintf(nil "%L" line))
	or(
		rexMatchp("connection timeout" text)
		rexMatchp("rendezvous timeout" text)
		rexMatchp("cannot launch server" text)
		rexMatchp("failed to start on" text)
	)
)
)

procedure( boomflow_form_file_exists(formFile @optional featureName)
let((ok name)
	ok = isFile(formFile)
	unless(ok
		name = featureName
		when(name == nil || name == ""
			name = "unknown"
		)
		printf(">>BoomFlow form file missing (%L): %L\n" name formFile)
	)
	ok
)
)

; Quietly filter noisy "function xxx redefined" messages during SKILL load(),
; while preserving normal stdout and errport diagnostics (never swallows errset.errset).
procedure( boomflow_load_skill_quiet(filePath)
let((ret sink captured origPoport lines)
	ret = nil
	when(filePath && isFile(filePath)
		if(boomflow_bridge_function_defined('outstring) && boomflow_bridge_function_defined('getOutstring) then
			origPoport = if(boundp('poport) then poport else nil)
			sink = car(errset(outstring() nil))
			if(sink then
				let(((poport sink))
					ret = load(filePath)
				)
				captured = or(car(errset(getOutstring(sink) nil)) "")
				errset(close(sink) nil)
				when(stringp(captured) && captured != ""
					lines = parseString(captured "\n")
					foreach(ln lines
						let((cleanLn)
							cleanLn = car(parseString(ln "\r"))
							when(cleanLn && cleanLn != "" && !rexMatchp("^function .+ redefined$" cleanLn)
								if(origPoport then
									fprintf(origPoport "%s\n" cleanLn)
								else
									printf("%s\n" cleanLn)
								)
							)
						)
					)
				)
			else
				ret = load(filePath)
			)
		else
			ret = load(filePath)
		)
	)
	ret
)
)

procedure( boomflow_load_skill_file(filePath)
	boomflow_load_skill_quiet(filePath)
)

procedure( boomflow_file_signature(filePath)
let((mt sz)
	mt = errset(fileTimeModified(filePath) t)
	sz = errset(fileLength(filePath) t)
	if(mt && sz && car(mt) && car(sz) then
		sprintf(nil "%L:%L" car(mt) car(sz))
	else
		nil
	)
)
)

procedure( boomflow_ensure_tool_loaded(filePath @optional guardSym)
prog((sig sigKey tbl prev loaded)
	unless(filePath && isFile(filePath)
		return(nil)
	)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	unless(boomflow_global->ToolFileSigs
		boomflow_global->ToolFileSigs = makeTable('boomflow_tool_sigs nil)
	)
	tbl = boomflow_global->ToolFileSigs
	sigKey = lowerCase(axlOSSlash(filePath))
	sig = boomflow_file_signature(filePath)
	prev = tbl[sigKey]
	when(sig && prev && equal(sig prev) && (guardSym == nil || boomflow_bridge_function_defined(guardSym))
		return(t)
	)
	loaded = boomflow_load_skill_quiet(filePath)
	when(loaded && sig
		tbl[sigKey] = sig
		when(prev && !equal(sig prev)
			boomflow_log_info(">>BoomFlow hot-reloaded tool: %s\n" filePath)
		)
	)
	return(loaded)
)
)

; Load an Allegro tool by bare module name (e.g. "layer_view") relative to this session's
; own active boomflow_global->InstallPath so a running session never mixes tools across runtimes.
procedure( boomflow_ensure_tool_by_name(toolName @optional guardSym)
prog((toolPath)
	unless(stringp(toolName) && toolName != ""
		return(nil)
	)
	boomflow_ensure_runtime_loaded()
	unless(boundp('boomflow_global) && stringp(boomflow_global->InstallPath) && boomflow_global->InstallPath != ""
		return(nil)
	)
	toolPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tools/" toolName ".il")
	return(boomflow_ensure_tool_loaded(toolPath guardSym))
)
)

procedure( boomflow_runtime_json_escape(val)
let((s)
	s = if(stringp(val) then val else "")
	s = buildString(parseString(s "\\") "\\\\")
	s = buildString(parseString(s "\"") "\\\"")
	s = buildString(parseString(s "\r\n") " ")
	s
)
)

procedure( boomflow_runtime_info()
let((rtId bridgeRtId instPath stubRoot)
	boomflow_ensure_runtime_loaded()
	rtId = if(boundp('boomflow_global) && stringp(boomflow_global->RuntimeId) then boomflow_global->RuntimeId else "")
	bridgeRtId = if(boundp('boomflow_global) && stringp(boomflow_global->BridgeServerRuntimeId) then boomflow_global->BridgeServerRuntimeId else "")
	instPath = if(boundp('boomflow_global) && stringp(boomflow_global->InstallPath) then boomflow_global->InstallPath else "")
	stubRoot = if(boundp('boomflow_global) && stringp(boomflow_global->StubRoot) then boomflow_global->StubRoot else "")
	sprintf(
		nil
		"{\"runtimeId\":\"%s\",\"bridgeRuntimeId\":\"%s\",\"installPath\":\"%s\",\"stubRoot\":\"%s\"}"
		boomflow_runtime_json_escape(rtId)
		boomflow_runtime_json_escape(bridgeRtId)
		boomflow_runtime_json_escape(instPath)
		boomflow_runtime_json_escape(stubRoot)
	)
)
)

procedure( boomflow_runtime_idle_check_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->RuntimeIdleCheckTimerId = nil
		unless(boomflow_global->BridgeProcessing || boomflow_global->BridgePending || (boomflow_global->BridgeQueue && car(boomflow_global->BridgeQueue))
			when(boomflow_bridge_function_defined('boomflow_runtime_maybe_switch)
				errset(boomflow_runtime_maybe_switch() nil)
			)
		)
	)
)

procedure( boomflow_runtime_schedule_idle_check()
	when(boundp('boomflow_global) && boomflow_global->PointerFile && boomflow_bridge_function_defined('boomflow_runtime_maybe_switch)
		when(boomflow_bridge_function_defined('axlUIWTimerAdd)
			unless(boomflow_global->RuntimeIdleCheckTimerId
				boomflow_global->RuntimeIdleCheckTimerId = car(errset(axlUIWTimerAdd(nil 50 t 'boomflow_runtime_idle_check_cb) nil))
			)
		)
	)
)

procedure( boomflow_runtime_deferred_restart_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->RuntimeRestartTimerId = nil
		unless(boomflow_global->BridgeStopping
			errset(boomflow_bridge_restart() nil)
		)
	)
)

procedure( boomflow_runtime_switch_and_restart_bridge()
prog((switched curRt bridgeRt targetBin currentBin needRestart)
	boomflow_ensure_runtime_loaded()
	switched = nil
	when(boomflow_bridge_function_defined('boomflow_runtime_maybe_switch)
		; A failed load must abort the request before scheduling any restart.
		switched = boomflow_runtime_maybe_switch(t)
	)
	curRt = if(stringp(boomflow_global->RuntimeId) then boomflow_global->RuntimeId else "")
	bridgeRt = if(stringp(boomflow_global->BridgeServerRuntimeId) then boomflow_global->BridgeServerRuntimeId else "")
	targetBin = boomflow_bridge_norm_path_ci(boomflow_bridge_resolve_server_binary())
	currentBin = boomflow_bridge_norm_path_ci(boomflow_global->BridgeServerBinaryPath)
	needRestart = or(
		(curRt != "" && !equal(curRt bridgeRt))
		(targetBin != "" && currentBin != "" && !equal(targetBin currentBin))
		(targetBin != "" && currentBin == "" && curRt != "")
	)
	when(needRestart
		when(boomflow_global->RuntimeRestartTimerId && boomflow_bridge_function_defined('axlUIWTimerRemove)
			errset(axlUIWTimerRemove(boomflow_global->RuntimeRestartTimerId) nil)
			boomflow_global->RuntimeRestartTimerId = nil
		)
		if(boomflow_bridge_function_defined('axlUIWTimerAdd) then
			boomflow_global->RuntimeRestartTimerId = car(errset(axlUIWTimerAdd(nil 80 t 'boomflow_runtime_deferred_restart_cb) nil))
			unless(boomflow_global->RuntimeRestartTimerId
				error("BoomFlow failed to schedule bridge restart.\n")
			)
		else
			errset(boomflow_bridge_restart() nil)
		)
	)
	return(sprintf(
		nil
		"{\"switched\":%s,\"restarting\":%s,\"runtimeId\":\"%s\",\"bridgeRuntimeId\":\"%s\"}"
		if(switched then "true" else "false")
		if(needRestart then "true" else "false")
		boomflow_runtime_json_escape(curRt)
		boomflow_runtime_json_escape(bridgeRt)
	))
)
)

procedure( boomflow_about_open_url(url)
let((ok)
	ok = nil
	when(stringp(url) && url != ""
		when(boomflow_bridge_function_defined('axlHttp)
			ok = car(errset(axlHttp(url) nil))
		)
		unless(ok
			errset(shell(sprintf(nil "start \"\" \"%s\"" url)) nil)
		)
	)
	t
)
)

procedure( boomflow_about_refresh(form)
let((statusText verText alive)
	when(form && boomflow_bridge_function_defined('axlIsFormType) && axlIsFormType(form)
		alive = and(
			boundp('boomflow_global)
			boomflow_bridge_function_defined('boomflow_bridge_is_tcp_server_alive)
			boomflow_bridge_is_tcp_server_alive()
			boomflow_global->BridgeTcpPort
		)
		statusText = if(alive then
			sprintf(nil "Connected (127.0.0.1:%L)" boomflow_global->BridgeTcpPort)
		else
			"Offline (click Reconnect or run: BoomFlow)"
		)
		verText = or(
			(boomflow_bridge_function_defined('axlVersion) && car(errset(axlVersion('fullVersion) nil)))
			(boomflow_bridge_function_defined('axlVersion) && car(errset(axlVersion('tVersion) nil)))
			"Cadence Allegro"
		)
		errset(axlFormSetField(form "bridge_status" statusText) nil)
		errset(axlFormSetField(form "allegro_info" verText) nil)
	)
	t
)
)

procedure( boomflow_about_show()
let((form)
	form = boomflow_about_createform()
	when(form
		boomflow_about_refresh(form)
		axlFormDisplay(form)
	)
)
)

procedure( boomflow_about_createform()
let((file form)
	file = strcat(boomflow_global->InstallPath "/Cadence/allegro/form/boomflow_about.form")
	form = nil
	when(boomflow_form_file_exists(file "about")
		when(boundp('boomflow_about_form)
			when(axlIsFormType(eval('boomflow_about_form))
				axlFormClose(eval('boomflow_about_form))
			)
		)
		form = axlFormCreate('boomflow_about_form file nil 'boomflow_about_CB t)
	)
	form
)
)

procedure( boomflow_about_CB(form)
	case(form->curField
		("open_website"
			boomflow_about_open_url("https://flow.boooom.cn")
		)
		("open_github"
			boomflow_about_open_url("https://github.com/boooomkoko/BoomFlow")
		)
		("reconnect"
			errset(axlFormSetField(form "bridge_status" "Reconnecting...") nil)
			when(boomflow_bridge_function_defined('boomflow_bridge_restart)
				errset(boomflow_bridge_restart() nil)
			)
		)
		("close"
			axlFormClose(form)
		)
	)
)

procedure( boomflow_menu_disabled_p()
	or(
		(boundp('boomflow_disable_menu) && boomflow_disable_menu)
		(boomflow_bridge_function_defined('axlGetVariable) && car(errset(axlGetVariable("boomflow_no_menu") nil)))
	)
)

procedure( boomflow_menu_insert()
prog((menuId menuList)
	when(boomflow_menu_disabled_p()
		return(nil)
	)
	unless(boomflow_bridge_function_defined('axlUIMenuFind) && boomflow_bridge_function_defined('axlUIMenuInsert)
		return(nil)
	)
	; Deduplicate in memory by command string to avoid axlUIMenuDump/Load temp I/O conflicts
	when(car(errset(axlUIMenuFind(nil "skill boomflow_about_show") nil))
		return(t)
	)
	; Use official Cadence -1 anchor (insert before Help menu), works across SPB 16.6 - 25.1
	menuId = car(errset(axlUIMenuFind(nil -1) nil))
	when(menuId == nil
		return(nil)
	)
	menuList = '(
		(popup "&BoomFlow")
			("Working Directory" "filemgr")
			(separator)
			("About BoomFlow" "skill boomflow_about_show")
		(end)
	)
	return(car(errset(axlUIMenuInsert(menuId menuList) nil)))
)
)

; Cadence axlTriggerSet('menu ...) callback must accept exactly one argument t_menufile
procedure( boomflow_menu_trigger(t_menufile)
	errset(boomflow_menu_insert() nil)
	t
)

procedure( boomflow_menu_register()
prog(()
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	; Hot-reload cleanup: remove any legacy menu re-check timer left by older versions
	when(boomflow_global->MenuTimerId && boomflow_bridge_function_defined('axlUIWTimerRemove)
		errset(axlUIWTimerRemove(boomflow_global->MenuTimerId) nil)
		boomflow_global->MenuTimerId = nil
	)
	if(boomflow_menu_disabled_p() then
		when(boomflow_bridge_function_defined('axlTriggerClear)
			errset(axlTriggerClear('menu 'boomflow_menu_trigger) nil)
		)
		boomflow_global->MenuTriggerRegistered = nil
		return(nil)
	)
	when(boomflow_bridge_function_defined('axlTriggerSet)
		when(boomflow_bridge_function_defined('axlTriggerClear)
			errset(axlTriggerClear('menu 'boomflow_menu_trigger) nil)
		)
		errset(axlTriggerSet('menu 'boomflow_menu_trigger) nil)
		boomflow_global->MenuTriggerRegistered = t
	)
	return(t)
)
)

procedure( boomflow_menu_load(@optional forceImmediate)
prog((designActive menuReady)
	boomflow_menu_register()
	when(boomflow_menu_disabled_p()
		return(nil)
	)
	; During startup (allegro.ilinit), only register official 'menu trigger so Allegro inserts
	; the menu after menu bar construction; on manual hot-reload in an active session, insert now.
	designActive = and(
		boomflow_bridge_function_defined('axlCurrentDesign)
		stringp(car(errset(axlCurrentDesign() nil)))
	)
	menuReady = and(
		boomflow_bridge_function_defined('axlUIMenuFind)
		car(errset(axlUIMenuFind(nil -1) nil)) != nil
	)
	when(forceImmediate || !boomflow_bridge_function_defined('axlTriggerSet) || (designActive && menuReady)
		return(boomflow_menu_insert())
	)
	return(t)
)
)
procedure( boomflow_bridge_has_non_ascii(str)
let((found i n sym codeRes code)
	found = nil
	when(stringp(str)
		n = strlen(str)
		i = 1
		while(i <= n && !found
			sym = getchar(str i)
			codeRes = errset(charToInt(sym) nil)
			code = if(codeRes then car(codeRes) else nil)
			when(!numberp(code) || code < 0 || code > 127
				found = t
			)
			i = i + 1
		)
	)
	found
)
)
procedure( boomflow_bridge_get_tempdir()
let((tt pubDir)
	tt = getShellEnvVar("TEMP")
	unless(tt && tt != ""
		tt = getWorkingDir()
	)
	tt = axlOSSlash(tt)
	when(boomflow_bridge_has_non_ascii(tt)
		pubDir = getShellEnvVar("PUBLIC")
		unless(pubDir && pubDir != "" && !boomflow_bridge_has_non_ascii(pubDir)
			pubDir = "C:/Users/Public"
		)
		tt = strcat(axlOSSlash(pubDir) "/boomflow_temp")
		unless(isDir(tt)
			errset(createDir(tt) nil)
		)
	)
	tt
)
)
procedure( boomflow_temp_file_path(prefix suffix)
let((tmpRoot tag)
	tmpRoot = boomflow_bridge_get_tempdir()
	unless(boundp('boomflow_tmp_counter)
		boomflow_tmp_counter = 0
	)
	boomflow_tmp_counter = boomflow_tmp_counter + 1
	tag = sprintf(nil "%d" boomflow_tmp_counter)
	strcat(tmpRoot "/" prefix "_" tag suffix)
)
)

procedure( boomflow_bridge_function_defined(sym)
let((fn)
	fn = nil
	when(sym
		fn = getd(sym)
	)
	if(fn then t else nil)
)
)
procedure( boomflow_bridge_current_design_name()
let((ret name candidate parts)
	name = ""
	when(boomflow_bridge_function_defined('axlCurrentDesign)
		ret = errset(axlCurrentDesign() t)
		when(ret && stringp(car(ret))
			candidate = buildString(parseString(car(ret) "\r\n") " ")
			when(candidate != "" && candidate != "nil"
				name = candidate
			)
		)
	)
	when(name == ""
		when(boomflow_bridge_function_defined('axlDBGetDesign)
			ret = errset(axlDBGetDesign()->name t)
			when(ret && stringp(car(ret))
				candidate = buildString(parseString(car(ret) "\r\n") " ")
				when(candidate != "" && candidate != "nil"
					name = candidate
				)
			)
		)
	)
	when(name == ""
		ret = errset(axlOSSlash(getWorkingDir()) t)
		when(ret && stringp(car(ret))
			parts = axlDMFileParts(car(ret))
			when(parts
				candidate = car(last(parts))
				when(candidate && candidate != "" && candidate != "nil"
					name = candidate
				)
			)
		)
	)
	when(name != ""
		when(nindex(name "/")
			parts = axlDMFileParts(name)
			when(parts
				candidate = car(last(parts))
				when(candidate && candidate != ""
					name = candidate
				)
			)
		)
	)
	name = buildString(parseString(name "\r\n") " ")
	when(name == "nil" || name == "\"\"" || name == ""
		name = "unnamed.brd"
	)
	name
)
)
procedure( boomflow_bridge_ipc_available()
	and(boomflow_bridge_function_defined('ipcBeginProcess) boomflow_bridge_function_defined('ipcIsAliveProcess))
)
procedure( boomflow_bridge_is_tcp_server_alive()
prog((cid ret)
	unless(boundp('boomflow_global)
		return(nil)
	)
	cid = boomflow_global->BridgeTcpServerCid
	unless(cid
		return(nil)
	)
	unless(boomflow_bridge_function_defined('ipcIsAliveProcess)
		return(t)
	)
	ret = errset(ipcIsAliveProcess(cid) t)
	if(ret then
		return(car(ret))
	else
		return(nil)
	)
)
)
procedure( boomflow_bridge_extract_message(@optional a b c)
let((msg)
	msg = nil
	when(stringp(c)
		msg = c
	)
	unless(msg
		when(stringp(b)
			msg = b
		)
	)
	unless(msg
		when(stringp(a)
			msg = a
		)
	)
	when(msg
		msg = car(parseString(msg "\r\n"))
	)
	msg
)
)
; Reset in-flight command processing state. Only called on transport exit or bridge restart.
; Background: process_pending uses BridgeProcessing for re-entrancy protection and resets it
; via errset on normal errors. If a synchronous batch program dialog (axlRunBatchDBProgram) is
; forcibly closed, a non-local exit can skip the post-errset reset and leave BridgeProcessing t.
; Clearing in-flight state on transport lifecycle events allows automatic recovery on restart
; without restarting Allegro.
unless(boundp('boomflow_bridge_max_queue)
	boomflow_bridge_max_queue = 64
)
unless(boundp('boomflow_bridge_ipc_chunk_bytes)
	boomflow_bridge_ipc_chunk_bytes = 2048
)
unless(boundp('boomflow_bridge_deferred_init_ms)
	boomflow_bridge_deferred_init_ms = 500
)
unless(boundp('boomflow_bridge_ready_timeout_ms)
	boomflow_bridge_ready_timeout_ms = 12000
)

; Allegro 16.6 _ipcComSendData has a 4KB per-write hard limit; send <=2KB chunks to stdin so
; the bridge server reassembles full lines by newline (works for both Go and Node bridges).
; Returns: t=all sent; 'partial=failed after writing >=1 chunk; nil=failed on first chunk.
procedure( boomflow_bridge_write_ipc(cid data)
prog((len maxChunk pos rem step chunk ret)
	unless(cid && stringp(data)
		return(nil)
	)
	len = strlen(data)
	when(len == 0
		return(t)
	)
	maxChunk = if(boundp('boomflow_bridge_ipc_chunk_bytes) && fixp(boomflow_bridge_ipc_chunk_bytes) && boomflow_bridge_ipc_chunk_bytes > 64 then
		boomflow_bridge_ipc_chunk_bytes
	else
		2048
	)
	if(len <= maxChunk then
		ret = errset(ipcWriteProcess(cid data) t)
		return(if(ret && car(ret) then t else nil))
	)
	pos = 1
	while(pos <= len
		rem = len - pos + 1
		step = if(rem > maxChunk then maxChunk else rem)
		chunk = substring(data pos step)
		ret = errset(ipcWriteProcess(cid chunk) t)
		unless(ret && car(ret)
			return(if(pos > 1 then 'partial else nil))
		)
		pos = pos + step
	)
	return(t)
)
)

procedure( boomflow_bridge_clear_ready_timer()
	when(boundp('boomflow_global)
		when(boomflow_global->BridgeReadyTimerId
			when(boomflow_bridge_function_defined('axlUIWTimerRemove)
				errset(axlUIWTimerRemove(boomflow_global->BridgeReadyTimerId))
			)
			boomflow_global->BridgeReadyTimerId = nil
		)
	)
)

procedure( boomflow_bridge_clear_restart_timer()
	when(boundp('boomflow_global)
		when(boomflow_global->BridgeRestartTimerId
			when(boomflow_bridge_function_defined('axlUIWTimerRemove)
				errset(axlUIWTimerRemove(boomflow_global->BridgeRestartTimerId))
			)
			boomflow_global->BridgeRestartTimerId = nil
		)
	)
)

procedure( boomflow_bridge_clear_deferred_init_timer()
	when(boundp('boomflow_global)
		when(boomflow_global->BridgeDeferredInitTimerId
			when(boomflow_bridge_function_defined('axlUIWTimerRemove)
				errset(axlUIWTimerRemove(boomflow_global->BridgeDeferredInitTimerId))
			)
			boomflow_global->BridgeDeferredInitTimerId = nil
		)
	)
)

procedure( boomflow_bridge_clear_timers()
	when(boundp('boomflow_global)
		when(boomflow_global->BridgeDesignTimerId
			when(boomflow_bridge_function_defined('axlUIWTimerRemove)
				errset(axlUIWTimerRemove(boomflow_global->BridgeDesignTimerId) t)
			)
			boomflow_global->BridgeDesignTimerId = nil
		)
		when(boomflow_global->BridgeDrainTimerId
			when(boomflow_bridge_function_defined('axlUIWTimerRemove)
				errset(axlUIWTimerRemove(boomflow_global->BridgeDrainTimerId) t)
			)
			boomflow_global->BridgeDrainTimerId = nil
		)
		boomflow_bridge_clear_ready_timer()
	)
)

procedure( boomflow_bridge_reset_processing_state()
	when(boundp('boomflow_global)
		boomflow_global->BridgeProcessing = nil
		boomflow_global->BridgePending = nil
		boomflow_global->BridgeQueue = nil
		boomflow_global->BridgeCurrentRequestId = nil
		boomflow_global->BridgeCurrentCommand = nil
		boomflow_global->BridgeLastNotifiedDesign = nil
	)
)

procedure( boomflow_bridge_enqueue(reqId payload @optional channel)
prog((q len cid chan)
	unless(boundp('boomflow_global)
		return(nil)
	)
	chan = if(stringp(channel) && channel != "" then channel else "BUILTIN")
	q = boomflow_global->BridgeQueue
	len = if(q && car(q) then length(car(q)) else 0)
	when(len >= boomflow_bridge_max_queue
		cid = boomflow_global->BridgeTcpServerCid
		when(cid
			boomflow_bridge_write_ipc(cid sprintf(nil "RESPONSE:%s:ERROR:QUEUE_FULL\n" reqId))
		)
		boomflow_log_critical(">>BoomFlow TCP bridge: queue full (%d), rejected request %s\n" len reqId)
		return(nil)
	)
	boomflow_global->BridgeQueue = tconc(q list(chan reqId payload))
	boomflow_global->BridgePending = t
	return(t)
)
)

procedure( boomflow_bridge_dequeue()
let((q head item)
	if(boundp('boomflow_global) then
		q = boomflow_global->BridgeQueue
		if(q && car(q) then
			head = car(q)
			item = car(head)
			if(cdr(head) then
				rplaca(q cdr(head))
			else
				boomflow_global->BridgeQueue = nil
			)
			item
		else
			nil
		)
	else
		nil
	)
)
)

procedure( boomflow_bridge_emit_event(topic jsonPayload)
let((cid sanitized)
	when(boundp('boomflow_global)
		cid = boomflow_global->BridgeTcpServerCid
		when(cid && stringp(topic) && topic != ""
			sanitized = buildString(parseString(or(jsonPayload "{}") "\r\n") " ")
			boomflow_bridge_write_ipc(cid strcat("EVENT:" topic ":" sanitized "\n"))
		)
	)
)
)

procedure( boomflow_bridge_process_drain_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->BridgeDrainTimerId = nil
		boomflow_bridge_process_pending()
	)
)
procedure( boomflow_bridge_schedule_drain()
	when(boundp('boomflow_global)
		unless(boomflow_global->BridgeDrainTimerId
			boomflow_global->BridgeDrainTimerId = axlUIWTimerAdd(nil 10 t 'boomflow_bridge_process_drain_cb)
		)
	)
)
procedure( boomflow_bridge_is_command_allowed(cmdExpr)
	; Allow boomflow_ prefix, progn() wrapper, and load() loader calls
	cond(
		(rexMatchp("^boomflow_" cmdExpr) t)
		(rexMatchp("^progn(" cmdExpr) t)
		(rexMatchp("^load(" cmdExpr) t)
		(t nil)
	)
)
procedure( boomflow_bridge_is_valid_plugin_handle(handle)
prog((i ch codeRes c)
	unless(stringp(handle) && strlen(handle) == 36
		return(nil)
	)
	unless(equal(substring(handle 1 4) "req_")
		return(nil)
	)
	for(i 5 36
		ch = getchar(handle i)
		codeRes = errset(charToInt(ch) nil)
		c = if(codeRes && fixp(car(codeRes)) then car(codeRes) else -1)
		unless((c >= 48 && c <= 57) || (c >= 97 && c <= 102)
			return(nil)
		)
	)
	return(t)
)
)
procedure( boomflow_bridge_norm_path_ci(rawPath)
let((p simp)
	if(stringp(rawPath) && rawPath != "" then
		p = axlOSSlash(rawPath)
		when(boomflow_bridge_function_defined('simplifyFilename)
			simp = errset(simplifyFilename(p) nil)
			when(simp && stringp(car(simp)) && car(simp) != ""
				p = axlOSSlash(car(simp))
			)
		)
		lowerCase(p)
	else
		""
	)
)
)
unless(boomflow_bridge_function_defined('boomflow_plugin_tx_runner)
	procedure( boomflow_plugin_tx_runner()
		let((sdkPath)
			when(boundp('boomflow_global) && stringp(boomflow_global->InstallPath)
				sdkPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tools/bf_sdk.il")
				when(boomflow_ensure_tool_loaded(sdkPath 'boomflow_plugin_tx_runner_impl)
					boomflow_plugin_tx_runner_impl()
				)
			)
		)
	)
)
procedure( boomflow_plugin_bootstrap_dropbox(dirPath)
prog((sdkPath)
	unless(boundp('boomflow_global) && stringp(boomflow_global->InstallPath)
		return("{\"ok\":false,\"code\":\"RUNTIME_NOT_READY\"}")
	)
	sdkPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tools/bf_sdk.il")
	unless(boomflow_ensure_tool_loaded(sdkPath 'boomflow_plugin_set_dropbox_dir) && boomflow_bridge_function_defined('boomflow_plugin_set_dropbox_dir)
		return("{\"ok\":false,\"code\":\"PLUGIN_SDK_LOAD_FAILED\"}")
	)
	return(boomflow_plugin_set_dropbox_dir(dirPath))
)
)
procedure( boomflow_plugin_bootstrap_register(pluginId version pluginDir scriptRelPath fnName)
prog((sdkPath scriptPath loadRet)
	unless(boundp('boomflow_global) && stringp(boomflow_global->InstallPath)
		return("{\"ok\":false,\"code\":\"RUNTIME_NOT_READY\"}")
	)
	sdkPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tools/bf_sdk.il")
	unless(boomflow_ensure_tool_loaded(sdkPath 'boomflow_plugin_register) && boomflow_bridge_function_defined('boomflow_plugin_register)
		return("{\"ok\":false,\"code\":\"PLUGIN_SDK_LOAD_FAILED\"}")
	)
	when(stringp(pluginDir) && stringp(scriptRelPath) && scriptRelPath != ""
		scriptPath = strcat(pluginDir "/" scriptRelPath)
		when(isFile(scriptPath)
			loadRet = errset(load(scriptPath) t)
			unless(loadRet
				return("{\"ok\":false,\"code\":\"PLUGIN_SCRIPT_LOAD_FAILED\"}")
			)
		)
	)
	return(boomflow_plugin_register(pluginId version pluginDir list(fnName)))
)
)
procedure( boomflow_bridge_register_plugin_tx_cmd()
prog((regRet)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	unless(boomflow_bridge_function_defined('axlCmdRegister)
		boomflow_global->PluginTxCmdRegistered = nil
		return(nil)
	)
	regRet = errset(axlCmdRegister("bf_plugin_tx_exec" 'boomflow_plugin_tx_runner ?cmdType "interactive" ?undo t) nil)
	if(regRet then
		boomflow_global->PluginTxCmdRegistered = t
		return(t)
	else
		boomflow_global->PluginTxCmdRegistered = nil
		return(nil)
	)
)
)
; Encode any SKILL string into a pure 7-bit printable ASCII SKILL string literal ("..."):
; - Pure ASCII strings take the fast C sprintf("%L") path with zero extra overhead;
; - Strings with non-ASCII bytes (e.g. Windows CP936/GBK) or control chars are encoded byte by
;   byte as standard \ooo 3-digit octal escapes to preserve the strict ASCII IPC wire contract.
procedure( boomflow_bridge_encode_ascii_string(str)
prog((formatted hasNonAscii len i ch codeRes c buf runStart parts out)
	unless(stringp(str)
		return("\"\"")
	)
	formatted = car(errset(sprintf(nil "%L" str) nil))
	hasNonAscii = if(stringp(formatted) then
		car(errset(rexMatchp("[^ -~]" formatted) nil))
	else
		t
	)
	when(stringp(formatted) && !hasNonAscii
		return(formatted)
	)
	len = strlen(str)
	buf = if(boomflow_bridge_function_defined('outstring) && boomflow_bridge_function_defined('getOutstring) then
		car(errset(outstring() nil))
	else
		nil
	)
	parts = if(buf then nil else list("\""))
	when(buf
		fprintf(buf "\"")
	)
	runStart = 1
	for(i 1 len
		ch = getchar(str i)
		codeRes = errset(charToInt(ch) nil)
		c = if(codeRes && numberp(car(codeRes)) then car(codeRes) else nil)
		when(numberp(c) && c < 0
			c = c + 256
		)
		if(numberp(c) && c >= 32 && c <= 126 && c != 34 && c != 92 then
			t
		else
			let((esc)
				when(i > runStart
					let((span)
						span = substring(str runStart (i - runStart))
						if(buf then fprintf(buf "%s" span) else parts = cons(span parts))
					)
				)
				esc = cond(
					(c == 34 "\\\"")
					(c == 92 "\\\\")
					(c == 10 "\\n")
					(c == 13 "\\r")
					(c == 9 "\\t")
					(numberp(c) && c >= 0 && c <= 255 sprintf(nil "\\%03o" c))
					(t substring(str i 1))
				)
				if(buf then fprintf(buf "%s" esc) else parts = cons(esc parts))
				runStart = i + 1
			)
		)
	)
	when(runStart <= len
		let((tailSpan)
			tailSpan = substring(str runStart (len - runStart + 1))
			if(buf then fprintf(buf "%s" tailSpan) else parts = cons(tailSpan parts))
		)
	)
	if(buf then
		fprintf(buf "\"")
		out = or(car(errset(getOutstring(buf) nil)) "\"\"")
		errset(close(buf) nil)
		return(out)
	else
		parts = cons("\"" parts)
		return(buildString(reverse(parts) ""))
	)
)
)

procedure( boomflow_bridge_sanitize_inline_ascii(text)
let((s hasNonAscii len i ch codeRes c buf runStart out)
	s = if(stringp(text) then text else "")
	hasNonAscii = car(errset(rexMatchp("[^ -~]" s) nil))
	if(!hasNonAscii then
		s
	else
		len = strlen(s)
		buf = if(boomflow_bridge_function_defined('outstring) && boomflow_bridge_function_defined('getOutstring) then
			car(errset(outstring() nil))
		else
			nil
		)
		if(buf then
			runStart = 1
			for(i 1 len
				ch = getchar(s i)
				codeRes = errset(charToInt(ch) nil)
				c = if(codeRes && numberp(car(codeRes)) then car(codeRes) else nil)
				when(numberp(c) && c < 0
					c = c + 256
				)
				if(numberp(c) && c >= 32 && c <= 126 then
					t
				else
					when(i > runStart
						fprintf(buf "%s" substring(s runStart (i - runStart)))
					)
					cond(
						(c == 10 || c == 13 || c == 9 fprintf(buf " "))
						(numberp(c) && c >= 0 && c <= 255 fprintf(buf "\\%03o" c))
						(t fprintf(buf " "))
					)
					runStart = i + 1
				)
			)
			when(runStart <= len
				fprintf(buf "%s" substring(s runStart (len - runStart + 1)))
			)
			out = or(car(errset(getOutstring(buf) nil)) "")
			errset(close(buf) nil)
			out
		else
			buildString(parseString(s "\r\n") " ")
		)
	)
)
)

procedure( boomflow_bridge_format_result(val)
	if(stringp(val) then
		boomflow_bridge_encode_ascii_string(val)
	else
		boomflow_bridge_sanitize_inline_ascii(or(car(errset(sprintf(nil "%L" val) nil)) "nil"))
	)
)

procedure( boomflow_bridge_process_once()
prog((item channel reqId payload cmdExpr ret status cid response sdkPath)
	unless(boundp('boomflow_global)
		return(nil)
	)
	cid = boomflow_global->BridgeTcpServerCid
	unless(cid
		return(nil)
	)
	item = boomflow_bridge_dequeue()
	unless(item
		return(nil)
	)
	if(length(item) >= 3 && (car(item) == "PLUGIN" || car(item) == "BUILTIN") then
		channel = car(item)
		reqId = cadr(item)
		payload = caddr(item)
	else
		channel = "BUILTIN"
		reqId = car(item)
		payload = cadr(item)
	)
	unless(reqId && payload
		return(nil)
	)
	boomflow_global->BridgeCurrentRequestId = reqId
	boomflow_global->BridgeCurrentCommand = if(channel == "PLUGIN" then strcat("PLUGIN:" payload) else payload)
	status = "OK"
	boomflow_ensure_runtime_loaded()
	errset(boomflow_bridge_push_design_name() nil)
	if(channel == "PLUGIN" then
		; PLUGIN channel: strict handle validation and fixed dispatcher; NEVER evalstring raw plugin input
		unless(boomflow_bridge_is_valid_plugin_handle(payload)
			status = "ERROR:INVALID_PLUGIN_HANDLE"
			boomflow_log_critical(">>BoomFlow TCP bridge: rejected invalid plugin handle for request %s\n" reqId)
			response = strcat("RESPONSE:" reqId ":" status "\n")
			boomflow_bridge_write_ipc(cid response)
			boomflow_global->BridgeCurrentRequestId = nil
			boomflow_global->BridgeCurrentCommand = nil
			return(t)
		)
		sdkPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tools/bf_sdk.il")
		unless(boomflow_ensure_tool_loaded(sdkPath 'boomflow_plugin_dispatch) && boomflow_bridge_function_defined('boomflow_plugin_dispatch)
			status = "ERROR:PLUGIN_SDK_LOAD_FAILED"
			boomflow_log_critical(">>BoomFlow TCP bridge: failed to load plugin SDK: %s\n" sdkPath)
			response = strcat("RESPONSE:" reqId ":" status "\n")
			boomflow_bridge_write_ipc(cid response)
			boomflow_global->BridgeCurrentRequestId = nil
			boomflow_global->BridgeCurrentCommand = nil
			return(t)
		)
		let((applierPath)
			applierPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tools/bf_ir_applier.il")
			when(isFile(applierPath)
				errset(boomflow_ensure_tool_loaded(applierPath 'bf_host_export_board_ir_v1) nil)
			)
		)
		ret = errset(boomflow_plugin_dispatch(payload) t)
		unless(ret
			let((errInfo errSummary)
				errInfo = errset.errset
				if(errInfo then
					errSummary = boomflow_bridge_sanitize_inline_ascii(or(car(errset(sprintf(nil "%L" errInfo) nil)) ""))
					when(strlen(errSummary) > 512
						errSummary = strcat(substring(errSummary 1 512) "...")
					)
					status = if(errSummary != "" then strcat("ERROR:PLUGIN_DISPATCH_FAILED:" errSummary) else "ERROR:PLUGIN_DISPATCH_FAILED")
				else
					status = "ERROR:PLUGIN_DISPATCH_FAILED"
				)
			)
		)
	else
		cmdExpr = payload
		; Validate command against whitelist (fail closed on both rejection and check error)
		ret = errset(boomflow_bridge_is_command_allowed(cmdExpr) t)
		unless(ret && car(ret)
			if(ret then
				status = "ERROR:COMMAND_NOT_ALLOWED"
				boomflow_log_critical(">>BoomFlow TCP bridge: command rejected (not in allowed list): %s\n" cmdExpr)
			else
				status = "ERROR:WHITELIST_CHECK_FAILED"
				boomflow_log_critical(">>BoomFlow TCP bridge: whitelist check failed (fail-closed): %s\n" cmdExpr)
			)
			response = strcat("RESPONSE:" reqId ":" status "\n")
			boomflow_bridge_write_ipc(cid response)
			boomflow_global->BridgeCurrentRequestId = nil
			boomflow_global->BridgeCurrentCommand = nil
			return(t)
		)
		ret = errset(evalstring(cmdExpr) t)
		unless(ret
			let((errInfo errSummary)
				errInfo = errset.errset
				if(errInfo then
					errSummary = boomflow_bridge_sanitize_inline_ascii(or(car(errset(sprintf(nil "%L" errInfo) nil)) ""))
					when(strlen(errSummary) > 512
						errSummary = strcat(substring(errSummary 1 512) "...")
					)
					status = if(errSummary != "" then strcat("ERROR:EVAL_FAILED:" errSummary) else "ERROR:EVAL_FAILED")
				else
					status = "ERROR:EVAL_FAILED"
				)
			)
		)
	)
	when(equal(status "OK")
		status = strcat("OK:" boomflow_bridge_format_result(car(ret)))
	)
	; Send response to bridge server over stdin (auto-chunked for Allegro 16.6 4KB IPC limit)
	; Format: RESPONSE:requestId:status:result
	response = strcat("RESPONSE:" reqId ":" status "\n")
	ret = boomflow_bridge_write_ipc(cid response)
	if(ret == t then
		boomflow_log_info(">>BoomFlow TCP bridge: sent response for request %s\n" reqId)
	else
		boomflow_log_critical(">>BoomFlow TCP bridge: failed to send response for request %s (%d bytes)\n" reqId strlen(response))
		when(ret == nil
			boomflow_bridge_write_ipc(cid strcat("RESPONSE:" reqId ":ERROR:RESPONSE_SEND_FAILED\n"))
		)
	)
	boomflow_global->BridgeCurrentRequestId = nil
	boomflow_global->BridgeCurrentCommand = nil
	t
)
)
procedure( boomflow_bridge_process_pending()
prog((processed ret)
	unless(boundp('boomflow_global)
		return(nil)
	)
	when(boomflow_global->BridgeProcessing
		boomflow_global->BridgePending = t
		return(nil)
	)
	boomflow_global->BridgeProcessing = t
	processed = nil
	boomflow_global->BridgePending = nil
	; errset protection: ensure BridgeProcessing resets even if process_once throws
	ret = errset(
		while(boomflow_bridge_process_once()
			processed = t
		)
	t)
	unless(ret
		boomflow_log_critical(">>BoomFlow TCP bridge: error in process_once loop, resetting state.\n")
		boomflow_global->BridgeCurrentRequestId = nil
		boomflow_global->BridgeCurrentCommand = nil
	)
	boomflow_global->BridgeProcessing = nil
	if(boomflow_global->BridgePending || (boomflow_global->BridgeQueue && car(boomflow_global->BridgeQueue)) then
		boomflow_global->BridgePending = nil
		boomflow_bridge_schedule_drain()
	else
		boomflow_runtime_schedule_idle_check()
	)
	processed
)
)
procedure( boomflow_bridge_push_design_name(@optional window timerId elapsedTime)
let((name cid prev)
	when(boundp('boomflow_global)
		cid = boomflow_global->BridgeTcpServerCid
		when(cid
			name = boomflow_bridge_current_design_name()
			prev = boomflow_global->BridgeLastNotifiedDesign
			when(name && name != "" && name != "unnamed.brd" && !equal(name prev)
				boomflow_global->BridgeLastNotifiedDesign = name
				boomflow_bridge_write_ipc(cid strcat("NOTIFY:designName:" name "\n"))
			)
		)
	)
)
)
procedure( boomflow_bridge_design_save_check_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->BridgeDesignTimerId = nil
		boomflow_bridge_push_design_name()
	)
)
; Cadence axlTriggerSet callbacks must accept exactly one argument and return non-nil
procedure( boomflow_bridge_open_trigger(t_open)
	when(boundp('boomflow_global)
		boomflow_global->DesignSaveGeneration = or(boomflow_global->DesignSaveGeneration 0) + 1
		boomflow_global->DocumentEpoch = or(boomflow_global->DocumentEpoch 0) + 1
		boomflow_global->DesignRevision = or(boomflow_global->DesignRevision 0) + 1
		boomflow_global->HandlesInvalidated = t
		boomflow_global->PluginHandleCache = nil
		when(boomflow_bridge_function_defined('bf_ir_cancel_active_pick)
			errset(bf_ir_cancel_active_pick("DESIGN_CHANGED") nil)
		)
	)
	errset(boomflow_bridge_push_design_name() nil)
	t
)
procedure( boomflow_bridge_save_trigger(t_save)
let((oldName newName snapPath normNew normSnap isInternalSnap hasOpGuard opId)
	; Always invalidate cached DBID handles on any save trigger (including internal snapshot)
	when(boundp('boomflow_global)
		boomflow_global->DesignSaveGeneration = or(boomflow_global->DesignSaveGeneration 0) + 1
		boomflow_global->DesignRevision = or(boomflow_global->DesignRevision 0) + 1
		boomflow_global->HandlesInvalidated = t
		boomflow_global->PluginHandleCache = nil
	)
	hasOpGuard = and(boundp('boomflow_internal_save_op_id) stringp(boomflow_internal_save_op_id) boomflow_internal_save_op_id != "")
	opId = if(hasOpGuard then boomflow_internal_save_op_id else nil)
	when(listp(t_save)
		oldName = car(t_save)
		newName = cadr(t_save)
		when(boundp('boomflow_global)
			boomflow_global->LastSaveTriggerName = newName
			snapPath = boomflow_global->InternalSnapshotPath
		)
		isInternalSnap = nil
		when(stringp(newName) && newName != "" && stringp(snapPath) && snapPath != ""
			normNew = boomflow_bridge_norm_path_ci(newName)
			normSnap = boomflow_bridge_norm_path_ci(snapPath)
			when(normNew != "" && (equal(normNew normSnap) ||
				equal(strcat(normNew ".brd") normSnap) ||
				equal(normNew strcat(normSnap ".brd")))
				isInternalSnap = t
			)
		)
		when(!isInternalSnap && hasOpGuard && stringp(snapPath) && snapPath != ""
			isInternalSnap = t
		)
		if(isInternalSnap then
			; Suppress duplicate UI design-name notification for internal snapshot backup
			; while keeping handle/cache invalidation above intact (v6 section 5.3.1).
			when(boundp('boomflow_global)
				boomflow_global->InternalSnapshotTriggered = t
				when(opId
					boomflow_global->InternalSnapshotTriggeredOpId = opId
				)
			)
		else
			when(stringp(newName) && newName != "" && !equal(oldName newName)
				when(boundp('boomflow_global) && boomflow_bridge_function_defined('axlUIWTimerAdd)
					when(boomflow_global->BridgeDesignTimerId && boomflow_bridge_function_defined('axlUIWTimerRemove)
						errset(axlUIWTimerRemove(boomflow_global->BridgeDesignTimerId) nil)
					)
					boomflow_global->BridgeDesignTimerId = car(errset(axlUIWTimerAdd(nil 200 t 'boomflow_bridge_design_save_check_cb) nil))
				)
			)
		)
	)
	t
)
)
procedure( boomflow_bridge_register_design_triggers()
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	; Clean up legacy 3s polling timer on hot-reload to avoid clearing interactive form DBIDs
	when(boomflow_global->BridgeDesignTimerId && boomflow_bridge_function_defined('axlUIWTimerRemove)
		errset(axlUIWTimerRemove(boomflow_global->BridgeDesignTimerId) nil)
		boomflow_global->BridgeDesignTimerId = nil
	)
	when(boomflow_bridge_function_defined('axlTriggerSet)
		when(boomflow_bridge_function_defined('axlTriggerClear)
			errset(axlTriggerClear('open 'boomflow_bridge_open_trigger) nil)
			errset(axlTriggerClear('save 'boomflow_bridge_save_trigger) nil)
		)
		errset(axlTriggerSet('open 'boomflow_bridge_open_trigger) nil)
		errset(axlTriggerSet('save 'boomflow_bridge_save_trigger) nil)
		boomflow_global->DesignTriggersRegistered = t
	)
	t
)
procedure( boomflow_bridge_resolve_server_binary()
let((cand1 cand2 cand3 rtId)
	cand1 = strcat(boomflow_global->InstallPath "/Cadence/boomflow_bridge_server.exe")
	cand2 = strcat(boomflow_global->InstallPath "/Cadence/allegro/boomflow_bridge_server.exe")
	cand3 = nil
	; Versioned-runtime fallback: if this session's runtime directory was already removed (its
	; bridge had exited so it held no lease), start the bridge from the runtime current.txt names.
	when(stringp(boomflow_global->StubRoot) && boomflow_global->StubRoot != "" && boomflow_bridge_function_defined('boomflow_runtime_read_pointer)
		rtId = car(errset(boomflow_runtime_read_pointer(or(boomflow_global->PointerFile strcat(boomflow_global->StubRoot "/Cadence/current.txt"))) nil))
		when(stringp(rtId) && rtId != ""
			cand3 = strcat(boomflow_global->StubRoot "/Cadence/runtime/" rtId "/Cadence/boomflow_bridge_server.exe")
		)
	)
	cond(
		(isFile(cand1) cand1)
		(isFile(cand2) cand2)
		(cand3 && isFile(cand3) cand3)
		(t nil)
	)
)
)
procedure( boomflow_bridge_handle_stdout_line(line)
let((port tokens requestId command prevFailures handled cleanLine preCount)
	when(line && line != ""
		handled = nil
		; Bridge server ready notification, format: READY:port
		when(rexMatchp("^READY:" line)
			tokens = parseString(line ":")
			when(length(tokens) >= 2
				port = atoi(cadr(tokens))
				when(numberp(port) && port > 0
					handled = t
					prevFailures = 0
					when(boundp('boomflow_global)
						prevFailures = or(boomflow_global->BridgeConsecutiveFailures 0)
						boomflow_bridge_clear_ready_timer()
						boomflow_global->BridgeTcpPort = port
						boomflow_global->BridgeMode = "tcp"
						boomflow_global->BridgeConsecutiveFailures = 0
						boomflow_global->BridgeLastStderr = nil
						boomflow_global->BridgeLastLateStderr = nil
						boomflow_global->BridgeLastPreReadyStdout = nil
						boomflow_global->BridgePreReadyStdoutCount = 0
					)
					if(prevFailures > 0 then
						boomflow_log_critical(">>BoomFlow TCP bridge recovered on port: %d\n" port)
					else
						boomflow_log_info(">>BoomFlow TCP bridge ready on port: %d\n" port)
					)
					boomflow_bridge_push_design_name()
					when(boundp('boomflow_about_form) && boomflow_bridge_function_defined('axlIsFormType) && axlIsFormType(eval('boomflow_about_form))
						errset(boomflow_about_refresh(eval('boomflow_about_form)) nil)
					)
				)
			)
		)
		; Built-in request frame, format: REQUEST:requestId:command
		; Split on exact colon offsets via nindex so parseString never collapses "::" or trailing ":"
		when(rexMatchp("^REQUEST:" line)
			handled = t
			let((rest sepIdx)
				rest = if(strlen(line) > 8 then substring(line 9 (strlen(line) - 8)) else "")
				sepIdx = nindex(rest ":")
				when(sepIdx && sepIdx > 1 && sepIdx < strlen(rest)
					requestId = substring(rest 1 (sepIdx - 1))
					command = substring(rest (sepIdx + 1) (strlen(rest) - sepIdx))
					when(boomflow_bridge_enqueue(requestId command "BUILTIN")
						boomflow_log_info(">>BoomFlow TCP bridge: received request %s\n" requestId)
						boomflow_bridge_schedule_drain()
					)
				)
			)
		)
		; Plugin drop-box frame, format: PLUGIN:requestId:dropboxHandle
		; Split on exact colon offsets via nindex (never parseString)
		when(rexMatchp("^PLUGIN:" line)
			handled = t
			let((rest sepIdx dropboxHandle)
				rest = if(strlen(line) > 7 then substring(line 8 (strlen(line) - 7)) else "")
				sepIdx = nindex(rest ":")
				when(sepIdx && sepIdx > 1 && sepIdx < strlen(rest)
					requestId = substring(rest 1 (sepIdx - 1))
					dropboxHandle = substring(rest (sepIdx + 1) (strlen(rest) - sepIdx))
					when(boomflow_bridge_enqueue(requestId dropboxHandle "PLUGIN")
						boomflow_log_info(">>BoomFlow TCP bridge: received plugin request %s\n" requestId)
						boomflow_bridge_schedule_drain()
					)
				)
			)
		)
		; Surface unexpected stdout lines emitted before READY so startup errors are never silently dropped
		when(!handled && boundp('boomflow_global) && !boomflow_global->BridgeTcpPort
			cleanLine = boomflow_bridge_sanitize_inline_ascii(line)
			when(strlen(cleanLine) > 256
				cleanLine = strcat(substring(cleanLine 1 256) "...")
			)
			boomflow_global->BridgeLastPreReadyStdout = cleanLine
			preCount = or(boomflow_global->BridgePreReadyStdoutCount 0) + 1
			boomflow_global->BridgePreReadyStdoutCount = preCount
			when(preCount <= 5 || boomflow_log_verbose
				boomflow_log_critical(">>BoomFlow bridge stdout (pre-ready): %s\n" cleanLine)
			)
		)
	)
)
)
procedure( boomflow_bridge_is_stale_cid(a)
	and(
		boundp('boomflow_global)
		a
		!stringp(a)
		a != boomflow_global->BridgeTcpServerCid
	)
)
procedure( boomflow_bridge_on_stdout(@optional a b c)
prog((raw lines ln)
	when(boomflow_bridge_is_stale_cid(a)
		return(nil)
	)
	raw = cond(
		(stringp(c) c)
		(stringp(b) b)
		(stringp(a) a)
		(t nil)
	)
	when(raw && raw != "" && boundp('boomflow_global)
		boomflow_global->BridgeStdoutBuf = strcat(or(boomflow_global->BridgeStdoutBuf "") raw)
		while(rexMatchp("\n" boomflow_global->BridgeStdoutBuf)
			lines = parseString(boomflow_global->BridgeStdoutBuf "\n")
			if(rexMatchp("\n$" boomflow_global->BridgeStdoutBuf) then
				boomflow_global->BridgeStdoutBuf = ""
				foreach(item lines
					ln = car(parseString(item "\r"))
					when(ln && ln != ""
						boomflow_bridge_handle_stdout_line(ln)
					)
				)
			else
				boomflow_global->BridgeStdoutBuf = car(last(lines))
				foreach(item reverse(cdr(reverse(lines)))
					ln = car(parseString(item "\r"))
					when(ln && ln != ""
						boomflow_bridge_handle_stdout_line(ln)
					)
				)
			)
		)
	)
	return(t)
)
)
procedure( boomflow_bridge_on_stderr(@optional a b c)
prog((line)
	line = boomflow_bridge_extract_message(a b c)
	when(boomflow_bridge_is_stale_cid(a)
		; Never let a stale cid mutate active bridge state or trigger retries,
		; but preserve late cdsServIpc diagnostics arriving after the 12s watchdog fired.
		when(line && line != "" && boundp('boomflow_global) && !boomflow_global->BridgeTcpPort && !boomflow_global->BridgeStopping
			when(boomflow_log_verbose || boomflow_bridge_is_critical_stderr(line) || boomflow_bridge_is_ipc_connect_timeout(line)
				boomflow_global->BridgeLastLateStderr = line
				boomflow_log_critical(">>BoomFlow bridge late stderr (previous attempt): %s\n" line)
			)
		)
		return(nil)
	)
	when(line && line != ""
		when(boundp('boomflow_global)
			boomflow_global->BridgeLastStderr = line
		)
		when(boomflow_log_verbose || boomflow_bridge_is_critical_stderr(line) || (boundp('boomflow_global) && !boomflow_global->BridgeTcpPort)
			boomflow_log_critical(">>BoomFlow bridge stderr: %s\n" line)
		)
		; cdsServIpc handshake timeouts do not fire on_exit; clean up and retry proactively
		when(boundp('boomflow_global) && !boomflow_global->BridgeTcpPort && !boomflow_global->BridgeStopping && boomflow_bridge_is_ipc_connect_timeout(line)
			boomflow_bridge_handle_startup_failure(line)
		)
	)
	return(t)
)
)
procedure( boomflow_bridge_stop_tcp_server()
let((cid)
	when(boundp('boomflow_global)
		boomflow_global->BridgeStopping = t
		cid = boomflow_global->BridgeTcpServerCid
		boomflow_global->BridgeTcpServerCid = nil
		boomflow_global->BridgeTcpPort = nil
		boomflow_global->BridgeMode = nil
		boomflow_global->BridgeStdoutBuf = ""
		boomflow_bridge_clear_timers()
		boomflow_bridge_clear_restart_timer()
		boomflow_bridge_clear_deferred_init_timer()
		when(cid
			when(boomflow_bridge_function_defined('ipcWriteProcess)
				errset(ipcWriteProcess(cid "SHUTDOWN\n"))
			)
			when(boomflow_bridge_function_defined('ipcKillProcess)
				errset(ipcKillProcess(cid))
			)
		)
		boomflow_bridge_reset_processing_state()
	)
	t
)
)
procedure( boomflow_bridge_backoff_ms(failures)
	cond(
		(failures <= 1 500)
		(failures == 2 1000)
		(failures == 3 2000)
		(failures == 4 4000)
		(t 8000)
	)
)
procedure( boomflow_bridge_schedule_retry(wasReady @optional reason)
prog((failures delayMs lastErr rtId binInfo lateErr preStdout)
	unless(boundp('boomflow_global)
		return(nil)
	)
	when(boomflow_global->BridgeStopping
		return(nil)
	)
	lastErr = reason
	unless(lastErr && lastErr != ""
		lastErr = boomflow_global->BridgeLastStderr
	)
	failures = if(wasReady then 0 else or(boomflow_global->BridgeConsecutiveFailures 0) + 1)
	boomflow_global->BridgeConsecutiveFailures = failures
	if(failures >= 5 then
		if(lastErr && lastErr != "" then
			boomflow_log_critical(">>BoomFlow TCP bridge failed %d times before ready (last error: %s). Auto-retry paused; run 'BoomFlow' or 'skill boomflow_bridge_restart()' after fixing.\n" failures lastErr)
		else
			boomflow_log_critical(">>BoomFlow TCP bridge failed %d times before ready. Auto-retry paused; run 'BoomFlow' or 'skill boomflow_bridge_restart()' after fixing.\n" failures)
		)
		rtId = if(stringp(boomflow_global->RuntimeId) && boomflow_global->RuntimeId != "" then boomflow_global->RuntimeId else "legacy")
		binInfo = if(stringp(boomflow_global->BridgeLastBinPath) && boomflow_global->BridgeLastBinPath != "" then boomflow_global->BridgeLastBinPath else or(boomflow_bridge_resolve_server_binary() "<missing>"))
		boomflow_log_critical(">>BoomFlow bridge target: runtime=%s, bin=%s\n" rtId binInfo)
		lateErr = boomflow_global->BridgeLastLateStderr
		when(stringp(lateErr) && lateErr != "" && !equal(lateErr lastErr)
			boomflow_log_critical(">>BoomFlow bridge late stderr: %s\n" lateErr)
		)
		preStdout = boomflow_global->BridgeLastPreReadyStdout
		when(stringp(preStdout) && preStdout != ""
			boomflow_log_critical(">>BoomFlow bridge pre-ready stdout: %s\n" preStdout)
		)
		when(equal(lastErr "startup READY timeout") || (stringp(lastErr) && boomflow_bridge_is_ipc_connect_timeout(lastErr))
			boomflow_log_critical(">>BoomFlow hint: End stale 'cdsservipc.exe' in Task Manager and restart Allegro; check Windows Firewall/antivirus (cdsservipc.exe & boomflow_bridge_server.exe), VPN/proxy TUN mode, or run 'skill boomflow_bridge_diagnose()'.\n")
		)
		return(nil)
	else
		delayMs = if(wasReady then 500 else boomflow_bridge_backoff_ms(failures))
		when(boomflow_bridge_function_defined('axlUIWTimerAdd)
			unless(boomflow_global->BridgeRestartTimerId
				boomflow_global->BridgeRestartTimerId = axlUIWTimerAdd(nil delayMs t 'boomflow_bridge_restart_watcher_cb)
			)
		)
		if(wasReady then
			boomflow_log_critical(">>BoomFlow TCP bridge exited; restarting in %dms.\n" delayMs)
		else
			if(lastErr && lastErr != "" then
				boomflow_log_critical(">>BoomFlow TCP bridge start failed (%s), retrying in %dms (%d/5).\n" lastErr delayMs failures)
			else
				boomflow_log_critical(">>BoomFlow TCP bridge start failed, retrying in %dms (%d/5).\n" delayMs failures)
			)
		)
		return(t)
	)
)
)
procedure( boomflow_bridge_handle_startup_failure(reason)
prog((cid)
	unless(boundp('boomflow_global)
		return(nil)
	)
	when(boomflow_global->BridgeStopping || boomflow_global->BridgeTcpPort
		return(nil)
	)
	cid = boomflow_global->BridgeTcpServerCid
	boomflow_global->BridgeTcpServerCid = nil
	boomflow_global->BridgeTcpPort = nil
	boomflow_global->BridgeMode = nil
	boomflow_global->BridgeStdoutBuf = ""
	when(reason && reason != ""
		boomflow_global->BridgeLastStderr = reason
	)
	boomflow_bridge_clear_timers()
	boomflow_bridge_reset_processing_state()
	when(cid && boomflow_bridge_function_defined('ipcKillProcess)
		errset(ipcKillProcess(cid))
	)
	boomflow_bridge_schedule_retry(nil reason)
	return(t)
)
)
procedure( boomflow_bridge_ready_watchdog_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->BridgeReadyTimerId = nil
		unless(boomflow_global->BridgeStopping || boomflow_global->BridgeTcpPort
			boomflow_bridge_handle_startup_failure("startup READY timeout")
		)
	)
)
procedure( boomflow_bridge_arm_ready_watchdog()
	when(boundp('boomflow_global)
		boomflow_bridge_clear_ready_timer()
		when(boomflow_bridge_function_defined('axlUIWTimerAdd)
			boomflow_global->BridgeReadyTimerId = axlUIWTimerAdd(nil boomflow_bridge_ready_timeout_ms t 'boomflow_bridge_ready_watchdog_cb)
		)
	)
)
procedure( boomflow_bridge_restart_watcher_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->BridgeRestartTimerId = nil
		unless(boomflow_global->BridgeStopping
			if(boomflow_bridge_start_tcp_server() then
				boomflow_log_info(">>BoomFlow TCP bridge restarted.\n")
			else
				boomflow_bridge_schedule_retry(nil "bridge process start failed")
			)
		)
	)
)
procedure( boomflow_bridge_on_exit(@optional a b c)
prog((wasReady stopping lastErr)
	when(boomflow_bridge_is_stale_cid(a)
		return(nil)
	)
	stopping = nil
	wasReady = nil
	lastErr = nil
	when(boundp('boomflow_global)
		stopping = boomflow_global->BridgeStopping
		wasReady = (boomflow_global->BridgeTcpPort != nil)
		lastErr = boomflow_global->BridgeLastStderr
		boomflow_global->BridgeTcpServerCid = nil
		boomflow_global->BridgeTcpPort = nil
		boomflow_global->BridgeMode = nil
		boomflow_global->BridgeStdoutBuf = ""
		; Transport disconnected: clear in-flight state and timers so interrupted sync commands never lock the bridge
		boomflow_bridge_clear_timers()
		boomflow_bridge_reset_processing_state()
		unless(stopping
			boomflow_bridge_schedule_retry(wasReady lastErr)
		)
	)
	unless(boundp('boomflow_global)
		boomflow_log_critical(">>BoomFlow TCP bridge exited.\n")
	)
	return(t)
)
)
procedure( boomflow_bridge_start_tcp_server()
prog((cmdLine ret cid oldCid binPath scriptPath designName)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	when(boomflow_bridge_is_tcp_server_alive() && (boomflow_global->BridgeTcpPort || boomflow_global->BridgeReadyTimerId)
		return(t)
	)
	oldCid = boomflow_global->BridgeTcpServerCid
	boomflow_global->BridgeTcpServerCid = nil
	boomflow_global->BridgeTcpPort = nil
	boomflow_global->BridgeMode = nil
	boomflow_global->BridgeStopping = nil
	boomflow_global->BridgeStdoutBuf = ""
	boomflow_global->BridgeLastStderr = nil
	boomflow_global->BridgeLastPreReadyStdout = nil
	boomflow_global->BridgePreReadyStdoutCount = 0
	boomflow_bridge_clear_timers()
	boomflow_bridge_clear_restart_timer()
	boomflow_bridge_clear_deferred_init_timer()
	when(oldCid && boomflow_bridge_function_defined('ipcKillProcess)
		errset(ipcKillProcess(oldCid))
	)
	; Starting a fresh bridge server: clear any stale in-flight command state
	boomflow_bridge_reset_processing_state()
	unless(boomflow_bridge_ipc_available()
		boomflow_log_critical(">>BoomFlow TCP bridge unavailable (ipcBeginProcess/ipcIsAliveProcess missing). Verify cdsServIpc is installed and in PATH.\n")
		return(nil)
	)
	unless(boomflow_global->BridgeInstanceId
		boomflow_global->BridgeInstanceId = axlTempFile()
	)
	designName = boomflow_bridge_current_design_name()
	binPath = boomflow_bridge_resolve_server_binary()
	if(binPath then
		if(stringp(boomflow_global->RuntimeId) && boomflow_global->RuntimeId != "" then
			cmdLine = sprintf(
				nil
				"\"%s\" --mode allegro --instance-id \"%s\" --design-name \"%s\" --runtime-id \"%s\""
				binPath
				boomflow_global->BridgeInstanceId
				designName
				boomflow_global->RuntimeId
			)
		else
			cmdLine = sprintf(
				nil
				"\"%s\" --mode allegro --instance-id \"%s\" --design-name \"%s\""
				binPath
				boomflow_global->BridgeInstanceId
				designName
			)
		)
	else
		scriptPath = strcat(boomflow_global->InstallPath "/Cadence/allegro/tcp_bridge_server.js")
		unless(isFile(scriptPath)
			boomflow_log_critical(">>BoomFlow TCP bridge server binary/script not found under: %s/Cadence\n" boomflow_global->InstallPath)
			return(nil)
		)
		cmdLine = sprintf(
			nil
			"node \"%s\" --instance-id \"%s\" --design-name \"%s\""
			scriptPath
			boomflow_global->BridgeInstanceId
			designName
		)
	)
	boomflow_global->BridgeLastBinPath = or(binPath scriptPath)
	boomflow_global->BridgeLastCmdLine = cmdLine
	ret = errset(ipcBeginProcess(cmdLine "" "boomflow_bridge_on_stdout" "boomflow_bridge_on_stderr" "boomflow_bridge_on_exit") t)
	unless(ret
		ret = errset(ipcBeginProcess(cmdLine "" 'boomflow_bridge_on_stdout 'boomflow_bridge_on_stderr 'boomflow_bridge_on_exit) t)
	)
	cid = nil
	when(ret
		cid = car(ret)
	)
	boomflow_global->BridgeTcpServerCid = cid
	when(cid
		boomflow_global->BridgeServerRuntimeId = if(stringp(boomflow_global->RuntimeId) then boomflow_global->RuntimeId else "")
		boomflow_global->BridgeServerBinaryPath = if(stringp(binPath) then binPath else "")
		boomflow_bridge_arm_ready_watchdog()
		boomflow_log_info(">>BoomFlow TCP bridge server started: %L\n" cid)
		return(t)
	)
	boomflow_log_critical(">>BoomFlow TCP bridge server start failed.\n")
	nil
)
)
procedure( boomflow_bridge_diagnose()
prog((rtId instPath stubRoot resolvedBin binExists alive port designName lastErr lateErr preStdout testRet testCid chunk1 chunk2 combined ipcOk)
	boomflow_ensure_runtime_loaded()
	rtId = if(stringp(boomflow_global->RuntimeId) && boomflow_global->RuntimeId != "" then boomflow_global->RuntimeId else "legacy")
	instPath = if(stringp(boomflow_global->InstallPath) && boomflow_global->InstallPath != "" then boomflow_global->InstallPath else "<unset>")
	stubRoot = if(stringp(boomflow_global->StubRoot) && boomflow_global->StubRoot != "" then boomflow_global->StubRoot else "<unset>")
	resolvedBin = boomflow_bridge_resolve_server_binary()
	binExists = if(stringp(resolvedBin) && isFile(resolvedBin) then t else nil)
	alive = boomflow_bridge_is_tcp_server_alive()
	port = boomflow_global->BridgeTcpPort
	designName = boomflow_bridge_current_design_name()
	lastErr = boomflow_global->BridgeLastStderr
	lateErr = boomflow_global->BridgeLastLateStderr
	preStdout = boomflow_global->BridgeLastPreReadyStdout

	printf(">>[BoomFlow Diagnose] runtime=%s, installPath=%s, stubRoot=%s\n" rtId instPath stubRoot)
	printf(">>[BoomFlow Diagnose] bin=%L (exists=%L), port=%L, alive=%L, design=%L\n" resolvedBin binExists port alive designName)
	when(stringp(boomflow_global->BridgeLastCmdLine) && boomflow_global->BridgeLastCmdLine != ""
		printf(">>[BoomFlow Diagnose] lastCmd=%s\n" boomflow_bridge_sanitize_inline_ascii(boomflow_global->BridgeLastCmdLine))
	)
	printf(">>[BoomFlow Diagnose] lastStderr=%L, lateStderr=%L, preReadyStdout=%L\n" lastErr lateErr preStdout)

	unless(boomflow_bridge_ipc_available() && boomflow_bridge_function_defined('ipcReadProcess)
		printf(">>[BoomFlow Diagnose] cdsServIpc self-test: UNAVAILABLE (ipcBeginProcess/ipcReadProcess missing)\n")
		return(nil)
	)
	testRet = errset(ipcBeginProcess("cmd /c echo BOOMFLOW_IPC_OK") t)
	testCid = if(listp(testRet) then car(testRet) else nil)
	unless(testCid
		printf(">>[BoomFlow Diagnose] cdsServIpc self-test: FAILED (ipcBeginProcess returned nil)\n")
		return(nil)
	)
	chunk1 = car(errset(ipcReadProcess(testCid 5) nil))
	combined = if(stringp(chunk1) then chunk1 else "")
	when(combined != "" && !rexMatchp("BOOMFLOW_IPC_OK" combined)
		chunk2 = car(errset(ipcReadProcess(testCid 1) nil))
		when(stringp(chunk2) && chunk2 != ""
			combined = strcat(combined chunk2)
		)
	)
	when(boomflow_bridge_function_defined('ipcKillProcess)
		errset(ipcKillProcess(testCid) nil)
	)
	ipcOk = and(stringp(combined) rexMatchp("BOOMFLOW_IPC_OK" combined))
	if(ipcOk then
		printf(">>[BoomFlow Diagnose] cdsServIpc self-test: OK\n")
		unless(binExists
			printf(">>[BoomFlow Diagnose] Bridge binary missing; reopen BoomFlow desktop app to repair runtime.\n")
		)
	else
		printf(">>[BoomFlow Diagnose] cdsServIpc self-test: FAILED/TIMEOUT (raw=%L)\n" combined)
		printf(">>[BoomFlow Diagnose] Cadence native IPC failed. Close Allegro, end hung 'cdsservipc.exe' in Task Manager, check Windows Firewall/antivirus, disable VPN/proxy TUN mode, and verify C:\\Windows\\System32\\drivers\\etc\\hosts has '127.0.0.1 localhost'.\n")
	)
	return(ipcOk)
)
)
procedure( boomflow_bridge_restart()
	when(boundp('boomflow_global)
		boomflow_global->BridgeLastLateStderr = nil
		boomflow_global->BridgeLastPreReadyStdout = nil
		boomflow_global->BridgePreReadyStdoutCount = 0
	)
	boomflow_bridge_stop_tcp_server()
	boomflow_bridge_init()
)
procedure( boomflow_bridge_init()
prog((tmpRoot bridgeDir)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	when(boomflow_bridge_is_tcp_server_alive() && boomflow_global->BridgeTcpPort
		return(t)
	)
	tmpRoot = boomflow_bridge_get_tempdir()
	bridgeDir = strcat(tmpRoot "/boomflow_bridge")
	unless(isDir(bridgeDir)
		errset(createDir(bridgeDir) nil)
		unless(isDir(bridgeDir)
			shell(sprintf(nil "cmd /c if not exist %L mkdir %L" bridgeDir bridgeDir))
		)
	)
	boomflow_global->BridgeDir = bridgeDir
	boomflow_global->BridgeStopping = nil
	boomflow_global->BridgeConsecutiveFailures = 0
	unless(boomflow_global->BridgeInstanceId
		boomflow_global->BridgeInstanceId = axlTempFile()
	)
	if(boomflow_bridge_start_tcp_server() then
		boomflow_log_info(">>BoomFlow TCP bridge ready: %s\n" bridgeDir)
		return(t)
	else
		boomflow_bridge_schedule_retry(nil boomflow_global->BridgeLastStderr)
		return(nil)
	)
)
)
procedure( boomflow_bridge_deferred_init_cb(@optional window timerId elapsedTime)
	when(boundp('boomflow_global)
		boomflow_global->BridgeDeferredInitTimerId = nil
		unless(boomflow_global->BridgeStopping
			unless(boomflow_bridge_is_tcp_server_alive() && (boomflow_global->BridgeTcpPort || boomflow_global->BridgeReadyTimerId)
				boomflow_bridge_init()
			)
		)
	)
)
procedure( boomflow_bridge_schedule_init()
prog(()
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	when(boomflow_bridge_is_tcp_server_alive() && (boomflow_global->BridgeTcpPort || boomflow_global->BridgeReadyTimerId)
		return(t)
	)
	boomflow_global->BridgeStopping = nil
	if(boomflow_bridge_function_defined('axlUIWTimerAdd) then
		unless(boomflow_global->BridgeDeferredInitTimerId
			boomflow_global->BridgeDeferredInitTimerId = axlUIWTimerAdd(nil boomflow_bridge_deferred_init_ms t 'boomflow_bridge_deferred_init_cb)
		)
		return(t)
	else
		return(boomflow_bridge_init())
	)
)
)
procedure( boomflow_cmd_entry()
	; User-invoked top-level command: adopt a newer runtime first (no-op when current.txt is unchanged)
	when(boomflow_bridge_function_defined('boomflow_runtime_maybe_switch)
		errset(boomflow_runtime_maybe_switch() nil)
	)
	boomflow_menu_load(t)
	when(boundp('boomflow_global)
		unless(boomflow_bridge_is_tcp_server_alive() && boomflow_global->BridgeTcpPort
			boomflow_log_critical(">>BoomFlow TCP bridge is offline; restarting...\n")
			boomflow_bridge_restart()
		)
	)
	t
)
procedure( boomflow_strip_quotes(raw)
let((s len)
	s = if(stringp(raw) then raw else "")
	len = strlen(s)
	while(len > 0 && member(substring(s 1 1) '(" " "\t" "\r" "\n" "\""))
		s = if(len <= 1 then "" else substring(s 2 len - 1))
		len = strlen(s)
	)
	while(len > 0 && member(substring(s len 1) '(" " "\t" "\r" "\n" "\""))
		s = if(len <= 1 then "" else substring(s 1 len - 1))
		len = strlen(s)
	)
	s
)
)
procedure( boomflow_install_path_from_script(rawPath)
prog((p lower parts root)
	p = boomflow_strip_quotes(rawPath)
	when(p == ""
		return(nil)
	)
	p = axlOSSlash(p)
	lower = lowerCase(p)
	parts = parseString(p "/\\")
	root = nil
	cond(
		(or(
			rexMatchp("/cadence/allegro/boomflow_bridge\\.il$" lower)
			rexMatchp("/cadence/allegro/boomflow_bridge\\.ile$" lower)
			rexMatchp("/cadence/allegro/boomflow_bridge\\.eil$" lower)
		)
			when(length(parts) >= 4
				root = buildString(reverse(cdddr(reverse(parts))) "/")
			)
		)
		(or(
			rexMatchp("/cadence/boomflow_bridge\\.il$" lower)
			rexMatchp("/cadence/boomflow_bridge\\.ile$" lower)
			rexMatchp("/cadence/boomflow_bridge\\.eil$" lower)
		)
			when(length(parts) >= 3
				root = buildString(reverse(cddr(reverse(parts))) "/")
			)
		)
		(t
			when(length(parts) >= 3
				root = buildString(reverse(cddr(reverse(parts))) "/")
			)
		)
	)
	when(root && root != "" && substring(p 1 1) == "/" && substring(root 1 1) != "/"
		root = strcat("/" root)
	)
	if(root && root != "" && isDir(strcat(root "/Cadence")) then
		return(root)
	else
		return(nil)
	)
)
)
procedure( boomflow_extract_load_path_from_line(line)
prog((trimmed lower rest semi q1 q2 cand candLower)
	unless(stringp(line)
		return(nil)
	)
	trimmed = boomflow_strip_quotes(line)
	when(trimmed == "" || substring(trimmed 1 1) == ";"
		return(nil)
	)
	lower = lowerCase(line)
	unless(or(
		rexMatchp("boomflow_bridge\\.il" lower)
		rexMatchp("boomflow_bridge\\.ile" lower)
		rexMatchp("boomflow_bridge\\.eil" lower)
	)
		return(nil)
	)
	; Extract path within double quotes to preserve spaces/parentheses (e.g. D:/Program Files/BoomFlow)
	rest = line
	while(rest && rest != ""
		q1 = nindex(rest "\"")
		semi = nindex(rest ";")
		when(semi && (!q1 || semi < q1)
			return(nil)
		)
		unless(q1
			return(nil)
		)
		rest = if(q1 >= strlen(rest) then "" else substring(rest q1 + 1 strlen(rest) - q1))
		q2 = nindex(rest "\"")
		unless(q2
			return(nil)
		)
		cand = if(q2 <= 1 then "" else substring(rest 1 q2 - 1))
		when(cand != ""
			candLower = lowerCase(cand)
			when(or(
				rexMatchp("boomflow_bridge\\.il$" candLower)
				rexMatchp("boomflow_bridge\\.ile$" candLower)
				rexMatchp("boomflow_bridge\\.eil$" candLower)
			)
				return(cand)
			)
		)
		rest = if(q2 >= strlen(rest) then "" else substring(rest q2 + 1 strlen(rest) - q2))
	)
	return(nil)
)
)
procedure( boomflow_resolve_install_path(@optional loadedScriptPath)
prog((installPath tt file port line cand resolved rtCandidate)
	; 1) Prefer deriving from active load script path (get_filename(piport)), immune to spaces/multiple ilinit files
	when(stringp(loadedScriptPath) && loadedScriptPath != ""
		installPath = boomflow_install_path_from_script(loadedScriptPath)
		when(installPath
			return(installPath)
		)
	)
	; 1.5) If loaded via versioned runtime stub and piport was unavailable, honor ActiveRuntimeRoot directly
	when(boundp('boomflow_global) && stringp(boomflow_global->ActiveRuntimeRoot) && boomflow_global->ActiveRuntimeRoot != ""
		when(isDir(strcat(boomflow_global->ActiveRuntimeRoot "/Cadence"))
			return(axlOSSlash(boomflow_global->ActiveRuntimeRoot))
		)
	)
	; 2) Fallback: scan every allegro.ilinit in getSkillPath() (handles third-party multi-ilinit setups)
	tt = setof(x0 getSkillPath() (isFile(strcat(x0 "/allegro.ilinit")) == t))
	foreach(dir tt
		unless(installPath
			file = strcat(axlOSSlash(dir) "/allegro.ilinit")
			port = infile(file)
			when(port
				while(gets(line port)
					cand = boomflow_extract_load_path_from_line(line)
					when(cand
						resolved = boomflow_install_path_from_script(cand)
						when(resolved
							installPath = resolved
						)
					)
				)
				close(port)
			)
		)
	)
	when(installPath && installPath != ""
		when(boundp('boomflow_global) && stringp(boomflow_global->RuntimeId) && boomflow_global->RuntimeId != ""
			rtCandidate = strcat(installPath "/Cadence/runtime/" boomflow_global->RuntimeId)
			when(isDir(strcat(rtCandidate "/Cadence"))
				return(rtCandidate)
			)
		)
		return(installPath)
	)
	return(axlOSSlash(getWorkingDir()))
)
)
procedure( boomflow_int(@optional loadedScriptPath)
prog((InstallPath prevInstallPath)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	prevInstallPath = boomflow_global->InstallPath
	when(stringp(loadedScriptPath) && loadedScriptPath != ""
		boomflow_global->ScriptPath = boomflow_strip_quotes(loadedScriptPath)
	)
	InstallPath = boomflow_resolve_install_path(or(loadedScriptPath boomflow_global->ScriptPath))
	unless(InstallPath && InstallPath != ""
		InstallPath = axlOSSlash(getWorkingDir())
	)
	boomflow_global->InstallPath = InstallPath
	when(stringp(prevInstallPath) && prevInstallPath != "" && !equal(boomflow_bridge_norm_path_ci(prevInstallPath) boomflow_bridge_norm_path_ci(InstallPath))
		boomflow_global->ToolFileSigs = nil
	)
	boomflow_global->RuntimeLoaded = t
	; Defer cdsServIpc startup until Allegro finishes loading design and enters UI event loop
	; so large board opens do not block the main thread and trigger handshake timeout.
	boomflow_bridge_register_design_triggers()
	boomflow_bridge_register_plugin_tx_cmd()
	boomflow_bridge_schedule_init()
	axlCmdRegister("BoomFlow" 'boomflow_cmd_entry ?cmdType "general")
	boomflow_menu_load()
	printf("\n\n>>BoomFlow loaded. If menu is not visible, run command: BoomFlow\n\n")
)
)
procedure( boomflow_install()
let((tt file port)
		tt = setof(x0 getSkillPath() (isFile(strcat(x0 "/allegro.ilinit")) == t))
		when(tt
			file = strcat(axlOSSlash(car(tt)) "/allegro.ilinit")
			port = outfile(file "a")
			fprintf(port "\nload(%L)" strcat(getWorkingDir() "/Cadence/allegro/boomflow_bridge.il"))
			close(port)
		)
	)
)
procedure( boomflow_core_file_sig(filePath)
let((mt sz)
	if(stringp(filePath) && filePath != "" && isFile(filePath) then
		mt = errset(fileTimeModified(filePath) nil)
		sz = errset(fileLength(filePath) nil)
		if(mt && sz && car(mt) && car(sz) then
			sprintf(nil "%L:%L" car(mt) car(sz))
		else
			nil
		)
	else
		nil
	)
)
)
procedure( boomflow_is_session_healthy_or_pending()
	and(
		boundp('boomflow_global)
		boomflow_global->RuntimeLoaded == t
		or(
			boomflow_global->BridgeDeferredInitTimerId != nil
			boomflow_global->BridgeReadyTimerId != nil
			and(
				boomflow_bridge_is_tcp_server_alive()
				boomflow_global->BridgeTcpPort != nil
			)
		)
	)
)
let((bfLoadedPath bfRet bfSimplified bfNormPath bfSig)
	bfLoadedPath = nil
	when(boundp('piport) && piport
		bfRet = errset(get_filename(piport))
		when(bfRet && stringp(car(bfRet))
			bfLoadedPath = boomflow_strip_quotes(car(bfRet))
			when(bfLoadedPath != "" && boomflow_bridge_function_defined('simplifyFilename)
				bfSimplified = errset(simplifyFilename(bfLoadedPath))
				when(bfSimplified && stringp(car(bfSimplified)) && isFile(boomflow_strip_quotes(car(bfSimplified)))
					bfLoadedPath = boomflow_strip_quotes(car(bfSimplified))
				)
			)
		)
	)
	bfNormPath = if(stringp(bfLoadedPath) && bfLoadedPath != "" then boomflow_bridge_norm_path_ci(bfLoadedPath) else "")
	bfSig = boomflow_core_file_sig(bfLoadedPath)
	unless(and(
		bfNormPath != ""
		bfSig != nil
		boomflow_is_session_healthy_or_pending()
		equal(bfNormPath boomflow_global->CoreScriptNormPath)
		equal(bfSig boomflow_global->CoreScriptSig)
	)
		boomflow_int(bfLoadedPath)
		when(boundp('boomflow_global)
			boomflow_global->CoreScriptNormPath = bfNormPath
			boomflow_global->CoreScriptSig = bfSig
		)
	)
)
