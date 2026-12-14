procedure( boomflow_ensure_runtime_loaded()
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	unless(boomflow_global->InstallPath && boomflow_global->InstallPath != ""
		boomflow_global->InstallPath = axlOSSlash(getWorkingDir())
	)
	unless(boomflow_global->RuntimeLoaded
		boomflow_global->RuntimeLoaded = t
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

procedure( boomflow_load_skill_file(filePath)
let((ret)
	ret = nil
	when(filePath && isFile(filePath)
		ret = load(filePath)
	)
	ret
)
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
prog((sig tbl prev loaded)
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
	sig = boomflow_file_signature(filePath)
	prev = tbl[filePath]
	when(sig && prev && equal(sig prev) && (guardSym == nil || boomflow_bridge_function_defined(guardSym))
		return(t)
	)
	loaded = load(filePath)
	when(loaded && sig
		tbl[filePath] = sig
		when(prev && !equal(sig prev)
			boomflow_log_info(">>BoomFlow hot-reloaded tool: %s\n" filePath)
		)
	)
	return(loaded)
)
)

procedure( boomflow_about_show()
let((form)
	form = boomflow_about_createform()
	when(form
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
	when(form->curField == "close"
		axlFormClose(form)
	)
)

procedure( boomflow_menu_load(@optional window timerId elapsedTime)
prog((port menuexit menuList file line offset attempts)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	when(timerId
		boomflow_global->MenuTimerId = nil
	)
	unless(boomflow_bridge_function_defined('axlUIMenuDump) && boomflow_bridge_function_defined('axlUIMenuFind) && boomflow_bridge_function_defined('axlUIMenuInsert)
		return(nil)
	)
	file = axlTempFile()
	errset(axlUIMenuDump(file))
	port = if(file && isFile(file) then infile(file) else nil)
	menuexit = nil
	when(port
		while(gets(line port)
			when(rexMatchp("boomflow_about_show" line) || rexMatchp("\\[Tool About\\]" line)
				menuexit = t
			)
		)
		close(port)
	)
	when(file && isFile(file)
		deleteFile(file)
	)
	when(menuexit
		when(boomflow_global->MenuTimerId && boomflow_bridge_function_defined('axlUIWTimerRemove)
			errset(axlUIWTimerRemove(boomflow_global->MenuTimerId) t)
			boomflow_global->MenuTimerId = nil
		)
		boomflow_global->MenuLoadAttempts = 0
		return(t)
	)
	menuList = '(
		(popup "&BoomFlow")
			("[Working Directory]" "filemgr")
			("[Clean Directory]" "skill boomflow_Clean")
			(separator)
			("[Tool About]" "skill boomflow_about_show")
		(end)
	)
	offset = if(axlVersion('version) < 17 then 100 else -1)
	if(axlUIMenuFind(nil offset) then
		axlUIMenuInsert(nil menuList)
	else
		when(offset != -1 && axlUIMenuFind(nil -1)
			axlUIMenuInsert(nil menuList)
		)
	)
	; Allegro 启动阶段打开设计时可能重置菜单栏，最多有限次复检，避免死循环与第三方插件菜单冲突
	attempts = if(timerId then or(boomflow_global->MenuLoadAttempts 0) + 1 else 0)
	boomflow_global->MenuLoadAttempts = attempts
	when(attempts < 6 && boomflow_bridge_function_defined('axlUIWTimerAdd)
		unless(boomflow_global->MenuTimerId
			boomflow_global->MenuTimerId = axlUIWTimerAdd(nil 5000 t 'boomflow_menu_load)
		)
	)
	return(t)
)
)
procedure( boomflow_Clean()
	shell("
		del /f /s /q  *.log
		del /f /s /q  *.dbk
		del /f /s /q  *.opj
		del /f /s /q  *.jrl
		del /f /s /q  *.cnv
		del /f /s /q  *.sav
		del /f /s /q  *.ldf
		del /f /s /q  *.csv
		del /f /s /q  *.scr
		del /f /s /q  *.xml
		del /f /s /q  *.dml
		del /f /s /q  *.dml,1
		del /f /s /q  *.XRF
		del /f /s /q  *.bdf
		del /f /s /q  *.tag
		del /f /s /q  *.form
		rd /s /q Indesign
		rd /s /q signoise.run
	")
)
procedure( boomflow_bridge_get_tempdir()
let((tt)
	tt = getShellEnvVar("TEMP")
	unless(tt && tt != ""
		tt = getWorkingDir()
	)
	axlOSSlash(tt)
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
; 复位"命令处理中"状态。仅在传输层（node 子进程）退出或桥接服务器重启时调用。
; 背景：process_pending 用 BridgeProcessing 做重入保护，并用 errset 在普通错误时复位它。
; 但同步批处理程序（axlRunBatchDBProgram）的进度对话框若被强制关闭，会触发非局部跳出、
; 绕过 errset 之后的复位语句，使 BridgeProcessing 永久停留在 t —— 此后所有命令只入队、永不
; 排空，桥接被永久锁死，且重启 node 也无法清除（标志位于 allegro 进程内的 boomflow_global）。
; 在传输层生命周期事件（node 退出 / 服务器重启）上清理在途状态是安全的：此时在途命令的
; 结果已无法回传，保留它毫无意义。加上本复位后，任何锁死都可通过"杀掉 node 进程（自动重启）"
; 恢复，无需重启 Allegro。
unless(boundp('boomflow_bridge_max_queue)
	boomflow_bridge_max_queue = 64
)
unless(boundp('boomflow_bridge_deferred_init_ms)
	boomflow_bridge_deferred_init_ms = 500
)
unless(boundp('boomflow_bridge_ready_timeout_ms)
	boomflow_bridge_ready_timeout_ms = 12000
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

procedure( boomflow_bridge_enqueue(reqId cmdExpr)
prog((q len cid)
	unless(boundp('boomflow_global)
		return(nil)
	)
	q = boomflow_global->BridgeQueue
	len = if(q && car(q) then length(car(q)) else 0)
	when(len >= boomflow_bridge_max_queue
		cid = boomflow_global->BridgeTcpServerCid
		when(cid
			errset(ipcWriteProcess(cid sprintf(nil "RESPONSE:%s:ERROR:QUEUE_FULL\n" reqId)) t)
		)
		boomflow_log_critical(">>BoomFlow TCP bridge: queue full (%d), rejected request %s\n" len reqId)
		return(nil)
	)
	boomflow_global->BridgeQueue = tconc(q list(reqId cmdExpr))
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
			errset(ipcWriteProcess(cid sprintf(nil "EVENT:%s:%s\n" topic sanitized)) t)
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
	; 允许 boomflow_ 前缀、progn() 包裹、load() 加载
	cond(
		(rexMatchp("^boomflow_" cmdExpr) t)
		(rexMatchp("^progn(" cmdExpr) t)
		(rexMatchp("^load(" cmdExpr) t)
		(t nil)
	)
)
procedure( boomflow_bridge_process_once()
prog((item reqId cmdExpr ret status cid response)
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
	reqId = car(item)
	cmdExpr = cadr(item)
	unless(reqId && cmdExpr
		return(nil)
	)
	boomflow_global->BridgeCurrentRequestId = reqId
	boomflow_global->BridgeCurrentCommand = cmdExpr
	status = "OK"
	boomflow_ensure_runtime_loaded()
	; 验证命令是否在允许的白名单内（errset 保护，防止异常锁死桥接）
	ret = errset(boomflow_bridge_is_command_allowed(cmdExpr) t)
	unless(ret && car(ret)
		when(ret
			; 白名单检查正常执行但返回 nil：命令被拒绝
			status = "ERROR:COMMAND_NOT_ALLOWED"
			boomflow_log_critical(">>BoomFlow TCP bridge: command rejected (not in allowed list): %s\n" cmdExpr)
		)
		unless(ret
			; 白名单检查本身出错：记录错误但放行命令以避免桥接锁死
			boomflow_log_critical(">>BoomFlow TCP bridge: whitelist check error, allowing command: %s\n" cmdExpr)
		)
		when(ret
			response = sprintf(nil "RESPONSE:%s:%s\n" reqId status)
			errset(ipcWriteProcess(cid response) t)
			boomflow_global->BridgeCurrentRequestId = nil
			boomflow_global->BridgeCurrentCommand = nil
			return(t)
		)
	)
	ret = errset(evalstring(cmdExpr) t)
	unless(ret
		status = "ERROR:EVAL_FAILED"
	)
	when(equal(status "OK")
		status = sprintf(nil "OK:%L" car(ret))
	)
	; 通过 stdin 发送响应给 TCP Server
	; 格式: RESPONSE:requestId:status:result
	response = sprintf(nil "RESPONSE:%s:%s\n" reqId status)
	ret = errset(ipcWriteProcess(cid response) t)
	unless(ret
		boomflow_log_critical(">>BoomFlow TCP bridge: failed to send response for request %s\n" reqId)
	)
	when(ret
		boomflow_log_info(">>BoomFlow TCP bridge: sent response for request %s\n" reqId)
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
	; errset 保护：确保 BridgeProcessing 在异常时也能复位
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
	when(boomflow_global->BridgePending || (boomflow_global->BridgeQueue && car(boomflow_global->BridgeQueue))
		boomflow_global->BridgePending = nil
		boomflow_bridge_schedule_drain()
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
				errset(ipcWriteProcess(cid sprintf(nil "NOTIFY:designName:%s\n" name)) t)
			)
		)
	)
)
)
procedure( boomflow_bridge_resolve_server_binary()
let((cand1 cand2)
	cand1 = strcat(boomflow_global->InstallPath "/Cadence/boomflow_bridge_server.exe")
	cand2 = strcat(boomflow_global->InstallPath "/Cadence/allegro/boomflow_bridge_server.exe")
	cond(
		(isFile(cand1) cand1)
		(isFile(cand2) cand2)
		(t nil)
	)
)
)
procedure( boomflow_bridge_handle_stdout_line(line)
let((port tokens requestId command prevFailures)
	when(line && line != ""
		; TCP Server 启动完成，格式: READY:port
		when(rexMatchp("^READY:" line)
			tokens = parseString(line ":")
			when(length(tokens) >= 2
				port = atoi(cadr(tokens))
				when(numberp(port) && port > 0
					prevFailures = 0
					when(boundp('boomflow_global)
						prevFailures = or(boomflow_global->BridgeConsecutiveFailures 0)
						boomflow_bridge_clear_ready_timer()
						boomflow_global->BridgeTcpPort = port
						boomflow_global->BridgeMode = "tcp"
						boomflow_global->BridgeConsecutiveFailures = 0
						boomflow_global->BridgeLastStderr = nil
					)
					if(prevFailures > 0 then
						boomflow_log_critical(">>BoomFlow TCP bridge recovered on port: %d\n" port)
					else
						boomflow_log_info(">>BoomFlow TCP bridge ready on port: %d\n" port)
					)
					boomflow_bridge_push_design_name()
					when(boomflow_bridge_function_defined('axlUIWTimerAdd)
						unless(boomflow_global->BridgeDesignTimerId
							boomflow_global->BridgeDesignTimerId = axlUIWTimerAdd(nil 3000 nil 'boomflow_bridge_push_design_name)
						)
					)
				)
			)
		)
		; TCP Server 收到请求，格式: REQUEST:requestId:command
		when(rexMatchp("^REQUEST:" line)
			tokens = parseString(line ":")
			when(length(tokens) >= 3
				requestId = cadr(tokens)
				command = buildString(cddr(tokens) ":")
				when(boomflow_bridge_enqueue(requestId command)
					boomflow_log_info(">>BoomFlow TCP bridge: received request %s\n" requestId)
					boomflow_bridge_schedule_drain()
				)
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
	when(boomflow_bridge_is_stale_cid(a)
		return(nil)
	)
	line = boomflow_bridge_extract_message(a b c)
	when(line && line != ""
		when(boundp('boomflow_global)
			boomflow_global->BridgeLastStderr = line
		)
		when(boomflow_log_verbose || boomflow_bridge_is_critical_stderr(line) || (boundp('boomflow_global) && !boomflow_global->BridgeTcpPort)
			boomflow_log_critical(">>BoomFlow bridge stderr: %s\n" line)
		)
		; cdsServIpc 握手阶段超时/失败时不会触发 on_exit，需在此主动清理并重试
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
prog((failures delayMs lastErr)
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
		; 传输层已断开：清理在途命令状态与定时器，避免被强制中断的同步命令把桥接永久锁死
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
	boomflow_bridge_clear_timers()
	boomflow_bridge_clear_restart_timer()
	boomflow_bridge_clear_deferred_init_timer()
	when(oldCid && boomflow_bridge_function_defined('ipcKillProcess)
		errset(ipcKillProcess(oldCid))
	)
	; 即将启动全新的桥接服务器：清理可能残留的在途命令状态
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
		cmdLine = sprintf(
			nil
			"\"%s\" --mode allegro --instance-id \"%s\" --design-name \"%s\""
			binPath
			boomflow_global->BridgeInstanceId
			designName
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
		boomflow_bridge_arm_ready_watchdog()
		boomflow_log_info(">>BoomFlow TCP bridge server started: %L\n" cid)
		return(t)
	)
	boomflow_log_critical(">>BoomFlow TCP bridge server start failed.\n")
	nil
)
)
procedure( boomflow_bridge_restart()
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
		shell(sprintf(nil "cmd /c if not exist %L mkdir %L" bridgeDir bridgeDir))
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
	boomflow_menu_load()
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
	; 按双引号边界提取路径，保留目录中的空格与括号（如 D:/Program Files/BoomFlow）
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
prog((installPath tt file port line cand resolved)
	; 1) 优先从 load 时的当前脚本路径（get_filename(piport)）直接推导，不受空格/括号/多份 ilinit 影响
	when(stringp(loadedScriptPath) && loadedScriptPath != ""
		installPath = boomflow_install_path_from_script(loadedScriptPath)
		when(installPath
			return(installPath)
		)
	)
	; 2) 兜底遍历 getSkillPath() 中所有 allegro.ilinit（避免第三方插件多 ilinit 时只读首份）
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
		return(installPath)
	)
	return(axlOSSlash(getWorkingDir()))
)
)
procedure( boomflow_int(@optional loadedScriptPath)
prog((InstallPath)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	when(stringp(loadedScriptPath) && loadedScriptPath != ""
		boomflow_global->ScriptPath = boomflow_strip_quotes(loadedScriptPath)
	)
	InstallPath = boomflow_resolve_install_path(or(loadedScriptPath boomflow_global->ScriptPath))
	unless(InstallPath && InstallPath != ""
		InstallPath = axlOSSlash(getWorkingDir())
	)
	boomflow_global->InstallPath = InstallPath
	boomflow_global->RuntimeLoaded = t
	; 延迟至 Allegro 完成设计加载并进入 UI 事件循环后再拉起 cdsServIpc，
	; 避免打开大板子阻塞主线程导致 cdsServIpc 握手超时。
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
let((bfLoadedPath bfRet bfSimplified)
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
	boomflow_int(bfLoadedPath)
)
