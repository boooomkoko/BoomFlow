/* BoomFlow Quick Export tool (V2 Atomic Engine + Legacy Compatibility).
 *
 * Industrial-grade manufacturing-output engine for Cadence Allegro PCB Editor
 * (SPB 16.6 / 17.2 / 17.4 / 22.1 / 23.1 / 24.1):
 *   - Non-destructive board & DFM pre-flight inspection (boomflow_QTE_GetContext)
 *   - Atomic per-step execution orchestrated by BoomFlow Rust backend for live
 *     step-by-step progress, log parsing, fab renaming, and ZIP packaging:
 *       * boomflow_QTE_Step_UpdateShapes
 *       * boomflow_QTE_Step_AddDrill (deterministic sentinel completion)
 *       * boomflow_QTE_Step_SetGerber (RS-274X art_param + configurable films)
 *       * boomflow_QTE_Step_SaveDesign
 *       * boomflow_QTE_Step_ExportGerber (artwork + nctape + ncroute + dbdoctor)
 *       * boomflow_QTE_Step_ExportAsm (ADT / ADB assembly Gerber)
 *       * boomflow_QTE_Step_ExportSmt (paste + plctxt + cbm + exact JSON dump)
 *       * boomflow_QTE_Step_ExportPdf (dual-side Top & Bottom filled-pad PDFs)
 *       * boomflow_QTE_Step_ExportDxf (tracked hole outlines + fixed oval slots + cutout/place_bound)
 *       * boomflow_QTE_Step_ExportIpc (IPC-356 bare-board test netlist)
 *   - Preserves legacy boomflow_QuickExport_Run entry point for backward compat.
 */

; =============================================================================
; JSON & Type Coercion Helpers
; =============================================================================

procedure( boomflow_QTE_SafeStr(val)
	cond(
		(stringp(val) val)
		(symbolp(val) if(val == nil then "" else symbolToString(val)))
		(numberp(val) sprintf(nil "%L" val))
		(t "")
	)
)

procedure( boomflow_QTE_SafeUpperStr(val)
let((s)
	s = boomflow_QTE_SafeStr(val)
	if(stringp(s) && s != "" then upperCase(s) else "")
)
)

procedure( boomflow_QTE_JsonEscape(str)
let((s out i len ch codeRes c)
	if(!stringp(str) then
		""
	else
		s = str
		len = strlen(s)
		out = ""
		for(i 1 len
			ch = substring(s i 1)
			cond(
				(ch == "\\" out = strcat(out "\\\\"))
				(ch == "\"" out = strcat(out "\\\""))
				(ch == "\n" out = strcat(out "\\n"))
				(ch == "\r" out = strcat(out "\\r"))
				(ch == "\t" out = strcat(out "\\t"))
				(t
					codeRes = errset(charToInt(getchar(s i)) nil)
					c = if(codeRes && numberp(car(codeRes)) then car(codeRes) else nil)
					if(numberp(c) && c >= 0 && c < 32 then
						out = strcat(out sprintf(nil "\\u%04x" c))
					else
						out = strcat(out ch)
					)
				)
			)
		)
		out
	)
)
)

procedure( boomflow_QTE_JsonStr(str)
	sprintf(nil "\"%s\"" boomflow_QTE_JsonEscape(if(stringp(str) then str else "")))
)

procedure( boomflow_QTE_JsonBool(val)
	if(val then "true" else "false")
)

procedure( boomflow_QTE_JsonInt(val)
	if(numberp(val) then sprintf(nil "%d" fix(val)) else "0")
)

procedure( boomflow_QTE_JsonNum(val)
let((fv s)
	fv = if(numberp(val) then float(val) else 0.0)
	when(fv != fv || abs(fv) > 1.0e15
		fv = 0.0
	)
	when(abs(fv) < 1e-9 fv = 0.0)
	s = sprintf(nil "%.4f" fv)
	rexCompile("0+$")
	s = rexReplace(s "" 1)
	rexCompile("\\.$")
	s = rexReplace(s "" 1)
	if(s == "" || s == "-0" || rexMatchp("[A-Za-z#]" s) then "0" else s)
)
)

procedure( boomflow_QTE_JsonStrList(items)
let((parts)
	parts = '()
	foreach(item or(items nil)
		when(stringp(item)
			parts = append1(parts boomflow_QTE_JsonStr(item))
		)
	)
	strcat("[" buildString(parts ",") "]")
)
)

procedure( boomflow_QTE_JsonIntList(items)
let((parts)
	parts = '()
	foreach(item or(items nil)
		when(numberp(item)
			parts = append1(parts boomflow_QTE_JsonInt(item))
		)
	)
	strcat("[" buildString(parts ",") "]")
)
)

procedure( boomflow_QTE_SplitChar(str sepChar)
let((out cur len i ch)
	out = '()
	if(!stringp(str) then
		out
	else
		cur = ""
		len = strlen(str)
		for(i 1 len
			ch = substring(str i 1)
			if(ch == sepChar then
				out = append1(out cur)
				cur = ""
			else
				cur = strcat(cur ch)
			)
		)
		out = append1(out cur)
		out
	)
)
)

procedure( boomflow_QTE_StripCrLf(str)
let((s)
	s = if(stringp(str) then str else "")
	while(strlen(s) > 0 && (substring(s strlen(s) 1) == "\n" || substring(s strlen(s) 1) == "\r")
		s = substring(s 1 (strlen(s) - 1))
	)
	s
)
)

procedure( boomflow_QTE_JsonErr(msg)
	strcat("{\"ok\":false,\"error\":" boomflow_QTE_JsonStr(msg) "}")
)

procedure( boomflow_QTE_ToBool(val)
	cond(
		(val == t t)
		(val == nil nil)
		(numberp(val) val != 0)
		(stringp(val)
			member(lowerCase(val) '("t" "true" "1" "yes" "on")) != nil
		)
		(t nil)
	)
)

procedure( boomflow_QTE_ToFloat(val fallback)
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

procedure( boomflow_QTE_ToInt(val fallback)
	fix(round(boomflow_QTE_ToFloat(val fallback)))
)

procedure( boomflow_QTE_ToMmScale()
let((u name)
	u = car(errset(axlDBGetDesignUnits() nil))
	name = lowerCase(if(listp(u) && stringp(car(u)) then car(u) else "mils"))
	cond(
		(name == "millimeters" 1.0)
		(name == "mils" 0.0254)
		(name == "inches" 25.4)
		(name == "microns" 0.001)
		(name == "centimeters" 10.0)
		(t 0.0254)
	)
)
)

procedure( boomflow_QTE_ParseThicknessMm(raw)
let((s uu scale parsed)
	scale = boomflow_QTE_ToMmScale()
	cond(
		(numberp(raw)
			float(raw) * scale
		)
		(stringp(raw)
			s = car(parseString(raw "\r\n"))
			if(!s || s == "" then
				0.0
			else
				uu = car(errset(axlMKS2UU(s) nil))
				if(numberp(uu) then
					float(uu) * scale
				else
					parsed = car(errset(atof(s) nil))
					if(numberp(parsed) then float(parsed) * scale else 0.0)
				)
			)
		)
		(t 0.0)
	)
)
)

; =============================================================================
; Path, Directory & Layer Helpers
; =============================================================================

procedure( boomflow_QTE_WorkDir()
let((wd)
	wd = errset(axlOSSlash(getWorkingDir()) t)
	if(wd && stringp(car(wd)) then car(wd) else ".")
)
)

procedure( boomflow_QTE_StripTrailingSlash(p)
let((s)
	s = if(stringp(p) then axlOSSlash(p) else "")
	while(strlen(s) > 1 && substring(s strlen(s) 1) == "/" && !(strlen(s) == 3 && substring(s 2 1) == ":")
		s = substring(s 1 (strlen(s) - 1))
	)
	s
)
)

procedure( boomflow_QTE_HasBoardExt(pathStr)
let((low)
	low = lowerCase(if(stringp(pathStr) then pathStr else ""))
	or(
		rexMatchp("\\.brd$" low)
		rexMatchp("\\.mcm$" low)
		rexMatchp("\\.sip$" low)
		rexMatchp("\\.mdd$" low)
	)
)
)

procedure( boomflow_QTE_DesignPath()
prog((raw ret name dir)
	raw = nil
	ret = errset(axlGetDrawingName() nil)
	when(ret && stringp(car(ret)) && car(ret) != ""
		raw = car(ret)
	)
	unless(raw
		ret = errset(axlDBGetDesign()->name nil)
		when(ret && stringp(car(ret)) && car(ret) != ""
			raw = car(ret)
		)
	)
	unless(raw
		ret = errset(axlCurrentDesign() nil)
		when(ret && stringp(car(ret)) && car(ret) != ""
			raw = car(ret)
		)
	)
	unless(raw
		return(nil)
	)
	raw = car(parseString(raw "\r\n"))
	unless(stringp(raw) && raw != ""
		return(nil)
	)
	name = axlOSSlash(raw)
	unless(rexMatchp("/" name)
		dir = boomflow_QTE_WorkDir()
		name = strcat(boomflow_QTE_StripTrailingSlash(dir) "/" name)
	)
	unless(boomflow_QTE_HasBoardExt(name)
		name = strcat(name ".brd")
	)
	return(name)
)
)

procedure( boomflow_QTE_DirOf(path)
let((s parts dirParts)
	s = boomflow_QTE_StripTrailingSlash(path)
	if(!rexMatchp("/" s) then
		boomflow_QTE_WorkDir()
	else
		parts = parseString(s "/")
		if(length(parts) <= 1 then
			boomflow_QTE_WorkDir()
		else
			dirParts = reverse(cdr(reverse(parts)))
			if(substring(s 1 1) == "/" then
				strcat("/" buildString(dirParts "/"))
			else
				buildString(dirParts "/")
			)
		)
	)
)
)

procedure( boomflow_QTE_BaseName(path)
let((s base)
	s = if(stringp(path) then car(parseString(path "\r\n")) else "")
	s = axlOSSlash(s)
	base = if(rexMatchp("/" s) then car(last(parseString(s "/"))) else s)
	when(boomflow_QTE_HasBoardExt(base) && strlen(base) > 4
		base = substring(base 1 (strlen(base) - 4))
	)
	base
)
)

procedure( boomflow_QTE_EnsureDir(dirPath)
let((norm parts acc isFirst)
	norm = boomflow_QTE_StripTrailingSlash(dirPath)
	when(norm != "" && !isDir(norm)
		parts = parseString(norm "/")
		acc = if(substring(norm 1 1) == "/" then "/" else "")
		isFirst = t
		foreach(part parts
			if(isFirst && acc == "" then
				acc = part
			else
				if(acc == "/" then
					acc = strcat("/" part)
				else
					acc = strcat(acc "/" part)
				)
			)
			isFirst = nil
			; Skip bare Windows drive letter like "E:"
			unless(rexMatchp("^[A-Za-z]:$" acc)
				unless(isDir(acc)
					errset(createDir(acc) nil)
				)
			)
		)
	)
	isDir(norm)
)
)

procedure( boomflow_QTE_CleanDirFiles(dirPath)
let((norm full)
	norm = boomflow_QTE_StripTrailingSlash(dirPath)
	when(isDir(norm)
		foreach(fname or(getDirFiles(norm) nil)
			unless(fname == "." || fname == ".."
				full = strcat(norm "/" fname)
				when(isFile(full) && isWritable(full)
					errset(deleteFile(full) nil)
				)
			)
		)
	)
	t
)
)

procedure( boomflow_QTE_LayerExists(layerStr)
let((ret)
	if(!stringp(layerStr) || layerStr == "" then
		nil
	else
		ret = errset(axlIsLayer(layerStr) nil)
		if(ret && car(ret) then t else nil)
	)
)
)

procedure( boomflow_QTE_FilterExistingLayers(layerList)
let((seen out)
	seen = makeTable("qteSeenLayer" nil)
	out = '()
	foreach(ly or(layerList nil)
		when(stringp(ly) && ly != "" && !seen[upperCase(ly)]
			when(boomflow_QTE_LayerExists(ly)
				seen[upperCase(ly)] = t
				out = append1(out ly)
			)
		)
	)
	out
)
)

/* Safe wrapper around axlDBGetShapes: avoids "No match for subclass name" warnings
   on Allegro 16.6 where BOARD GEOMETRY/DESIGN_OUTLINE and CUTOUT do not exist. */
procedure( boomflow_QTE_GetShapesSafe(layerStr)
	if(boomflow_QTE_LayerExists(layerStr) then
		car(errset(axlDBGetShapes(layerStr) nil))
	else
		nil
	)
)

/* Resolve requested board outline subclass with automatic SPB 16.6 fallback. */
procedure( boomflow_QTE_ResolveOutlineClass(outlineClass)
let((oClass)
	oClass = upperCase(if(stringp(outlineClass) && outlineClass != "" then outlineClass else "OUTLINE"))
	unless(member(oClass '("OUTLINE" "DESIGN_OUTLINE"))
		oClass = "OUTLINE"
	)
	when(oClass == "DESIGN_OUTLINE" && !boomflow_QTE_LayerExists("BOARD GEOMETRY/DESIGN_OUTLINE")
		when(boomflow_QTE_LayerExists("BOARD GEOMETRY/OUTLINE")
			oClass = "OUTLINE"
		)
	)
	when(oClass == "OUTLINE" && !boomflow_QTE_LayerExists("BOARD GEOMETRY/OUTLINE")
		when(boomflow_QTE_LayerExists("BOARD GEOMETRY/DESIGN_OUTLINE")
			oClass = "DESIGN_OUTLINE"
		)
	)
	oClass
)
)

/* Safe conductor negative-plane check across SPB 16.6 .. 24.1:
   Uses full "ETCH/<subName>" path & axlLayerGet->drcPhotoType first to avoid
   both Allegro 16.6 "Applicable to conductors only" warnings and 17.2 CCR bugs. */
procedure( boomflow_QTE_IsEtchNegative(sub)
let((layerStr lyr photo res)
	if(!stringp(sub) || sub == "" then
		nil
	else
		layerStr = if(rexMatchp("^ETCH/" upperCase(sub)) then sub else strcat("ETCH/" sub))
		if(!boomflow_QTE_LayerExists(layerStr) then
			nil
		else
			lyr = car(errset(axlLayerGet(layerStr) nil))
			photo = when(lyr car(errset(lyr->drcPhotoType nil)))
			if(stringp(photo) && photo != "" then
				(lowerCase(photo) == "negative")
			else
				res = errset(axlIsLayerNegative(layerStr) nil)
				(res && car(res) == t)
			)
		)
	)
)
)

procedure( boomflow_QTE_SetArtworkDir(dir)
	errset(axlUnsetVariable("ads_sdart") nil)
	errset(axlSetVariable("ads_sdart" dir) t)
)

procedure( boomflow_QTE_ClearArtworkDir()
	errset(axlSetVariable("ads_sdart" "") nil)
	errset(axlUnsetVariable("ads_sdart") nil)
	errset(axlShell("unset ads_sdart") nil)
	t
)

procedure( boomflow_QTE_UserEnvPath()
let((candidate localEnv homeDir ep d norm)
	candidate = ""
	; 1. Prefer Allegro's localenv (canonical user pcbenv directory)
	localEnv = car(errset(axlGetVariable("localenv") nil))
	when(stringp(localEnv) && localEnv != ""
		norm = boomflow_QTE_StripTrailingSlash(localEnv)
		when(isFile(strcat(norm "/env"))
			candidate = strcat(norm "/env")
		)
	)
	; 2. Next prefer $HOME/pcbenv/env (where Allegro enved persists user settings)
	when(candidate == ""
		homeDir = car(errset(getShellEnvVar("HOME") nil))
		when(stringp(homeDir) && homeDir != ""
			homeDir = boomflow_QTE_StripTrailingSlash(homeDir)
			when(isFile(strcat(homeDir "/pcbenv/env"))
				candidate = strcat(homeDir "/pcbenv/env")
			)
		)
	)
	; 3. Finally scan envpath preferring user pcbenv entries (never system share/pcb/text/env)
	when(candidate == ""
		ep = car(errset(axlGetVariable("envpath") nil))
		let((epDirs)
			epDirs = cond(
				(stringp(ep) && ep != "" parseString(ep " \t"))
				(listp(ep) ep)
				(t nil)
			)
			foreach(d epDirs
				when(candidate == "" && stringp(d) && d != ""
					norm = boomflow_QTE_StripTrailingSlash(d)
					when(rexMatchp("pcbenv" lowerCase(norm)) && isFile(strcat(norm "/env"))
						candidate = strcat(norm "/env")
					)
				)
			)
		)
	)
	candidate
)
)

procedure( boomflow_QTE_CopyTextFile(src dst)
let((inP outP line ok)
	ok = nil
	when(isFile(src)
		inP = car(errset(infile(src) nil))
		when(inP
			outP = car(errset(outfile(dst) nil))
			when(outP
				while(gets(line inP)
					fprintf(outP "%s" line)
				)
				close(outP)
				ok = isFile(dst)
			)
			close(inP)
		)
	)
	ok
)
)

procedure( boomflow_QTE_RegexEscape(str)
let((s out i len ch)
	if(!stringp(str) then
		""
	else
		s = str
		len = strlen(s)
		out = ""
		for(i 1 len
			ch = substring(s i 1)
			if(member(ch '("\\" "." "+" "*" "?" "^" "$" "[" "]")) then
				out = strcat(out "\\" ch)
			else
				out = strcat(out ch)
			)
		)
		out
	)
)
)

procedure( boomflow_QTE_CleanTempParams(dirPath)
let((norm)
	norm = boomflow_QTE_StripTrailingSlash(dirPath)
	foreach(fn '("art_param.txt" "nc_param.txt" "nc_tools_auto.txt" "ncroutebits_auto.txt")
		when(isFile(strcat(norm "/" fn))
			errset(deleteFile(strcat(norm "/" fn)) nil)
		)
	)
	boomflow_QTE_DeleteOutputs(norm list(",[0-9]+$"))
	t
)
)

procedure( boomflow_QTE_DirHasPattern(dirPath pattern)
let((norm found)
	norm = boomflow_QTE_StripTrailingSlash(dirPath)
	found = nil
	when(isDir(norm)
		foreach(fname or(getDirFiles(norm) nil)
			when(!found && rexMatchp(pattern fname) && isFile(strcat(norm "/" fname))
				found = t
			)
		)
	)
	found
)
)

procedure( boomflow_QTE_RunBatch(prog cmdString logfile)
let((ret rc)
	; Always pass ?noLogview t ?silent t so Allegro never blocks the pipeline
	; with a modal ViewLog / "log does not exist" dialog.
	; Return code semantics in Allegro: t = exit 0 (clean), 1 = completed with
	; warnings (outputs still created; warnings are parsed by Rust from log files),
	; 0 / nil / >=2 = error.
	ret = errset(axlRunBatchDBProgram(prog cmdString ?noUnload t ?noLogview t ?silent t) t)
	unless(ret
		; Fallback for older SPB 16.6 builds where ?noLogview may not be supported
		ret = errset(axlRunBatchDBProgram(prog cmdString ?noUnload t ?silent t) t)
	)
	if(ret then
		rc = car(ret)
		if(rc == t || rc == 1 then
			t
		else
			axlUIWPrint(nil sprintf(nil "------------batch %s returned %L (failed)------------" prog rc))
			nil
		)
	else
		axlUIWPrint(nil sprintf(nil "------------batch %s raised an error------------" prog))
		nil
	)
)
)

procedure( boomflow_QTE_RunBatchWithTempDb(prog cmdFmt logfile)
let((ret rc)
	; Passing ?noUnload nil makes Allegro save the current in-memory database
	; (e.g. temporary DXF hole outlines) to a temporary #T<num>.tmp snapshot
	; substituted for %s in cmdFmt, WITHOUT overwriting the user's .brd on disk.
	ret = errset(axlRunBatchDBProgram(prog cmdFmt ?noUnload nil ?reloadDB nil ?noLogview t ?silent t) t)
	unless(ret
		; Fallback for older SPB 16.6 builds where ?noLogview may not be supported
		ret = errset(axlRunBatchDBProgram(prog cmdFmt ?noUnload nil ?reloadDB nil ?silent t) t)
	)
	if(ret then
		rc = car(ret)
		if(rc == t || rc == 1 then
			t
		else
			axlUIWPrint(nil sprintf(nil "------------batch %s (temp db) returned %L (failed)------------" prog rc))
			nil
		)
	else
		axlUIWPrint(nil sprintf(nil "------------batch %s (temp db) raised an error------------" prog))
		nil
	)
)
)

procedure( boomflow_QTE_MoveOutputs(srcDir destDir patterns)
let((srcNorm dstNorm src dst)
	srcNorm = boomflow_QTE_StripTrailingSlash(srcDir)
	dstNorm = boomflow_QTE_StripTrailingSlash(destDir)
	when(isDir(srcNorm) && isDir(dstNorm) && lowerCase(srcNorm) != lowerCase(dstNorm)
		foreach(pat patterns
			foreach(fname setof(x or(getDirFiles(srcNorm) nil) rexMatchp(pat x))
				src = strcat(srcNorm "/" fname)
				dst = strcat(dstNorm "/" fname)
				when(isFile(src)
					when(isFile(dst) errset(deleteFile(dst) nil))
					errset(renameFile(src dst) nil)
					; Cross-volume Windows move fallback (e.g. G:\ -> C:\Temp staging)
					unless(isFile(dst)
						when(boomflow_QTE_CopyTextFile(src dst)
							errset(deleteFile(src) nil)
						)
					)
				)
			)
		)
	)
	t
)
)

procedure( boomflow_QTE_DeleteOutputs(dir patterns)
let((norm path)
	norm = boomflow_QTE_StripTrailingSlash(dir)
	when(isDir(norm)
		foreach(pat patterns
			foreach(fname setof(x or(getDirFiles(norm) nil) rexMatchp(pat x))
				path = strcat(norm "/" fname)
				when(isFile(path) && isWritable(path)
					errset(deleteFile(path) nil)
				)
			)
		)
	)
	t
)
)

procedure( boomflow_QTE_ClearLogFile()
let((logDir path)
	logDir = strcat(boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir()) "/LogFile")
	boomflow_QTE_EnsureDir(logDir)
	when(isDir(logDir)
		foreach(fname or(getDirFiles(logDir) nil)
			unless(fname == "." || fname == ".."
				path = strcat(logDir "/" fname)
				when(isFile(path) && isWritable(path)
					errset(deleteFile(path) nil)
				)
			)
		)
	)
	logDir
)
)

procedure( boomflow_QTE_FilmBySuffix(suffix)
let((members found pattern upSuffix)
	members = car(errset(axlGetParam("artwork")->groupMembers nil))
	upSuffix = upperCase(suffix)
	found = nil
	foreach(film or(members nil)
		when(!found && upperCase(film) == upSuffix
			found = film
		)
	)
	unless(found
		pattern = strcat("^[0-9][0-9]_" upSuffix "$")
		foreach(film or(members nil)
			when(!found && rexMatchp(pattern upperCase(film))
				found = film
			)
		)
	)
	found
)
)

/* Fast check whether the board contains any padstack oval/rectangle slot holes. */
procedure( boomflow_QTE_HasSlotHoles()
prog((dsn sym pin ps ht)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn return(nil))
	foreach(sym or(car(errset(dsn->symbols nil)) nil)
		foreach(pin or(car(errset(sym->pins nil)) nil)
			when(pin && car(errset(pin->isThrough nil))
				ps = car(errset(pin->definition nil))
				when(ps
					ht = boomflow_QTE_SafeUpperStr(car(errset(ps->holeType nil)))
					when(rexMatchp("SLOT" ht) || rexMatchp("OVAL" ht) || rexMatchp("RECT" ht)
						return(t)
					)
				)
			)
		)
	)
	foreach(pin or(car(errset(dsn->pins nil)) nil)
		when(pin && car(errset(pin->isThrough nil))
			ps = car(errset(pin->definition nil))
			when(ps
				ht = boomflow_QTE_SafeUpperStr(car(errset(ps->holeType nil)))
				when(rexMatchp("SLOT" ht) || rexMatchp("OVAL" ht) || rexMatchp("RECT" ht)
					return(t)
				)
			)
		)
	)
	return(nil)
)
)

procedure( boomflow_QTE_WriteSentinel(sentinelPath statusText)
let((norm port)
	norm = axlOSSlash(sentinelPath)
	port = car(errset(outfile(norm) nil))
	when(port
		fprintf(port "%s\n" if(stringp(statusText) then statusText else "OK"))
		close(port)
	)
	t
)
)

; =============================================================================
; art_param.txt & nc_param.txt Generators (RS-274X & Enhanced Excellon)
; =============================================================================

procedure( boomflow_QTE_WriteArtParam(workDir gerberUnits intPlaces decPlaces @optional (zeroSupp "leading") (suppEqual t))
let((norm path port unitsOut iPl dPl targetInt capInt safeInt scaleDec filmLimit zMode leadStr trailStr eqStr)
	norm = boomflow_QTE_StripTrailingSlash(workDir)
	path = strcat(norm "/art_param.txt")
	; Allegro art_param.txt expects "INCHES" or "MM" (NOT "MILLIMETERS")!
	unitsOut = if(upperCase(gerberUnits) == "INCHES" then "INCHES" else "MM")
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	when(iPl < 2 iPl = 2)
	when(iPl > 5 iPl = 5)
	when(dPl < 2 dPl = 2)
	when(dPl > 5 dPl = 5)
	zMode = lowerCase(if(stringp(zeroSupp) && zeroSupp != "" then zeroSupp else "leading"))
	leadStr = if(zMode == "leading" then "YES" else "NO")
	trailStr = if(zMode == "trailing" then "YES" else "NO")
	eqStr = if(boomflow_QTE_ToBool(suppEqual) then "YES" else "NO")
	; Compute generous FILM-SIZE (~2000mm x 2000mm or ~80in x 80in) in 10^(-decPlaces) units,
	; clamped to both format integer width and 32-bit SKILL fixnum safety.
	targetInt = if(unitsOut == "INCHES" then 80 else 2000)
	capInt = if(iPl <= 2 then 90 else if(iPl == 3 then 900 else 9000))
	safeInt = if(targetInt < capInt then targetInt else capInt)
	scaleDec = fix(expt(10 if(dPl > 5 then 5 else dPl)))
	filmLimit = safeInt * scaleDec
	port = car(errset(outfile(path) nil))
	when(port
		fprintf(port "DEVICE-TYPE           GERBER_RS274X\n")
		fprintf(port "OUTPUT-UNITS          %s\n" unitsOut)
		fprintf(port "FILM-SIZE             %d %d\n" filmLimit filmLimit)
		fprintf(port "FORMAT                %d.%d\n" iPl dPl)
		fprintf(port "ABORT-ON-ERROR        NO\n")
		fprintf(port "SCALE                 1\n")
		fprintf(port "OUTPUT-TYPE           POSITIVE\n")
		fprintf(port "SUPPRESS-LEAD-ZEROES  %s\n" leadStr)
		fprintf(port "SUPPRESS-TRAIL-ZEROES %s\n" trailStr)
		fprintf(port "SUPPRESS-EQUAL        %s\n" eqStr)
		fprintf(port "UNDEF-APT-CONT        NO\n")
		close(port)
	)
	path
)
)

procedure( boomflow_QTE_WriteNcParam(workDir gerberUnits intPlaces decPlaces separatePthNpth @optional (zeroSupp "none"))
let((norm path port unitsOut sepStr iPl dPl zMode leadStr trailStr)
	norm = boomflow_QTE_StripTrailingSlash(workDir)
	path = strcat(norm "/nc_param.txt")
	unitsOut = if(upperCase(gerberUnits) == "INCHES" then "ENGLISH" else "METRIC")
	sepStr = if(separatePthNpth then "YES" else "NO")
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	when(iPl < 2 iPl = 2)
	when(iPl > 5 iPl = 5)
	when(dPl < 2 dPl = 2)
	when(dPl > 5 dPl = 5)
	zMode = lowerCase(if(stringp(zeroSupp) && zeroSupp != "" then zeroSupp else "none"))
	leadStr = if(zMode == "leading" then "YES" else "NO")
	trailStr = if(zMode == "trailing" then "YES" else "NO")
	port = car(errset(outfile(path) nil))
	when(port
		fprintf(port "INTEGER-PLACES         %d\n" iPl)
		fprintf(port "DECIMAL-PLACES         %d\n" dPl)
		fprintf(port "X-OFFSET               0.000000\n")
		fprintf(port "Y-OFFSET               0.000000\n")
		fprintf(port "FEEDRATE               1\n")
		fprintf(port "COORDINATES            ABSOLUTE\n")
		fprintf(port "OUTPUT-UNITS           %s\n" unitsOut)
		fprintf(port "TOOL-ORDER             INCREASING\n")
		fprintf(port "REPEAT-CODES           YES\n")
		fprintf(port "SUPPRESS-LEAD-ZEROES   %s\n" leadStr)
		fprintf(port "SUPPRESS-TRAIL-ZEROES  %s\n" trailStr)
		fprintf(port "SUPPRESS-EQUAL         NO\n")
		fprintf(port "TOOL-SELECT            YES\n")
		fprintf(port "OPTIMIZE_DRILLING      YES\n")
		fprintf(port "ENHANCED_EXCELLON      YES\n")
		fprintf(port "HEADER                 none\n")
		fprintf(port "LEADER                 12\n")
		fprintf(port "CODE                   ASCII\n")
		fprintf(port "SEPARATE               %s\n" sepStr)
		fprintf(port "SEPARATE-ROUTING       %s\n" sepStr)
		fprintf(port "DRILLING               LAYER-PAIR\n")
		fprintf(port "BACKDRILL              NO\n")
		fprintf(port "CAVITY                 NO\n")
		fprintf(port "COUNTER                NO\n")
		fprintf(port "TOLERANCE_DRILL        YES\n")
		fprintf(port "TOLERANCE_TRAVEL       YES\n")
		fprintf(port "TOOL_SIZE              YES\n")
		fprintf(port "ROTATION               YES\n")
		fprintf(port "NON_STANDARD           YES\n")
		fprintf(port "TOTAL_DRILL            YES\n")
		fprintf(port "SEPARATE_SLOT          NO\n")
		fprintf(port "SUPPRESS_TOLERANCE     YES\n")
		fprintf(port "SUPPRESS_TOOLSIZE      YES\n")
		fprintf(port "SUPPRESS_ROTATION      YES\n")
		close(port)
	)
	path
)
)

/* Enumerate all existing CLASS/SUBCLASS names in the active board for custom layer pickers. */
procedure( boomflow_QTE_ListAvailableLayers()
let((classes seen out subs full)
	classes = '(
		"BOARD GEOMETRY"
		"PACKAGE GEOMETRY"
		"ETCH"
		"PIN"
		"VIA CLASS"
		"REF DES"
		"COMPONENT VALUE"
		"DEVICE TYPE"
		"MANUFACTURING"
		"DRAWING FORMAT"
		"ROUTE KEEPIN"
		"ROUTE KEEPOUT"
		"PACKAGE KEEPIN"
		"PACKAGE KEEPOUT"
		"VIA KEEPOUT"
		"ANTI ETCH"
		"BOUNDARY"
		"RIGID FLEX"
	)
	seen = makeTable("qteAvailLyr" nil)
	out = '()
	foreach(cls classes
		subs = car(errset(axlSubclasses(cls) nil))
		foreach(sub or(subs nil)
			when(stringp(sub) && sub != ""
				full = strcat(cls "/" sub)
				unless(seen[upperCase(full)]
					seen[upperCase(full)] = t
					out = append1(out full)
				)
			)
		)
	)
	out
)
)

/* Read optional tab-delimited film layer override spec: FILM_NAME\tLAYER1|LAYER2|... */
procedure( boomflow_QTE_ReadFilmOverrides(specPath)
let((tbl port raw line parts fname layersStr layers)
	tbl = makeTable("qteFilmOvr" nil)
	when(stringp(specPath) && specPath != "" && isFile(axlOSSlash(specPath))
		port = car(errset(infile(axlOSSlash(specPath)) nil))
		when(port
			while(gets(raw port)
				line = boomflow_QTE_StripCrLf(raw)
				when(line != ""
					parts = boomflow_QTE_SplitChar(line "\t")
					when(length(parts) >= 2
						fname = upperCase(car(parts))
						layersStr = cadr(parts)
						when(fname != "" && layersStr != ""
							layers = parseString(layersStr "|")
							when(length(layers) > 0
								tbl[fname] = layers
							)
						)
					)
				)
			)
			close(port)
		)
	)
	tbl
)
)

unless(boundp('boomflow_QTE_CloakState)
	defvar(boomflow_QTE_CloakState nil)
)

procedure( boomflow_QTE_ResolveFilmLayers(overrideTbl filmName defaultLayers @optional (layerMap nil))
let((ovr)
	ovr = when(overrideTbl overrideTbl[upperCase(filmName)])
	if(ovr && length(ovr) > 0 then
		boomflow_QTE_FilterExistingLayers(boomflow_QTE_AttachFilmExtras(ovr filmName layerMap))
	else
		boomflow_QTE_FilterExistingLayers(boomflow_QTE_AttachFilmExtras(defaultLayers filmName layerMap))
	)
)
)

procedure( boomflow_QTE_ReadArtParamInfo(workDir)
let((path port line devType fmt tokens)
	devType = "UNKNOWN"
	fmt = ""
	path = strcat(boomflow_QTE_StripTrailingSlash(workDir) "/art_param.txt")
	when(isFile(path)
		port = car(errset(infile(path) nil))
		when(port
			while(gets(line port)
				tokens = parseString(line " \t\r\n")
				when(length(tokens) >= 2
					when(upperCase(car(tokens)) == "DEVICE-TYPE"
						devType = cadr(tokens)
					)
					when(upperCase(car(tokens)) == "FORMAT"
						fmt = cadr(tokens)
					)
				)
			)
			close(port)
		)
	)
	list(devType fmt)
)
)

; =============================================================================
; Batched Layer Selection & Non-Destructive Context Inspection
; =============================================================================

procedure( boomflow_QTE_FilterNonSymObjs(objs)
let((filtered)
	filtered = '()
	foreach(o or(objs nil)
		when(o && car(errset(o->objType nil)) != "symbol" && !car(errset(o->parent nil))
			filtered = cons(o filtered)
		)
	)
	filtered
)
)

/* Batch-select objects across multiple existing layers in a SINGLE visibility switch +
   axlAddSelectAll() pass without triggering axlVisibleUpdate canvas redraws (critical for
   SPB 16.6 performance where each axlVisibleUpdate(nil) causes a full-board redraw).
   Returns a hash table mapping upperCase("CLASS/SUBCLASS") -> list of dbids. */
procedure( boomflow_QTE_SelectLayersMap(layerList)
let((tbl existing vis savedEn savedOn objs ly uly)
	tbl = makeTable("qteLayerObjMap" nil)
	existing = boomflow_QTE_FilterExistingLayers(layerList)
	when(existing
		vis = car(errset(axlVisibleGet() nil))
		savedEn = car(errset(axlGetFindFilter(nil) nil))
		savedOn = car(errset(axlGetFindFilter(t) nil))
		errset(progn(
			axlClearSelSet()
			axlVisibleDesign(nil)
			foreach(ly existing
				axlVisibleLayer(ly t)
			)
			axlSetFindFilter(?enabled '("NOALL" "SHAPES" "LINES" "TEXT" "FIGURES") ?onButtons '("ALLTYPES"))
			objs = axlGetSelSet(axlAddSelectAll())
			axlClearSelSet()
			foreach(o or(objs nil)
				when(o
					ly = car(errset(o->layer nil))
					when(stringp(ly) && ly != ""
						uly = upperCase(ly)
						tbl[uly] = cons(o tbl[uly])
					)
				)
			)
		) nil)
		when(vis
			errset(axlVisibleSet(vis) nil)
		)
		when(listp(savedEn)
			errset(
				axlSetFindFilter(
					?enabled cons("NOALL" savedEn)
					?onButtons cons("NOALL" if(listp(savedOn) then savedOn else nil))
				)
				nil
			)
		)
	)
	tbl
)
)

procedure( boomflow_QTE_MapHasAny(layerMap layerStr)
	and(layerMap stringp(layerStr) layerStr != "" layerMap[upperCase(layerStr)] != nil)
)

procedure( boomflow_QTE_MapNonSymObjs(layerMap layerStr)
	if(layerMap && stringp(layerStr) && layerStr != "" then
		boomflow_QTE_FilterNonSymObjs(layerMap[upperCase(layerStr)])
	else
		'()
	)
)

procedure( boomflow_QTE_MapHasNonSym(layerMap layerStr)
prog((objs o)
	unless(layerMap && stringp(layerStr) && layerStr != ""
		return(nil)
	)
	objs = layerMap[upperCase(layerStr)]
	foreach(o or(objs nil)
		when(o && car(errset(o->objType nil)) != "symbol" && !car(errset(o->parent nil))
			return(t)
		)
	)
	return(nil)
)
)

procedure( boomflow_QTE_CloakDeleteRunner()
let((cnt o)
	cnt = 0
	when(boomflow_QTE_CloakState
		foreach(o or(boomflow_QTE_CloakState->objs nil)
			when(o && errset(axlDeleteObject(o 'ripup) nil)
				cnt++
			)
		)
		boomflow_QTE_CloakState->deletedCnt = cnt
	)
	cnt
)
)

procedure( boomflow_QTE_DeleteObjsBatched(objs)
let((cnt)
	cnt = 0
	when(objs
		if(getd('axlDBCloak) then
			boomflow_QTE_CloakState = ncons(nil)
			boomflow_QTE_CloakState->objs = objs
			boomflow_QTE_CloakState->deletedCnt = 0
			errset(axlDBCloak('boomflow_QTE_CloakDeleteRunner() '(shape)) nil)
			cnt = or(boomflow_QTE_CloakState->deletedCnt 0)
			boomflow_QTE_CloakState = nil
		else
			foreach(o objs
				when(o && errset(axlDeleteObject(o 'ripup) nil)
					cnt++
				)
			)
		)
	)
	cnt
)
)

/* Pure-DB check for whether PACKAGE GEOMETRY/ASSEMBLY_* and REF DES/ASSEMBLY_* contain
   any objects on the board, scanning dsn->symbols (sym->children) + dsn->text directly in RAM
   with immediate early-exit (0 visibility toggles, 0 axlAddSelectAll calls).
   Returns list(hasAsmTop hasRefAsmTop hasAsmBot hasRefAsmBot). */
procedure( boomflow_QTE_DetectAssemblyPresence(dsn)
let((hasAsmTop hasRefAsmTop hasAsmBot hasRefAsmBot syms sym ch ly)
	hasAsmTop = nil
	hasRefAsmTop = nil
	hasAsmBot = nil
	hasRefAsmBot = nil
	when(dsn
		syms = or(car(errset(dsn->symbols nil)) nil)
		while(syms && !(hasAsmTop && hasRefAsmTop && hasAsmBot && hasRefAsmBot)
			sym = car(syms)
			syms = cdr(syms)
			foreach(ch or(car(errset(sym->children nil)) nil)
				when(ch
					ly = car(errset(ch->layer nil))
					when(stringp(ly)
						ly = upperCase(ly)
						cond(
							(ly == "PACKAGE GEOMETRY/ASSEMBLY_TOP" hasAsmTop = t)
							(ly == "REF DES/ASSEMBLY_TOP" hasRefAsmTop = t)
							(ly == "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" hasAsmBot = t)
							(ly == "REF DES/ASSEMBLY_BOTTOM" hasRefAsmBot = t)
						)
					)
				)
			)
		)
		; Fallback for any unattached top-level REF DES/ASSEMBLY_* text
		unless(hasRefAsmTop && hasRefAsmBot
			foreach(ch or(car(errset(dsn->text nil)) nil)
				when(ch
					ly = car(errset(ch->layer nil))
					when(stringp(ly)
						ly = upperCase(ly)
						cond(
							(ly == "REF DES/ASSEMBLY_TOP" hasRefAsmTop = t)
							(ly == "REF DES/ASSEMBLY_BOTTOM" hasRefAsmBot = t)
						)
					)
				)
			)
		)
		; Fallback for board-level shapes on PACKAGE GEOMETRY/ASSEMBLY_*
		unless(hasAsmTop
			when(boomflow_QTE_GetShapesSafe("PACKAGE GEOMETRY/ASSEMBLY_TOP")
				hasAsmTop = t
			)
		)
		unless(hasAsmBot
			when(boomflow_QTE_GetShapesSafe("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM")
				hasAsmBot = t
			)
		)
	)
	list(hasAsmTop hasRefAsmTop hasAsmBot hasRefAsmBot)
)
)

procedure( boomflow_QTE_CountSubclassObjs(layerStr)
let((shapes cnt lmap)
	cnt = 0
	when(boomflow_QTE_LayerExists(layerStr)
		shapes = boomflow_QTE_GetShapesSafe(layerStr)
		cnt = length(or(shapes nil))
		when(cnt == 0
			lmap = boomflow_QTE_SelectLayersMap(list(layerStr))
			cnt = length(or(lmap[upperCase(layerStr)] nil))
		)
	)
	cnt
)
)

/* Compute extents of shapes OR line/arc segments on a subclass safely (supports 16.6 line-based outlines). */
procedure( boomflow_QTE_GetLayerExtents(layerStr)
let((shapes ext lmap objs)
	ext = nil
	when(boomflow_QTE_LayerExists(layerStr)
		shapes = boomflow_QTE_GetShapesSafe(layerStr)
		when(shapes
			ext = car(errset(axlDBGetExtents(shapes nil) nil))
		)
		unless(ext
			lmap = boomflow_QTE_SelectLayersMap(list(layerStr))
			objs = lmap[upperCase(layerStr)]
			when(objs
				ext = car(errset(axlDBGetExtents(objs nil) nil))
			)
		)
	)
	ext
)
)

procedure( boomflow_QTE_GetBoardExtents(dsn outlineClass @optional (preLayerMap nil))
let((dOut ext oClass primary secondary preObjs)
	ext = nil
	oClass = boomflow_QTE_ResolveOutlineClass(outlineClass)
	primary = strcat("BOARD GEOMETRY/" oClass)
	secondary = if(oClass == "DESIGN_OUTLINE" then "BOARD GEOMETRY/OUTLINE" else "BOARD GEOMETRY/DESIGN_OUTLINE")
	when(oClass == "DESIGN_OUTLINE"
		dOut = car(errset(dsn->designOutline nil))
		when(dOut
			ext = car(errset(dOut->bBox nil))
		)
	)
	unless(ext
		if(preLayerMap then
			preObjs = preLayerMap[upperCase(primary)]
			when(preObjs
				ext = car(errset(axlDBGetExtents(preObjs nil) nil))
			)
			unless(ext
				preObjs = preLayerMap[upperCase(secondary)]
				when(preObjs
					ext = car(errset(axlDBGetExtents(preObjs nil) nil))
				)
			)
		)
	)
	unless(ext
		ext = boomflow_QTE_GetLayerExtents(primary)
	)
	unless(ext
		ext = boomflow_QTE_GetLayerExtents(secondary)
	)
	unless(ext
		ext = car(errset(axlExtentDB() nil))
	)
	unless(ext
		ext = car(errset(dsn->bBox nil))
	)
	ext
)
)

procedure( boomflow_QTE_SelectAllVias()
let((savedVis savedEn savedOn viaSubs vias)
	vias = nil
	savedVis = car(errset(axlVisibleGet() nil))
	savedEn = car(errset(axlGetFindFilter(nil) nil))
	savedOn = car(errset(axlGetFindFilter(t) nil))
	errset(
		progn(
			axlClearSelSet()
			viaSubs = car(errset(axlSubclasses("VIA CLASS") nil))
			if(viaSubs then
				axlVisibleDesign(nil)
				foreach(vs viaSubs
					axlVisibleLayer(strcat("VIA CLASS/" vs) t)
				)
			else
				axlVisibleDesign(t)
			)
			axlSetFindFilter(?enabled '("NOALL" "VIAS") ?onButtons '("NOALL" "VIAS"))
			axlAddSelectAll()
			vias = axlGetSelSet()
		)
		nil
	)
	errset(axlClearSelSet() nil)
	when(savedVis
		errset(axlVisibleSet(savedVis) nil)
	)
	when(listp(savedEn)
		errset(
			axlSetFindFilter(
				?enabled cons("NOALL" savedEn)
				?onButtons cons("NOALL" if(listp(savedOn) then savedOn else nil))
			)
			nil
		)
	)
	vias
)
)

procedure( boomflow_QTE_NormalizeEtchName(raw)
let((s parts)
	s = boomflow_QTE_SafeUpperStr(raw)
	when(s != ""
		s = axlOSSlash(s)
	)
	parts = parseString(s "/")
	if(parts then car(last(parts)) else s)
)
)

procedure( boomflow_QTE_IsLaserPadName(padName)
let((up)
	up = boomflow_QTE_SafeUpperStr(padName)
	or(
		rexMatchp("VML" up)
		rexMatchp("LASER" up)
		rexMatchp("MICRO" up)
		rexMatchp("UV_" up)
		rexMatchp("_UV" up)
	)
)
)

/* Shared non-destructive drill & HDI via span analyzer (pins + all vias incl. unassigned).
   Returns: list(platedCnt nonPlatedCnt slotCnt bbViaCnt holeTbl sortedSpans stackedCombos totalHoles)
   where:
     sortedSpans   = list of list(sIdx eIdx sName eName count isThrough isLaser minDiaMm maxDiaMm)
     stackedCombos = list of unique sorted stack signatures (each a list of list(sIdx eIdx isLaser)) */
procedure( boomflow_QTE_AnalyzeDrills(dsn etchSubs scale)
let((numCu etchIdxTbl etchNameArr idx firstEtch lastEtch
     seenObjs holeTbl spanTbl posTbl psCache
     platedCnt nonPlatedCnt slotCnt bbViaCnt
     allSyms allNets allVias
     holeInfo hDia hPlated hType hKey curEntry
     se sName eName sIdx eIdx tmpIdx spKey spRec padName isLaserVia
     xy posKey existingPairs foundPair
     spanList sortedSpans comboTbl stackedCombos halfCu)
	numCu = length(or(etchSubs nil))
	when(numCu < 2 numCu = 2)
	etchIdxTbl = makeTable("qteEtchIdx" nil)
	etchNameArr = makeTable("qteEtchName" nil)
	idx = 1
	firstEtch = nil
	lastEtch = nil
	foreach(sub or(etchSubs nil)
		unless(firstEtch firstEtch = upperCase(sub))
		lastEtch = upperCase(sub)
		etchIdxTbl[upperCase(sub)] = idx
		etchNameArr[idx] = sub
		idx++
	)
	halfCu = float(numCu) / 2.0

	seenObjs = makeTable("qteDrillSeen" nil)
	holeTbl = makeTable("qteHoleGrp" nil)
	spanTbl = makeTable("qteDrillSpans" nil)
	posTbl = makeTable("qteViaStacks" nil)
	psCache = makeTable("qtePsHoleCache" nil)
	platedCnt = 0
	nonPlatedCnt = 0
	slotCnt = 0
	bbViaCnt = 0

	; 1. Through-hole pins on placed symbols
	allSyms = or(car(errset(dsn->symbols nil)) nil)
	foreach(sym allSyms
		foreach(pin or(car(errset(sym->pins nil)) nil)
			when(pin && !seenObjs[pin] && car(errset(pin->isThrough nil))
				seenObjs[pin] = t
				holeInfo = boomflow_QTE_InspectHoleObj(pin nil firstEtch lastEtch scale psCache)
				when(holeInfo
					hDia = car(holeInfo)
					hPlated = cadr(holeInfo)
					hType = caddr(holeInfo)
					if(hPlated then platedCnt++ else nonPlatedCnt++)
					when(hType != "CIRCLE" slotCnt++)
					hKey = sprintf(nil "%.2f|%s|%s" hDia if(hPlated "P" "N") hType)
					curEntry = holeTbl[hKey]
					if(curEntry then
						holeTbl[hKey] = list(hDia hPlated hType (cadddr(curEntry) + 1))
					else
						holeTbl[hKey] = list(hDia hPlated hType 1)
					)
					; Record through-hole pin span (1..numCu)
					sIdx = 1
					eIdx = numCu
					spKey = sprintf(nil "%d-%d" sIdx eIdx)
					spRec = spanTbl[spKey]
					if(spRec then
						spanTbl[spKey] = list(sIdx eIdx or(etchNameArr[sIdx] "TOP") or(etchNameArr[eIdx] "BOTTOM")
							(nth(4 spRec) + 1) t nil min(nth(7 spRec) hDia) max(nth(8 spRec) hDia))
					else
						spanTbl[spKey] = list(sIdx eIdx or(etchNameArr[sIdx] "TOP") or(etchNameArr[eIdx] "BOTTOM")
							1 t nil hDia hDia)
					)
				)
			)
		)
	)

	; 2. Collect all vias (net branches + unassigned/orphan vias via visibility-saved selection)
	allVias = '()
	allNets = or(car(errset(dsn->nets nil)) nil)
	foreach(net allNets
		foreach(br or(car(errset(net->branches nil)) nil)
			foreach(ch or(car(errset(br->children nil)) nil)
				when(ch && !seenObjs[ch] && car(errset(ch->objType nil)) == "via"
					seenObjs[ch] = t
					allVias = cons(ch allVias)
				)
			)
		)
	)
	foreach(ch or(boomflow_QTE_SelectAllVias() nil)
		when(ch && !seenObjs[ch] && car(errset(ch->objType nil)) == "via"
			seenObjs[ch] = t
			allVias = cons(ch allVias)
		)
	)

	foreach(ch allVias
		holeInfo = boomflow_QTE_InspectHoleObj(ch t firstEtch lastEtch scale psCache)
		when(holeInfo
			hDia = car(holeInfo)
			hPlated = cadr(holeInfo)
			hType = caddr(holeInfo)
			if(hPlated then platedCnt++ else nonPlatedCnt++)
			when(hType != "CIRCLE" slotCnt++)
			when(nth(3 holeInfo) bbViaCnt++)
			hKey = sprintf(nil "%.2f|%s|%s" hDia if(hPlated "P" "N") hType)
			curEntry = holeTbl[hKey]
			if(curEntry then
				holeTbl[hKey] = list(hDia hPlated hType (cadddr(curEntry) + 1))
			else
				holeTbl[hKey] = list(hDia hPlated hType 1)
			)

			; Resolve via drill span (startIdx..endIdx)
			se = car(errset(ch->startEnd nil))
			sIdx = 1
			eIdx = numCu
			when(listp(se) && length(se) >= 2
				sName = boomflow_QTE_NormalizeEtchName(car(se))
				eName = boomflow_QTE_NormalizeEtchName(cadr(se))
				when(etchIdxTbl[sName] sIdx = etchIdxTbl[sName])
				when(etchIdxTbl[eName] eIdx = etchIdxTbl[eName])
				when(sIdx > eIdx
					tmpIdx = sIdx
					sIdx = eIdx
					eIdx = tmpIdx
				)
			)
			when(sIdx < eIdx
				padName = or(car(errset(ch->name nil)) "")
				isLaserVia = ((eIdx - sIdx) == 1) && (hDia <= 0.18 || boomflow_QTE_IsLaserPadName(padName))
				spKey = sprintf(nil "%d-%d" sIdx eIdx)
				spRec = spanTbl[spKey]
				if(spRec then
					spanTbl[spKey] = list(
						sIdx eIdx
						or(etchNameArr[sIdx] sprintf(nil "L%d" sIdx))
						or(etchNameArr[eIdx] sprintf(nil "L%d" eIdx))
						(nth(4 spRec) + 1)
						(sIdx == 1 && eIdx == numCu)
						(nth(6 spRec) || isLaserVia)
						min(nth(7 spRec) hDia)
						max(nth(8 spRec) hDia)
					)
				else
					spanTbl[spKey] = list(
						sIdx eIdx
						or(etchNameArr[sIdx] sprintf(nil "L%d" sIdx))
						or(etchNameArr[eIdx] sprintf(nil "L%d" eIdx))
						1
						(sIdx == 1 && eIdx == numCu)
						isLaserVia
						hDia hDia
					)
				)
				; Track stacked blind/buried microvia coordinates (0.02mm quantization bin)
				when(!(sIdx == 1 && eIdx == numCu)
					xy = car(errset(ch->xy nil))
					when(listp(xy) && length(xy) >= 2 && numberp(car(xy)) && numberp(cadr(xy))
						posKey = sprintf(nil "%d,%d" round(float(car(xy)) * scale * 50.0) round(float(cadr(xy)) * scale * 50.0))
						existingPairs = posTbl[posKey]
						foundPair = nil
						foreach(ep existingPairs
							when(car(ep) == sIdx && cadr(ep) == eIdx
								foundPair = t
							)
						)
						unless(foundPair
							posTbl[posKey] = cons(list(sIdx eIdx isLaserVia) existingPairs)
						)
					)
				)
			)
		)
	)

	; Sort drill spans: full through-hole first, then ascending (startIdx, endIdx)
	spanList = '()
	foreach(k spanTbl
		spanList = cons(spanTbl[k] spanList)
	)
	sortedSpans = sort(spanList lambda((a b)
		cond(
			((nth(5 a) && !nth(5 b)) t)
			((!nth(5 a) && nth(5 b)) nil)
			((car(a) != car(b)) (car(a) < car(b)))
			(t (cadr(a) < cadr(b)))
		)
	))

	; Deduplicate & sort real stacked microvia combinations (length >= 2 at same XY)
	comboTbl = makeTable("qteStackCombos" nil)
	foreach(pk posTbl
		let((pairs sortedP sigParts sigKey)
			pairs = posTbl[pk]
			when(length(pairs) >= 2
				sortedP = sort(pairs lambda((a b)
					if(car(a) != car(b) then (car(a) < car(b)) else (cadr(a) < cadr(b)))
				))
				sigParts = '()
				foreach(p sortedP
					sigParts = append1(sigParts sprintf(nil "%d-%d" car(p) cadr(p)))
				)
				sigKey = buildString(sigParts "+")
				unless(comboTbl[sigKey]
					comboTbl[sigKey] = sortedP
				)
			)
		)
	)
	stackedCombos = '()
	foreach(ck comboTbl
		stackedCombos = cons(comboTbl[ck] stackedCombos)
	)
	stackedCombos = sort(stackedCombos lambda((a b)
		let((sa sb la lb topA topB)
			sa = car(car(a))
			sb = car(car(b))
			la = length(a)
			lb = length(b)
			topA = (float(sa) <= halfCu)
			topB = (float(sb) <= halfCu)
			cond(
				((topA && !topB) t)
				((!topA && topB) nil)
				((sa != sb) (sa < sb))
				((la != lb) if(topA then (la < lb) else (la > lb)))
				(t (cadr(car(a)) < cadr(car(b))))
			)
		)
	))

	list(platedCnt nonPlatedCnt slotCnt bbViaCnt holeTbl sortedSpans stackedCombos (platedCnt + nonPlatedCnt))
)
)

procedure( boomflow_QTE_WriteContextToPort(port)
prog((dsn verStr designPath designDir designName workDir unitsPair designUnits accuracy scale
      outlineShapes designOutlineShapes cutoutShapes outlineCnt designOutlineCnt cutoutCnt recommended
      ctxQueryLayers ctxLayerMap
      extents boardW boardH isDirty dirtyRes
      etchSubs xs stackupParts copperParts idx copperTypeMap totalThickMm
      row rName rKind rMat rThickMm rNeg rDk rDf
      artParam filmNames filmParts fParam fNeg fLayers
      hasAsmTop hasAsmBot hasRefAsmTop hasRefAsmBot hasRefSilkTop hasRefSilkBot
      hasViaSmTop hasViaSmBot hasBoardPasteTop hasBoardPasteBot hasPlaceTop hasPlaceBot hasNcRoute hasDrillLeg hasFabDraw
      firstEtch lastEtch drillAnalysis platedCnt nonPlatedCnt slotCnt bbViaCnt holeTbl sortedSpans stackedCombos holeParts spanParts
      drcCnt outOfDateCnt unroutedCnt unplacedCnt compCnt smdCnt thCnt
      seenDynShapes bndShapes etchShapes rCountRes
      artInfo artDevType artFmt)

	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		fprintf(port "%s" boomflow_QTE_JsonErr("No design is open."))
		return(nil)
	)

	verStr = sprintf(nil "%.1f" boomflow_QTE_ToFloat(car(errset(axlVersion('version) nil)) 17.4))
	designPath = boomflow_QTE_DesignPath()
	unless(designPath
		fprintf(port "%s" boomflow_QTE_JsonErr("Unable to resolve current design path."))
		return(nil)
	)
	designDir = boomflow_QTE_DirOf(designPath)
	designName = boomflow_QTE_BaseName(designPath)
	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())

	unitsPair = car(errset(axlDBGetDesignUnits() nil))
	designUnits = if(listp(unitsPair) && stringp(car(unitsPair)) then car(unitsPair) else "mils")
	accuracy = boomflow_QTE_ToInt(car(errset(axlGetParam("paramDesign")->accuracy nil)) 2)
	scale = boomflow_QTE_ToMmScale()

	; Dirty flag
	isDirty = nil
	dirtyRes = errset(axlDBIsDesignModified() nil)
	if(dirtyRes then
		isDirty = if(car(dirtyRes) then t else nil)
	else
		isDirty = if(car(errset(dsn->modified nil)) then t else nil)
	)

	; Outline detection (SPB 16.6 lacks DESIGN_OUTLINE and CUTOUT subclasses)
	outlineShapes = boomflow_QTE_GetShapesSafe("BOARD GEOMETRY/OUTLINE")
	designOutlineShapes = boomflow_QTE_GetShapesSafe("BOARD GEOMETRY/DESIGN_OUTLINE")
	cutoutShapes = boomflow_QTE_GetShapesSafe("BOARD GEOMETRY/CUTOUT")
	outlineCnt = length(or(outlineShapes nil))
	designOutlineCnt = length(or(designOutlineShapes nil))
	when(designOutlineCnt == 0 && car(errset(dsn->designOutline nil))
		designOutlineCnt = 1
	)
	cutoutCnt = length(or(cutoutShapes nil))

	; Batch ALL non-shape subclass presence checks (16.6 line outline + NCROUTE + BoomFlow Fab layers)
	; into a SINGLE visibility switch + axlAddSelectAll() pass (zero canvas redraws!).
	ctxQueryLayers = list(
		"BOARD GEOMETRY/NCROUTE_PATH"
		"BOARD GEOMETRY/NCROUTE_PLATED"
		"MANUFACTURING/BF_STACKUP_TABLE"
		"MANUFACTURING/BF_FAB_NOTES"
		"MANUFACTURING/BF_FAB_DIMS"
		"MANUFACTURING/BF_TITLE_BLOCK"
		"MANUFACTURING/BF_XSEC_VIAS"
		"MANUFACTURING/BF_XSEC_TEXT"
		"MANUFACTURING/BF_DRILL_SUMMARY"
		"DRAWING FORMAT/BF_SHEET_FRAME"
	)
	when(outlineCnt == 0 && designOutlineCnt == 0
		ctxQueryLayers = cons("BOARD GEOMETRY/OUTLINE" cons("BOARD GEOMETRY/DESIGN_OUTLINE" ctxQueryLayers))
	)
	ctxLayerMap = boomflow_QTE_SelectLayersMap(ctxQueryLayers)

	; Line-based outline fallback (common in Allegro 16.6)
	when(outlineCnt == 0 && designOutlineCnt == 0
		designOutlineCnt = length(or(ctxLayerMap["BOARD GEOMETRY/DESIGN_OUTLINE"] nil))
		outlineCnt = length(or(ctxLayerMap["BOARD GEOMETRY/OUTLINE"] nil))
	)
	recommended = if(designOutlineCnt > 0 && boomflow_QTE_LayerExists("BOARD GEOMETRY/DESIGN_OUTLINE") then "DESIGN_OUTLINE" else "OUTLINE")

	; Board extents in mm (reuses pre-selected 16.6 outline lines when available!)
	extents = boomflow_QTE_GetBoardExtents(dsn recommended ctxLayerMap)
	if(extents && listp(car(extents)) && listp(cadr(extents))
		&& numberp(caar(extents)) && numberp(cadar(extents))
		&& numberp(caadr(extents)) && numberp(cadadr(extents)) then
		boardW = abs(float(caadr(extents)) - float(caar(extents))) * scale
		boardH = abs(float(cadadr(extents)) - float(cadar(extents))) * scale
	else
		boardW = 0.0
		boardH = 0.0
	)

	; Stackup & Copper Layers
	xs = car(errset(axlGetXSection() nil))
	copperTypeMap = makeTable("qteCopperType" nil)
	stackupParts = '()
	totalThickMm = 0.0
	foreach(row or(xs nil)
		when(listp(row)
			rName = boomflow_QTE_SafeStr(car(row))
			rKind = boomflow_QTE_SafeUpperStr(cadr(row))
			rMat = boomflow_QTE_SafeStr(caddr(row))
			rThickMm = boomflow_QTE_ParseThicknessMm(cadddr(row))
			rDk = boomflow_QTE_ToFloat(nth(6 row) 0.0)
			rDf = boomflow_QTE_ToFloat(nth(9 row) 0.0)
			when(rThickMm > 0.0 && rKind != "SURFACE"
				totalThickMm = totalThickMm + rThickMm
			)
			rNeg = nil
			when(rKind == "CONDUCTOR" || rKind == "PLANE"
				when(rName != ""
					copperTypeMap[upperCase(rName)] = rKind
					rNeg = boomflow_QTE_IsEtchNegative(rName)
				)
			)
			stackupParts = append1(stackupParts
				strcat("{"
					"\"name\":" boomflow_QTE_JsonStr(rName) ","
					"\"layerType\":" boomflow_QTE_JsonStr(rKind) ","
					"\"material\":" boomflow_QTE_JsonStr(rMat) ","
					"\"thicknessMm\":" boomflow_QTE_JsonNum(rThickMm) ","
					"\"dk\":" boomflow_QTE_JsonNum(rDk) ","
					"\"df\":" boomflow_QTE_JsonNum(rDf) ","
					"\"isNegative\":" boomflow_QTE_JsonBool(rNeg)
				"}")
			)
		)
	)

	etchSubs = car(errset(axlSubclasses("ETCH") nil))
	copperParts = '()
	idx = 1
	firstEtch = nil
	lastEtch = nil
	foreach(sub or(etchSubs nil)
		unless(firstEtch firstEtch = upperCase(sub))
		lastEtch = upperCase(sub)
		rNeg = boomflow_QTE_IsEtchNegative(sub)
		rKind = or(copperTypeMap[upperCase(sub)] if(rNeg then "PLANE" else "CONDUCTOR"))
		copperParts = append1(copperParts
			strcat("{"
				"\"index\":" boomflow_QTE_JsonInt(idx) ","
				"\"name\":" boomflow_QTE_JsonStr(sub) ","
				"\"isNegative\":" boomflow_QTE_JsonBool(rNeg) ","
				"\"subclassType\":" boomflow_QTE_JsonStr(rKind)
			"}")
		)
		idx++
	)

	; Existing artwork films
	artParam = car(errset(axlGetParam("artwork") nil))
	filmNames = or(when(artParam car(errset(artParam->groupMembers nil))) nil)
	filmParts = '()
	foreach(fname filmNames
		when(stringp(fname) && fname != ""
			fParam = car(errset(axlGetParam(strcat("artwork:" fname)) nil))
			fLayers = or(when(fParam car(errset(fParam->groupMembers nil))) nil)
			fNeg = nil
			when(fParam
				when(car(errset(fParam->negative nil)) == t
					|| boomflow_QTE_SafeUpperStr(car(errset(fParam->filmType nil))) == "NEGATIVE"
					|| car(errset(fParam->plotMode nil)) == 0
					fNeg = t
				)
			)
			filmParts = append1(filmParts
				strcat("{"
					"\"name\":" boomflow_QTE_JsonStr(fname) ","
					"\"isNegative\":" boomflow_QTE_JsonBool(fNeg) ","
					"\"layerCount\":" boomflow_QTE_JsonInt(length(fLayers)) ","
					"\"layers\":" boomflow_QTE_JsonStrList(fLayers)
				"}")
			)
		)
	)

	; Auxiliary subclasses presence
	hasAsmTop = boomflow_QTE_LayerExists("PACKAGE GEOMETRY/ASSEMBLY_TOP")
	hasAsmBot = boomflow_QTE_LayerExists("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM")
	hasRefAsmTop = boomflow_QTE_LayerExists("REF DES/ASSEMBLY_TOP")
	hasRefAsmBot = boomflow_QTE_LayerExists("REF DES/ASSEMBLY_BOTTOM")
	hasRefSilkTop = boomflow_QTE_LayerExists("REF DES/SILKSCREEN_TOP")
	hasRefSilkBot = boomflow_QTE_LayerExists("REF DES/SILKSCREEN_BOTTOM")
	hasViaSmTop = boomflow_QTE_LayerExists("VIA CLASS/SOLDERMASK_TOP")
	hasViaSmBot = boomflow_QTE_LayerExists("VIA CLASS/SOLDERMASK_BOTTOM")
	hasBoardPasteTop = boomflow_QTE_LayerExists("BOARD GEOMETRY/PASTEMASK_TOP")
	hasBoardPasteBot = boomflow_QTE_LayerExists("BOARD GEOMETRY/PASTEMASK_BOTTOM")
	hasPlaceTop = boomflow_QTE_LayerExists("PACKAGE GEOMETRY/PLACE_BOUND_TOP")
	hasPlaceBot = boomflow_QTE_LayerExists("PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM")
	hasNcRoute = or(
		boomflow_QTE_MapHasAny(ctxLayerMap "BOARD GEOMETRY/NCROUTE_PATH")
		boomflow_QTE_MapHasAny(ctxLayerMap "BOARD GEOMETRY/NCROUTE_PLATED")
	)
	hasDrillLeg = nil
	foreach(msc or(car(errset(axlSubclasses("MANUFACTURING") nil)) nil)
		when(!hasDrillLeg && rexMatchp("^NCLEGEND" msc)
			when(car(errset(axlDBGetShapes(strcat("MANUFACTURING/" msc)) nil))
				hasDrillLeg = t
			)
		)
	)
	; Strictly check BoomFlow-owned Fab Drawing subclasses with actual objects
	; (NEVER built-in MANUFACTURING/XSECTION_CHART, which exists by default on all .brd files!).
	hasFabDraw = or(
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_STACKUP_TABLE")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_FAB_NOTES")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_FAB_DIMS")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_TITLE_BLOCK")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_XSEC_VIAS")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_XSEC_TEXT")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "MANUFACTURING/BF_DRILL_SUMMARY")
		boomflow_QTE_MapHasNonSym(ctxLayerMap "DRAWING FORMAT/BF_SHEET_FRAME")
	)

	; Drill & HDI span statistics (non-destructive unified scan)
	drillAnalysis = boomflow_QTE_AnalyzeDrills(dsn etchSubs scale)
	platedCnt = nth(0 drillAnalysis)
	nonPlatedCnt = nth(1 drillAnalysis)
	slotCnt = nth(2 drillAnalysis)
	bbViaCnt = nth(3 drillAnalysis)
	holeTbl = nth(4 drillAnalysis)
	sortedSpans = nth(5 drillAnalysis)
	stackedCombos = nth(6 drillAnalysis)

	; Format HDI drill spans JSON
	spanParts = '()
	foreach(sp sortedSpans
		spanParts = append1(spanParts
			strcat("{"
				"\"startLayer\":" boomflow_QTE_JsonStr(nth(2 sp)) ","
				"\"endLayer\":" boomflow_QTE_JsonStr(nth(3 sp)) ","
				"\"startIndex\":" boomflow_QTE_JsonInt(nth(0 sp)) ","
				"\"endIndex\":" boomflow_QTE_JsonInt(nth(1 sp)) ","
				"\"count\":" boomflow_QTE_JsonInt(nth(4 sp)) ","
				"\"isThrough\":" boomflow_QTE_JsonBool(nth(5 sp)) ","
				"\"isLaser\":" boomflow_QTE_JsonBool(nth(6 sp))
			"}")
		)
	)

	; Sort hole groups by diameter ascending, cap at 50
	let((entries sortedEntries lim cntItem)
		entries = '()
		foreach(k holeTbl
			entries = append1(entries holeTbl[k])
		)
		sortedEntries = sort(entries lambda((a b) car(a) < car(b)))
		holeParts = '()
		lim = 0
		foreach(e sortedEntries
			when(lim < 50
				lim++
				holeParts = append1(holeParts
					strcat("{"
						"\"diameterMm\":" boomflow_QTE_JsonNum(car(e)) ","
						"\"plated\":" boomflow_QTE_JsonBool(cadr(e)) ","
						"\"holeType\":" boomflow_QTE_JsonStr(caddr(e)) ","
						"\"count\":" boomflow_QTE_JsonInt(cadddr(e))
					"}")
				)
			)
		)
	)

	; Pre-flight DFM checks
	drcCnt = length(or(car(errset(dsn->drcs nil)) nil))

	outOfDateCnt = 0
	seenDynShapes = makeTable("qteDynShape" nil)
	foreach(sub or(etchSubs nil)
		bndShapes = or(boomflow_QTE_GetShapesSafe(strcat("BOUNDARY/" sub)) nil)
		foreach(sh bndShapes
			when(sh && !seenDynShapes[sh]
				seenDynShapes[sh] = t
				when(boomflow_QTE_IsShapeOutOfDate(sh)
					outOfDateCnt++
				)
			)
		)
		etchShapes = or(boomflow_QTE_GetShapesSafe(strcat("ETCH/" sub)) nil)
		foreach(sh etchShapes
			when(sh && !seenDynShapes[sh]
				seenDynShapes[sh] = t
				when(boomflow_QTE_IsShapeOutOfDate(sh)
					outOfDateCnt++
				)
			)
		)
	)

	unroutedCnt = 0
	rCountRes = errset(length(dsn->ratsnest) nil)
	if(rCountRes && numberp(car(rCountRes)) then
		unroutedCnt = fix(car(rCountRes))
	else
		foreach(net or(car(errset(dsn->nets nil)) nil)
			when(net
				rCountRes = errset(length(net->ratsnest) nil)
				when(rCountRes && numberp(car(rCountRes))
					unroutedCnt = unroutedCnt + fix(car(rCountRes))
				)
			)
		)
	)

	compCnt = 0
	unplacedCnt = 0
	smdCnt = 0
	thCnt = 0
	foreach(comp or(car(errset(dsn->components nil)) nil)
		when(comp
			if(car(errset(comp->symbol nil)) then
				compCnt++
				if(boomflow_QTE_CompHasThroughPin(comp) then
					thCnt++
				else
					smdCnt++
				)
			else
				unplacedCnt++
			)
		)
	)

	artInfo = boomflow_QTE_ReadArtParamInfo(workDir)
	artDevType = car(artInfo)
	artFmt = cadr(artInfo)

	fprintf(port "{\"ok\":true,")
	fprintf(port "\"allegroVersion\":%s," boomflow_QTE_JsonStr(verStr))
	fprintf(port "\"designName\":%s," boomflow_QTE_JsonStr(designName))
	fprintf(port "\"designPath\":%s," boomflow_QTE_JsonStr(designPath))
	fprintf(port "\"designDir\":%s," boomflow_QTE_JsonStr(designDir))
	fprintf(port "\"workDir\":%s," boomflow_QTE_JsonStr(workDir))
	fprintf(port "\"pcbEnvPath\":%s," boomflow_QTE_JsonStr(boomflow_QTE_UserEnvPath()))
	fprintf(port "\"defaultOutputDir\":%s," boomflow_QTE_JsonStr(strcat(boomflow_QTE_StripTrailingSlash(designDir) "/Output")))
	fprintf(port "\"designUnits\":%s," boomflow_QTE_JsonStr(designUnits))
	fprintf(port "\"accuracy\":%s," boomflow_QTE_JsonInt(accuracy))
	fprintf(port "\"boardWidthMm\":%s," boomflow_QTE_JsonNum(boardW))
	fprintf(port "\"boardHeightMm\":%s," boomflow_QTE_JsonNum(boardH))
	fprintf(port "\"boardThicknessMm\":%s," boomflow_QTE_JsonNum(totalThickMm))
	fprintf(port "\"isDirty\":%s," boomflow_QTE_JsonBool(isDirty))
	fprintf(port "\"outlineDetection\":{\"hasOutline\":%s,\"outlineCount\":%s,\"hasDesignOutline\":%s,\"designOutlineCount\":%s,\"hasCutout\":%s,\"cutoutCount\":%s,\"recommended\":%s},"
		boomflow_QTE_JsonBool(outlineCnt > 0)
		boomflow_QTE_JsonInt(outlineCnt)
		boomflow_QTE_JsonBool(designOutlineCnt > 0)
		boomflow_QTE_JsonInt(designOutlineCnt)
		boomflow_QTE_JsonBool(cutoutCnt > 0)
		boomflow_QTE_JsonInt(cutoutCnt)
		boomflow_QTE_JsonStr(recommended)
	)
	fprintf(port "\"copperLayers\":[")
	let((firstItem)
		firstItem = t
		foreach(part copperParts
			unless(firstItem fprintf(port ","))
			firstItem = nil
			fprintf(port "%s" part)
		)
	)
	fprintf(port "],\"stackup\":[")
	let((firstItem)
		firstItem = t
		foreach(part stackupParts
			unless(firstItem fprintf(port ","))
			firstItem = nil
			fprintf(port "%s" part)
		)
	)
	fprintf(port "],\"existingFilms\":[")
	let((firstItem)
		firstItem = t
		foreach(part filmParts
			unless(firstItem fprintf(port ","))
			firstItem = nil
			fprintf(port "%s" part)
		)
	)
	fprintf(port "],\"availableLayers\":[")
	let((firstItem)
		firstItem = t
		foreach(ly boomflow_QTE_ListAvailableLayers()
			when(stringp(ly)
				unless(firstItem fprintf(port ","))
				firstItem = nil
				fprintf(port "%s" boomflow_QTE_JsonStr(ly))
			)
		)
	)
	fprintf(port "],\"subclasses\":{\"hasAssemblyTop\":%s,\"hasAssemblyBottom\":%s,\"hasRefDesAssemblyTop\":%s,\"hasRefDesAssemblyBottom\":%s,\"hasRefDesSilkTop\":%s,\"hasRefDesSilkBottom\":%s,\"hasViaSoldermaskTop\":%s,\"hasViaSoldermaskBottom\":%s,\"hasBoardPasteTop\":%s,\"hasBoardPasteBottom\":%s,\"hasPlaceBoundTop\":%s,\"hasPlaceBoundBottom\":%s,\"hasNcRoutePath\":%s,\"hasDrillLegend\":%s,\"hasFabDrawing\":%s},"
		boomflow_QTE_JsonBool(hasAsmTop)
		boomflow_QTE_JsonBool(hasAsmBot)
		boomflow_QTE_JsonBool(hasRefAsmTop)
		boomflow_QTE_JsonBool(hasRefAsmBot)
		boomflow_QTE_JsonBool(hasRefSilkTop)
		boomflow_QTE_JsonBool(hasRefSilkBot)
		boomflow_QTE_JsonBool(hasViaSmTop)
		boomflow_QTE_JsonBool(hasViaSmBot)
		boomflow_QTE_JsonBool(hasBoardPasteTop)
		boomflow_QTE_JsonBool(hasBoardPasteBot)
		boomflow_QTE_JsonBool(hasPlaceTop)
		boomflow_QTE_JsonBool(hasPlaceBot)
		boomflow_QTE_JsonBool(hasNcRoute)
		boomflow_QTE_JsonBool(hasDrillLeg)
		boomflow_QTE_JsonBool(hasFabDraw)
	)
	fprintf(port "\"drillStats\":{\"platedCount\":%s,\"nonPlatedCount\":%s,\"slotCount\":%s,\"blindBuriedViaCount\":%s,\"uniqueHoleSizes\":%s,\"stackedViaComboCount\":%s,\"holeGroups\":["
		boomflow_QTE_JsonInt(platedCnt)
		boomflow_QTE_JsonInt(nonPlatedCnt)
		boomflow_QTE_JsonInt(slotCnt)
		boomflow_QTE_JsonInt(bbViaCnt)
		boomflow_QTE_JsonInt(length(holeTbl))
		boomflow_QTE_JsonInt(length(stackedCombos))
	)
	let((firstItem)
		firstItem = t
		foreach(part holeParts
			unless(firstItem fprintf(port ","))
			firstItem = nil
			fprintf(port "%s" part)
		)
	)
	fprintf(port "],\"drillSpans\":[")
	let((firstItem)
		firstItem = t
		foreach(part spanParts
			unless(firstItem fprintf(port ","))
			firstItem = nil
			fprintf(port "%s" part)
		)
	)
	fprintf(port "]},\"preflight\":{\"drcCount\":%s,\"outOfDateShapes\":%s,\"unroutedConnections\":%s,\"unplacedComponents\":%s,\"componentCount\":%s,\"smdComponentCount\":%s,\"thComponentCount\":%s,\"hasOutline\":%s,\"isDirty\":%s,\"artworkDeviceType\":%s,\"artworkFormat\":%s}}"
		boomflow_QTE_JsonInt(drcCnt)
		boomflow_QTE_JsonInt(outOfDateCnt)
		boomflow_QTE_JsonInt(unroutedCnt)
		boomflow_QTE_JsonInt(unplacedCnt)
		boomflow_QTE_JsonInt(compCnt)
		boomflow_QTE_JsonInt(smdCnt)
		boomflow_QTE_JsonInt(thCnt)
		boomflow_QTE_JsonBool((outlineCnt > 0) || (designOutlineCnt > 0))
		boomflow_QTE_JsonBool(isDirty)
		boomflow_QTE_JsonStr(artDevType)
		boomflow_QTE_JsonStr(artFmt)
	)
	return(t)
)
)

/* Stream board & DFM context JSON directly to an ASCII temp file (avoids large inline IPC payloads
   and SKILL %L encoding loss on SPB 16.6-25.1). Returns tiny {"ok":true} or {"ok":false,"error":...}. */
procedure( boomflow_QTE_GetContextToFile(outFilePath)
prog((norm port writeRes)
	unless(stringp(outFilePath) && outFilePath != ""
		return(boomflow_QTE_JsonErr("Missing output file path."))
	)
	norm = axlOSSlash(outFilePath)
	port = car(errset(outfile(norm) nil))
	unless(port
		return(boomflow_QTE_JsonErr(strcat("Cannot open output file: " norm)))
	)
	writeRes = errset(boomflow_QTE_WriteContextToPort(port) t)
	errset(close(port) nil)
	unless(writeRes
		return(boomflow_QTE_JsonErr(sprintf(nil "Context inspection failed: %L" errset.errset)))
	)
	return("{\"ok\":true}")
)
)

/* Legacy inline-return entry point (shares the exact same streaming writer via outstring). */
procedure( boomflow_QTE_GetContext()
let((buf out)
	buf = car(errset(outstring() nil))
	if(buf then
		boomflow_QTE_WriteContextToPort(buf)
		out = or(car(errset(getOutstring(buf) nil)) boomflow_QTE_JsonErr("Empty context buffer."))
		errset(close(buf) nil)
		out
	else
		boomflow_QTE_JsonErr("Failed to allocate outstring buffer.")
	)
)
)

procedure( boomflow_QTE_InspectHoleObj(obj isVia firstEtch lastEtch scale @optional (psCache nil))
let((ps cached ht dia w h plated hType se sL eL isBB)
	ps = car(errset(obj->definition nil))
	if(!ps then
		nil
	else
		cached = when(psCache psCache[ps])
		unless(cached
			ht = boomflow_QTE_SafeUpperStr(car(errset(ps->holeType nil)))
			if(ht == "" || ht == "NONE" then
				cached = 'NONE
			else
				dia = boomflow_QTE_ToFloat(car(errset(ps->drillDiameter nil)) 0.0) * scale
				w = boomflow_QTE_ToFloat(car(errset(ps->drillSizeWidth nil)) 0.0) * scale
				h = boomflow_QTE_ToFloat(car(errset(ps->drillSizeHeight nil)) 0.0) * scale
				cond(
					(rexMatchp("OVAL" ht)
						hType = "OVAL_SLOT"
						dia = max(w h)
					)
					(rexMatchp("RECT" ht)
						hType = "RECT_SLOT"
						dia = max(w h)
					)
					(rexMatchp("SLOT" ht)
						hType = "OVAL_SLOT"
						dia = max(w h)
					)
					(t
						hType = "CIRCLE"
						when(dia <= 0.0 dia = max(w h))
					)
				)
				if(dia <= 0.001 then
					cached = 'NONE
				else
					plated = t
					let((plStr)
						plStr = boomflow_QTE_SafeUpperStr(car(errset(ps->plating nil)))
						when(plStr == "NON_PLATED" || plStr == "NONPLATED" || plStr == "UNPLATED"
							plated = nil
						)
					)
					cached = list(dia plated hType)
				)
			)
			when(psCache
				psCache[ps] = cached
			)
		)
		if(cached == 'NONE || !listp(cached) then
			nil
		else
			dia = car(cached)
			plated = cadr(cached)
			hType = caddr(cached)
			isBB = nil
			when(isVia && firstEtch && lastEtch
				se = car(errset(obj->startEnd nil))
				when(listp(se) && length(se) >= 2
					sL = boomflow_QTE_NormalizeEtchName(car(se))
					eL = boomflow_QTE_NormalizeEtchName(cadr(se))
					when(sL != "" && eL != "" && ((sL != firstEtch && sL != lastEtch) || (eL != firstEtch && eL != lastEtch))
						isBB = t
					)
				)
			)
			list(dia plated hType isBB)
		)
	)
)
)

procedure( boomflow_QTE_IsShapeOutOfDate(sh)
let((isDyn needs fillSt)
	isDyn = car(errset(sh->isDynamic nil))
	if(!isDyn then
		nil
	else
		needs = car(errset(sh->needsUpdate nil))
		fillSt = boomflow_QTE_SafeUpperStr(car(errset(sh->fillStatus nil)))
		if(needs || fillSt == "OUT_OF_DATE" || fillSt == "OUT-OF-DATE" || car(errset(sh->outOfDate nil)) then
			t
		else
			nil
		)
	)
)
)

procedure( boomflow_QTE_CompHasThroughPin(comp)
let((sym found)
	found = nil
	sym = car(errset(comp->symbol nil))
	when(sym
		foreach(pin or(car(errset(sym->pins nil)) nil)
			when(!found && car(errset(pin->isThrough nil))
				found = t
			)
		)
	)
	found
)
)

; =============================================================================
; V2 Atomic Pipeline Steps
; =============================================================================

/* Step: Force update all out-of-date dynamic copper shapes. */
procedure( boomflow_QTE_Step_UpdateShapes()
prog((res)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)
	res = errset(axlShapeDynamicUpdate(nil t) t)
	unless(res
		res = errset(axlShapeDynamicUpdate(nil nil) t)
	)
	return(strcat("{\"ok\":" boomflow_QTE_JsonBool(res != nil) "}"))
)
)

/* Step: Rebuild drill symbols & place drill legend table with sentinel completion. */
procedure( boomflow_QTE_Step_AddDrill(intPlaces decPlaces separatePthNpth scrPath sentinelPath)
prog((dsn ncQueryLayers ncMap ncId ly o ext dertar dx dy verStr port scrNorm sentNorm iPl dPl sepPth)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_QTE_JsonErr("No design is open."))
	)
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	sepPth = boomflow_QTE_ToBool(separatePthNpth)
	scrNorm = axlOSSlash(scrPath)
	sentNorm = axlOSSlash(sentinelPath)

	; Remove any previous sentinel
	when(isFile(sentNorm) errset(deleteFile(sentNorm) nil))

	; Collect existing NCLEGEND* objects (and 16.6 line outline if needed) in ONE batched pass
	ncQueryLayers = '()
	foreach(n0 or(axlSubclasses("MANUFACTURING") nil)
		when(rexMatchp("^NCLEGEND" n0)
			ncQueryLayers = append1(ncQueryLayers strcat("MANUFACTURING/" n0))
		)
	)
	unless(car(errset(dsn->designOutline nil)) || boomflow_QTE_GetShapesSafe("BOARD GEOMETRY/DESIGN_OUTLINE") || boomflow_QTE_GetShapesSafe("BOARD GEOMETRY/OUTLINE")
		ncQueryLayers = cons("BOARD GEOMETRY/OUTLINE" cons("BOARD GEOMETRY/DESIGN_OUTLINE" ncQueryLayers))
	)
	ncMap = boomflow_QTE_SelectLayersMap(ncQueryLayers)
	ncId = '()
	foreach(n0 or(axlSubclasses("MANUFACTURING") nil)
		when(rexMatchp("^NCLEGEND" n0)
			ly = strcat("MANUFACTURING/" n0)
			foreach(o or(ncMap[upperCase(ly)] nil)
				ncId = cons(o ncId)
			)
		)
	)
	when(ncId
		boomflow_QTE_DeleteObjsBatched(ncId)
	)

	; Place drill table 20 mm to the right of board extents (reuses ncMap for 16.6 line outlines)
	ext = boomflow_QTE_GetBoardExtents(dsn "DESIGN_OUTLINE" ncMap)
	if(ext && listp(cadr(ext)) then
		dx = float(caadr(ext))
		dy = float(cadadr(ext))
	else
		dx = float(caadr(axlExtentDB()))
		dy = float(lastelem(cadr(axlExtentDB())))
	)
	dertar = boomflow_QTE_ToFloat(car(errset(axlMKSConvert(20 "mm" car(axlDBGetDesignUnits())) nil)) 20.0)
	dx = dx + dertar

	verStr = sprintf(nil "%.1f" boomflow_QTE_ToFloat(car(errset(axlVersion('version) nil)) 17.2))

	; Clear any stale in-session ads_sdart BEFORE running ncdrill param so Allegro NEVER
	; writes nc_param.txt into a leftover folder from pcbenv/env!
	boomflow_QTE_ClearArtworkDir()

	port = car(errset(outfile(scrNorm) nil))
	unless(port
		return(boomflow_QTE_JsonErr(strcat("Cannot write drill script: " scrNorm)))
	)
	fprintf(port "# Allegro script\n")
	fprintf(port "version %s\n\n" verStr)
	; Ensure confirmation popups are enabled for auto_symbols fillin yes
	fprintf(port "unset noconfirm\n")
	; Redirect in-session ads_sdart to temp script folder during ncdrill param so nc_param.txt
	; never leaks into stale env output directories (SKILL API avoids shell-quote issues on spaces)
	fprintf(port "skill axlSetVariable(\"ads_sdart\" \"%s\")\n" boomflow_QTE_JsonEscape(boomflow_QTE_StripTrailingSlash(boomflow_QTE_DirOf(scrNorm))))

	fprintf(port "setwindow pcb\n")
	fprintf(port "generaledit\n")
	fprintf(port "ncdrill customization \n")
	fprintf(port "setwindow form.nc_drillcustomization\n")
	fprintf(port "FORM nc_drillcustomization auto_symbols \n")
	fprintf(port "fillin yes\n")
	fprintf(port "FORM nc_drillcustomization done \n")
	fprintf(port "fillin yes\n")

	fprintf(port "setwindow pcb\n")
	fprintf(port "generaledit\n")
	fprintf(port "ncdrill legend \n")
	fprintf(port "setwindow form.nc_drilllegend\n")
	fprintf(port "FORM nc_drilllegend done \n")
	fprintf(port "setwindow pcb\n")
	fprintf(port "pick grid %f %f\n" dx dy)

	fprintf(port "setwindow pcb\n")
	fprintf(port "generaledit\n")
	fprintf(port "ncdrill param \n")
	fprintf(port "setwindow form.nc_parameters\n")
	fprintf(port "FORM nc_parameters integer_places %d\n" iPl)
	fprintf(port "FORM nc_parameters decimal_places %d\n" dPl)
	fprintf(port "FORM nc_parameters enhanced_format YES\n")
	fprintf(port "FORM nc_parameters Done\n")
	fprintf(port "skill boomflow_QTE_ClearArtworkDir()\n")

	; Signal completion deterministically to Rust orchestrator
	fprintf(port "skill boomflow_QTE_WriteSentinel(\"%s\" \"OK\")\n" boomflow_QTE_JsonEscape(sentNorm))
	close(port)

	axlShell(sprintf(nil "replay \"%s\"" scrNorm))
	return(strcat(
		"{\"ok\":true,\"queued\":true,"
		"\"sentinel\":" boomflow_QTE_JsonStr(sentNorm) ","
		"\"scrPath\":" boomflow_QTE_JsonStr(scrNorm) "}"
	))
)
)

/* Canonical list of BoomFlow Fabrication Drawing layers. */
procedure( boomflow_QTE_FabDrawingLayerNames()
	list(
		"MANUFACTURING/XSECTION_CHART"
		"MANUFACTURING/BF_XSEC_VIAS"
		"MANUFACTURING/BF_XSEC_TEXT"
		"MANUFACTURING/BF_STACKUP_TABLE"
		"MANUFACTURING/BF_FAB_NOTES"
		"MANUFACTURING/BF_FAB_DIMS"
		"MANUFACTURING/BF_TITLE_BLOCK"
		"MANUFACTURING/BF_DRILL_SUMMARY"
		"DRAWING FORMAT/BF_SHEET_FRAME"
	)
)

/* Collect all non-empty BoomFlow Fabrication Drawing layers for film wiring & PDF export.
   Uses a single batched layer scan (or caller-provided preLayerMap) for O(1) lookups. */
procedure( boomflow_QTE_CollectFabDrawingLayers(@optional (preLayerMap nil))
let((fabLayers layerMap out ly)
	fabLayers = boomflow_QTE_FabDrawingLayerNames()
	layerMap = if(preLayerMap then preLayerMap else boomflow_QTE_SelectLayersMap(fabLayers))
	out = '()
	foreach(ly fabLayers
		when(boomflow_QTE_MapHasNonSym(layerMap ly)
			out = append1(out ly)
		)
	)
	out
)
)

/* Build full Drill + Fabrication Drawing layer list (outline + NCLEGEND-* + BoomFlow Fab layers). */
procedure( boomflow_QTE_BuildFabFilmLayers(outlineClass @optional (preLayerMap nil))
let((oClass ncLayers msc)
	oClass = boomflow_QTE_ResolveOutlineClass(if(stringp(outlineClass) && outlineClass != "" then outlineClass else "DESIGN_OUTLINE"))
	ncLayers = '()
	foreach(msc or(axlSubclasses("MANUFACTURING") nil)
		when(rexMatchp("^NCLEGEND" msc)
			ncLayers = append1(ncLayers strcat("MANUFACTURING/" msc))
		)
	)
	ncLayers = append(ncLayers boomflow_QTE_CollectFabDrawingLayers(preLayerMap))
	ncLayers = append(ncLayers list(
		strcat("BOARD GEOMETRY/" oClass)
		"BOARD GEOMETRY/CUTOUT"
		"BOARD GEOMETRY/DIMENSION"
		"BOARD GEOMETRY/DIMENSION_MM"
		"MANUFACTURING/NCDRILL_LEGEND"
		"MANUFACTURING/NCDRILL_FIGURE"
	))
	boomflow_QTE_FilterExistingLayers(ncLayers)
)
)

/* Step: Write RS-274X art_param.txt and configure Gerber films. */
procedure( boomflow_QTE_Step_SetGerber(outlineClass lineWidthMil filmMode includeRefDesInSilk includeViaSoldermask assemblySource includeOutlineInAllFilms includeBoardPaste vectorBasedPad gerberUnits intPlaces decPlaces @optional (zeroSupp "leading") (suppEqual t) (filmOverridesPath ""))
prog((dsn workDir artParamPath oClass lwMil fMode incRefSilk incViaSm asmSrc incOutAll incBPaste vecPad gUnits iPl dPl zSupp sEq overrideTbl
      curDesignAcc curUnwidth bgOutline optOutline filmOutline vecFlag
      queryLayers layerObjMap dfSub
      n filmName layers artPlotMode createdFilms
      asmTopLayers asmBotLayers silkTopLayers silkBotLayers soldTopLayers soldBotLayers pastTopLayers pastBotLayers ncLayers)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	workDir = boomflow_QTE_WorkDir()
	oClass = boomflow_QTE_ResolveOutlineClass(outlineClass)
	lwMil = boomflow_QTE_ToFloat(lineWidthMil 6.0)
	when(lwMil <= 0.0 lwMil = 6.0)
	fMode = lowerCase(if(stringp(filmMode) then filmMode else "rebuild"))
	incRefSilk = boomflow_QTE_ToBool(includeRefDesInSilk)
	incViaSm = boomflow_QTE_ToBool(includeViaSoldermask)
	asmSrc = lowerCase(if(stringp(assemblySource) then assemblySource else "assembly"))
	incOutAll = boomflow_QTE_ToBool(includeOutlineInAllFilms)
	incBPaste = boomflow_QTE_ToBool(includeBoardPaste)
	vecPad = boomflow_QTE_ToBool(vectorBasedPad)
	gUnits = if(stringp(gerberUnits) && gerberUnits != "" then upperCase(gerberUnits) else "MILLIMETERS")
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	zSupp = if(stringp(zeroSupp) && zeroSupp != "" then lowerCase(zeroSupp) else "leading")
	sEq = boomflow_QTE_ToBool(suppEqual)
	overrideTbl = boomflow_QTE_ReadFilmOverrides(filmOverridesPath)

	artParamPath = boomflow_QTE_WriteArtParam(workDir gUnits iPl dPl zSupp sEq)

	if(fMode == "keep_existing" then
		; Even in keep_existing mode, ensure any BoomFlow Fab Drawing layers are wired into the DRILL/FAB film
		let((fabMap fabExtras existingFilms drillFilm fp curMembers merged curAcc uw)
			fabMap = boomflow_QTE_SelectLayersMap(boomflow_QTE_FabDrawingLayerNames())
			fabExtras = boomflow_QTE_CollectFabDrawingLayers(fabMap)
			existingFilms = or(car(errset(axlGetParam("artwork")->groupMembers nil)) nil)
			when(fabExtras && length(fabExtras) > 0
				drillFilm = nil
				foreach(ef existingFilms
					when(!drillFilm && (rexMatchp("DRILL" upperCase(ef)) || rexMatchp("FAB" upperCase(ef)))
						drillFilm = ef
					)
				)
				curAcc = boomflow_QTE_ToInt(car(errset(axlGetParam("paramDesign")->accuracy nil)) 2)
				uw = fix(boomflow_QTE_ToFloat(axlMKSConvert(lwMil "mil") lwMil) * expt(10 curAcc))
				if(drillFilm then
					fp = car(errset(axlGetParam(strcat("artwork:" drillFilm)) nil))
					curMembers = or(when(fp fp->groupMembers) nil)
					merged = curMembers
					foreach(fl boomflow_QTE_BuildFabFilmLayers(oClass fabMap)
						unless(member(fl merged)
							merged = append1(merged fl)
						)
					)
					axlfcreate(drillFilm list(0 0 0 uw 0 1 0 0 0 0 0 0 if(vecPad then 1 else 0)) boomflow_QTE_FilterExistingLayers(merged))
				else
					axlfcreate("FAB_DRAWING" list(0 0 0 uw 0 1 0 0 0 0 0 0 if(vecPad then 1 else 0)) boomflow_QTE_BuildFabFilmLayers(oClass fabMap))
				)
			)
		)
		createdFilms = or(car(errset(axlGetParam("artwork")->groupMembers nil)) nil)
		return(strcat(
			"{\"ok\":true,\"mode\":\"keep_existing\","
			"\"artParamPath\":" boomflow_QTE_JsonStr(artParamPath) ","
			"\"films\":" boomflow_QTE_JsonStrList(createdFilms) "}"
		))
	)

	; Single batched query across ONLY BoomFlow Fab Drawing, Tooling Corners, and per-film
	; legend layers (assembly layers are detected directly from dsn->symbols in pure RAM!).
	queryLayers = append(
		boomflow_QTE_FabDrawingLayerNames()
		list("BOARD GEOMETRY/BF_TOOLING_CORNERS" "DRAWING FORMAT/BF_FILM_FRAME")
	)
	foreach(dfSub or(car(errset(axlSubclasses("DRAWING FORMAT") nil)) nil)
		when(rexMatchp("^BF_FILM_" upperCase(dfSub))
			queryLayers = cons(strcat("DRAWING FORMAT/" dfSub) queryLayers)
		)
	)
	layerObjMap = boomflow_QTE_SelectLayersMap(queryLayers)

	curDesignAcc = boomflow_QTE_ToInt(car(errset(axlGetParam("paramDesign")->accuracy nil)) 2)
	curUnwidth = fix(boomflow_QTE_ToFloat(axlMKSConvert(lwMil "mil") lwMil) * expt(10 curDesignAcc))
	vecFlag = if(vecPad then 1 else 0)
	bgOutline = strcat("BOARD GEOMETRY/" oClass)
	optOutline = list(bgOutline "BOARD GEOMETRY/CUTOUT")
	filmOutline = if(incOutAll then optOutline else nil)

	; Clear existing film records cleanly
	errset(axlDeleteObject(axlGetParam("artwork")) nil)
	createdFilms = '()

	; ALL overview helper film
	layers = boomflow_QTE_FilterExistingLayers(or(overrideTbl["ALL"] append(optOutline list(
		"BOARD GEOMETRY/SILKSCREEN_TOP" "BOARD GEOMETRY/SILKSCREEN_BOTTOM"
		"PACKAGE GEOMETRY/SILKSCREEN_TOP" "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM"
		"PIN/TOP" "PIN/BOTTOM"
	))))
	axlfcreate("ALL" list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) layers)
	createdFilms = append1(createdFilms "ALL")

	; ADT / ADB assembly helper films (with smart Assembly->Silkscreen fallback via pure-DB check)
	cond(
		(asmSrc == "silkscreen"
			asmTopLayers = list("PACKAGE GEOMETRY/SILKSCREEN_TOP" "REF DES/SILKSCREEN_TOP" "BOARD GEOMETRY/SILKSCREEN_TOP")
			asmBotLayers = list("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "REF DES/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/SILKSCREEN_BOTTOM")
		)
		(asmSrc == "both"
			asmTopLayers = list(
				"PACKAGE GEOMETRY/ASSEMBLY_TOP" "REF DES/ASSEMBLY_TOP" "BOARD GEOMETRY/ASSEMBLY_TOP"
				"PACKAGE GEOMETRY/SILKSCREEN_TOP" "REF DES/SILKSCREEN_TOP"
			)
			asmBotLayers = list(
				"PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" "REF DES/ASSEMBLY_BOTTOM" "BOARD GEOMETRY/ASSEMBLY_BOTTOM"
				"PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "REF DES/SILKSCREEN_BOTTOM"
			)
		)
		(t
			let((asmPres)
				asmPres = boomflow_QTE_DetectAssemblyPresence(dsn)
				if(nth(0 asmPres) then
					if(nth(1 asmPres) then
						asmTopLayers = list("PACKAGE GEOMETRY/ASSEMBLY_TOP" "REF DES/ASSEMBLY_TOP" "BOARD GEOMETRY/ASSEMBLY_TOP")
					else
						asmTopLayers = list("PACKAGE GEOMETRY/ASSEMBLY_TOP" "REF DES/SILKSCREEN_TOP" "BOARD GEOMETRY/ASSEMBLY_TOP")
					)
				else
					asmTopLayers = list("PACKAGE GEOMETRY/SILKSCREEN_TOP" "REF DES/SILKSCREEN_TOP" "BOARD GEOMETRY/SILKSCREEN_TOP")
				)
				if(nth(2 asmPres) then
					if(nth(3 asmPres) then
						asmBotLayers = list("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" "REF DES/ASSEMBLY_BOTTOM" "BOARD GEOMETRY/ASSEMBLY_BOTTOM")
					else
						asmBotLayers = list("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" "REF DES/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/ASSEMBLY_BOTTOM")
					)
				else
					asmBotLayers = list("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "REF DES/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/SILKSCREEN_BOTTOM")
				)
			)
		)
	)
	layers = boomflow_QTE_FilterExistingLayers(or(overrideTbl["ADT"] append(optOutline cons("PIN/TOP" asmTopLayers))))
	axlfcreate("ADT" list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) layers)
	createdFilms = append1(createdFilms "ADT")

	layers = boomflow_QTE_FilterExistingLayers(or(overrideTbl["ADB"] append(optOutline cons("PIN/BOTTOM" asmBotLayers))))
	axlfcreate("ADB" list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) layers)
	createdFilms = append1(createdFilms "ADB")

	; Numbered CAM manufacturing films
	n = 1

	; Copper layers (preserving stackup order and negative plane polarity)
	foreach(sub or(axlSubclasses("ETCH") nil)
		filmName = sprintf(nil "%02d_%s" n++ sub)
		layers = boomflow_QTE_ResolveFilmLayers(
			overrideTbl
			filmName
			append(filmOutline list(
				strcat("ETCH/" sub)
				strcat("PIN/" sub)
				strcat("VIA CLASS/" sub)
			))
			layerObjMap
		)
		artPlotMode = if(boomflow_QTE_IsEtchNegative(sub) then 0 else 1)
		axlfcreate(filmName list(0 0 0 curUnwidth 0 artPlotMode 0 0 0 0 0 0 vecFlag) layers)
		createdFilms = append1(createdFilms filmName)
	)

	; Board outline film
	filmName = sprintf(nil "%02d_OUTLINE" n++)
	layers = boomflow_QTE_ResolveFilmLayers(overrideTbl filmName optOutline layerObjMap)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) layers)
	createdFilms = append1(createdFilms filmName)

	; NC Drill & Fab Drawing film (includes all HDI NCLEGEND-* + BoomFlow Fab Drawing layers!)
	ncLayers = '()
	foreach(msc or(axlSubclasses("MANUFACTURING") nil)
		when(rexMatchp("^NCLEGEND" msc)
			ncLayers = append1(ncLayers strcat("MANUFACTURING/" msc))
		)
	)
	ncLayers = append(ncLayers boomflow_QTE_CollectFabDrawingLayers(layerObjMap))
	filmName = sprintf(nil "%02d_DRILL" n++)
	ncLayers = boomflow_QTE_ResolveFilmLayers(
		overrideTbl
		filmName
		append(ncLayers append(optOutline list(
			"BOARD GEOMETRY/DIMENSION"
			"BOARD GEOMETRY/DIMENSION_MM"
			"MANUFACTURING/NCDRILL_LEGEND"
			"MANUFACTURING/NCDRILL_FIGURE"
		)))
		layerObjMap
	)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) ncLayers)
	createdFilms = append1(createdFilms filmName)

	; Top & Bottom Silkscreen (with optional REF DES/SILKSCREEN_* - fixes missing refdes!)
	silkTopLayers = append(optOutline list("PACKAGE GEOMETRY/SILKSCREEN_TOP" "BOARD GEOMETRY/SILKSCREEN_TOP"))
	when(incRefSilk
		silkTopLayers = append1(silkTopLayers "REF DES/SILKSCREEN_TOP")
	)
	filmName = sprintf(nil "%02d_SILK_TOP" n++)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) boomflow_QTE_ResolveFilmLayers(overrideTbl filmName silkTopLayers layerObjMap))
	createdFilms = append1(createdFilms filmName)

	silkBotLayers = append(optOutline list("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" "BOARD GEOMETRY/SILKSCREEN_BOTTOM"))
	when(incRefSilk
		silkBotLayers = append1(silkBotLayers "REF DES/SILKSCREEN_BOTTOM")
	)
	filmName = sprintf(nil "%02d_SILK_BOTTOM" n++)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) boomflow_QTE_ResolveFilmLayers(overrideTbl filmName silkBotLayers layerObjMap))
	createdFilms = append1(createdFilms filmName)

	; Top & Bottom Soldermask (with optional VIA CLASS/SOLDERMASK_* for untented vias!)
	soldTopLayers = append(filmOutline list("PIN/SOLDERMASK_TOP" "PACKAGE GEOMETRY/SOLDERMASK_TOP" "BOARD GEOMETRY/SOLDERMASK_TOP"))
	when(incViaSm
		soldTopLayers = append1(soldTopLayers "VIA CLASS/SOLDERMASK_TOP")
	)
	filmName = sprintf(nil "%02d_SOLD_TOP" n++)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) boomflow_QTE_ResolveFilmLayers(overrideTbl filmName soldTopLayers layerObjMap))
	createdFilms = append1(createdFilms filmName)

	soldBotLayers = append(filmOutline list("PIN/SOLDERMASK_BOTTOM" "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM" "BOARD GEOMETRY/SOLDERMASK_BOTTOM"))
	when(incViaSm
		soldBotLayers = append1(soldBotLayers "VIA CLASS/SOLDERMASK_BOTTOM")
	)
	filmName = sprintf(nil "%02d_SOLD_BOTTOM" n++)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) boomflow_QTE_ResolveFilmLayers(overrideTbl filmName soldBotLayers layerObjMap))
	createdFilms = append1(createdFilms filmName)

	; Top & Bottom Pastemask (with optional BOARD GEOMETRY/PASTEMASK_*)
	pastTopLayers = append(filmOutline list("PIN/PASTEMASK_TOP" "PACKAGE GEOMETRY/PASTEMASK_TOP"))
	when(incBPaste
		pastTopLayers = append1(pastTopLayers "BOARD GEOMETRY/PASTEMASK_TOP")
	)
	filmName = sprintf(nil "%02d_PAST_TOP" n++)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) boomflow_QTE_ResolveFilmLayers(overrideTbl filmName pastTopLayers layerObjMap))
	createdFilms = append1(createdFilms filmName)

	pastBotLayers = append(filmOutline list("PIN/PASTEMASK_BOTTOM" "PACKAGE GEOMETRY/PASTEMASK_BOTTOM"))
	when(incBPaste
		pastBotLayers = append1(pastBotLayers "BOARD GEOMETRY/PASTEMASK_BOTTOM")
	)
	filmName = sprintf(nil "%02d_PAST_BOTTOM" n++)
	axlfcreate(filmName list(0 0 0 curUnwidth 0 1 0 0 0 0 0 0 vecFlag) boomflow_QTE_ResolveFilmLayers(overrideTbl filmName pastBotLayers layerObjMap))
	createdFilms = append1(createdFilms filmName)

	axlUIWPrint(nil "------------BoomFlow Gerber films configured------------")
	return(strcat(
		"{\"ok\":true,\"mode\":\"rebuild\","
		"\"artParamPath\":" boomflow_QTE_JsonStr(artParamPath) ","
		"\"films\":" boomflow_QTE_JsonStrList(createdFilms) "}"
	))
)
)

/* Step: Persist current in-memory design silently. */
procedure( boomflow_QTE_Step_SaveDesign()
prog((designPath saved)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)
	designPath = boomflow_QTE_DesignPath()
	errset(axlShell("set noconfirm") nil)
	saved = car(errset(axlSaveDesign() t))
	errset(axlShell("unset noconfirm") nil)
	if(saved then
		return(strcat("{\"ok\":true,\"designPath\":" boomflow_QTE_JsonStr(designPath) "}"))
	else
		return(boomflow_QTE_JsonErr("axlSaveDesign failed."))
	)
)
)

/* Step: Export CAM Gerber artwork, NC Drill and NC Route into absolute artDir. */
procedure( boomflow_QTE_Step_ExportGerber(artDir pcbname runDbDoctor gerberUnits intPlaces decPlaces separatePthNpth disabledFilmsCsv @optional (zeroSupp "leading") (suppEqual t) (drillUnits "") (drillIntPlaces nil) (drillDecPlaces nil) (drillZeroSupp "none"))
prog((artNorm workDir designPath designDir logDir gUnits iPl dPl sepPth doDbDoc
      zSupp sEq dUnits dIPl dDPl dZSupp
      disabledList disabledTbl members cmdString movePatterns renderedFilms
      dbDocOk artworkOk nctapeOk ncrouteRan ncrouteOk ncDrillOut ncRouteOut
      hasRoutePathObjs hasSlotHoles needsRoute rouCreated)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	artNorm = boomflow_QTE_StripTrailingSlash(artDir)
	boomflow_QTE_EnsureDir(artNorm)
	boomflow_QTE_CleanDirFiles(artNorm)

	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	designPath = boomflow_QTE_DesignPath()
	designDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_DirOf(designPath))
	logDir = boomflow_QTE_ClearLogFile()

	gUnits = if(stringp(gerberUnits) && gerberUnits != "" then upperCase(gerberUnits) else "MILLIMETERS")
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	sepPth = boomflow_QTE_ToBool(separatePthNpth)
	doDbDoc = boomflow_QTE_ToBool(runDbDoctor)
	zSupp = if(stringp(zeroSupp) && zeroSupp != "" then lowerCase(zeroSupp) else "leading")
	sEq = boomflow_QTE_ToBool(suppEqual)
	dUnits = if(stringp(drillUnits) && drillUnits != "" then upperCase(drillUnits) else gUnits)
	dIPl = if(drillIntPlaces then boomflow_QTE_ToInt(drillIntPlaces iPl) else iPl)
	dDPl = if(drillDecPlaces then boomflow_QTE_ToInt(drillDecPlaces dPl) else dPl)
	dZSupp = if(stringp(drillZeroSupp) && drillZeroSupp != "" then lowerCase(drillZeroSupp) else "none")

	disabledTbl = makeTable("qteDisabledFilms" nil)
	when(stringp(disabledFilmsCsv) && disabledFilmsCsv != ""
		disabledList = parseString(disabledFilmsCsv ",")
		foreach(df disabledList
			when(df && df != ""
				disabledTbl[upperCase(df)] = t
			)
		)
	)

	boomflow_QTE_WriteArtParam(workDir gUnits iPl dPl zSupp sEq)
	boomflow_QTE_WriteNcParam(workDir dUnits dIPl dDPl sepPth dZSupp)
	; Allegro 17.2+ artwork/nctape/ncroute reads art_param.txt & nc_param.txt inside ads_sdart!
	boomflow_QTE_WriteArtParam(artNorm gUnits iPl dPl zSupp sEq)
	boomflow_QTE_WriteNcParam(artNorm dUnits dIPl dDPl sepPth dZSupp)

	errset(axlShell("set noconfirm") nil)

	dbDocOk = t
	when(doDbDoc
		unless(boomflow_QTE_RunBatchWithTempDb("dbdoctor" "dbdoctor -drc -shapes -no_backup %s" "dbdoctor.log")
			dbDocOk = nil
		)
	)

	; Build explicit enabled CAM film list
	boomflow_QTE_SetArtworkDir(artNorm)
	boomflow_QTE_DeleteOutputs(workDir list("\\.art$"))
	members = or(car(errset(axlGetParam("artwork")->groupMembers nil)) nil)
	cmdString = "artwork"
	movePatterns = '()
	renderedFilms = '()
	foreach(film members
		unless(member(upperCase(film) '("ALL" "ADT" "ADB")) || disabledTbl[upperCase(film)]
			cmdString = sprintf(nil "%s -f %s" cmdString film)
			movePatterns = append1(movePatterns strcat("^" boomflow_QTE_RegexEscape(film) "\\.art$"))
			renderedFilms = append1(renderedFilms film)
		)
	)

	artworkOk = t
	if(length(renderedFilms) > 0 then
		cmdString = sprintf(nil "%s %%s" cmdString)
		unless(boomflow_QTE_RunBatchWithTempDb("artwork" cmdString "photoplot.log")
			artworkOk = nil
		)
		boomflow_QTE_MoveOutputs(workDir artNorm movePatterns)
		boomflow_QTE_MoveOutputs(designDir artNorm movePatterns)
	else
		artworkOk = nil
	)

	; NC Drill output (circular drill holes, reading live in-memory TempDb without saving .brd)
	boomflow_QTE_DeleteOutputs(workDir list("\\.[Dd][Rr][Ll]$"))
	ncDrillOut = strcat(artNorm "/" pcbname ".drl")
	nctapeOk = boomflow_QTE_RunBatchWithTempDb("nctape" sprintf(nil "nctape -o -n \"%s\" %%s" ncDrillOut) "nctape.log")
	boomflow_QTE_MoveOutputs(workDir artNorm list("\\.[Dd][Rr][Ll]$"))
	when(lowerCase(designDir) != lowerCase(workDir) && !boomflow_QTE_DirHasPattern(artNorm "\\.[Dd][Rr][Ll]$")
		boomflow_QTE_MoveOutputs(designDir artNorm list("\\.[Dd][Rr][Ll]$"))
	)

	; NC Route output (padstack oval/rectangle slot holes + NCROUTE_PATH / NCROUTE_PLATED milling).
	; Always run ncroute (matching QuickToExport reference SKILL): padstack slot holes live inside
	; padstack definitions rather than on BOARD GEOMETRY/NCROUTE_PATH, and nctape only drills round holes!
	let((routeMap)
		routeMap = boomflow_QTE_SelectLayersMap(list("BOARD GEOMETRY/NCROUTE_PATH" "BOARD GEOMETRY/NCROUTE_PLATED"))
		hasRoutePathObjs = or(
			boomflow_QTE_MapHasAny(routeMap "BOARD GEOMETRY/NCROUTE_PATH")
			boomflow_QTE_MapHasAny(routeMap "BOARD GEOMETRY/NCROUTE_PLATED")
		)
	)
	hasSlotHoles = boomflow_QTE_HasSlotHoles()
	needsRoute = or(hasRoutePathObjs hasSlotHoles)
	ncrouteRan = t
	boomflow_QTE_DeleteOutputs(workDir list("\\.[Rr][Oo][Uu]$"))
	ncRouteOut = strcat(artNorm "/" pcbname ".rou")
	ncrouteOk = boomflow_QTE_RunBatchWithTempDb("ncroute" sprintf(nil "ncroute -o \"%s\" %%s" ncRouteOut) "ncroute.log")
	boomflow_QTE_MoveOutputs(workDir artNorm list("\\.[Rr][Oo][Uu]$"))
	when(lowerCase(designDir) != lowerCase(workDir) && !boomflow_QTE_DirHasPattern(artNorm "\\.[Rr][Oo][Uu]$")
		boomflow_QTE_MoveOutputs(designDir artNorm list("\\.[Rr][Oo][Uu]$"))
	)
	rouCreated = boomflow_QTE_DirHasPattern(artNorm "\\.[Rr][Oo][Uu]$")
	unless(needsRoute
		; Boards without slot holes or route paths legitimately produce no .rou file.
		ncrouteOk = t
	)

	boomflow_QTE_CleanTempParams(artNorm)
	boomflow_QTE_ClearArtworkDir()
	errset(axlShell("unset ads_sdart") nil)
	errset(axlShell("unset noconfirm") nil)

	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(artworkOk && nctapeOk && (ncrouteOk || !needsRoute)) ","
		"\"artworkOk\":" boomflow_QTE_JsonBool(artworkOk) ","
		"\"nctapeOk\":" boomflow_QTE_JsonBool(nctapeOk) ","
		"\"ncrouteRan\":" boomflow_QTE_JsonBool(ncrouteRan) ","
		"\"ncrouteOk\":" boomflow_QTE_JsonBool(ncrouteOk) ","
		"\"ncrouteNeeded\":" boomflow_QTE_JsonBool(needsRoute) ","
		"\"rouCreated\":" boomflow_QTE_JsonBool(rouCreated) ","
		"\"dbdoctorOk\":" boomflow_QTE_JsonBool(dbDocOk) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir) ","
		"\"renderedFilms\":" boomflow_QTE_JsonStrList(renderedFilms)
		"}"
	))
)
)

/* Step: Export Assembly Gerber artwork (ADT / ADB) into absolute asmDir. */
procedure( boomflow_QTE_Step_ExportAsm(asmDir @optional (gerberUnits "MILLIMETERS") (intPlaces 4) (decPlaces 4) (zeroSupp "leading") (suppEqual t))
prog((asmNorm workDir designPath designDir logDir gUnits iPl dPl zSupp sEq targetFilms fFound cmd movePats ok)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	asmNorm = boomflow_QTE_StripTrailingSlash(asmDir)
	boomflow_QTE_EnsureDir(asmNorm)
	boomflow_QTE_CleanDirFiles(asmNorm)

	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	designPath = boomflow_QTE_DesignPath()
	designDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_DirOf(designPath))
	logDir = strcat(workDir "/LogFile")

	gUnits = if(stringp(gerberUnits) && gerberUnits != "" then upperCase(gerberUnits) else "MILLIMETERS")
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	zSupp = if(stringp(zeroSupp) && zeroSupp != "" then lowerCase(zeroSupp) else "leading")
	sEq = boomflow_QTE_ToBool(suppEqual)

	targetFilms = '()
	foreach(f '("ADT" "ADB")
		fFound = boomflow_QTE_FilmBySuffix(f)
		when(fFound
			targetFilms = append1(targetFilms fFound)
		)
	)
	when(length(targetFilms) == 0
		return(boomflow_QTE_JsonErr("Assembly films (ADT/ADB) not found. Enable 'Configure Films' first."))
	)

	errset(axlShell("set noconfirm") nil)
	boomflow_QTE_SetArtworkDir(asmNorm)
	boomflow_QTE_WriteArtParam(workDir gUnits iPl dPl zSupp sEq)
	boomflow_QTE_WriteArtParam(asmNorm gUnits iPl dPl zSupp sEq)
	movePats = '()
	cmd = "artwork"
	foreach(f targetFilms
		cmd = sprintf(nil "%s -f %s" cmd f)
		movePats = append1(movePats strcat("^" boomflow_QTE_RegexEscape(f) "\\.art$"))
	)
	boomflow_QTE_DeleteOutputs(workDir movePats)
	cmd = sprintf(nil "%s %%s" cmd)
	ok = boomflow_QTE_RunBatchWithTempDb("artwork" cmd "photoplot.log")
	boomflow_QTE_MoveOutputs(workDir asmNorm movePats)
	boomflow_QTE_MoveOutputs(designDir asmNorm movePats)
	boomflow_QTE_CleanTempParams(asmNorm)
	boomflow_QTE_ClearArtworkDir()
	errset(axlShell("unset ads_sdart") nil)
	errset(axlShell("unset noconfirm") nil)

	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(ok) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir) ","
		"\"films\":" boomflow_QTE_JsonStrList(targetFilms)
		"}"
	))
)
)

/* Helper: Read a string property from component or compdef cleanly. */
procedure( boomflow_QTE_CompProp(comp propNames)
let((found cProp dProp val)
	found = ""
	cProp = car(errset(comp->prop nil))
	dProp = car(errset(comp->compdef->prop nil))
	foreach(p propNames
		when(found == ""
			when(cProp
				val = car(errset(get(cProp p) nil))
				when(val && sprintf(nil "%s" val) != "" && sprintf(nil "%s" val) != "nil"
					found = sprintf(nil "%s" val)
				)
			)
			when(found == "" && dProp
				val = car(errset(get(dProp p) nil))
				when(val && sprintf(nil "%s" val) != "" && sprintf(nil "%s" val) != "nil"
					found = sprintf(nil "%s" val)
				)
			)
		)
	)
	found
)
)

procedure( boomflow_QTE_IsCompDnp(comp valStr)
let((dnpProp vUp)
	dnpProp = upperCase(boomflow_QTE_CompProp(comp '(DNP DNI NO_STUFF NOSTUFF NM DO_NOT_POPULATE BOM_IGNORE)))
	vUp = upperCase(if(stringp(valStr) then valStr else ""))
	if(member(dnpProp '("YES" "TRUE" "1" "DNP" "DNI" "NM" "NC" "NO_STUFF")) then
		t
	else
		if(member(vUp '("DNP" "DNI" "NC" "NM" "NO_STUFF" "NOSTUFF"))
			|| rexMatchp("DNP" vUp)
			|| rexMatchp("DNI" vUp)
			|| rexMatchp("DO NOT POPULATE" vUp) then
			t
		else
			nil
		)
	)
)
)

/* Helper: Accumulate bounding box [minX minY maxX maxY] from a bBox ((x0 y0) (x1 y1)) or point (x y). */
procedure( boomflow_QTE_AccumBBox(acc bBoxOrNil xyOrNil)
let((x0 y0 x1 y1 cur)
	cur = acc
	if(listp(bBoxOrNil) && listp(car(bBoxOrNil)) && listp(cadr(bBoxOrNil)) then
		x0 = float(caar(bBoxOrNil))
		y0 = float(cadar(bBoxOrNil))
		x1 = float(caadr(bBoxOrNil))
		y1 = float(cadadr(bBoxOrNil))
		if(cur then
			list(min(nth(0 cur) x0) min(nth(1 cur) y0) max(nth(2 cur) x1) max(nth(3 cur) y1))
		else
			list(x0 y0 x1 y1)
		)
	else
		if(listp(xyOrNil) && numberp(car(xyOrNil)) && numberp(cadr(xyOrNil)) then
			x0 = float(car(xyOrNil))
			y0 = float(cadr(xyOrNil))
			if(cur then
				list(min(nth(0 cur) x0) min(nth(1 cur) y0) max(nth(2 cur) x0) max(nth(3 cur) y0))
			else
				list(x0 y0 x0 y0)
			)
		else
			cur
		)
	)
)
)

/* Helper: Compute true SMT component body center in design units (matching Allegro plctxt -c).
   NEVER uses sym->bBox directly because sym->bBox includes floating RefDes/Value/Device text
   children, which shifts centroids by 0.5-50+ mm off the pads!
   Priority:
     1. PACKAGE GEOMETRY/BODY_CENTER (explicit pick-and-place centroid mark, non-text)
     2. PACKAGE GEOMETRY/PLACE_BOUND_<side> (then other side, non-text) -- matches plctxt -c
     3. Combined sym->pins pad bounding box (accurate even when origin is on Pin 1 or PLACE_BOUND is missing)
     4. PACKAGE GEOMETRY/ASSEMBLY_<side> (then other side, non-text shapes/lines)
     5. sym->xy (symbol origin) */
procedure( boomflow_QTE_GetSymbolBodyCenter(sym)
let((isMir prefPb prefAsm bcAcc pbPrefAcc pbAnyAcc asmPrefAcc asmAnyAcc pinAcc
     children ch lyr otype cbb cxy pins pin pbb pxy chosen xy)
	isMir = (car(errset(sym->isMirrored nil)) == t)
	prefPb = if(isMir then "PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM" else "PACKAGE GEOMETRY/PLACE_BOUND_TOP")
	prefAsm = if(isMir then "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" else "PACKAGE GEOMETRY/ASSEMBLY_TOP")

	bcAcc = nil
	pbPrefAcc = nil
	pbAnyAcc = nil
	asmPrefAcc = nil
	asmAnyAcc = nil
	children = or(car(errset(sym->children nil)) nil)
	foreach(ch children
		when(ch
			otype = lowerCase(sprintf(nil "%s" or(car(errset(ch->objType nil)) "")))
			unless(otype == "text"
				lyr = upperCase(sprintf(nil "%s" or(car(errset(ch->layer nil)) "")))
				cbb = car(errset(ch->bBox nil))
				cxy = car(errset(ch->xy nil))
				cond(
					(lyr == "PACKAGE GEOMETRY/BODY_CENTER"
						bcAcc = boomflow_QTE_AccumBBox(bcAcc cbb cxy)
					)
					(lyr == prefPb
						pbPrefAcc = boomflow_QTE_AccumBBox(pbPrefAcc cbb nil)
					)
					(rexMatchp("^PACKAGE GEOMETRY/PLACE_BOUND" lyr)
						pbAnyAcc = boomflow_QTE_AccumBBox(pbAnyAcc cbb nil)
					)
					(lyr == prefAsm
						asmPrefAcc = boomflow_QTE_AccumBBox(asmPrefAcc cbb nil)
					)
					(rexMatchp("^PACKAGE GEOMETRY/ASSEMBLY" lyr)
						asmAnyAcc = boomflow_QTE_AccumBBox(asmAnyAcc cbb nil)
					)
				)
			)
		)
	)

	chosen = or(bcAcc pbPrefAcc pbAnyAcc)
	unless(chosen
		pinAcc = nil
		pins = or(car(errset(sym->pins nil)) nil)
		foreach(pin pins
			when(pin
				pbb = car(errset(pin->bBox nil))
				pxy = car(errset(pin->xy nil))
				pinAcc = boomflow_QTE_AccumBBox(pinAcc pbb pxy)
			)
		)
		chosen = or(pinAcc asmPrefAcc asmAnyAcc)
	)

	if(chosen then
		list(((nth(0 chosen) + nth(2 chosen)) / 2.0) ((nth(1 chosen) + nth(3 chosen)) / 2.0))
	else
		xy = car(errset(sym->xy nil))
		if(listp(xy) && numberp(car(xy)) && numberp(cadr(xy)) then
			list(float(car(xy)) float(cadr(xy)))
		else
			list(0.0 0.0)
		)
	)
)
)

/* Helper: Dump all placed components with exact mm origin & true body center to JSON. */
procedure( boomflow_QTE_DumpComponentsJson(jsonPath)
let((dsn scale port comps firstItem cnt sym xy ctr cx cy ox oy rot side valStr fpStr isTh isDnp mpn mfr lcsc)
	dsn = car(errset(axlDBGetDesign() nil))
	scale = boomflow_QTE_ToMmScale()
	cnt = 0
	port = car(errset(outfile(jsonPath) nil))
	when(port && dsn
		fprintf(port "[")
		firstItem = t
		comps = or(car(errset(dsn->components nil)) nil)
		foreach(comp comps
			sym = car(errset(comp->symbol nil))
			when(sym && car(errset(comp->name nil))
				xy = car(errset(sym->xy nil))
				ox = if(listp(xy) then float(car(xy)) * scale else 0.0)
				oy = if(listp(xy) then float(cadr(xy)) * scale else 0.0)
				ctr = boomflow_QTE_GetSymbolBodyCenter(sym)
				cx = float(car(ctr)) * scale
				cy = float(cadr(ctr)) * scale
				rot = boomflow_QTE_ToFloat(car(errset(sym->rotation nil)) 0.0)
				side = if(car(errset(sym->isMirrored nil)) then "BOTTOM" else "TOP")
				valStr = boomflow_QTE_CompProp(comp '(VALUE Value value PART_VALUE))
				fpStr = or(car(errset(sym->name nil)) boomflow_QTE_CompProp(comp '(JEDEC_TYPE PCB_FOOTPRINT FOOTPRINT)) "")
				isTh = boomflow_QTE_CompHasThroughPin(comp)
				isDnp = boomflow_QTE_IsCompDnp(comp valStr)
				mpn = boomflow_QTE_CompProp(comp '(MPN PART_NUMBER MANUFACTURER_PART_NUMBER MFR_PN))
				mfr = boomflow_QTE_CompProp(comp '(MANUFACTURER MFR VENDOR))
				lcsc = boomflow_QTE_CompProp(comp '(LCSC LCSC_PART JLCPCB_PART SUPPLIER_PART LCSC_NO))

				unless(firstItem fprintf(port ","))
				firstItem = nil
				fprintf(port "{\"refdes\":%s,\"value\":%s,\"footprint\":%s,\"side\":%s,\"xMm\":%s,\"yMm\":%s,\"bodyCenterXMm\":%s,\"bodyCenterYMm\":%s,\"rotation\":%s,\"isThrough\":%s,\"dnp\":%s,\"mpn\":%s,\"manufacturer\":%s,\"lcscPart\":%s}"
					boomflow_QTE_JsonStr(comp->name)
					boomflow_QTE_JsonStr(valStr)
					boomflow_QTE_JsonStr(fpStr)
					boomflow_QTE_JsonStr(side)
					boomflow_QTE_JsonNum(ox)
					boomflow_QTE_JsonNum(oy)
					boomflow_QTE_JsonNum(cx)
					boomflow_QTE_JsonNum(cy)
					boomflow_QTE_JsonNum(rot)
					boomflow_QTE_JsonBool(isTh)
					boomflow_QTE_JsonBool(isDnp)
					boomflow_QTE_JsonStr(mpn)
					boomflow_QTE_JsonStr(mfr)
					boomflow_QTE_JsonStr(lcsc)
				)
				cnt++
			)
		)
		fprintf(port "]")
		close(port)
	)
	cnt
)
)

/* Step: Export SMT paste Gerbers, placement text, BOM reports, and structured JSON.
   smtFormat: "native" (paste + plctxt + report cbm), "jlcpcb" (paste + JSON for CSV), "both" (all). */
procedure( boomflow_QTE_Step_ExportSmt(smtDir pcbname @optional (gerberUnits "MILLIMETERS") (intPlaces 4) (decPlaces 4) (zeroSupp "leading") (suppEqual t) (smtFormat "both"))
prog((smtNorm workDir designPath designDir logDir gUnits iPl dPl zSupp sEq smtFmt doNative doJson
      pasteTop pasteBot pastePats pasteCmd pasteOk plctxtOk bomHtmlOk bomCsvOk
      plctxtDummy placeFile htmlFile csvFile compJsonPath compCnt)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	smtNorm = boomflow_QTE_StripTrailingSlash(smtDir)
	boomflow_QTE_EnsureDir(smtNorm)
	boomflow_QTE_CleanDirFiles(smtNorm)

	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	designPath = boomflow_QTE_DesignPath()
	designDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_DirOf(designPath))
	logDir = strcat(workDir "/LogFile")

	gUnits = if(stringp(gerberUnits) && gerberUnits != "" then upperCase(gerberUnits) else "MILLIMETERS")
	iPl = boomflow_QTE_ToInt(intPlaces 4)
	dPl = boomflow_QTE_ToInt(decPlaces 4)
	zSupp = if(stringp(zeroSupp) && zeroSupp != "" then lowerCase(zeroSupp) else "leading")
	sEq = boomflow_QTE_ToBool(suppEqual)
	smtFmt = if(stringp(smtFormat) && smtFormat != "" then lowerCase(smtFormat) else "both")
	unless(member(smtFmt '("native" "jlcpcb" "both"))
		smtFmt = "both"
	)
	doNative = (smtFmt != "jlcpcb")
	doJson = (smtFmt != "native")

	errset(axlShell("set noconfirm") nil)

	; Export paste mask films (dynamically located by suffix)
	pasteTop = boomflow_QTE_FilmBySuffix("PAST_TOP")
	pasteBot = boomflow_QTE_FilmBySuffix("PAST_BOTTOM")
	pasteOk = t
	if(pasteTop || pasteBot then
		pastePats = '()
		pasteCmd = "artwork"
		when(pasteTop
			pasteCmd = sprintf(nil "%s -f %s" pasteCmd pasteTop)
			pastePats = append1(pastePats strcat("^" boomflow_QTE_RegexEscape(pasteTop) "\\.art$"))
		)
		when(pasteBot
			pasteCmd = sprintf(nil "%s -f %s" pasteCmd pasteBot)
			pastePats = append1(pastePats strcat("^" boomflow_QTE_RegexEscape(pasteBot) "\\.art$"))
		)
		boomflow_QTE_SetArtworkDir(smtNorm)
		boomflow_QTE_WriteArtParam(workDir gUnits iPl dPl zSupp sEq)
		boomflow_QTE_WriteArtParam(smtNorm gUnits iPl dPl zSupp sEq)
		boomflow_QTE_DeleteOutputs(workDir pastePats)
		pasteCmd = sprintf(nil "%s %%s" pasteCmd)
		pasteOk = boomflow_QTE_RunBatchWithTempDb("artwork" pasteCmd "photoplot.log")
		boomflow_QTE_MoveOutputs(workDir smtNorm pastePats)
		boomflow_QTE_MoveOutputs(designDir smtNorm pastePats)
		boomflow_QTE_CleanTempParams(smtNorm)
		boomflow_QTE_ClearArtworkDir()
		errset(axlShell("unset ads_sdart") nil)
	else
		pasteOk = nil
	)

	; Native Allegro placement text + condensed BOM reports (via in-memory TempDb; never touches .brd)
	plctxtOk = nil
	bomHtmlOk = nil
	bomCsvOk = nil
	when(doNative
		plctxtDummy = strcat(smtNorm "/_boomflow_plctxt_out.brd")
		placeFile = strcat(smtNorm "/" pcbname "_place.txt")
		htmlFile = strcat(smtNorm "/" pcbname "_bom.html")
		csvFile = strcat(smtNorm "/" pcbname "_bom_raw.csv")
		plctxtOk = boomflow_QTE_RunBatchWithTempDb("plctxt" sprintf(nil "plctxt -c %%s \"%s\" \"%s\"" plctxtDummy placeFile) "plctxt.log")
		when(isFile(plctxtDummy) errset(deleteFile(plctxtDummy) nil))
		bomHtmlOk = boomflow_QTE_RunBatchWithTempDb("report" sprintf(nil "report -v cbm -H %%s \"%s\"" htmlFile) "report.log")
		bomCsvOk = boomflow_QTE_RunBatchWithTempDb("report" sprintf(nil "report -v cbm %%s \"%s\"" csvFile) "report.log")
	)

	errset(axlShell("unset noconfirm") nil)

	; Direct structured component JSON dump for Rust JLCPCB/Standard CPL & BOM CSV generation
	compJsonPath = ""
	compCnt = 0
	when(doJson
		compJsonPath = strcat(smtNorm "/_boomflow_components.json")
		compCnt = boomflow_QTE_DumpComponentsJson(compJsonPath)
	)

	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(compCnt > 0 || plctxtOk || bomHtmlOk || bomCsvOk || pasteOk) ","
		"\"smtFormat\":" boomflow_QTE_JsonStr(smtFmt) ","
		"\"pasteOk\":" boomflow_QTE_JsonBool(pasteOk) ","
		"\"plctxtOk\":" boomflow_QTE_JsonBool(plctxtOk) ","
		"\"bomHtmlOk\":" boomflow_QTE_JsonBool(bomHtmlOk) ","
		"\"bomCsvOk\":" boomflow_QTE_JsonBool(bomCsvOk) ","
		"\"componentsJsonPath\":" boomflow_QTE_JsonStr(compJsonPath) ","
		"\"componentCount\":" boomflow_QTE_JsonInt(compCnt) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir)
		"}"
	))
)
)

/* Step: Export Vector Fabrication Drawing PDF (<pcbname>_FAB_DRAWING.pdf) from the DRILL/FAB film. */
procedure( boomflow_QTE_Step_ExportFabPdf(outDir pcbname outlineClass)
prog((outNorm workDir designPath logDir members targetFilm ef outBase outPdf ok fSize curAcc uw)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	outNorm = boomflow_QTE_StripTrailingSlash(outDir)
	boomflow_QTE_EnsureDir(outNorm)

	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	designPath = boomflow_QTE_DesignPath()
	logDir = strcat(workDir "/LogFile")
	members = or(car(errset(axlGetParam("artwork")->groupMembers nil)) nil)

	; Locate the numbered *_DRILL or FAB_DRAWING artwork film
	targetFilm = nil
	foreach(ef members
		when(!targetFilm && (rexMatchp("^[0-9][0-9]_DRILL$" upperCase(ef)) || upperCase(ef) == "DRILL")
			targetFilm = ef
		)
	)
	unless(targetFilm
		foreach(ef members
			when(!targetFilm && (rexMatchp("FAB" upperCase(ef)) || rexMatchp("DRILL" upperCase(ef)))
				targetFilm = ef
			)
		)
	)
	unless(targetFilm
		; Create a dedicated in-memory FAB_DRAWING film (pdf_out reads it via TempDb without saving .brd)
		curAcc = boomflow_QTE_ToInt(car(errset(axlGetParam("paramDesign")->accuracy nil)) 2)
		uw = fix(boomflow_QTE_ToFloat(axlMKSConvert(6.0 "mil") 6.0) * expt(10 curAcc))
		targetFilm = "FAB_DRAWING"
		axlfcreate(targetFilm list(0 0 0 uw 0 1 0 0 0 0 0 0 0) boomflow_QTE_BuildFabFilmLayers(outlineClass))
	)

	outBase = strcat(outNorm "/" pcbname "_FAB_DRAWING")
	outPdf = strcat(outBase ".pdf")
	when(isFile(outPdf) errset(deleteFile(outPdf) nil))

	errset(axlShell("set noconfirm") nil)
	ok = boomflow_QTE_RunBatchWithTempDb("pdf_out" sprintf(nil "pdf_out %%s -o \"%s\" -f %s -r -p" outBase targetFilm) "pdf_out.log")
	errset(axlShell("unset noconfirm") nil)

	fSize = if(isFile(outPdf) then fileLength(outPdf) else 0)
	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(ok && fSize > 0) ","
		"\"file\":" boomflow_QTE_JsonStr(outPdf) ","
		"\"film\":" boomflow_QTE_JsonStr(targetFilm) ","
		"\"sizeBytes\":" boomflow_QTE_JsonInt(fSize) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir)
		"}"
	))
)
)

/* Snapshot existing PDF filenames in a directory (lowercased hash table). */
procedure( boomflow_QTE_SnapshotPdfFiles(dirNorm)
let((tbl)
	tbl = makeTable("qtePdfSnap" nil)
	when(isDir(dirNorm)
		foreach(fn or(getDirFiles(dirNorm) nil)
			when(rexMatchp("\\.[Pp][Dd][Ff]$" fn)
				tbl[lowerCase(fn)] = t
			)
		)
	)
	tbl
)
)

/* Normalize newly generated PDF filename (handles Allegro global filename affixes). */
procedure( boomflow_QTE_NormalizePdfOutput(dirNorm expectedPdf prevSnap)
let((found full)
	if(isFile(expectedPdf) then
		expectedPdf
	else
		found = nil
		when(isDir(dirNorm)
			foreach(fn or(getDirFiles(dirNorm) nil)
				when(!found && rexMatchp("\\.[Pp][Dd][Ff]$" fn) && !prevSnap[lowerCase(fn)]
					full = strcat(dirNorm "/" fn)
					when(isFile(full)
						found = full
					)
				)
			)
		)
		if(found then
			when(isFile(expectedPdf) errset(deleteFile(expectedPdf) nil))
			if(errset(renameFile(found expectedPdf) nil) && isFile(expectedPdf) then
				expectedPdf
			else
				found
			)
		else
			nil
		)
	)
)
)

/* Allocate a clean non-colliding temporary film name for custom PDF sheets. */
procedure( boomflow_QTE_AllocTempFilmName(baseHint usedTbl seqIdx)
let((tag cand)
	tag = boomflow_QTE_SanitizeLayerTag(baseHint)
	when(tag == "" tag = sprintf(nil "SHEET_%d" seqIdx))
	cand = tag
	when(usedTbl[upperCase(cand)]
		cand = strcat("PDF_" tag)
	)
	when(usedTbl[upperCase(cand)]
		cand = sprintf(nil "BF_PDF_%d" seqIdx)
	)
	while(usedTbl[upperCase(cand)]
		seqIdx++
		cand = sprintf(nil "BF_PDF_%d" seqIdx)
	)
	usedTbl[upperCase(cand)] = t
	cand
)
)

/* Step: Export Dual-Side / Custom-Layer PDF drawings (supports temporary custom-layer films,
   separate or merged multi-page PDF, styling flags, and per-sheet mirror metadata). */
procedure( boomflow_QTE_Step_ExportPdf(pdfDir pcbname pdfMode @optional (specPath "") (flagsStr "-r -p") (mergeSingle nil) (pdfCfgPath ""))
prog((pdfNorm workDir logDir mode flags cfgArg doMerge
      existingMembers usedFilmTbl tempFilms jobs outFiles mirrorFiles mirrorPages skippedSheets
      curAcc uw port raw line parts outStem srcKind targetOrLayers mirFlag
      resolvedFilm validLayers jobIdx adtFilm adbFilm allFilm
      okAll job film outBase outPdf prevSnap finalPdf mergedBase mergedPdf filmFlags cmd pageIdx)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	pdfNorm = boomflow_QTE_StripTrailingSlash(pdfDir)
	boomflow_QTE_EnsureDir(pdfNorm)
	boomflow_QTE_CleanDirFiles(pdfNorm)

	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	logDir = strcat(workDir "/LogFile")
	mode = lowerCase(if(stringp(pdfMode) && pdfMode != "" then pdfMode else "both"))
	flags = if(stringp(flagsStr) then flagsStr else "-r -p")
	doMerge = boomflow_QTE_ToBool(mergeSingle)
	cfgArg = if(stringp(pdfCfgPath) && pdfCfgPath != "" && isFile(axlOSSlash(pdfCfgPath)) then
		sprintf(nil " -c \"%s\"" axlOSSlash(pdfCfgPath))
	else
		""
	)

	existingMembers = or(car(errset(axlGetParam("artwork")->groupMembers nil)) nil)
	usedFilmTbl = makeTable("qtePdfUsedFilms" nil)
	foreach(ef existingMembers
		usedFilmTbl[upperCase(ef)] = t
	)
	tempFilms = '()
	jobs = '()
	skippedSheets = '()
	curAcc = boomflow_QTE_ToInt(car(errset(axlGetParam("paramDesign")->accuracy nil)) 2)
	uw = fix(boomflow_QTE_ToFloat(axlMKSConvert(6.0 "mil") 6.0) * expt(10 curAcc))

	if(stringp(specPath) && specPath != "" && isFile(axlOSSlash(specPath)) then
		jobIdx = 0
		port = car(errset(infile(axlOSSlash(specPath)) nil))
		when(port
			while(gets(raw port)
				line = boomflow_QTE_StripCrLf(raw)
				when(line != ""
					parts = boomflow_QTE_SplitChar(line "\t")
					when(length(parts) >= 4
						jobIdx++
						outStem = nth(0 parts)
						srcKind = upperCase(nth(1 parts))
						targetOrLayers = nth(2 parts)
						mirFlag = boomflow_QTE_ToBool(nth(3 parts))
						resolvedFilm = nil
						if(srcKind == "LAYERS" then
							validLayers = boomflow_QTE_FilterExistingLayers(parseString(targetOrLayers "|"))
							if(length(validLayers) > 0 then
								resolvedFilm = boomflow_QTE_AllocTempFilmName(outStem usedFilmTbl jobIdx)
								when(car(errset(axlfcreate(resolvedFilm list(0 0 0 uw 0 1 0 0 0 0 0 0 0) validLayers) nil))
									tempFilms = append1(tempFilms resolvedFilm)
								)
							else
								skippedSheets = append1(skippedSheets outStem)
							)
						else
							resolvedFilm = boomflow_QTE_FilmBySuffix(targetOrLayers)
							unless(resolvedFilm
								foreach(ef existingMembers
									when(!resolvedFilm && upperCase(ef) == upperCase(targetOrLayers)
										resolvedFilm = ef
									)
								)
							)
							unless(resolvedFilm
								skippedSheets = append1(skippedSheets outStem)
							)
						)
						when(resolvedFilm
							jobs = append1(jobs list(resolvedFilm strcat(pdfNorm "/" outStem) mirFlag outStem))
						)
					)
				)
			)
			close(port)
		)
	else
		adtFilm = boomflow_QTE_FilmBySuffix("ADT")
		adbFilm = boomflow_QTE_FilmBySuffix("ADB")
		allFilm = boomflow_QTE_FilmBySuffix("ALL")
		cond(
			(mode == "top"
				when(adtFilm jobs = append1(jobs list(adtFilm strcat(pdfNorm "/" pcbname "_ASM_TOP") nil "ASM_TOP")))
			)
			(mode == "bottom"
				when(adbFilm jobs = append1(jobs list(adbFilm strcat(pdfNorm "/" pcbname "_ASM_BOTTOM") nil "ASM_BOTTOM")))
			)
			(mode == "all_films"
				when(adtFilm jobs = append1(jobs list(adtFilm strcat(pdfNorm "/" pcbname "_ASM_TOP") nil "ASM_TOP")))
				when(adbFilm jobs = append1(jobs list(adbFilm strcat(pdfNorm "/" pcbname "_ASM_BOTTOM") nil "ASM_BOTTOM")))
				when(allFilm jobs = append1(jobs list(allFilm strcat(pdfNorm "/" pcbname "_ALL") nil "ALL")))
			)
			(t
				when(adtFilm jobs = append1(jobs list(adtFilm strcat(pdfNorm "/" pcbname "_ASM_TOP") nil "ASM_TOP")))
				when(adbFilm jobs = append1(jobs list(adbFilm strcat(pdfNorm "/" pcbname "_ASM_BOTTOM") nil "ASM_BOTTOM")))
			)
		)
	)

	when(length(jobs) == 0
		foreach(tf tempFilms
			let((fp)
				fp = car(errset(axlGetParam(strcat("artwork:" tf)) nil))
				when(fp errset(axlDeleteObject(fp) nil))
			)
		)
		return(boomflow_QTE_JsonErr("No valid PDF sheets or artwork films found for PDF export."))
	)

	errset(axlShell("set noconfirm") nil)
	okAll = t
	outFiles = '()
	mirrorFiles = '()
	mirrorPages = '()

	if(doMerge then
		mergedBase = strcat(pdfNorm "/" pcbname "_PDF")
		mergedPdf = strcat(mergedBase ".pdf")
		when(isFile(mergedPdf) errset(deleteFile(mergedPdf) nil))
		prevSnap = boomflow_QTE_SnapshotPdfFiles(pdfNorm)
		filmFlags = ""
		pageIdx = 0
		foreach(job jobs
			filmFlags = strcat(filmFlags sprintf(nil " -f %s" car(job)))
			when(caddr(job)
				mirrorPages = append1(mirrorPages pageIdx)
			)
			pageIdx++
		)
		cmd = sprintf(nil "pdf_out %%s -o \"%s\"%s %s%s" mergedBase filmFlags flags cfgArg)
		if(boomflow_QTE_RunBatchWithTempDb("pdf_out" cmd "pdf_out.log") then
			finalPdf = boomflow_QTE_NormalizePdfOutput(pdfNorm mergedPdf prevSnap)
			if(finalPdf then
				outFiles = append1(outFiles finalPdf)
			else
				okAll = nil
			)
		else
			okAll = nil
		)
	else
		foreach(job jobs
			film = car(job)
			outBase = cadr(job)
			mirFlag = caddr(job)
			outPdf = strcat(outBase ".pdf")
			when(isFile(outPdf) errset(deleteFile(outPdf) nil))
			prevSnap = boomflow_QTE_SnapshotPdfFiles(pdfNorm)
			cmd = sprintf(nil "pdf_out %%s -o \"%s\" -f %s %s%s" outBase film flags cfgArg)
			if(boomflow_QTE_RunBatchWithTempDb("pdf_out" cmd "pdf_out.log") then
				finalPdf = boomflow_QTE_NormalizePdfOutput(pdfNorm outPdf prevSnap)
				if(finalPdf then
					outFiles = append1(outFiles finalPdf)
					when(mirFlag
						mirrorFiles = append1(mirrorFiles finalPdf)
					)
				else
					okAll = nil
				)
			else
				okAll = nil
			)
		)
	)

	; Guaranteed cleanup of temporary in-memory PDF films (never pollutes user's artwork records!)
	foreach(tf tempFilms
		let((fp)
			fp = car(errset(axlGetParam(strcat("artwork:" tf)) nil))
			when(fp errset(axlDeleteObject(fp) nil))
		)
	)
	errset(axlShell("unset noconfirm") nil)

	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(okAll && length(outFiles) > 0) ","
		"\"merged\":" boomflow_QTE_JsonBool(doMerge) ","
		"\"exportedCount\":" boomflow_QTE_JsonInt(length(outFiles)) ","
		"\"files\":" boomflow_QTE_JsonStrList(outFiles) ","
		"\"mirrorFiles\":" boomflow_QTE_JsonStrList(mirrorFiles) ","
		"\"mirrorPages\":" boomflow_QTE_JsonIntList(mirrorPages) ","
		"\"skippedSheets\":" boomflow_QTE_JsonStrList(skippedSheets) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir)
		"}"
	))
)
)

/* Build a clean, collision-free AutoCAD DXF layer name (<= 30 chars, R12/R14 safe). */
procedure( boomflow_QTE_DxfLayerName(clsName subName usedTbl)
let((clsUp pfx subClean cand idx)
	clsUp = upperCase(clsName)
	pfx = cond(
		(clsUp == "BOARD GEOMETRY" "BG")
		(clsUp == "PACKAGE GEOMETRY" "PG")
		(clsUp == "REF DES" "RD")
		(clsUp == "COMPONENT VALUE" "CV")
		(clsUp == "DEVICE TYPE" "DT")
		(clsUp == "MANUFACTURING" "MFG")
		(clsUp == "DRAWING FORMAT" "DF")
		(clsUp == "VIA CLASS" "VIA")
		(clsUp == "ROUTE KEEPIN" "RKI")
		(clsUp == "ROUTE KEEPOUT" "RKO")
		(clsUp == "PACKAGE KEEPIN" "PKI")
		(clsUp == "PACKAGE KEEPOUT" "PKO")
		(clsUp == "VIA KEEPOUT" "VKO")
		(clsUp == "ANTI ETCH" "AE")
		(clsUp == "BOUNDARY" "BND")
		(clsUp == "RIGID FLEX" "RF")
		(clsUp == "ETCH" "ETCH")
		(clsUp == "PIN" "PIN")
		(t boomflow_QTE_SanitizeLayerTag(clsUp))
	)
	subClean = boomflow_QTE_SanitizeLayerTag(subName)
	when(strlen(pfx) > 6 pfx = substring(pfx 1 6))
	cand = strcat(pfx "_" subClean)
	when(strlen(cand) > 30 cand = substring(cand 1 30))
	idx = 1
	while(usedTbl[upperCase(cand)]
		idx++
		cand = strcat(substring(cand 1 min(27 strlen(cand))) sprintf(nil "_%d" idx))
	)
	usedTbl[upperCase(cand)] = t
	cand
)
)

/* Write an Allegro a2dxf .cnv file from an arbitrary list of CLASS/SUBCLASS strings. */
procedure( boomflow_QTE_WriteDxfCnv(cnvPath layerList holeLayer)
let((grouped clsOrder clsTbl usedDxf ly parts cls sub existingSubs outPort dxfName)
	clsOrder = '()
	clsTbl = makeTable("qteDxfCls" nil)
	usedDxf = makeTable("qteDxfUsed" nil)
	foreach(ly boomflow_QTE_FilterExistingLayers(layerList)
		parts = boomflow_QTE_SplitChar(ly "/")
		when(length(parts) >= 2
			cls = car(parts)
			sub = buildString(cdr(parts) "/")
			unless(clsTbl[cls]
				clsOrder = append1(clsOrder cls)
				clsTbl[cls] = '()
			)
			existingSubs = clsTbl[cls]
			unless(member(sub existingSubs)
				clsTbl[cls] = append1(existingSubs sub)
			)
		)
	)
	outPort = car(errset(outfile(cnvPath) nil))
	when(outPort
		fprintf(outPort "#This is the Layer Conversion File used for\n")
		fprintf(outPort "#exporting DXF data from Allegro/APD.\n\n")
		fprintf(outPort "#CLASS!            SUBCLASS!                           DXF_LAYER!\n\n")
		foreach(cls clsOrder
			fprintf(outPort "%s!\n" cls)
			foreach(sub clsTbl[cls]
				dxfName = if(stringp(holeLayer) && upperCase(strcat(cls "/" sub)) == upperCase(holeLayer) then
					progn(usedDxf["DRILL_HOLES"] = t "DRILL_HOLES")
				else
					boomflow_QTE_DxfLayerName(cls sub usedDxf)
				)
				fprintf(outPort "                   %s!                  %s!\n" sub dxfName)
			)
			fprintf(outPort "\n")
		)
		fprintf(outPort "#END\n")
		close(outPort)
	)
	length(clsOrder)
)
)

/* Step: Export Mechanical DXF (supports custom layers, modes: both/top/bottom/merged,
   custom units, R14/R12, optional drill/slot hole outlines, shape/pad fill). */
procedure( boomflow_QTE_Step_ExportDxf(dxfDir pcbname outlineClass includeCutout includePlaceBound @optional (specPath "") (dxfUnits "MM") (dxfRev "14") (includeDrillHoles t) (fillShapes t) (fillPads t))
prog((dxfNorm workDir logDir oClass incCut incPb uArg revArg incHoles fShapes fPads
      holeLayer createdShapes cnvPath okAll outFiles dxfJobs port raw line parts jobStem jobLayers
      side layers job dxfFile fillFlags fillVal cnvClasses)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	dxfNorm = boomflow_QTE_StripTrailingSlash(dxfDir)
	boomflow_QTE_EnsureDir(dxfNorm)
	boomflow_QTE_CleanDirFiles(dxfNorm)

	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	logDir = strcat(workDir "/LogFile")
	oClass = boomflow_QTE_ResolveOutlineClass(outlineClass)
	incCut = boomflow_QTE_ToBool(includeCutout)
	incPb = boomflow_QTE_ToBool(includePlaceBound)
	uArg = upperCase(if(stringp(dxfUnits) && dxfUnits != "" then dxfUnits else "MM"))
	unless(member(uArg '("MM" "MILS" "INCHES" "CM" "MICRONS"))
		uArg = "MM"
	)
	revArg = if(stringp(dxfRev) && dxfRev == "12" then "12" else "14")
	incHoles = boomflow_QTE_ToBool(includeDrillHoles)
	fShapes = boomflow_QTE_ToBool(fillShapes)
	fPads = boomflow_QTE_ToBool(fillPads)

	; Create temporary hole outline shapes ONLY when requested, tracking EXACT dbids for safe cleanup
	holeLayer = nil
	createdShapes = '()
	when(incHoles
		if(boomflow_QTE_EnsureNonConductorLayer("MANUFACTURING/BF_DXF_HOLES" nil) then
			holeLayer = "MANUFACTURING/BF_DXF_HOLES"
			errset(axlVisibleLayer(holeLayer nil) nil)
		else
			holeLayer = "REF DES/DISPLAY_TOP"
		)
		createdShapes = boomflow_QTE_DrawHolesTracked(holeLayer)
	)

	; Build DXF export job list: list of (outStem layerList)
	dxfJobs = '()
	if(stringp(specPath) && specPath != "" && isFile(axlOSSlash(specPath)) then
		port = car(errset(infile(axlOSSlash(specPath)) nil))
		when(port
			while(gets(raw port)
				line = boomflow_QTE_StripCrLf(raw)
				when(line != ""
					parts = boomflow_QTE_SplitChar(line "\t")
					when(length(parts) >= 2
						jobStem = car(parts)
						jobLayers = parseString(cadr(parts) "|")
						when(incHoles && holeLayer && length(createdShapes) > 0
							jobLayers = append1(jobLayers holeLayer)
						)
						dxfJobs = append1(dxfJobs list(jobStem jobLayers))
					)
				)
			)
			close(port)
		)
	else
		foreach(side '("TOP" "BOTTOM")
			layers = list(strcat("BOARD GEOMETRY/" oClass))
			when(incCut
				layers = append1(layers "BOARD GEOMETRY/CUTOUT")
			)
			layers = append(layers list(
				strcat("BOARD GEOMETRY/SILKSCREEN_" side)
				strcat("PACKAGE GEOMETRY/SILKSCREEN_" side)
			))
			when(incPb
				layers = append1(layers strcat("PACKAGE GEOMETRY/PLACE_BOUND_" side))
			)
			layers = append(layers list(
				strcat("REF DES/SILKSCREEN_" side)
				strcat("PIN/" side)
			))
			when(incHoles && holeLayer && length(createdShapes) > 0
				layers = append1(layers holeLayer)
			)
			dxfJobs = append1(dxfJobs list(strcat(pcbname "_" side) layers))
		)
	)

	fillVal = if(revArg == "12" then "0.05" else "0.001")
	fillFlags = ""
	when(fShapes
		fillFlags = strcat(fillFlags " -s " fillVal)
	)
	when(fPads
		fillFlags = strcat(fillFlags " -p " fillVal)
	)

	cnvPath = strcat(dxfNorm "/_boomflow_dxf.cnv")
	okAll = t
	outFiles = '()

	errset(progn(
		axlShell("set noconfirm")
		foreach(job dxfJobs
			jobStem = car(job)
			jobLayers = cadr(job)
			cnvClasses = boomflow_QTE_WriteDxfCnv(cnvPath jobLayers holeLayer)
			when(cnvClasses > 0
				dxfFile = strcat(dxfNorm "/" jobStem ".dxf")
				; Use TempDb (?noUnload nil) so a2dxf reads in-memory temporary hole outlines
				; without modifying the user's .brd file on disk!
				if(boomflow_QTE_RunBatchWithTempDb("a2dxf" sprintf(nil "a2dxf -$ -u %s -f %s%s \"%s\" \"%s\" %%s" uArg revArg fillFlags cnvPath dxfFile) "a2dxf.log") then
					outFiles = append1(outFiles dxfFile)
				else
					okAll = nil
				)
			)
			when(isFile(cnvPath) errset(deleteFile(cnvPath) nil))
		)
	) t)

	; Guaranteed cleanup of ONLY our temporary hole shapes (never touches user shapes!)
	when(isFile(cnvPath) errset(deleteFile(cnvPath) nil))
	boomflow_QTE_DeleteTrackedShapes(createdShapes)
	errset(axlShell("unset noconfirm") nil)

	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(okAll && length(outFiles) > 0) ","
		"\"files\":" boomflow_QTE_JsonStrList(outFiles) ","
		"\"holeShapesDrawn\":" boomflow_QTE_JsonInt(length(createdShapes)) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir)
		"}"
	))
)
)

/* Step: Export IPC-356 netlist into absolute ipcDir. */
procedure( boomflow_QTE_Step_ExportIpc(ipcDir pcbname)
prog((ipcNorm workDir designPath logDir outBase outFile ok)
	unless(axlDBGetDesign()
		return(boomflow_QTE_JsonErr("No design is open."))
	)
	ipcNorm = boomflow_QTE_StripTrailingSlash(ipcDir)
	boomflow_QTE_EnsureDir(ipcNorm)
	workDir = boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir())
	designPath = boomflow_QTE_DesignPath()
	logDir = strcat(workDir "/LogFile")
	outBase = strcat(ipcNorm "/" pcbname)
	outFile = strcat(outBase ".ipc")
	when(isFile(outFile) errset(deleteFile(outFile) nil))

	errset(axlShell("set noconfirm") nil)
	ok = boomflow_QTE_RunBatchWithTempDb("ipc356_out" sprintf(nil "ipc356_out %%s \"%s\"" outBase) "ipc356_out.log")
	errset(axlShell("unset noconfirm") nil)

	return(strcat(
		"{"
		"\"ok\":" boomflow_QTE_JsonBool(ok) ","
		"\"filePath\":" boomflow_QTE_JsonStr(outFile) ","
		"\"logDir\":" boomflow_QTE_JsonStr(logDir)
		"}"
	))
)
)

; =============================================================================
; Tracked Temporary Hole Drawing for DXF (Fixed Horizontal + Vertical Oval Slots)
; =============================================================================

procedure( boomflow_QTE_CloakDrawHolesRunner()
let((dsn piVal created sym pin padstack_ x y x_offset y_offset r rad cx cy dia w h sh lyr)
	piVal = 3.141592653589793
	created = '()
	lyr = or(when(boomflow_QTE_CloakState boomflow_QTE_CloakState->targetLayer) "REF DES/DISPLAY_TOP")
	dsn = car(errset(axlDBGetDesign() nil))
	when(dsn
		foreach(sym or(car(errset(dsn->symbols nil)) nil)
			foreach(pin or(car(errset(sym->pins nil)) nil)
				when(pin && car(errset(pin->isThrough nil))
					padstack_ = car(errset(pin->definition nil))
					when(padstack_ && listp(pin->xy)
						x = float(car(pin->xy))
						y = float(cadr(pin->xy))
						x_offset = if(listp(padstack_->drillOffset) then float(or(car(padstack_->drillOffset) 0.0)) else 0.0)
						y_offset = if(listp(padstack_->drillOffset) then float(or(cadr(padstack_->drillOffset) 0.0)) else 0.0)
						r = boomflow_QTE_ToFloat(pin->rotation 0.0)
						rad = piVal * r / 180.0
						cx = x + (x_offset * cos(rad) - y_offset * sin(rad))
						cy = y + (x_offset * sin(rad) + y_offset * cos(rad))
						sh = nil
						case(padstack_->holeType
							("circle_drill"
								dia = boomflow_QTE_ToFloat(padstack_->drillDiameter 0.0)
								when(dia > 0.0
									sh = boomflow_QTE_draw_circle(cx cy dia lyr)
								)
							)
							("oval_slot"
								w = boomflow_QTE_ToFloat(padstack_->drillSizeWidth 0.0)
								h = boomflow_QTE_ToFloat(padstack_->drillSizeHeight 0.0)
								when(w > 0.0 && h > 0.0
									sh = boomflow_QTE_draw_oval_slot(cx cy w h r lyr)
								)
							)
							("rectangle_slot"
								w = boomflow_QTE_ToFloat(padstack_->drillSizeWidth 0.0)
								h = boomflow_QTE_ToFloat(padstack_->drillSizeHeight 0.0)
								when(w > 0.0 && h > 0.0
									sh = boomflow_QTE_draw_rect_slot(cx cy w h r lyr)
								)
							)
						)
						when(sh
							if(listp(sh) then
								foreach(sItem sh
									when(sItem created = cons(sItem created))
								)
							else
								created = cons(sh created)
							)
						)
					)
				)
			)
		)
	)
	when(boomflow_QTE_CloakState
		boomflow_QTE_CloakState->createdShapes = created
	)
	created
)
)

procedure( boomflow_QTE_DrawHolesTracked(@optional (targetLayer "REF DES/DISPLAY_TOP"))
let((lyr created)
	lyr = if(stringp(targetLayer) && targetLayer != "" then targetLayer else "REF DES/DISPLAY_TOP")
	boomflow_QTE_CloakState = ncons(nil)
	boomflow_QTE_CloakState->targetLayer = lyr
	boomflow_QTE_CloakState->createdShapes = '()
	if(getd('axlDBCloak) then
		errset(axlDBCloak('boomflow_QTE_CloakDrawHolesRunner() '(shape)) nil)
	else
		boomflow_QTE_CloakDrawHolesRunner()
	)
	created = or(boomflow_QTE_CloakState->createdShapes '())
	boomflow_QTE_CloakState = nil
	created
)
)

procedure( boomflow_QTE_DeleteTrackedShapes(shapeList)
	when(shapeList
		boomflow_QTE_DeleteObjsBatched(shapeList)
	)
	t
)

/* Draw a circular hole outline as a shape on targetLayer. Returns created dbid. */
procedure( boomflow_QTE_draw_circle(x y dia @optional (targetLayer "REF DES/DISPLAY_TOP"))
let((mycirpath openSh res lyr)
	lyr = if(stringp(targetLayer) && targetLayer != "" then targetLayer else "REF DES/DISPLAY_TOP")
	mycirpath = axlPathStartCircle(list(x:y dia / 2.0) 0.0)
	openSh = car(errset(axlDBCreateOpenShape(mycirpath t lyr nil) nil))
	if(openSh then
		res = car(errset(axlDBCreateCloseShape(openSh) nil))
		or(res openSh)
	else
		nil
	)
)
)

/* Draw an oval (obround) slot outline cleanly for BOTH vertical (h >= w) and horizontal (w > h) slots! */
procedure( boomflow_QTE_draw_oval_slot(x y w h r @optional (targetLayer "REF DES/DISPLAY_TOP"))
let((piVal rad c s halfW halfStraight ll ul ur lr mypath openSh res lyr)
	lyr = if(stringp(targetLayer) && targetLayer != "" then targetLayer else "REF DES/DISPLAY_TOP")
	if(abs(w - h) < 1e-4 then
		boomflow_QTE_draw_circle(x y w lyr)
	else
		if(w > h then
			; Rotate 90 degrees and swap w/h so straight axis is always along local Y
			boomflow_QTE_draw_oval_slot(x y h w (r + 90.0) lyr)
		else
			piVal = 3.141592653589793
			rad = piVal * float(r) / 180.0
			c = cos(rad)
			s = sin(rad)
			halfW = float(w) / 2.0
			halfStraight = (float(h) - float(w)) / 2.0
			ll = ((x - halfW * c + halfStraight * s) : (y - halfW * s - halfStraight * c))
			ul = ((x - halfW * c - halfStraight * s) : (y - halfW * s + halfStraight * c))
			ur = ((x + halfW * c - halfStraight * s) : (y + halfW * s + halfStraight * c))
			lr = ((x + halfW * c + halfStraight * s) : (y + halfW * s - halfStraight * c))

			mypath = axlPathStart(list(ll))
			mypath = axlPathLine(mypath 0.0 ul)
			mypath = axlPathArcAngle(mypath 0.0 ur t 180)
			mypath = axlPathLine(mypath 0.0 lr)
			mypath = axlPathArcAngle(mypath 0.0 ll t 180)
			openSh = car(errset(axlDBCreateOpenShape(mypath t lyr nil) nil))
			if(openSh then
				res = car(errset(axlDBCreateCloseShape(openSh) nil))
				or(res openSh)
			else
				nil
			)
		)
	)
)
)

/* Draw a rectangular slot outline as a shape on targetLayer. Returns created dbid. */
procedure( boomflow_QTE_draw_rect_slot(x y w h r @optional (targetLayer "REF DES/DISPLAY_TOP"))
let((piVal rad c s halfW halfH ll ul ur lr mypath openSh res lyr)
	lyr = if(stringp(targetLayer) && targetLayer != "" then targetLayer else "REF DES/DISPLAY_TOP")
	piVal = 3.141592653589793
	rad = piVal * float(r) / 180.0
	c = cos(rad)
	s = sin(rad)
	halfW = float(w) / 2.0
	halfH = float(h) / 2.0
	ll = ((x - halfW * c + halfH * s) : (y - halfW * s - halfH * c))
	ul = ((x - halfW * c - halfH * s) : (y - halfW * s + halfH * c))
	ur = ((x + halfW * c - halfH * s) : (y + halfW * s + halfH * c))
	lr = ((x + halfW * c + halfH * s) : (y + halfW * s - halfH * c))
	mypath = axlPathStart(list(ll))
	mypath = axlPathLine(mypath 0.0 ul)
	mypath = axlPathLine(mypath 0.0 ur)
	mypath = axlPathLine(mypath 0.0 lr)
	mypath = axlPathLine(mypath 0.0 ll)
	openSh = car(errset(axlDBCreateOpenShape(mypath t lyr nil) nil))
	if(openSh then
		res = car(errset(axlDBCreateCloseShape(openSh) nil))
		or(res openSh)
	else
		nil
	)
)
)

; =============================================================================
; PCB Fab Drawing Kit (NVIDIA-Style Cross-Section, Stackup Table, HDI Drill Grid,
; Fabrication Notes, Board Dimensions, Title Block, Per-Film Legend & Tooling)
; =============================================================================

procedure( boomflow_QTE_SanitizeLayerTag(rawName)
let((s ch out i n)
	s = upperCase(sprintf(nil "%s" or(rawName "")))
	n = strlen(s)
	out = ""
	for(i 1 n
		ch = substring(s i 1)
		if(rexMatchp("^[A-Z0-9_]$" ch) then
			out = strcat(out ch)
		else
			out = strcat(out "_")
		)
	)
	when(strlen(out) > 22
		out = substring(out 1 22)
	)
	out
)
)

procedure( boomflow_QTE_TodayIsoDate()
let((raw parts monMap monStr dayStr yrStr)
	raw = or(car(errset(getCurrentTime() nil)) "")
	parts = parseString(raw " ")
	monMap = '(("Jan" "01") ("Feb" "02") ("Mar" "03") ("Apr" "04") ("May" "05") ("Jun" "06")
	           ("Jul" "07") ("Aug" "08") ("Sep" "09") ("Oct" "10") ("Nov" "11") ("Dec" "12"))
	if(length(parts) >= 4 then
		monStr = or(cadr(assoc(car(parts) monMap)) "01")
		dayStr = sprintf(nil "%02d" boomflow_QTE_ToInt(cadr(parts) 1))
		yrStr = nth(3 parts)
		strcat(yrStr "/" monStr "/" dayStr)
	else
		raw
	)
)
)

procedure( boomflow_QTE_EnsureNonConductorLayer(layerStr @optional (makeVisible t))
let((ok)
	ok = boomflow_QTE_LayerExists(layerStr)
	unless(ok
		errset(axlLayerCreateNonConductor(layerStr) nil)
		ok = boomflow_QTE_LayerExists(layerStr)
	)
	when(ok && makeVisible
		errset(axlVisibleLayer(layerStr t) nil)
	)
	ok
)
)

procedure( boomflow_QTE_SelectLayerNonSymObjs(layerStr)
	if(stringp(layerStr) && layerStr != "" then
		boomflow_QTE_MapNonSymObjs(boomflow_QTE_SelectLayersMap(list(layerStr)) layerStr)
	else
		'()
	)
)

procedure( boomflow_QTE_CountLayerNonSymObjs(layerStr)
	length(boomflow_QTE_SelectLayerNonSymObjs(layerStr))
)

procedure( boomflow_QTE_ClearLayerObjs(layerStr)
	boomflow_QTE_DeleteObjsBatched(boomflow_QTE_SelectLayerNonSymObjs(layerStr))
)

procedure( boomflow_QTE_AttachFilmExtras(layers filmName @optional (layerMap nil))
let((res tag filmSub lmap)
	res = layers
	tag = boomflow_QTE_SanitizeLayerTag(filmName)
	filmSub = strcat("DRAWING FORMAT/BF_FILM_" tag)
	lmap = if(layerMap then
		layerMap
	else
		boomflow_QTE_SelectLayersMap(list(
			"BOARD GEOMETRY/BF_TOOLING_CORNERS"
			"DRAWING FORMAT/BF_FILM_FRAME"
			filmSub
		))
	)
	when(boomflow_QTE_MapHasNonSym(lmap "BOARD GEOMETRY/BF_TOOLING_CORNERS")
		res = append1(res "BOARD GEOMETRY/BF_TOOLING_CORNERS")
	)
	when(boomflow_QTE_MapHasNonSym(lmap "DRAWING FORMAT/BF_FILM_FRAME")
		when(boomflow_QTE_MapHasNonSym(lmap filmSub)
			res = append1(res "DRAWING FORMAT/BF_FILM_FRAME")
			res = append1(res filmSub)
		)
	)
	res
)
)

procedure( boomflow_QTE_BuildTextBlockCache()
let((entries tb hDu wDu csDu pw)
	entries = '()
	for(i 1 64
		tb = car(errset(axlGetParam(sprintf(nil "paramTextBlock:%d" i)) nil))
		when(tb && tb->height && numberp(tb->height) && float(tb->height) > 0.0
			hDu = float(tb->height)
			wDu = boomflow_QTE_ToFloat(tb->width (hDu * 0.65))
			csDu = boomflow_QTE_ToFloat(tb->charSpace (hDu * 0.25))
			pw = boomflow_QTE_ToFloat(tb->photoWidth 0.0)
			entries = cons(list(sprintf(nil "%d" i) hDu wDu csDu pw) entries)
		)
	)
	reverse(entries)
)
)

/* Find the best matching existing text block for targetMm height without modifying user text blocks.
   Accepts optional pre-built tbCache from boomflow_QTE_BuildTextBlockCache().
   Returns list(tbIdStr heightDu widthDu charSpaceDu). */
procedure( boomflow_QTE_PickTextBlock(targetMm scale @optional (tbCache nil))
let((bestId bestDiff bestH bestW bestCs entries entry hDu wDu csDu hMm diff pw score)
	bestId = "1"
	bestDiff = 1.0e9
	bestH = targetMm / scale
	bestW = (targetMm * 0.65) / scale
	bestCs = (targetMm * 0.25) / scale
	entries = if(tbCache then tbCache else boomflow_QTE_BuildTextBlockCache())
	foreach(entry entries
		hDu = nth(1 entry)
		wDu = nth(2 entry)
		csDu = nth(3 entry)
		pw = nth(4 entry)
		hMm = hDu * scale
		diff = abs(hMm - float(targetMm))
		; Slight preference for text blocks with non-zero photoWidth (clean Gerber strokes)
		score = if(pw > 0.0 then diff else diff + 0.08)
		when(score < bestDiff
			bestDiff = score
			bestId = nth(0 entry)
			bestH = hDu
			bestW = wDu
			bestCs = csDu
		)
	)
	list(bestId bestH bestW bestCs)
)
)

procedure( boomflow_QTE_DrawLine(x0 y0 x1 y1 lw layer)
let((res)
	res = car(errset(axlDBCreateLine(list(float(x0):float(y0) float(x1):float(y1)) float(lw) layer) nil))
	if(res then 1 else 0)
)
)

procedure( boomflow_QTE_DrawRectOutline(x0 y0 x1 y1 lw layer)
let((pth res)
	pth = axlPathStart(list(float(x0):float(y0)))
	pth = axlPathLine(pth float(lw) float(x1):float(y0))
	pth = axlPathLine(pth float(lw) float(x1):float(y1))
	pth = axlPathLine(pth float(lw) float(x0):float(y1))
	pth = axlPathLine(pth float(lw) float(x0):float(y0))
	res = car(errset(axlDBCreatePath(pth layer) nil))
	if(res then 1 else 0)
)
)

procedure( boomflow_QTE_DrawPolyOutline(pts lw layer)
let((pth firstPt res)
	if(!listp(pts) || length(pts) < 3 then
		0
	else
		firstPt = car(pts)
		pth = axlPathStart(list(float(car(firstPt)):float(cadr(firstPt))))
		foreach(pt cdr(pts)
			pth = axlPathLine(pth float(lw) float(car(pt)):float(cadr(pt)))
		)
		pth = axlPathLine(pth float(lw) float(car(firstPt)):float(cadr(firstPt)))
		res = car(errset(axlDBCreatePath(pth layer) nil))
		if(res then 1 else 0)
	)
)
)

procedure( boomflow_QTE_DrawFilledPoly(pts layer)
let((pth firstPt res)
	if(!listp(pts) || length(pts) < 3 then
		0
	else
		firstPt = car(pts)
		pth = axlPathStart(list(float(car(firstPt)):float(cadr(firstPt))))
		foreach(pt cdr(pts)
			pth = axlPathLine(pth 0.0 float(car(pt)):float(cadr(pt)))
		)
		pth = axlPathLine(pth 0.0 float(car(firstPt)):float(cadr(firstPt)))
		res = car(errset(axlDBCreateShape(pth t layer nil nil) nil))
		if(res then 1 else 0)
	)
)
)

procedure( boomflow_QTE_DrawUnfilledPoly(pts layer)
let((pth firstPt res)
	if(!listp(pts) || length(pts) < 3 then
		0
	else
		firstPt = car(pts)
		pth = axlPathStart(list(float(car(firstPt)):float(cadr(firstPt))))
		foreach(pt cdr(pts)
			pth = axlPathLine(pth 0.0 float(car(pt)):float(cadr(pt)))
		)
		pth = axlPathLine(pth 0.0 float(car(firstPt)):float(cadr(firstPt)))
		res = car(errset(axlDBCreateShape(pth nil layer nil nil) nil))
		if(res then 1 else 0)
	)
)
)

procedure( boomflow_QTE_BuildColorCache()
let((palette rgb)
	palette = '()
	for(i 1 192
		rgb = car(errset(axlColorGet(i) nil))
		when(listp(rgb) && length(rgb) >= 3
			palette = cons(list(i float(nth(0 rgb)) float(nth(1 rgb)) float(nth(2 rgb))) palette)
		)
	)
	reverse(palette)
)
)

procedure( boomflow_QTE_FindClosestColorIdx(tr tg tb @optional (palette nil))
let((bestIdx bestDist pal entry dr dg db dist)
	bestIdx = nil
	bestDist = 1.0e12
	pal = if(palette then palette else boomflow_QTE_BuildColorCache())
	foreach(entry pal
		dr = nth(1 entry) - float(tr)
		dg = nth(2 entry) - float(tg)
		db = nth(3 entry) - float(tb)
		dist = dr * dr + dg * dg + db * db
		when(dist < bestDist
			bestDist = dist
			bestIdx = nth(0 entry)
		)
	)
	bestIdx
)
)

procedure( boomflow_QTE_SetLayerColor(layerStr tr tg tb @optional (makeVisible t) (palette nil))
let((lp idx)
	lp = car(errset(axlLayerGet(layerStr) nil))
	idx = boomflow_QTE_FindClosestColorIdx(tr tg tb palette)
	when(lp && idx
		lp->color = idx
		when(makeVisible
			lp->visible = t
		)
		errset(axlLayerSet(lp) nil)
	)
	t
)
)

/* Single source of truth for all BoomFlow-owned Fabrication Drawing subclasses (used by
   both ClearFabDrawing and PlaceFabDrawing so layer lists never drift out of sync). */
procedure( boomflow_QTE_AllFabClearLayers()
let((layers sub)
	layers = append(
		boomflow_QTE_FabDrawingLayerNames()
		list("BOARD GEOMETRY/BF_TOOLING_CORNERS" "DRAWING FORMAT/BF_FILM_FRAME")
	)
	foreach(sub or(car(errset(axlSubclasses("DRAWING FORMAT") nil)) nil)
		when(rexMatchp("^BF_FILM_" upperCase(sub)) && upperCase(sub) != "BF_FILM_FRAME"
			layers = append1(layers strcat("DRAWING FORMAT/" sub))
		)
	)
	layers
)
)

/* Single source of truth for enabled Fab Drawing module layer & RGB color specifications.
   Each entry is list(layerStr r g b) or list(layerStr nil) when default layer color is kept. */
procedure( boomflow_QTE_BuildFabLayerSpecs(fDims fTool fXsec fStack fDrillSummary fNotes fTitle fFrame)
let((specs)
	specs = '()
	when(fDims
		specs = append1(specs list("MANUFACTURING/BF_FAB_DIMS" 220 155 0))
	)
	when(fTool
		specs = append1(specs list("BOARD GEOMETRY/BF_TOOLING_CORNERS" 245 170 50))
	)
	when(fXsec
		specs = append(specs list(
			list("MANUFACTURING/XSECTION_CHART" 0 175 0)
			list("MANUFACTURING/BF_XSEC_VIAS" 215 170 0)
			list("MANUFACTURING/BF_XSEC_TEXT" 0 170 220)
		))
	)
	when(fStack
		specs = append1(specs list("MANUFACTURING/BF_STACKUP_TABLE" 0 175 130))
	)
	when(fDrillSummary
		specs = append1(specs list("MANUFACTURING/BF_DRILL_SUMMARY" 0 175 95))
	)
	when(fNotes
		specs = append1(specs list("MANUFACTURING/BF_FAB_NOTES" 65 145 225))
	)
	when(fTitle
		specs = append1(specs list("MANUFACTURING/BF_TITLE_BLOCK" 0 160 220))
	)
	when(fFrame
		specs = append1(specs list("DRAWING FORMAT/BF_SHEET_FRAME" 130 145 160))
	)
	specs
)
)

procedure( boomflow_QTE_DrawVerticalCenteredText(str cx yBase tbId layer)
let((orient res txtDb ext tx0 tx1 dx cleanStr)
	cleanStr = sprintf(nil "%s" or(str ""))
	if(cleanStr == "" then
		0
	else
		orient = make_axlTextOrientation(?textBlock tbId ?rotation 90.0 ?mirrored nil ?justify "left")
		res = car(errset(axlDBCreateText(cleanStr list(float(cx) float(yBase)) orient layer nil) nil))
		txtDb = if(listp(res) then car(res) else res)
		when(listp(txtDb) txtDb = car(txtDb))
		when(txtDb
			ext = car(errset(txtDb->bBox nil))
			when(ext && listp(car(ext)) && listp(cadr(ext))
				tx0 = float(caar(ext))
				tx1 = float(caadr(ext))
				dx = float(cx) - ((tx0 + tx1) * 0.5)
				when(abs(dx) > 0.001
					errset(axlTransformObject(txtDb ?move list(dx 0.0)) nil)
				)
			)
		)
		if(txtDb then 1 else 0)
	)
)
)

procedure( boomflow_QTE_DrawText(str x y tbId rot justify layer)
let((orient res cleanStr)
	cleanStr = sprintf(nil "%s" or(str ""))
	if(cleanStr == "" then
		0
	else
		orient = make_axlTextOrientation(?textBlock tbId ?rotation float(rot) ?mirrored nil ?justify justify)
		res = car(errset(axlDBCreateText(cleanStr list(float(x) float(y)) orient layer nil) nil))
		if(res then 1 else 0)
	)
)
)

procedure( boomflow_QTE_TruncateText(str maxChars)
let((s)
	s = sprintf(nil "%s" or(str ""))
	if(strlen(s) <= maxChars then
		s
	else
		if(maxChars > 3 then
			strcat(substring(s 1 (maxChars - 2)) "..")
		else
			substring(s 1 maxChars)
		)
	)
)
)

/* Wrap a paragraph into lines of at most maxChars characters (word boundary aware). */
procedure( boomflow_QTE_WrapText(str maxChars)
let((words lines cur w cand)
	words = parseString(sprintf(nil "%s" or(str "")) " ")
	lines = '()
	cur = ""
	foreach(w words
		if(cur == "" then
			cur = w
		else
			cand = strcat(cur " " w)
			if(strlen(cand) <= maxChars then
				cur = cand
			else
				lines = append1(lines cur)
				cur = w
			)
		)
	)
	when(cur != ""
		lines = append1(lines cur)
	)
	if(lines then lines else list(""))
)
)

/* Draw one via symbol in Cross Section Chart as a single crisp filled shape (NVIDIA style):
   - Mechanical through / buried: 12-vertex I-beam shape with top & bottom pads 100% FLUSH
     with start/end copper layer bands [cuBotY, cuTopY] -- zero overhang!
   - Laser microvia: 4-vertex directional tapered trapezoid shape flush with start/end copper bands. */
procedure( boomflow_QTE_DrawChartVia(cx sIdx eIdx isLaser cuTopY cuBotY numCu mmToDu layer)
let((yTop yTopBot yBotTop yBot barrelHalf padHalf topHalf botHalf halfCu cnt)
	cnt = 0
	yTop = cuTopY[sIdx]
	yTopBot = cuBotY[sIdx]
	yBotTop = cuTopY[eIdx]
	yBot = cuBotY[eIdx]
	when(yTop && yTopBot && yBotTop && yBot
		halfCu = float(numCu) / 2.0
		if(isLaser then
			topHalf = 1.85 * mmToDu
			botHalf = 1.15 * mmToDu
			; Bottom-half laser microvias drill upward from bottom (wider at bottom, narrower at top)
			when(float(sIdx) > halfCu
				let((tmp)
					tmp = topHalf
					topHalf = botHalf
					botHalf = tmp
				)
			)
			cnt = cnt + boomflow_QTE_DrawFilledPoly(
				list(
					list(cx - topHalf yTop)
					list(cx + topHalf yTop)
					list(cx + botHalf yBot)
					list(cx - botHalf yBot)
				)
				layer
			)
		else
			padHalf = 1.90 * mmToDu
			barrelHalf = 1.12 * mmToDu
			if(yTopBot > yBotTop then
				; Clean single 12-vertex I-beam polygon flush with start & end copper layers
				cnt = cnt + boomflow_QTE_DrawFilledPoly(
					list(
						list(cx - padHalf yTop)
						list(cx + padHalf yTop)
						list(cx + padHalf yTopBot)
						list(cx + barrelHalf yTopBot)
						list(cx + barrelHalf yBotTop)
						list(cx + padHalf yBotTop)
						list(cx + padHalf yBot)
						list(cx - padHalf yBot)
						list(cx - padHalf yBotTop)
						list(cx - barrelHalf yBotTop)
						list(cx - barrelHalf yTopBot)
						list(cx - padHalf yTopBot)
					)
					layer
				)
			else
				cnt = cnt + boomflow_QTE_DrawFilledPoly(
					list(
						list(cx - padHalf yTop)
						list(cx + padHalf yTop)
						list(cx + padHalf yBot)
						list(cx - padHalf yBot)
					)
					layer
				)
			)
		)
	)
	cnt
)
)

/* Module 1: NVIDIA-style DESIGN CROSS SECTION CHART (pure geometry emitter; layers prepared by orchestrator).
   - MANUFACTURING/XSECTION_CHART (Green): Filled copper bands + unfilled dielectric polygons
   - MANUFACTURING/BF_XSEC_VIAS   (Gold):  Filled I-beam mechanical vias & directional laser cones
   - MANUFACTURING/BF_XSEC_TEXT   (Cyan):  Centered vertical span labels, layer labels & title
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawXSectionChart(originX topY etchSubs xs spansList stackedCombos totalThickMm scale @optional (tbCache nil))
let((layer viaLayer txtLayer mmToDu lwThin tbLbl tbTitle lblCharStep numCu bands
     row rName rKind rMat rThickMm cuIdx bandH totalH
     colStep leftPad rightPad gapStack shownStacks
     numSpans numStacks stackZoneW bodyW x0 x1 yTop yBot curY
     cuTopY cuBotY cuMidY cuNames cx cnt titleY subY maxLblLen xRight stackLbl)
	layer = "MANUFACTURING/XSECTION_CHART"
	viaLayer = "MANUFACTURING/BF_XSEC_VIAS"
	txtLayer = "MANUFACTURING/BF_XSEC_TEXT"

	mmToDu = 1.0 / scale
	lwThin = 0.14 * mmToDu
	tbLbl = boomflow_QTE_PickTextBlock(1.8 scale tbCache)
	tbTitle = boomflow_QTE_PickTextBlock(2.5 scale tbCache)
	lblCharStep = max(1.1 * mmToDu (caddr(tbLbl) + cadddr(tbLbl)))
	cnt = 0

	numCu = length(or(etchSubs nil))
	when(numCu < 2 numCu = 2)

	; Build visual stack bands from axlGetXSection (top to bottom), skipping SURFACE/AIR
	bands = '()
	cuIdx = 0
	foreach(row or(xs nil)
		when(listp(row)
			rName = or(car(row) "")
			rKind = upperCase(or(cadr(row) ""))
			rMat = upperCase(or(caddr(row) ""))
			rThickMm = boomflow_QTE_ParseThicknessMm(cadddr(row))
			unless(rKind == "SURFACE"
				cond(
					(rKind == "CONDUCTOR" || rKind == "PLANE"
						cuIdx++
						bandH = max(0.85 min(1.8 (0.85 + rThickMm * 14.0)))
						bands = append1(bands list("CU" cuIdx rName bandH rThickMm))
					)
					(rexMatchp("SOLDER" rMat)
						bands = append1(bands list("SM" 0 "SM" 0.70 rThickMm))
					)
					(t
						bandH = max(2.4 min(20.0 if(rThickMm > 0.0 then rThickMm * 28.0 else 3.2)))
						bands = append1(bands list("DIEL" 0 rMat bandH rThickMm))
					)
				)
			)
		)
	)
	; Fallback when design has no xsection rows configured
	when(!bands
		let((ci)
			ci = 0
			foreach(sub or(etchSubs nil)
				ci++
				bands = append1(bands list("CU" ci sub 1.2 0.035))
				when(ci < numCu
					bands = append1(bands list("DIEL" 0 "FR-4" 4.5 0.2))
				)
			)
		)
	)

	totalH = 0.0
	foreach(b bands
		totalH = totalH + nth(3 b)
	)

	; Cap stacked combos shown at 10 for crisp readability & compact width
	shownStacks = '()
	let((sc)
		sc = 0
		foreach(st or(stackedCombos nil)
			when(sc < 10
				sc++
				shownStacks = append1(shownStacks st)
			)
		)
	)

	numSpans = max(1 length(or(spansList nil)))
	numStacks = length(shownStacks)
	colStep = 5.0 * mmToDu
	leftPad = 6.5 * mmToDu
	rightPad = 6.5 * mmToDu
	gapStack = if(numStacks > 0 then 8.0 * mmToDu else 0.0)
	stackZoneW = if(numStacks > 0 then max(float(numStacks) * colStep (12.0 * lblCharStep)) else 0.0)
	bodyW = max(112.0 * mmToDu (leftPad + float(numSpans) * colStep + gapStack + stackZoneW + rightPad))

	x0 = float(originX)
	x1 = x0 + bodyW
	; Leave ~14mm headroom above top border for rotated 90-deg drill span labels ("1-10", "1-2", ...)
	yTop = float(topY) - 14.0 * mmToDu
	yBot = yTop - totalH * mmToDu

	; Draw horizontal layer bands from top to bottom as NVIDIA-style shapes (filled CU, unfilled DIEL/SM)
	cuTopY = makeTable("qteCuTop" nil)
	cuBotY = makeTable("qteCuBot" nil)
	cuMidY = makeTable("qteCuMid" nil)
	cuNames = makeTable("qteCuName" nil)
	curY = yTop
	maxLblLen = 4
	foreach(b bands
		let((bType bIdx bName bH bNextY rectPts)
			bType = nth(0 b)
			bIdx = nth(1 b)
			bName = nth(2 b)
			bH = nth(3 b) * mmToDu
			bNextY = curY - bH
			rectPts = list(list(x0 bNextY) list(x1 bNextY) list(x1 curY) list(x0 curY))
			if(bType == "CU" then
				cuTopY[bIdx] = curY
				cuBotY[bIdx] = bNextY
				cuMidY[bIdx] = (curY + bNextY) * 0.5
				cuNames[bIdx] = bName
				cnt = cnt + boomflow_QTE_DrawFilledPoly(rectPts layer)
				; Right-side cyan layer label: "L1 (TOP)", "L2", ..., "L10 (BOTTOM)"
				let((lbl)
					lbl = if(upperCase(bName) == sprintf(nil "L%d" bIdx) then
						sprintf(nil "L%d" bIdx)
					else
						sprintf(nil "L%d (%s)" bIdx boomflow_QTE_TruncateText(bName 10))
					)
					when(strlen(lbl) > maxLblLen maxLblLen = strlen(lbl))
					cnt = cnt + boomflow_QTE_DrawText(lbl (x1 + 2.2 * mmToDu) (cuMidY[bIdx] - cadr(tbLbl) * 0.45) car(tbLbl) 0.0 "left" txtLayer)
				)
			else
				cnt = cnt + boomflow_QTE_DrawRectOutline(x0 bNextY x1 curY lwThin layer)
			)
			curY = bNextY
		)
	)

	; Left section: Individual drill spans with pixel-exact centered vertical labels above top border
	cx = x0 + leftPad
	foreach(sp or(spansList nil)
		let((sIdx eIdx isLaser spanLbl)
			sIdx = nth(0 sp)
			eIdx = nth(1 sp)
			isLaser = nth(6 sp)
			spanLbl = sprintf(nil "%d-%d" sIdx eIdx)
			cnt = cnt + boomflow_QTE_DrawVerticalCenteredText(spanLbl cx (yTop + 2.2 * mmToDu) car(tbLbl) txtLayer)
			cnt = cnt + boomflow_QTE_DrawChartVia(cx sIdx eIdx isLaser cuTopY cuBotY numCu mmToDu viaLayer)
			cx = cx + colStep
		)
	)

	; Right section: Auto-detected Stacked Microvia Combinations (NVIDIA style)
	when(numStacks > 0
		cx = cx + gapStack
		stackLbl = if((float(numStacks) * colStep + rightPad) >= (12.0 * lblCharStep) then "STACKED VIAS" else "STACKED")
		cnt = cnt + boomflow_QTE_DrawText(stackLbl (cx - 1.5 * mmToDu) (yTop + 2.5 * mmToDu) car(tbLbl) 0.0 "left" txtLayer)
		foreach(combo shownStacks
			foreach(seg combo
				cnt = cnt + boomflow_QTE_DrawChartVia(cx car(seg) cadr(seg) caddr(seg) cuTopY cuBotY numCu mmToDu viaLayer)
			)
			cx = cx + colStep
		)
	)

	; Centered underlined cyan bottom title + summary subtitle
	titleY = yBot - 6.0 * mmToDu
	subY = yBot - 10.2 * mmToDu
	cnt = cnt + boomflow_QTE_DrawText("DESIGN CROSS SECTION CHART" ((x0 + x1) * 0.5) titleY car(tbTitle) 0.0 "center" txtLayer)
	cnt = cnt + boomflow_QTE_DrawLine(((x0 + x1) * 0.5 - 32.0 * mmToDu) (titleY - 0.7 * mmToDu) ((x0 + x1) * 0.5 + 32.0 * mmToDu) (titleY - 0.7 * mmToDu) lwThin txtLayer)
	cnt = cnt + boomflow_QTE_DrawText(
		sprintf(nil "%d-LAYER %s STACKUP  |  NOMINAL %.3f mm (%.1f mil)"
			numCu
			if(numStacks > 0 || length(or(spansList nil)) > 1 then "HDI" else "PCB")
			totalThickMm
			(totalThickMm / 0.0254)
		)
		((x0 + x1) * 0.5) subY car(tbLbl) 0.0 "center" txtLayer
	)

	xRight = x1 + 3.0 * mmToDu + float(maxLblLen) * lblCharStep
	list(cnt x0 (subY - 2.0 * mmToDu) xRight float(topY))
)
)

/* Module 2: Detailed Vector Stackup Specification Table on MANUFACTURING/BF_STACKUP_TABLE
   (pure geometry emitter; layer prepared by orchestrator).
   Automatically stretches column widths to match targetWidthDu so Left Column aligns flush.
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawStackupTable(originX topY xs etchSubs totalThickMm designUnits scale @optional (targetWidthDu 0.0) (tbCache nil))
let((layer mmToDu lwThin lwBold tbHdr tbCell charStep rowH hdrH
     colChars colWs colXs naturalW extraW totalW x0 x1 yCur rows row rName rKind rMat rThickMm rDk rDf rNeg
     layerMaxChars matMaxChars footerStr footerMaxChars
     cuNum typeTag dkStr dfStr cnt yBot)
	layer = "MANUFACTURING/BF_STACKUP_TABLE"

	mmToDu = 1.0 / scale
	lwThin = 0.14 * mmToDu
	lwBold = 0.22 * mmToDu
	tbHdr = boomflow_QTE_PickTextBlock(2.3 scale tbCache)
	tbCell = boomflow_QTE_PickTextBlock(1.85 scale tbCache)
	charStep = max(1.1 * mmToDu (caddr(tbCell) + cadddr(tbCell)))
	rowH = max(4.2 * mmToDu (cadr(tbCell) * 2.15))
	hdrH = max(5.6 * mmToDu (cadr(tbHdr) * 2.20))
	cnt = 0

	; Base column character capacities: #, LAYER, TYPE, MATERIAL, THK(mm), THK(mil), Dk, Df
	colChars = '(4 11 10 22 8 8 6 7)
	colWs = '()
	naturalW = 0.0
	foreach(cc colChars
		let((cw)
			cw = float(cc) * charStep + 2.2 * mmToDu
			colWs = append1(colWs cw)
			naturalW = naturalW + cw
		)
	)

	; Gently stretch columns to fill targetWidthDu when wider than naturalW
	extraW = max(0.0 (float(targetWidthDu) - naturalW))
	when(extraW > 0.5 * mmToDu
		let((weights newWs wi)
			weights = '(0.03 0.16 0.09 0.44 0.09 0.09 0.05 0.05)
			newWs = '()
			wi = 0
			foreach(cw colWs
				newWs = append1(newWs (cw + extraW * nth(wi weights)))
				wi++
			)
			colWs = newWs
		)
	)

	colXs = '()
	x0 = float(originX)
	totalW = 0.0
	foreach(cw colWs
		colXs = append1(colXs (x0 + totalW))
		totalW = totalW + cw
	)
	x1 = x0 + totalW

	layerMaxChars = max(10 fix((nth(1 colWs) - 2.2 * mmToDu) / charStep))
	matMaxChars = max(18 fix((nth(3 colWs) - 2.2 * mmToDu) / charStep))

	; Build display rows
	rows = '()
	cuNum = 0
	foreach(row or(xs nil)
		when(listp(row)
			rName = or(car(row) "")
			rKind = upperCase(or(cadr(row) ""))
			rMat = or(caddr(row) "")
			rThickMm = boomflow_QTE_ParseThicknessMm(cadddr(row))
			rDk = boomflow_QTE_ToFloat(nth(6 row) 0.0)
			rDf = boomflow_QTE_ToFloat(nth(9 row) 0.0)
			unless(rKind == "SURFACE"
				rNeg = nil
				if(rKind == "CONDUCTOR" || rKind == "PLANE" then
					cuNum++
					rNeg = boomflow_QTE_IsEtchNegative(rName)
					typeTag = if(rNeg then "PLANE(-)" else if(rKind == "PLANE" then "PLANE(+)" else "SIGNAL"))
					rows = append1(rows list(
						sprintf(nil "L%d" cuNum)
						boomflow_QTE_TruncateText(rName layerMaxChars)
						typeTag
						boomflow_QTE_TruncateText(rMat matMaxChars)
						sprintf(nil "%.4f" rThickMm)
						sprintf(nil "%.2f" (rThickMm / 0.0254))
						"-" "-"
					))
				else
					dkStr = if(rDk > 0.0 then sprintf(nil "%.2f" rDk) else "-")
					dfStr = if(rDf > 0.0 then sprintf(nil "%.4f" rDf) else "-")
					rows = append1(rows list(
						"-"
						boomflow_QTE_TruncateText(if(rexMatchp("SOLDER" upperCase(rMat)) then "SOLDERMASK" else "DIELECTRIC") layerMaxChars)
						if(rexMatchp("CORE" upperCase(rMat)) then "CORE" else if(rexMatchp("SOLDER" upperCase(rMat)) then "MASK" else "PREPREG"))
						boomflow_QTE_TruncateText(rMat matMaxChars)
						sprintf(nil "%.4f" rThickMm)
						sprintf(nil "%.2f" (rThickMm / 0.0254))
						dkStr dfStr
					))
				)
			)
		)
	)

	; Title banner
	yCur = float(topY)
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - hdrH) x1 yCur lwBold layer)
	cnt = cnt + boomflow_QTE_DrawText("BOARD STACKUP SPECIFICATION" ((x0 + x1) * 0.5) (yCur - hdrH * 0.5 - cadr(tbHdr) * 0.42) car(tbHdr) 0.0 "center" layer)
	yCur = yCur - hdrH

	; Column headers
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - rowH) x1 yCur lwBold layer)
	let((hdrs ci)
		hdrs = '("#" "LAYER" "TYPE" "MATERIAL" "THK(mm)" "THK(mil)" "Dk" "Df")
		ci = 0
		foreach(h hdrs
			cnt = cnt + boomflow_QTE_DrawText(h (nth(ci colXs) + 1.1 * mmToDu) (yCur - rowH * 0.5 - cadr(tbCell) * 0.42) car(tbCell) 0.0 "left" layer)
			ci++
		)
	)
	let((bodyTop bodyBot)
		bodyTop = yCur
		yCur = yCur - rowH
		foreach(r rows
			let((ci)
				cnt = cnt + boomflow_QTE_DrawLine(x0 (yCur - rowH) x1 (yCur - rowH) lwThin layer)
				ci = 0
				foreach(val r
					cnt = cnt + boomflow_QTE_DrawText(val (nth(ci colXs) + 1.1 * mmToDu) (yCur - rowH * 0.5 - cadr(tbCell) * 0.42) car(tbCell) 0.0 "left" layer)
					ci++
				)
				yCur = yCur - rowH
			)
		)
		bodyBot = yCur
		; Vertical column dividers
		foreach(cx cdr(colXs)
			cnt = cnt + boomflow_QTE_DrawLine(cx bodyBot cx bodyTop lwThin layer)
		)
		cnt = cnt + boomflow_QTE_DrawRectOutline(x0 bodyBot x1 bodyTop lwBold layer)
	)

	; Footer summary row
	yBot = yCur - hdrH
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 yBot x1 yCur lwBold layer)
	footerMaxChars = max(36 fix((totalW - 3.6 * mmToDu) / charStep))
	footerStr = boomflow_QTE_TruncateText(
		sprintf(nil "TOTAL THICKNESS: %.3f mm (%.1f mil)  |  LAYERS: %dL  |  UNITS: %s"
			totalThickMm (totalThickMm / 0.0254) length(or(etchSubs nil)) upperCase(or(designUnits "MM"))
		)
		footerMaxChars
	)
	cnt = cnt + boomflow_QTE_DrawText(footerStr (x0 + 1.6 * mmToDu) (yBot + hdrH * 0.5 - cadr(tbCell) * 0.42) car(tbCell) 0.0 "left" layer)

	list(cnt x0 yBot x1 float(topY))
)
)

/* Module 3: HDI Multi-Drill-Pair Legends Smart Balanced Grid Arrangement (MANUFACTURING/NCLEGEND-*).
   Moves ONLY non-symbol legend table objects into height-balanced columns (1/2/3/4 cols) so
   21 HDI charts split cleanly 11+10 instead of sprawling into 3+ ultra-wide columns.
   If no NCLEGEND-* exists yet (standalone preview), draws BoomFlow Drill Span Summary Table.
   Returns list(arrangedTableCnt createdSummaryCnt x0 y0 x1 y1 colBoxes). */
procedure( boomflow_QTE_ArrangeDrillLegends(startX topY targetHeightDu targetMinWidthDu etchSubs sortedSpans totalHoles pthCnt npthCnt slotCnt scale @optional (preLayerMap nil) (tbCache nil))
let((mmToDu ncSubs ncQueryLayers ncMap measured numCu gapX gapY sumH tblCount refH targetCols
     curX curY colW colUsedH colItems colIdx remH idealColH hWithThis
     arrangedCnt maxX minY colBoxes tblObjs ext tX0 tY0 tX1 tY1 tw th dx dy)
	mmToDu = 1.0 / scale
	numCu = length(or(etchSubs nil))
	when(numCu < 2 numCu = 2)

	; Collect all existing non-empty MANUFACTURING/NCLEGEND* subclasses in ONE batched select
	; (or directly from caller's preLayerMap in O(1)).
	ncQueryLayers = '()
	foreach(msc or(car(errset(axlSubclasses("MANUFACTURING") nil)) nil)
		when(rexMatchp("^NCLEGEND" msc)
			ncQueryLayers = append1(ncQueryLayers list(msc strcat("MANUFACTURING/" msc)))
		)
	)
	ncMap = if(preLayerMap then
		preLayerMap
	else
		boomflow_QTE_SelectLayersMap(mapcar('cadr ncQueryLayers))
	)
	ncSubs = '()
	foreach(item ncQueryLayers
		let((objs)
			objs = boomflow_QTE_MapNonSymObjs(ncMap cadr(item))
			when(objs && length(objs) > 0
				ncSubs = append1(ncSubs list(car(item) objs))
			)
		)
	)

	; Sort: through-hole NCLEGEND-1-<N> first, SLOTS second, then remaining pairs alphabetically
	let((mainName)
		mainName = sprintf(nil "NCLEGEND-1-%d" numCu)
		ncSubs = sort(ncSubs lambda((a b)
			let((na nb)
				na = upperCase(car(a))
				nb = upperCase(car(b))
				cond(
					((na == mainName && nb != mainName) t)
					((na != mainName && nb == mainName) nil)
					((rexMatchp("SLOT" na) && !rexMatchp("SLOT" nb)) t)
					((!rexMatchp("SLOT" na) && rexMatchp("SLOT" nb)) nil)
					(t (alphalessp na nb))
				)
			)
		))
	)

	gapX = 8.0 * mmToDu
	gapY = 5.5 * mmToDu

	; Measure all drill tables upfront so we can balance columns mathematically
	measured = '()
	sumH = 0.0
	foreach(entry ncSubs
		tblObjs = cadr(entry)
		ext = car(errset(axlDBGetExtents(tblObjs nil) nil))
		when(ext && listp(car(ext)) && listp(cadr(ext))
			tX0 = float(caar(ext))
			tY0 = float(cadar(ext))
			tX1 = float(caadr(ext))
			tY1 = float(cadadr(ext))
			tw = abs(tX1 - tX0)
			th = abs(tY1 - tY0)
			measured = append1(measured list(car(entry) tblObjs tX0 tY0 tX1 tY1 tw th))
			sumH = sumH + th + if(length(measured) > 1 then gapY else 0.0)
		)
	)

	tblCount = length(measured)
	refH = max(float(targetHeightDu) 180.0 * mmToDu)
	cond(
		((tblCount <= 4 || sumH <= (refH * 1.05)) targetCols = 1)
		((tblCount <= 24) targetCols = 2)
		((tblCount <= 36) targetCols = 3)
		(t targetCols = 4)
	)

	curX = float(startX)
	curY = float(topY)
	colW = 0.0
	colUsedH = 0.0
	colItems = 0
	colIdx = 1
	remH = sumH
	maxX = curX
	minY = curY
	arrangedCnt = 0
	colBoxes = '()

	foreach(m measured
		tblObjs = nth(1 m)
		tX0 = nth(2 m)
		tY1 = nth(5 m)
		tw = nth(6 m)
		th = nth(7 m)

		; Height-balanced wrap to next column (keeps earlier columns >= later columns for bottom-right pocket)
		when(colItems > 0 && colIdx < targetCols
			idealColH = remH / float(targetCols - colIdx + 1)
			hWithThis = colUsedH + gapY + th
			when((hWithThis - idealColH) > (idealColH - colUsedH)
				colBoxes = append1(colBoxes list(curX (curY + gapY) (curX + colW) float(topY)))
				remH = max(0.0 (remH - colUsedH - gapY))
				curX = curX + colW + gapX
				curY = float(topY)
				colW = 0.0
				colUsedH = 0.0
				colItems = 0
				colIdx++
			)
		)

		dx = curX - tX0
		dy = curY - tY1
		when(abs(dx) > 0.001 || abs(dy) > 0.001
			errset(axlTransformObject(tblObjs ?move list(dx dy)) nil)
		)
		arrangedCnt++
		colItems++
		when(tw > colW colW = tw)
		when((curX + tw) > maxX maxX = curX + tw)
		colUsedH = colUsedH + th + if(colItems > 1 then gapY else 0.0)
		when((curY - th) < minY minY = curY - th)
		curY = curY - th - gapY
	)
	when(colItems > 0
		colBoxes = append1(colBoxes list(curX (curY + gapY) (curX + colW) float(topY)))
	)

	; Fallback summary table is already cleared by orchestrator when official NCLEGEND-* tables exist
	if(arrangedCnt > 0 then
		list(arrangedCnt 0 float(startX) minY maxX float(topY) colBoxes)
	else
		; No official NCLEGEND-* yet (standalone preview): draw clean Drill Span Summary Table!
		let((layer lwThin lwBold tbHdr tbCell charStep rowH hdrH colChars colWs colXs naturalW extraW totalW x0 x1 yC yB cnt lyMaxChars footMax)
			layer = "MANUFACTURING/BF_DRILL_SUMMARY"
			lwThin = 0.14 * mmToDu
			lwBold = 0.22 * mmToDu
			tbHdr = boomflow_QTE_PickTextBlock(2.3 scale tbCache)
			tbCell = boomflow_QTE_PickTextBlock(1.85 scale tbCache)
			charStep = max(1.1 * mmToDu (caddr(tbCell) + cadddr(tbCell)))
			rowH = max(4.2 * mmToDu (cadr(tbCell) * 2.15))
			hdrH = max(5.6 * mmToDu (cadr(tbHdr) * 2.20))
			colChars = '(9 18 14 14 9)
			colWs = '()
			naturalW = 0.0
			foreach(cc colChars
				let((cw)
					cw = float(cc) * charStep + 2.4 * mmToDu
					colWs = append1(colWs cw)
					naturalW = naturalW + cw
				)
			)
			extraW = max(0.0 (max(165.0 * mmToDu float(targetMinWidthDu)) - naturalW))
			when(extraW > 0.5 * mmToDu
				let((weights newWs wi)
					weights = '(0.12 0.34 0.22 0.20 0.12)
					newWs = '()
					wi = 0
					foreach(cw colWs
						newWs = append1(newWs (cw + extraW * nth(wi weights)))
						wi++
					)
					colWs = newWs
				)
			)
			colXs = '()
			x0 = float(startX)
			totalW = 0.0
			foreach(cw colWs
				colXs = append1(colXs (x0 + totalW))
				totalW = totalW + cw
			)
			x1 = x0 + totalW
			lyMaxChars = max(12 fix((nth(1 colWs) - 2.4 * mmToDu) / charStep))
			yC = float(topY)
			cnt = 0
			cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yC - hdrH) x1 yC lwBold layer)
			cnt = cnt + boomflow_QTE_DrawText("DRILL SPAN & VIA SUMMARY" ((x0 + x1) * 0.5) (yC - hdrH * 0.5 - cadr(tbHdr) * 0.42) car(tbHdr) 0.0 "center" layer)
			yC = yC - hdrH
			let((bodyTop ci)
				bodyTop = yC
				cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yC - rowH) x1 yC lwBold layer)
				ci = 0
				foreach(h '("SPAN" "LAYERS" "METHOD" "DIA (mm)" "QTY")
					cnt = cnt + boomflow_QTE_DrawText(h (nth(ci colXs) + 1.2 * mmToDu) (yC - rowH * 0.5 - cadr(tbCell) * 0.42) car(tbCell) 0.0 "left" layer)
					ci++
				)
				yC = yC - rowH
				foreach(sp or(sortedSpans nil)
					let((spTxt lyTxt mTxt dTxt qTxt)
						spTxt = sprintf(nil "%d-%d" nth(0 sp) nth(1 sp))
						lyTxt = boomflow_QTE_TruncateText(sprintf(nil "%s-%s" nth(2 sp) nth(3 sp)) lyMaxChars)
						mTxt = if(nth(6 sp) then "LASER" else if(nth(5 sp) then "MECH PTH" else "MECH BURIED"))
						dTxt = if(abs(nth(7 sp) - nth(8 sp)) < 0.005 then
							sprintf(nil "%.3f" nth(7 sp))
						else
							sprintf(nil "%.2f-%.2f" nth(7 sp) nth(8 sp))
						)
						qTxt = sprintf(nil "%d" nth(4 sp))
						cnt = cnt + boomflow_QTE_DrawLine(x0 (yC - rowH) x1 (yC - rowH) lwThin layer)
						ci = 0
						foreach(val list(spTxt lyTxt mTxt dTxt qTxt)
							cnt = cnt + boomflow_QTE_DrawText(val (nth(ci colXs) + 1.2 * mmToDu) (yC - rowH * 0.5 - cadr(tbCell) * 0.42) car(tbCell) 0.0 "left" layer)
							ci++
						)
						yC = yC - rowH
					)
				)
				foreach(cx cdr(colXs)
					cnt = cnt + boomflow_QTE_DrawLine(cx yC cx bodyTop lwThin layer)
				)
				cnt = cnt + boomflow_QTE_DrawRectOutline(x0 yC x1 bodyTop lwBold layer)
			)
			yB = yC - hdrH
			cnt = cnt + boomflow_QTE_DrawRectOutline(x0 yB x1 yC lwBold layer)
			footMax = max(32 fix((totalW - 3.6 * mmToDu) / charStep))
			cnt = cnt + boomflow_QTE_DrawText(
				boomflow_QTE_TruncateText(sprintf(nil "TOTAL: %d HOLES (PTH %d / NPTH %d / SLOTS %d)" totalHoles pthCnt npthCnt slotCnt) footMax)
				(x0 + 1.6 * mmToDu) (yB + hdrH * 0.5 - cadr(tbCell) * 0.42) car(tbCell) 0.0 "left" layer
			)
			list(0 cnt x0 yB x1 float(topY) list(list(x0 yB x1 float(topY))))
		)
	)
)
)

/* Module 4: Industrial Fabrication Notes Block on MANUFACTURING/BF_FAB_NOTES
   (pure geometry emitter; layer prepared by orchestrator).
   Adapts wrapping cleanly to targetWidthDu so it aligns flush with its host column.
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawFabNotes(originX topY designUnits numCopper totalThickMm slotCnt bbViaCnt spanCnt ipcClass surfaceFinish smColor silkColor copperFillMicrovias keepNfp scale @optional (targetWidthDu 0.0) (tbCache nil))
let((layer mmToDu lwBold tbHdr tbTxt charStep lineH hdrH maxChars wrapChars boxW
     unitLabel finishLabel ipcLabel smLabel silkLabel isHdi
     clauses idx lines yCur x0 x1 yBot cnt)
	layer = "MANUFACTURING/BF_FAB_NOTES"

	mmToDu = 1.0 / scale
	lwBold = 0.22 * mmToDu
	tbHdr = boomflow_QTE_PickTextBlock(2.3 scale tbCache)
	tbTxt = boomflow_QTE_PickTextBlock(1.85 scale tbCache)
	charStep = max(1.1 * mmToDu (caddr(tbTxt) + cadddr(tbTxt)))
	lineH = max(3.9 * mmToDu (cadr(tbTxt) * 2.05))
	hdrH = max(5.6 * mmToDu (cadr(tbHdr) * 2.20))
	boxW = max(165.0 * mmToDu float(targetWidthDu))
	maxChars = max(46 fix((boxW - 6.0 * mmToDu) / charStep))
	wrapChars = max(40 (maxChars - 3))
	x0 = float(originX)
	x1 = x0 + boxW
	cnt = 0

	unitLabel = if(rexMatchp("MIL" upperCase(or(designUnits ""))) && !rexMatchp("MILLI" upperCase(or(designUnits ""))) then "MILS / INCHES" else "MILLIMETERS (MM)")
	ipcLabel = if(lowerCase(or(ipcClass "class2")) == "class3" then "IPC-6012 CLASS 3" else "IPC-6012 CLASS 2")
	finishLabel = cond(
		(lowerCase(or(surfaceFinish "enig")) == "hasl_lf" "LEAD-FREE HASL (ROHS)")
		(lowerCase(or(surfaceFinish "enig")) == "osp" "OSP (ORGANIC SOLDERABILITY PRESERVATIVE)")
		(lowerCase(or(surfaceFinish "enig")) == "immersion_silver" "IMMERSION SILVER")
		(lowerCase(or(surfaceFinish "enig")) == "immersion_tin" "IMMERSION TIN")
		(t "ENIG (ELECTROLESS NICKEL IMMERSION GOLD, 2-5uIN AU)")
	)
	smLabel = upperCase(or(smColor "GREEN"))
	silkLabel = upperCase(or(silkColor "WHITE"))
	isHdi = (bbViaCnt > 0 || spanCnt > 1)

	clauses = list(
		sprintf(nil "CONTROLLING UNITS: %s. GERBER DATA AND FABRICATION DRAWING GOVERN." unitLabel)
		sprintf(nil "BOARD CONSTRUCTION: %d-LAYER %s PCB, NOMINAL FINISHED THICKNESS %.3f MM (%.1f MIL) +/- 10%%. SEE STACKUP TABLE."
			numCopper if(isHdi then "HDI" else "RIGID") totalThickMm (totalThickMm / 0.0254))
		"MATERIAL: FR-4 / HIGH-TG GLASS EPOXY (TG >= 150C DSC), HALOGEN-FREE, ROHS COMPLIANT, UL94V-0."
		sprintf(nil "SURFACE FINISH: %s." finishLabel)
		sprintf(nil "SOLDERMASK: %s LPI BOTH SIDES. DO NOT BLOCK-RELIEVE FINE PITCH SMD OR MODIFY BGA OPENINGS." smLabel)
		sprintf(nil "SILKSCREEN: %s NON-CONDUCTIVE EPOXY INK. REMOVE SILKSCREEN FROM ALL SOLDERABLE PADS." silkLabel)
		"TOLERANCES: OUTLINE +/-0.10 MM; WARPAGE <= 0.75% PER IPC-TM-650; CU ETCH +/-20%; LAYER REG <= 0.10 MM."
		sprintf(nil "ACCEPTABILITY & PLATING: FABRICATE AND INSPECT ALL BOARDS PER %s." ipcLabel)
		"ELECTRICAL TEST: 100% NETLIST CONTINUITY AND ISOLATION TEST PER IPC-9252 (REF IPC-D-356 NETLIST)."
		"DRILLS: ALL DRILL CHART SIZES ARE FINISHED HOLE DIAMETERS. REMOVE DUPLICATE DRILLS WITHIN 0.03 MM."
	)
	when(slotCnt > 0
		clauses = append1(clauses "SLOTS: PLATED/NON-PLATED SLOTS SHALL BE ROUTED PER DRILL/ROUTE FILES WITH FINISHED TOL +/-0.10 MM.")
	)
	when(isHdi
		clauses = append1(clauses sprintf(nil "HDI DRILL PAIRS: %d DRILL SPANS PER DESIGN CROSS SECTION CHART. LASER FOR MICROVIAS; MECH FOR CORE/THRU." spanCnt))
		when(copperFillMicrovias
			clauses = append1(clauses "VIA-IN-PAD & STACKED MICROVIAS: MICROVIAS IN SMD PADS & STACKED VIAS MUST BE COPPER FILLED & PLANARIZED (IPC-4761 TYPE VII).")
		)
		when(keepNfp
			clauses = append1(clauses "NON-FUNCTIONAL PADS: DO NOT DELETE NON-FUNCTIONAL PADS ON VIAS WITHOUT PRIOR WRITTEN APPROVAL.")
		)
	)
	clauses = append1(clauses "CAM MODIFICATIONS: NO GERBER EDITS WITHOUT APPROVAL EXCEPT IMPEDANCE WIDTH TUNING & TEARDROPS.")

	; Title banner
	yCur = float(topY)
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - hdrH) x1 yCur lwBold layer)
	cnt = cnt + boomflow_QTE_DrawText("FABRICATION NOTES (UNLESS OTHERWISE SPECIFIED):" (x0 + 2.4 * mmToDu) (yCur - hdrH * 0.5 - cadr(tbHdr) * 0.42) car(tbHdr) 0.0 "left" layer)
	yCur = yCur - hdrH

	let((bodyTop)
		bodyTop = yCur
		yCur = yCur - 2.4 * mmToDu
		idx = 1
		foreach(cl clauses
			lines = boomflow_QTE_WrapText(sprintf(nil "%d. %s" idx cl) wrapChars)
			idx++
			let((firstLine)
				firstLine = t
				foreach(ln lines
					cnt = cnt + boomflow_QTE_DrawText(
						if(firstLine then ln else strcat("   " ln))
						(x0 + 2.4 * mmToDu) (yCur - cadr(tbTxt)) car(tbTxt) 0.0 "left" layer
					)
					firstLine = nil
					yCur = yCur - lineH
				)
			)
			yCur = yCur - 0.9 * mmToDu
		)
		yBot = yCur - 1.8 * mmToDu
		cnt = cnt + boomflow_QTE_DrawRectOutline(x0 yBot x1 bodyTop lwBold layer)
	)

	list(cnt x0 yBot x1 float(topY))
)
)

/* Module 5a: Board Outline Dimensions (Width & Height) on MANUFACTURING/BF_FAB_DIMS
   (pure geometry emitter; layer prepared by orchestrator).
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawBoardDimensions(bx0 by0 bx1 by1 boardW boardH scale @optional (tbCache nil))
let((layer mmToDu lw tb charStep off gap extLen arrL arrH dimY dimX lblW lblH halfW halfH retX0 retY0 retX1 retY1 cnt)
	layer = "MANUFACTURING/BF_FAB_DIMS"

	mmToDu = 1.0 / scale
	lw = 0.16 * mmToDu
	tb = boomflow_QTE_PickTextBlock(2.0 scale tbCache)
	charStep = max(1.1 * mmToDu (caddr(tb) + cadddr(tb)))
	gap = 1.8 * mmToDu
	off = 7.8 * mmToDu
	extLen = 2.2 * mmToDu
	arrL = 2.4 * mmToDu
	arrH = 0.80 * mmToDu
	cnt = 0

	; Bottom horizontal dimension (Width) — compact format on small boards so text stays cleanly within span
	dimY = float(by0) - off
	cnt = cnt + boomflow_QTE_DrawLine(bx0 (by0 - gap) bx0 (dimY - extLen) lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(bx1 (by0 - gap) bx1 (dimY - extLen) lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(bx0 dimY bx1 dimY lw layer)
	; Left & right arrowheads
	cnt = cnt + boomflow_QTE_DrawPolyOutline(list(list(bx0 dimY) list(bx0 + arrL dimY + arrH) list(bx0 + arrL dimY - arrH)) lw layer)
	cnt = cnt + boomflow_QTE_DrawPolyOutline(list(list(bx1 dimY) list(bx1 - arrL dimY + arrH) list(bx1 - arrL dimY - arrH)) lw layer)
	lblW = if((float(bx1) - float(bx0)) >= (30.0 * charStep) then
		sprintf(nil "%.2f mm (%.1f mil) +/-0.10" boardW (boardW / 0.0254))
	else
		sprintf(nil "%.2f mm +/-0.10" boardW)
	)
	halfW = float(strlen(lblW)) * charStep * 0.5
	cnt = cnt + boomflow_QTE_DrawText(lblW ((bx0 + bx1) * 0.5) (dimY - cadr(tb) - 1.4 * mmToDu) car(tb) 0.0 "center" layer)

	; Left vertical dimension (Height)
	dimX = float(bx0) - off
	cnt = cnt + boomflow_QTE_DrawLine((bx0 - gap) by0 (dimX - extLen) by0 lw layer)
	cnt = cnt + boomflow_QTE_DrawLine((bx0 - gap) by1 (dimX - extLen) by1 lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(dimX by0 dimX by1 lw layer)
	; Bottom & top arrowheads
	cnt = cnt + boomflow_QTE_DrawPolyOutline(list(list(dimX by0) list(dimX - arrH by0 + arrL) list(dimX + arrH by0 + arrL)) lw layer)
	cnt = cnt + boomflow_QTE_DrawPolyOutline(list(list(dimX by1) list(dimX - arrH by1 - arrL) list(dimX + arrH by1 - arrL)) lw layer)
	lblH = if((float(by1) - float(by0)) >= (30.0 * charStep) then
		sprintf(nil "%.2f mm (%.1f mil) +/-0.10" boardH (boardH / 0.0254))
	else
		sprintf(nil "%.2f mm +/-0.10" boardH)
	)
	halfH = float(strlen(lblH)) * charStep * 0.5
	cnt = cnt + boomflow_QTE_DrawText(lblH (dimX - 1.6 * mmToDu) ((by0 + by1) * 0.5) car(tb) 90.0 "center" layer)

	retX0 = min((dimX - cadr(tb) - 2.6 * mmToDu) (((bx0 + bx1) * 0.5) - halfW))
	retY0 = min((dimY - cadr(tb) - 2.6 * mmToDu) (((by0 + by1) * 0.5) - halfH))
	retX1 = max(float(bx1) (((bx0 + bx1) * 0.5) + halfW))
	retY1 = max(float(by1) (((by0 + by1) * 0.5) + halfH))
	list(cnt retX0 retY0 retX1 retY1)
)
)

/* Compute exact height of the 5-row Engineering Title Block so PlaceFabDrawing can dock it
   100% flush to the inner bottom-right corner of the adaptive drawing sheet frame. */
procedure( boomflow_QTE_TitleBlockHeight(scale @optional (tbCache nil))
let((mmToDu tbHdr tbTxt bannerH rowH)
	mmToDu = 1.0 / scale
	tbHdr = boomflow_QTE_PickTextBlock(2.3 scale tbCache)
	tbTxt = boomflow_QTE_PickTextBlock(1.85 scale tbCache)
	bannerH = max(6.4 * mmToDu (cadr(tbHdr) * 2.50))
	rowH = max(5.6 * mmToDu (cadr(tbTxt) * 2.75))
	bannerH + 4.0 * rowH
)
)

/* Module 5b: ANSI/ISO Engineering Title Block on MANUFACTURING/BF_TITLE_BLOCK
   (pure geometry emitter; layer prepared by orchestrator).
   Designed to dock flush in the bottom-right corner of the drawing sheet frame.
   Dynamically truncates every cell to its exact width so zero text overflows dividers.
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawTitleBlock(originX topY boxW designName revision boardW boardH totalThickMm numCopper totalHoles pthCnt npthCnt spanCnt designUnits ipcClass surfaceFinish scale @optional (tbCache nil))
let((layer mmToDu lwThin lwBold tbHdr tbTxt hdrStep txtStep bannerH rowH x0 x1 yCur yBot revStr finishStr ipcStr dateStr cnt)
	layer = "MANUFACTURING/BF_TITLE_BLOCK"

	mmToDu = 1.0 / scale
	lwThin = 0.14 * mmToDu
	lwBold = 0.26 * mmToDu
	tbHdr = boomflow_QTE_PickTextBlock(2.3 scale tbCache)
	tbTxt = boomflow_QTE_PickTextBlock(1.85 scale tbCache)
	hdrStep = max(1.2 * mmToDu (caddr(tbHdr) + cadddr(tbHdr)))
	txtStep = max(1.1 * mmToDu (caddr(tbTxt) + cadddr(tbTxt)))
	bannerH = max(6.4 * mmToDu (cadr(tbHdr) * 2.50))
	rowH = max(5.6 * mmToDu (cadr(tbTxt) * 2.75))
	x0 = float(originX)
	x1 = x0 + max(165.0 * mmToDu float(boxW))
	yCur = float(topY)
	revStr = if(stringp(revision) && revision != "" then upperCase(revision) else "A01")
	ipcStr = if(lowerCase(or(ipcClass "class2")) == "class3" then "IPC-6012 CL3" else "IPC-6012 CL2")
	finishStr = upperCase(or(surfaceFinish "ENIG"))
	dateStr = boomflow_QTE_TodayIsoDate()
	cnt = 0

	; Row 1 (Banner): PCB FABRICATION DRAWING | REV
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - bannerH) x1 yCur lwBold layer)
	let((midX c1Max c2Max)
		midX = x0 + (x1 - x0) * 0.72
		c1Max = max(12 fix(((midX - x0) - 3.6 * mmToDu) / hdrStep))
		c2Max = max(6 fix(((x1 - midX) - 3.6 * mmToDu) / hdrStep))
		cnt = cnt + boomflow_QTE_DrawLine(midX (yCur - bannerH) midX yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText("PCB FABRICATION DRAWING" c1Max)
			(x0 + 2.0 * mmToDu) (yCur - bannerH * 0.5 - cadr(tbHdr) * 0.42) car(tbHdr) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(strcat("REV: " revStr) c2Max)
			(midX + 2.0 * mmToDu) (yCur - bannerH * 0.5 - cadr(tbHdr) * 0.42) car(tbHdr) 0.0 "left" layer
		)
	)
	yCur = yCur - bannerH

	; Row 2: DESIGN NAME | SHEET 1 OF 1
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - rowH) x1 yCur lwBold layer)
	let((midX c1Max c2Max)
		midX = x0 + (x1 - x0) * 0.72
		c1Max = max(14 fix(((midX - x0) - 3.6 * mmToDu) / txtStep))
		c2Max = max(8 fix(((x1 - midX) - 3.6 * mmToDu) / txtStep))
		cnt = cnt + boomflow_QTE_DrawLine(midX (yCur - rowH) midX yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(strcat("DESIGN: " designName) c1Max)
			(x0 + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText("SHEET 1 OF 1" c2Max)
			(midX + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
	)
	yCur = yCur - rowH

	; Row 3: LAYERS | BOARD SIZE | THICKNESS
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - rowH) x1 yCur lwBold layer)
	let((c1 c2 m1 m2 m3)
		c1 = x0 + (x1 - x0) * 0.25
		c2 = x0 + (x1 - x0) * 0.62
		m1 = max(8 fix(((c1 - x0) - 3.6 * mmToDu) / txtStep))
		m2 = max(12 fix(((c2 - c1) - 3.6 * mmToDu) / txtStep))
		m3 = max(12 fix(((x1 - c2) - 3.6 * mmToDu) / txtStep))
		cnt = cnt + boomflow_QTE_DrawLine(c1 (yCur - rowH) c1 yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawLine(c2 (yCur - rowH) c2 yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "LAYERS: %dL %s" numCopper if(spanCnt > 1 then "HDI" else "PCB")) m1)
			(x0 + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "SIZE: %.2f x %.2f mm" boardW boardH) m2)
			(c1 + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "THK: %.3f mm (%.1f mil)" totalThickMm (totalThickMm / 0.0254)) m3)
			(c2 + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
	)
	yCur = yCur - rowH

	; Row 4: DRILLS & SPANS | UNITS
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 (yCur - rowH) x1 yCur lwBold layer)
	let((c1 m1 m2)
		c1 = x0 + (x1 - x0) * 0.72
		m1 = max(14 fix(((c1 - x0) - 3.6 * mmToDu) / txtStep))
		m2 = max(8 fix(((x1 - c1) - 3.6 * mmToDu) / txtStep))
		cnt = cnt + boomflow_QTE_DrawLine(c1 (yCur - rowH) c1 yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "DRILLS: %d (PTH %d / NPTH %d / %d SPANS)" totalHoles pthCnt npthCnt spanCnt) m1)
			(x0 + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "UNITS: %s" upperCase(or(designUnits "MM"))) m2)
			(c1 + 2.0 * mmToDu) (yCur - rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
	)
	yCur = yCur - rowH

	; Row 5: FINISH | IPC SPEC | DATE
	yBot = yCur - rowH
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 yBot x1 yCur lwBold layer)
	let((c1 c2 m1 m2 m3)
		c1 = x0 + (x1 - x0) * 0.36
		c2 = x0 + (x1 - x0) * 0.72
		m1 = max(8 fix(((c1 - x0) - 3.6 * mmToDu) / txtStep))
		m2 = max(8 fix(((c2 - c1) - 3.6 * mmToDu) / txtStep))
		m3 = max(8 fix(((x1 - c2) - 3.6 * mmToDu) / txtStep))
		cnt = cnt + boomflow_QTE_DrawLine(c1 yBot c1 yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawLine(c2 yBot c2 yCur lwThin layer)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "FINISH: %s" finishStr) m1)
			(x0 + 2.0 * mmToDu) (yBot + rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "SPEC: %s" ipcStr) m2)
			(c1 + 2.0 * mmToDu) (yBot + rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			boomflow_QTE_TruncateText(sprintf(nil "DATE: %s" dateStr) m3)
			(c2 + 2.0 * mmToDu) (yBot + rowH * 0.5 - cadr(tbTxt) * 0.42) car(tbTxt) 0.0 "left" layer
		)
	)

	list(cnt x0 yBot x1 float(topY))
)
)

/* Module 6a: Four-Corner Registration Marks on BOARD GEOMETRY/BF_TOOLING_CORNERS
   (pure geometry emitter; layer prepared by orchestrator).
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawToolingCorners(bx0 by0 bx1 by1 scale)
let((layer mmToDu lw off arm cr cnt cx0 cy0 cx1 cy1)
	layer = "BOARD GEOMETRY/BF_TOOLING_CORNERS"

	mmToDu = 1.0 / scale
	lw = 0.20 * mmToDu
	off = 3.0 * mmToDu
	arm = 5.0 * mmToDu
	cr = 1.2 * mmToDu
	cx0 = float(bx0) - off
	cy0 = float(by0) - off
	cx1 = float(bx1) + off
	cy1 = float(by1) + off
	cnt = 0

	; Bottom-Left L bracket + target
	cnt = cnt + boomflow_QTE_DrawLine(cx0 cy0 (cx0 + arm) cy0 lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx0 cy0 cx0 (cy0 + arm) lw layer)
	cnt = cnt + boomflow_QTE_DrawLine((cx0 - cr) cy0 (cx0 + cr) cy0 (lw * 0.7) layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx0 (cy0 - cr) cx0 (cy0 + cr) (lw * 0.7) layer)

	; Bottom-Right L bracket + target
	cnt = cnt + boomflow_QTE_DrawLine(cx1 cy0 (cx1 - arm) cy0 lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx1 cy0 cx1 (cy0 + arm) lw layer)
	cnt = cnt + boomflow_QTE_DrawLine((cx1 - cr) cy0 (cx1 + cr) cy0 (lw * 0.7) layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx1 (cy0 - cr) cx1 (cy0 + cr) (lw * 0.7) layer)

	; Top-Left L bracket + target
	cnt = cnt + boomflow_QTE_DrawLine(cx0 cy1 (cx0 + arm) cy1 lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx0 cy1 cx0 (cy1 - arm) lw layer)
	cnt = cnt + boomflow_QTE_DrawLine((cx0 - cr) cy1 (cx0 + cr) cy1 (lw * 0.7) layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx0 (cy1 - cr) cx0 (cy1 + cr) (lw * 0.7) layer)

	; Top-Right L bracket + target
	cnt = cnt + boomflow_QTE_DrawLine(cx1 cy1 (cx1 - arm) cy1 lw layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx1 cy1 cx1 (cy1 - arm) lw layer)
	cnt = cnt + boomflow_QTE_DrawLine((cx1 - cr) cy1 (cx1 + cr) cy1 (lw * 0.7) layer)
	cnt = cnt + boomflow_QTE_DrawLine(cx1 (cy1 - cr) cx1 (cy1 + cr) (lw * 0.7) layer)

	list(cnt (cx0 - cr) (cy0 - cr) (cx1 + cr) (cy1 + cr))
)
)

/* Canonical numbered CAM film list matching boomflow_QTE_Step_SetGerber numbering. */
procedure( boomflow_QTE_StandardFilmList(etchSubs)
let((filmList n)
	filmList = '()
	n = 1
	foreach(sub or(etchSubs nil)
		filmList = append1(filmList sprintf(nil "%02d_%s" n++ sub))
	)
	foreach(sfx '("OUTLINE" "DRILL" "SILK_TOP" "SILK_BOTTOM" "SOLD_TOP" "SOLD_BOTTOM" "PAST_TOP" "PAST_BOTTOM")
		filmList = append1(filmList sprintf(nil "%02d_%s" n++ sfx))
	)
	filmList
)
)

/* Module 6b: Per-Film Layer Legend Blocks (NVIDIA DOC_ALL_FILMBLOCK style) on
   DRAWING FORMAT/BF_FILM_FRAME + isolated DRAWING FORMAT/BF_FILM_<TAG> per CAM film
   (pure geometry emitter; layers & visibility managed by orchestrator).
   Returns list(createdCnt x0 y0 x1 y1). */
procedure( boomflow_QTE_DrawFilmBlocks(bx0 by0 bx1 designName revision etchSubs scale @optional (tbCache nil))
let((frameLayer mmToDu lw tb boxW boxH x0 y0 x1 y1
     filmList totalFilms revStr dateStr idx cnt tag subLayer)
	frameLayer = "DRAWING FORMAT/BF_FILM_FRAME"

	mmToDu = 1.0 / scale
	lw = 0.16 * mmToDu
	tb = boomflow_QTE_PickTextBlock(1.8 scale tbCache)
	boxW = max(84.0 * mmToDu (float(bx1) - float(bx0)))
	boxH = 18.0 * mmToDu
	x0 = float(bx0)
	y1 = float(by0) - 16.0 * mmToDu
	x1 = x0 + boxW
	y0 = y1 - boxH
	cnt = 0

	; Shared frame border
	cnt = cnt + boomflow_QTE_DrawRectOutline(x0 y0 x1 y1 lw frameLayer)
	cnt = cnt + boomflow_QTE_DrawLine(x0 (y1 - boxH * 0.5) x1 (y1 - boxH * 0.5) (lw * 0.8) frameLayer)
	cnt = cnt + boomflow_QTE_DrawLine((x0 + boxW * 0.62) y0 (x0 + boxW * 0.62) y1 (lw * 0.8) frameLayer)

	filmList = boomflow_QTE_StandardFilmList(etchSubs)
	totalFilms = length(filmList)
	revStr = if(stringp(revision) && revision != "" then upperCase(revision) else "A01")
	dateStr = boomflow_QTE_TodayIsoDate()

	idx = 1
	foreach(fname filmList
		tag = boomflow_QTE_SanitizeLayerTag(fname)
		subLayer = strcat("DRAWING FORMAT/BF_FILM_" tag)
		cnt = cnt + boomflow_QTE_DrawText(
			strcat(boomflow_QTE_TruncateText(designName 24) "  REV: " revStr)
			(x0 + 2.0 * mmToDu) (y1 - boxH * 0.25 - cadr(tb) * 0.42) car(tb) 0.0 "left" subLayer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			strcat("LAYER: " fname)
			(x0 + 2.0 * mmToDu) (y0 + boxH * 0.25 - cadr(tb) * 0.42) car(tb) 0.0 "left" subLayer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			sprintf(nil "SHEET %d OF %d" idx totalFilms)
			(x0 + boxW * 0.62 + 2.0 * mmToDu) (y1 - boxH * 0.25 - cadr(tb) * 0.42) car(tb) 0.0 "left" subLayer
		)
		cnt = cnt + boomflow_QTE_DrawText(
			strcat("DATE: " dateStr)
			(x0 + boxW * 0.62 + 2.0 * mmToDu) (y0 + boxH * 0.25 - cadr(tb) * 0.42) car(tb) 0.0 "left" subLayer
		)
		idx++
	)
	list(cnt x0 y0 x1 y1)
)
)

/* Module 7: Adaptive Double-Line ANSI/ISO Engineering Drawing Sheet Frame on
   DRAWING FORMAT/BF_SHEET_FRAME (pure geometry emitter; layer prepared by orchestrator).
   Automatically scales grid zones (1..4/6/8 x A..C/D/F) to exact content bounds.
   Returns list(createdCnt outX0 outY0 outX1 outY1). */
procedure( boomflow_QTE_DrawSheetFrame(inX0 inY0 inX1 inY1 scale @optional (viewLabelX nil) (viewLabelY nil) (tbCache nil))
let((layer mmToDu lwInner lwOuter lwTick band tbZone tbView
     outX0 outY0 outX1 outY1 sheetWMm sheetHMm numCols numRows
     colW rowH i tickX tickY midX midY rowLetters lbl cnt)
	layer = "DRAWING FORMAT/BF_SHEET_FRAME"

	mmToDu = 1.0 / scale
	lwInner = 0.30 * mmToDu
	lwOuter = 0.18 * mmToDu
	lwTick = 0.16 * mmToDu
	band = 7.5 * mmToDu
	tbZone = boomflow_QTE_PickTextBlock(2.5 scale tbCache)
	tbView = boomflow_QTE_PickTextBlock(2.2 scale tbCache)

	outX0 = float(inX0) - band
	outY0 = float(inY0) - band
	outX1 = float(inX1) + band
	outY1 = float(inY1) + band
	cnt = 0

	; Double border: crisp bold inner frame + outer zone margin border
	cnt = cnt + boomflow_QTE_DrawRectOutline(inX0 inY0 inX1 inY1 lwInner layer)
	cnt = cnt + boomflow_QTE_DrawRectOutline(outX0 outY0 outX1 outY1 lwOuter layer)

	sheetWMm = abs(float(inX1) - float(inX0)) * scale
	sheetHMm = abs(float(inY1) - float(inY0)) * scale
	numCols = if(sheetWMm >= 480.0 then 8 else if(sheetWMm >= 290.0 then 6 else 4))
	numRows = if(sheetHMm >= 360.0 then 6 else if(sheetHMm >= 210.0 then 4 else 3))

	; Horizontal zones (1..N) across top & bottom margin bands
	colW = (float(inX1) - float(inX0)) / float(numCols)
	for(i 1 numCols
		midX = float(inX0) + (float(i) - 0.5) * colW
		lbl = sprintf(nil "%d" i)
		cnt = cnt + boomflow_QTE_DrawText(lbl midX (float(inY1) + band * 0.5 - cadr(tbZone) * 0.45) car(tbZone) 0.0 "center" layer)
		cnt = cnt + boomflow_QTE_DrawText(lbl midX (float(inY0) - band * 0.5 - cadr(tbZone) * 0.45) car(tbZone) 0.0 "center" layer)
		when(i < numCols
			tickX = float(inX0) + float(i) * colW
			cnt = cnt + boomflow_QTE_DrawLine(tickX float(inY1) tickX outY1 lwTick layer)
			cnt = cnt + boomflow_QTE_DrawLine(tickX float(inY0) tickX outY0 lwTick layer)
		)
	)

	; Vertical zones (A..F, top to bottom) across left & right margin bands
	rowLetters = '("A" "B" "C" "D" "E" "F" "G" "H")
	rowH = (float(inY1) - float(inY0)) / float(numRows)
	for(i 1 numRows
		midY = float(inY1) - (float(i) - 0.5) * rowH
		lbl = nth((i - 1) rowLetters)
		cnt = cnt + boomflow_QTE_DrawText(lbl (float(inX0) - band * 0.5) (midY - cadr(tbZone) * 0.45) car(tbZone) 0.0 "center" layer)
		cnt = cnt + boomflow_QTE_DrawText(lbl (float(inX1) + band * 0.5) (midY - cadr(tbZone) * 0.45) car(tbZone) 0.0 "center" layer)
		when(i < numRows
			tickY = float(inY1) - float(i) * rowH
			cnt = cnt + boomflow_QTE_DrawLine(outX0 tickY float(inX0) tickY lwTick layer)
			cnt = cnt + boomflow_QTE_DrawLine(float(inX1) tickY outX1 tickY lwTick layer)
		)
	)

	; Mid-edge engineering registration marks extending 3.5mm inward on all 4 sides
	let((cxMid cyMid markLen)
		cxMid = (float(inX0) + float(inX1)) * 0.5
		cyMid = (float(inY0) + float(inY1)) * 0.5
		markLen = 3.5 * mmToDu
		cnt = cnt + boomflow_QTE_DrawLine(cxMid float(inY1) cxMid (float(inY1) - markLen) lwInner layer)
		cnt = cnt + boomflow_QTE_DrawLine(cxMid float(inY0) cxMid (float(inY0) + markLen) lwInner layer)
		cnt = cnt + boomflow_QTE_DrawLine(float(inX0) cyMid (float(inX0) + markLen) cyMid lwInner layer)
		cnt = cnt + boomflow_QTE_DrawLine(float(inX1) cyMid (float(inX1) - markLen) cyMid lwInner layer)
	)

	; Optional crisp PCB Zone A view caption above board outline
	when(viewLabelX && viewLabelY
		cnt = cnt + boomflow_QTE_DrawText("TOP VIEW - BOARD OUTLINE (SCALE 1:1)" float(viewLabelX) float(viewLabelY) car(tbView) 0.0 "left" layer)
	)

	list(cnt outX0 outY0 outX1 outY1)
)
)

/* Cleanly remove all BoomFlow-generated Fab Drawing layers without touching user drawings.
   Uses a SINGLE batched select + cloaked delete + single redraw (30x+ faster on SPB 16.6). */
procedure( boomflow_QTE_ClearFabDrawing()
prog((dsn targetLayers layerMap allToDel clearedLayers clearedObjs ly objs vis)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_QTE_JsonErr("No design is open."))
	)
	targetLayers = boomflow_QTE_AllFabClearLayers()
	layerMap = boomflow_QTE_SelectLayersMap(targetLayers)
	clearedLayers = 0
	allToDel = '()
	foreach(ly targetLayers
		objs = boomflow_QTE_MapNonSymObjs(layerMap ly)
		when(objs
			clearedLayers++
			foreach(o objs
				allToDel = cons(o allToDel)
			)
		)
	)
	clearedObjs = 0
	when(allToDel
		vis = car(errset(axlVisibleGet() nil))
		errset(axlVisibleDesign(nil) nil)
		clearedObjs = boomflow_QTE_DeleteObjsBatched(allToDel)
		when(vis
			errset(axlVisibleSet(vis) nil)
		)
		errset(axlDBRefreshId(nil) nil)
		errset(axlVisibleUpdate(t) nil)
		errset(axlFlushDisplay() nil)
	)
	return(strcat(
		"{\"ok\":true,"
		"\"clearedLayers\":" boomflow_QTE_JsonInt(clearedLayers) ","
		"\"clearedObjects\":" boomflow_QTE_JsonInt(clearedObjs) "}"
	))
)
)

/* Safely expand Allegro design extents if our fabrication drawing needs extra margin
   outside the current paramDesign->bBox (prevents silent clipping of lines/texts/moves). */
procedure( boomflow_QTE_EnsureDesignExtents(reqX0 reqY0 reqX1 reqY1 scale)
let((pd curBox dbX0 dbY0 dbX1 dbY1 newX0 newY0 newX1 newY1 marginDu)
	marginDu = 25.0 / scale
	pd = car(errset(axlGetParam("paramDesign") nil))
	curBox = when(pd car(errset(pd->bBox nil)))
	when(curBox && listp(car(curBox)) && listp(cadr(curBox))
		dbX0 = float(caar(curBox))
		dbY0 = float(cadar(curBox))
		dbX1 = float(caadr(curBox))
		dbY1 = float(cadadr(curBox))
		newX0 = if(float(reqX0) < dbX0 then (float(reqX0) - marginDu) else dbX0)
		newY0 = if(float(reqY0) < dbY0 then (float(reqY0) - marginDu) else dbY0)
		newX1 = if(float(reqX1) > dbX1 then (float(reqX1) + marginDu) else dbX1)
		newY1 = if(float(reqY1) > dbY1 then (float(reqY1) + marginDu) else dbY1)
		when(newX0 < dbX0 || newY0 < dbY0 || newX1 > dbX1 || newY1 > dbY1
			errset(axlDBChangeDesignExtents(list(newX0:newY0 newX1:newY1)) nil)
		)
	)
	t
)
)

/* Cloaked Phase 1 runner for PlaceFabDrawing: bulk-deletes old BoomFlow graphics,
   draws Zones A/B/C/D, aligns HDI drill tables, and computes sheet frame bounds with
   zero per-object redraws or dynamic-shape re-voids. */
procedure( boomflow_QTE_FabPhase1Runner()
let((ctx bx0 by0 bx1 by1 boardW boardH scale mmToDu designName revision designUnits
     etchSubs xs totalThickMm pthCnt npthCnt slotCnt bbViaCnt sortedSpans stackedCombos totalHoles
     fXsec fStack fArr fNotes fDims fTitle fFilm fTool fFill fNfp fFrame
     ipcClass surfaceFinish smColor silkColor preLayerMap tbCache
     zoneAX0 zoneAY0 zoneAX1 zoneAY1 viewLblX viewLblY tbView
     leftX leftCurY leftMaxX leftBotY tableTargetW
     topAnchorY rightX rightMaxX rightBotY rightColBoxes firstDrillColW lastDrillColW
     placedBoxes cX0 cY0 cX1 cY1 sheetPad inX0 inY0 inX1 inY1
     titleW titleH tbX0 tbX1 tbY1 obstacleMinY hasObs maxAllowedTbY1 naturalInY0
     createdObjs arrangedDrill createdLayers res o)
	ctx = boomflow_QTE_CloakState
	when(ctx
		bx0 = ctx->bx0 by0 = ctx->by0 bx1 = ctx->bx1 by1 = ctx->by1
		boardW = ctx->boardW boardH = ctx->boardH
		scale = ctx->scale mmToDu = ctx->mmToDu
		designName = ctx->designName revision = ctx->revision designUnits = ctx->designUnits
		etchSubs = ctx->etchSubs xs = ctx->xs totalThickMm = ctx->totalThickMm
		pthCnt = ctx->pthCnt npthCnt = ctx->npthCnt slotCnt = ctx->slotCnt bbViaCnt = ctx->bbViaCnt
		sortedSpans = ctx->sortedSpans stackedCombos = ctx->stackedCombos totalHoles = ctx->totalHoles
		fXsec = ctx->fXsec fStack = ctx->fStack fArr = ctx->fArr fNotes = ctx->fNotes
		fDims = ctx->fDims fTitle = ctx->fTitle fFilm = ctx->fFilm fTool = ctx->fTool
		fFill = ctx->fFill fNfp = ctx->fNfp fFrame = ctx->fFrame
		ipcClass = ctx->ipcClass surfaceFinish = ctx->surfaceFinish smColor = ctx->smColor silkColor = ctx->silkColor
		preLayerMap = ctx->preLayerMap
		tbCache = ctx->tbCache

		; Bulk-delete all previous BoomFlow objects inside cloak (0 selects, 0 redraws)
		foreach(o or(ctx->oldObjsToDelete nil)
			when(o errset(axlDeleteObject(o 'ripup) nil))
		)

		createdObjs = 0
		arrangedDrill = 0
		createdLayers = '()
		placedBoxes = '()

		; =====================================================================
		; ZONE A (Top-Left): PCB Outline + Dimensions + Tooling Corners + Film Block
		; =====================================================================
		zoneAX0 = bx0
		zoneAY0 = by0
		zoneAX1 = bx1
		zoneAY1 = by1
		when(fDims
			res = boomflow_QTE_DrawBoardDimensions(bx0 by0 bx1 by1 boardW boardH scale tbCache)
			createdObjs = createdObjs + nth(0 res)
			when(nth(1 res) < zoneAX0 zoneAX0 = nth(1 res))
			when(nth(2 res) < zoneAY0 zoneAY0 = nth(2 res))
			when(nth(3 res) > zoneAX1 zoneAX1 = nth(3 res))
			when(nth(4 res) > zoneAY1 zoneAY1 = nth(4 res))
			createdLayers = append1(createdLayers "MANUFACTURING/BF_FAB_DIMS")
		)
		when(fTool
			res = boomflow_QTE_DrawToolingCorners(bx0 by0 bx1 by1 scale)
			createdObjs = createdObjs + nth(0 res)
			when(nth(1 res) < zoneAX0 zoneAX0 = nth(1 res))
			when(nth(2 res) < zoneAY0 zoneAY0 = nth(2 res))
			when(nth(3 res) > zoneAX1 zoneAX1 = nth(3 res))
			when(nth(4 res) > zoneAY1 zoneAY1 = nth(4 res))
			createdLayers = append1(createdLayers "BOARD GEOMETRY/BF_TOOLING_CORNERS")
		)
		when(fFilm
			res = boomflow_QTE_DrawFilmBlocks(bx0 by0 bx1 designName revision etchSubs scale tbCache)
			createdObjs = createdObjs + nth(0 res)
			when(nth(1 res) < zoneAX0 zoneAX0 = nth(1 res))
			when(nth(2 res) < zoneAY0 zoneAY0 = nth(2 res))
			when(nth(3 res) > zoneAX1 zoneAX1 = nth(3 res))
			when(nth(4 res) > zoneAY1 zoneAY1 = nth(4 res))
			createdLayers = append1(createdLayers "DRAWING FORMAT/BF_FILM_FRAME")
		)

		; Reserve subtle top-view caption inside Zone A when Sheet Frame is enabled
		viewLblX = nil
		viewLblY = nil
		when(fFrame
			tbView = boomflow_QTE_PickTextBlock(2.2 scale tbCache)
			viewLblX = bx0
			viewLblY = zoneAY1 + 4.2 * mmToDu
			zoneAY1 = viewLblY + cadr(tbView) + 1.2 * mmToDu
			let((lblEndX)
				lblEndX = viewLblX + 36.0 * max(1.2 * mmToDu (caddr(tbView) + cadddr(tbView)))
				when(lblEndX > zoneAX1 zoneAX1 = lblEndX)
			)
		)
		placedBoxes = append1(placedBoxes list(zoneAX0 zoneAY0 zoneAX1 zoneAY1))

		; =====================================================================
		; ZONE B (Left Column, directly beneath PCB): Cross Section Chart + Stackup Table
		; =====================================================================
		topAnchorY = zoneAY1
		leftX = zoneAX0
		leftCurY = zoneAY0 - 11.0 * mmToDu
		leftMaxX = zoneAX1
		leftBotY = zoneAY0

		when(fXsec
			res = boomflow_QTE_DrawXSectionChart(leftX leftCurY etchSubs xs sortedSpans stackedCombos totalThickMm scale tbCache)
			createdObjs = createdObjs + nth(0 res)
			placedBoxes = append1(placedBoxes list(nth(1 res) nth(2 res) nth(3 res) nth(4 res)))
			when(nth(3 res) > leftMaxX leftMaxX = nth(3 res))
			leftBotY = nth(2 res)
			leftCurY = leftBotY - 10.0 * mmToDu
			createdLayers = append1(createdLayers "MANUFACTURING/XSECTION_CHART")
		)

		; Lock table width cleanly to Left Column width (capped at max(225mm, xsecW) for giant boards)
		tableTargetW = min(max((leftMaxX - leftX) 170.0 * mmToDu) max(225.0 * mmToDu (leftMaxX - leftX)))
		when(fStack
			res = boomflow_QTE_DrawStackupTable(leftX leftCurY xs etchSubs totalThickMm designUnits scale tableTargetW tbCache)
			createdObjs = createdObjs + nth(0 res)
			placedBoxes = append1(placedBoxes list(nth(1 res) nth(2 res) nth(3 res) nth(4 res)))
			when(nth(3 res) > leftMaxX leftMaxX = nth(3 res))
			leftBotY = nth(2 res)
			leftCurY = leftBotY - 10.0 * mmToDu
			createdLayers = append1(createdLayers "MANUFACTURING/BF_STACKUP_TABLE")
		)
		tableTargetW = min(max((leftMaxX - leftX) 170.0 * mmToDu) max(225.0 * mmToDu (leftMaxX - leftX)))

		; =====================================================================
		; ZONE C (Right Column, top-aligned with Zone A): Balanced Drill Charts Grid
		; =====================================================================
		rightX = leftMaxX + 14.0 * mmToDu
		rightMaxX = rightX
		rightBotY = topAnchorY
		rightColBoxes = '()
		firstDrillColW = 0.0
		lastDrillColW = 0.0
		when(fArr
			res = boomflow_QTE_ArrangeDrillLegends(
				rightX topAnchorY (topAnchorY - leftBotY) tableTargetW
				etchSubs sortedSpans totalHoles pthCnt npthCnt slotCnt scale preLayerMap tbCache
			)
			arrangedDrill = nth(0 res)
			createdObjs = createdObjs + nth(1 res)
			when(nth(4 res) > rightMaxX rightMaxX = nth(4 res))
			when(nth(3 res) < rightBotY rightBotY = nth(3 res))
			rightColBoxes = nth(6 res)
			foreach(cb rightColBoxes
				placedBoxes = append1(placedBoxes cb)
			)
			when(rightColBoxes && length(rightColBoxes) > 0
				let((firstCb lastCb)
					firstCb = car(rightColBoxes)
					lastCb = car(last(rightColBoxes))
					firstDrillColW = abs(nth(2 firstCb) - nth(0 firstCb))
					lastDrillColW = abs(nth(2 lastCb) - nth(0 lastCb))
				)
			)
			if(arrangedDrill > 0 then
				createdLayers = append1(createdLayers "MANUFACTURING/NCLEGEND-*")
			else
				when(nth(1 res) > 0
					createdLayers = append1(createdLayers "MANUFACTURING/BF_DRILL_SUMMARY")
				)
			)
		)

		; =====================================================================
		; ZONE D (Water-Level Balanced Column): Fabrication Notes
		; =====================================================================
		when(fNotes
			let((notesX notesY notesW)
				if(leftBotY > rightBotY then
					notesX = leftX
					notesY = leftCurY
					notesW = tableTargetW
				else
					notesX = rightX
					notesY = if(rightBotY < topAnchorY then (rightBotY - 10.0 * mmToDu) else topAnchorY)
					notesW = if(length(rightColBoxes) >= 2 && firstDrillColW >= 150.0 * mmToDu then
						firstDrillColW
					else
						if(firstDrillColW >= 150.0 * mmToDu then firstDrillColW else max(175.0 * mmToDu tableTargetW))
					)
				)
				res = boomflow_QTE_DrawFabNotes(
					notesX notesY designUnits length(or(etchSubs nil)) totalThickMm
					slotCnt bbViaCnt length(or(sortedSpans nil))
					ipcClass surfaceFinish smColor silkColor fFill fNfp scale notesW tbCache
				)
				createdObjs = createdObjs + nth(0 res)
				placedBoxes = append1(placedBoxes list(nth(1 res) nth(2 res) nth(3 res) nth(4 res)))
				createdLayers = append1(createdLayers "MANUFACTURING/BF_FAB_NOTES")
			)
		)

		; =====================================================================
		; COMPUTE CONTENT BOUNDS -> DOCK ZONE E (TITLE BLOCK)
		; =====================================================================
		cX0 = 1.0e12 cY0 = 1.0e12 cX1 = -1.0e12 cY1 = -1.0e12
		foreach(pb placedBoxes
			when(nth(0 pb) < cX0 cX0 = nth(0 pb))
			when(nth(1 pb) < cY0 cY0 = nth(1 pb))
			when(nth(2 pb) > cX1 cX1 = nth(2 pb))
			when(nth(3 pb) > cY1 cY1 = nth(3 pb))
		)
		sheetPad = 12.0 * mmToDu
		titleW = if(lastDrillColW >= 165.0 * mmToDu && lastDrillColW <= 215.0 * mmToDu then
			lastDrillColW
		else
			185.0 * mmToDu
		)
		titleH = boomflow_QTE_TitleBlockHeight(scale tbCache)

		inX0 = cX0 - sheetPad
		inX1 = max((cX1 + sheetPad) (inX0 + titleW + 2.0 * sheetPad))
		inY1 = cY1 + sheetPad
		naturalInY0 = cY0 - sheetPad
		inY0 = naturalInY0

		when(fTitle
			tbX1 = inX1
			tbX0 = tbX1 - titleW
			obstacleMinY = 1.0e12
			hasObs = nil
			foreach(pb placedBoxes
				when((nth(2 pb) > (tbX0 - 4.0 * mmToDu)) && (nth(0 pb) < (tbX1 + 4.0 * mmToDu))
					hasObs = t
					when(nth(1 pb) < obstacleMinY obstacleMinY = nth(1 pb))
				)
			)
			maxAllowedTbY1 = if(hasObs then (obstacleMinY - 8.0 * mmToDu) else (inY1 - sheetPad))
			if((naturalInY0 + titleH) <= maxAllowedTbY1 then
				inY0 = naturalInY0
				tbY1 = inY0 + titleH
			else
				tbY1 = maxAllowedTbY1
				inY0 = tbY1 - titleH
			)
		)

		ctx->createdObjs = createdObjs
		ctx->arrangedDrill = arrangedDrill
		ctx->createdLayers = createdLayers
		ctx->inX0 = inX0 ctx->inY0 = inY0 ctx->inX1 = inX1 ctx->inY1 = inY1
		ctx->titleW = titleW ctx->titleH = titleH
		ctx->viewLblX = viewLblX ctx->viewLblY = viewLblY
		ctx->phase1Ok = t
	)
	t
)
)

/* Cloaked Phase 2 runner for PlaceFabDrawing: draws Title Block and adaptive Sheet Frame
   after final design extents have been verified outside axlDBCloak. */
procedure( boomflow_QTE_FabPhase2Runner()
let((ctx res)
	ctx = boomflow_QTE_CloakState
	when(ctx
		when(ctx->fTitle
			res = boomflow_QTE_DrawTitleBlock(
				(ctx->inX1 - ctx->titleW) (ctx->inY0 + ctx->titleH) ctx->titleW
				ctx->designName ctx->revision ctx->boardW ctx->boardH ctx->totalThickMm
				length(or(ctx->etchSubs nil)) ctx->totalHoles ctx->pthCnt ctx->npthCnt
				length(or(ctx->sortedSpans nil)) ctx->designUnits ctx->ipcClass ctx->surfaceFinish ctx->scale ctx->tbCache
			)
			ctx->createdObjs = ctx->createdObjs + nth(0 res)
			ctx->createdLayers = append1(ctx->createdLayers "MANUFACTURING/BF_TITLE_BLOCK")
		)
		when(ctx->fFrame
			res = boomflow_QTE_DrawSheetFrame(ctx->inX0 ctx->inY0 ctx->inX1 ctx->inY1 ctx->scale ctx->viewLblX ctx->viewLblY ctx->tbCache)
			ctx->createdObjs = ctx->createdObjs + nth(0 res)
			ctx->createdLayers = append1(ctx->createdLayers "DRAWING FORMAT/BF_SHEET_FRAME")
		)
		ctx->phase2Ok = t
	)
	t
)
)

/* Master entry point: Place complete PCB Fab Drawing Kit inside an Adaptive Zoned Engineering Sheet
   with zero overlap, balanced multi-column drill grids, aligned table widths, and bottom-right
   flush-docked Engineering Title Block.
   Single-responsibility architecture:
     1) Single batched layer scan (all BoomFlow layers + NCLEGEND* + 16.6 line outline)
     2) Declarative layer creation & coloring from boomflow_QTE_BuildFabLayerSpecs
     3) Hidden canvas + axlDBCloak bulk delete, pure geometry emission & drill table moves
     4) Guaranteed visibility restore + single final axlVisibleUpdate(t) */
procedure( boomflow_QTE_PlaceFabDrawing(outlineClass revision incXsec incStackup incArrangeDrill incNotes incDims incTitle incFilmBlock incTooling ipcClass surfaceFinish smColor silkColor copperFillMicrovias keepNfp @optional (incFrame t))
prog((dsn designPath designName unitsPair designUnits scale mmToDu oClass
      extents bx0 by0 bx1 by1 boardW boardH
      etchSubs xs totalThickMm row rKind rThickMm
      drillAnalysis pthCnt npthCnt slotCnt bbViaCnt sortedSpans stackedCombos totalHoles
      fXsec fStack fArr fNotes fDims fTitle fFilm fTool fFill fNfp fFrame
      clearLayers queryLayers preLayerMap oldObjsToDelete hasNcLegends
      savedVis savedEn savedOn colorPalette tbCache layerSpecs spec visibleLayersToShow hiddenFilmLayers
      ctx runAttempt createdObjs arrangedDrill createdLayers ly o msc filmList idx tag subLayer)
	dsn = car(errset(axlDBGetDesign() nil))
	unless(dsn
		return(boomflow_QTE_JsonErr("No design is open."))
	)

	designPath = or(boomflow_QTE_DesignPath() "")
	designName = if(designPath != "" then boomflow_QTE_BaseName(designPath) else or(car(errset(axlCurrentDesign() nil)) "BOARD"))
	unitsPair = car(errset(axlDBGetDesignUnits() nil))
	designUnits = or(car(unitsPair) "millimeters")
	scale = boomflow_QTE_ToMmScale()
	mmToDu = 1.0 / scale

	oClass = boomflow_QTE_ResolveOutlineClass(if(stringp(outlineClass) && outlineClass != "" then outlineClass else "DESIGN_OUTLINE"))
	etchSubs = car(errset(axlSubclasses("ETCH") nil))
	xs = car(errset(axlGetXSection() nil))
	totalThickMm = 0.0
	foreach(row or(xs nil)
		when(listp(row)
			rKind = upperCase(or(cadr(row) ""))
			rThickMm = boomflow_QTE_ParseThicknessMm(cadddr(row))
			when(rThickMm > 0.0 && rKind != "SURFACE"
				totalThickMm = totalThickMm + rThickMm
			)
		)
	)

	fXsec = boomflow_QTE_ToBool(incXsec)
	fStack = boomflow_QTE_ToBool(incStackup)
	fArr = boomflow_QTE_ToBool(incArrangeDrill)
	fNotes = boomflow_QTE_ToBool(incNotes)
	fDims = boomflow_QTE_ToBool(incDims)
	fTitle = boomflow_QTE_ToBool(incTitle)
	fFilm = boomflow_QTE_ToBool(incFilmBlock)
	fTool = boomflow_QTE_ToBool(incTooling)
	fFill = boomflow_QTE_ToBool(copperFillMicrovias)
	fNfp = boomflow_QTE_ToBool(keepNfp)
	fFrame = boomflow_QTE_ToBool(incFrame)

	; Build single batched selection covering ALL BoomFlow layers + NCLEGEND* + 16.6 line outline
	clearLayers = boomflow_QTE_AllFabClearLayers()
	queryLayers = clearLayers
	when(fArr
		foreach(msc or(car(errset(axlSubclasses("MANUFACTURING") nil)) nil)
			when(rexMatchp("^NCLEGEND" msc)
				queryLayers = append1(queryLayers strcat("MANUFACTURING/" msc))
			)
		)
	)
	; Include outline layer in same batch whenever shape-based outline is empty (SPB 16.6 line outlines)
	unless((oClass == "DESIGN_OUTLINE" && car(errset(dsn->designOutline nil))) || boomflow_QTE_GetShapesSafe(strcat("BOARD GEOMETRY/" oClass))
		queryLayers = cons(strcat("BOARD GEOMETRY/" oClass) queryLayers)
	)

	preLayerMap = boomflow_QTE_SelectLayersMap(queryLayers)

	extents = boomflow_QTE_GetBoardExtents(dsn oClass preLayerMap)
	if(extents && listp(car(extents)) && listp(cadr(extents)) then
		bx0 = float(caar(extents))
		by0 = float(cadar(extents))
		bx1 = float(caadr(extents))
		by1 = float(cadadr(extents))
	else
		bx0 = 0.0 by0 = 0.0 bx1 = 100.0 * mmToDu by1 = 80.0 * mmToDu
	)
	boardW = abs(bx1 - bx0) * scale
	boardH = abs(by1 - by0) * scale

	drillAnalysis = boomflow_QTE_AnalyzeDrills(dsn etchSubs scale)
	pthCnt = nth(0 drillAnalysis)
	npthCnt = nth(1 drillAnalysis)
	slotCnt = nth(2 drillAnalysis)
	bbViaCnt = nth(3 drillAnalysis)
	sortedSpans = nth(5 drillAnalysis)
	stackedCombos = nth(6 drillAnalysis)
	totalHoles = nth(7 drillAnalysis)

	oldObjsToDelete = '()
	foreach(ly clearLayers
		foreach(o boomflow_QTE_MapNonSymObjs(preLayerMap ly)
			oldObjsToDelete = cons(o oldObjsToDelete)
		)
	)

	hasNcLegends = nil
	when(fArr
		foreach(msc or(car(errset(axlSubclasses("MANUFACTURING") nil)) nil)
			when(!hasNcLegends && rexMatchp("^NCLEGEND" msc)
				when(boomflow_QTE_MapHasNonSym(preLayerMap strcat("MANUFACTURING/" msc))
					hasNcLegends = t
				)
			)
		)
	)

	; Snapshot user visibility & Find Filter before hiding canvas for zero-redraw batch execution
	savedVis = car(errset(axlVisibleGet() nil))
	savedEn = car(errset(axlGetFindFilter(nil) nil))
	savedOn = car(errset(axlGetFindFilter(t) nil))
	colorPalette = boomflow_QTE_BuildColorCache()
	tbCache = boomflow_QTE_BuildTextBlockCache()
	visibleLayersToShow = '()
	hiddenFilmLayers = '()
	createdObjs = 0
	arrangedDrill = 0
	createdLayers = '()

	runAttempt = errset(progn(
		; Hide all layers during layer creation, color updates, bulk delete, drawing & moves
		axlVisibleDesign(nil)

		; Stage 1: Prepare all enabled non-conductor layers & colors from single declarative spec
		layerSpecs = boomflow_QTE_BuildFabLayerSpecs(fDims fTool fXsec fStack (fArr && !hasNcLegends) fNotes fTitle fFrame)
		foreach(spec layerSpecs
			ly = nth(0 spec)
			boomflow_QTE_EnsureNonConductorLayer(ly nil)
			when(numberp(nth(1 spec))
				boomflow_QTE_SetLayerColor(ly nth(1 spec) nth(2 spec) nth(3 spec) nil colorPalette)
			)
			visibleLayersToShow = append1(visibleLayersToShow ly)
		)
		when(fFilm
			boomflow_QTE_EnsureNonConductorLayer("DRAWING FORMAT/BF_FILM_FRAME" nil)
			visibleLayersToShow = append1(visibleLayersToShow "DRAWING FORMAT/BF_FILM_FRAME")
			filmList = boomflow_QTE_StandardFilmList(etchSubs)
			idx = 1
			foreach(fname filmList
				tag = boomflow_QTE_SanitizeLayerTag(fname)
				subLayer = strcat("DRAWING FORMAT/BF_FILM_" tag)
				boomflow_QTE_EnsureNonConductorLayer(subLayer nil)
				if(idx == 1 then
					visibleLayersToShow = append1(visibleLayersToShow subLayer)
				else
					hiddenFilmLayers = append1(hiddenFilmLayers subLayer)
				)
				idx++
			)
		)

		; Ensure Allegro drawing canvas has generous room upfront so zero objects are clipped by extents
		boomflow_QTE_EnsureDesignExtents(
			(bx0 - 65.0 * mmToDu)
			(by0 - 520.0 * mmToDu)
			(bx1 + 760.0 * mmToDu)
			(by1 + 100.0 * mmToDu)
			scale
		)

		; Stage 2: Execute bulk delete + Zones A/B/C/D + drill table moves inside axlDBCloak
		ctx = ncons(nil)
		ctx->bx0 = bx0 ctx->by0 = by0 ctx->bx1 = bx1 ctx->by1 = by1
		ctx->boardW = boardW ctx->boardH = boardH
		ctx->scale = scale ctx->mmToDu = mmToDu
		ctx->designName = designName ctx->revision = revision ctx->designUnits = designUnits
		ctx->etchSubs = etchSubs ctx->xs = xs ctx->totalThickMm = totalThickMm
		ctx->pthCnt = pthCnt ctx->npthCnt = npthCnt ctx->slotCnt = slotCnt ctx->bbViaCnt = bbViaCnt
		ctx->sortedSpans = sortedSpans ctx->stackedCombos = stackedCombos ctx->totalHoles = totalHoles
		ctx->fXsec = fXsec ctx->fStack = fStack ctx->fArr = fArr ctx->fNotes = fNotes
		ctx->fDims = fDims ctx->fTitle = fTitle ctx->fFilm = fFilm ctx->fTool = fTool
		ctx->fFill = fFill ctx->fNfp = fNfp ctx->fFrame = fFrame
		ctx->ipcClass = ipcClass ctx->surfaceFinish = surfaceFinish ctx->smColor = smColor ctx->silkColor = silkColor
		ctx->preLayerMap = preLayerMap
		ctx->oldObjsToDelete = oldObjsToDelete
		ctx->tbCache = tbCache
		ctx->phase1Ok = nil
		ctx->phase2Ok = nil

		boomflow_QTE_CloakState = ctx
		if(getd('axlDBCloak) then
			axlDBCloak('boomflow_QTE_FabPhase1Runner() '(shape))
		else
			boomflow_QTE_FabPhase1Runner()
		)
		unless(ctx->phase1Ok
			error("BoomFlow Fab Drawing Phase 1 failed.")
		)

		; Stage 3: Final extents verification outside axlDBCloak, then cloaked Title Block & Sheet Frame
		boomflow_QTE_EnsureDesignExtents(
			(ctx->inX0 - 20.0 * mmToDu)
			(ctx->inY0 - 20.0 * mmToDu)
			(ctx->inX1 + 20.0 * mmToDu)
			(ctx->inY1 + 20.0 * mmToDu)
			scale
		)
		when(fTitle || fFrame
			if(getd('axlDBCloak) then
				axlDBCloak('boomflow_QTE_FabPhase2Runner() '(shape))
			else
				boomflow_QTE_FabPhase2Runner()
			)
			unless(ctx->phase2Ok
				error("BoomFlow Fab Drawing Phase 2 failed.")
			)
		)

		createdObjs = or(ctx->createdObjs 0)
		arrangedDrill = or(ctx->arrangedDrill 0)
		createdLayers = or(ctx->createdLayers '())
		t
	) t)

	; Stage 4: Guaranteed cleanup, visibility restoration & SINGLE final redraw
	boomflow_QTE_CloakState = nil
	errset(axlDBRefreshId(nil) nil)
	when(savedVis
		errset(axlVisibleSet(savedVis) nil)
	)
	when(runAttempt
		foreach(ly visibleLayersToShow
			errset(axlVisibleLayer(ly t) nil)
		)
		foreach(ly hiddenFilmLayers
			errset(axlVisibleLayer(ly nil) nil)
		)
	)
	when(listp(savedEn)
		errset(
			axlSetFindFilter(
				?enabled cons("NOALL" savedEn)
				?onButtons cons("NOALL" if(listp(savedOn) then savedOn else nil))
			)
			nil
		)
	)
	errset(axlVisibleUpdate(t) nil)
	errset(axlFlushDisplay() nil)

	unless(runAttempt
		return(boomflow_QTE_JsonErr("Failed to place PCB fabrication drawings."))
	)

	return(strcat(
		"{\"ok\":true,"
		"\"createdObjects\":" boomflow_QTE_JsonInt(createdObjs) ","
		"\"arrangedDrillTables\":" boomflow_QTE_JsonInt(arrangedDrill) ","
		"\"drillSpanCount\":" boomflow_QTE_JsonInt(length(or(sortedSpans nil))) ","
		"\"stackedViaCombos\":" boomflow_QTE_JsonInt(length(or(stackedCombos nil))) ","
		"\"layers\":" boomflow_QTE_JsonStrList(createdLayers) "}"
	))
)
)

; =============================================================================
; Legacy Entry Point (Backward Compatibility)
; =============================================================================

procedure( boomflow_QTE_LegacySyncRun(pcbname outRoot outlineClass lineWidthMil doSetGerber doGerber doAsm doSmt doPdf doDxf doIpc)
let((artpath asmpath smtpath dxfpath pdfpath)
	artpath = strcat(outRoot "/" pcbname "_CAM")
	asmpath = strcat(outRoot "/" pcbname "_ASM")
	smtpath = strcat(outRoot "/" pcbname "_SMT")
	dxfpath = strcat(outRoot "/" pcbname "_DXF")
	pdfpath = strcat(outRoot "/" pcbname "_PDF")
	when(doSetGerber
		boomflow_QTE_Step_SetGerber(outlineClass lineWidthMil "rebuild" t t "assembly" t t nil "MILLIMETERS" 4 4)
	)
	when(doGerber
		boomflow_QTE_Step_ExportGerber(artpath pcbname t "MILLIMETERS" 4 4 nil "")
	)
	when(doAsm
		boomflow_QTE_Step_ExportAsm(asmpath)
	)
	when(doSmt
		boomflow_QTE_Step_ExportSmt(smtpath pcbname)
	)
	when(doPdf
		boomflow_QTE_Step_ExportPdf(pdfpath pcbname "both")
	)
	when(doDxf
		boomflow_QTE_Step_ExportDxf(dxfpath pcbname outlineClass t nil)
	)
	when(doIpc
		boomflow_QTE_Step_ExportIpc(artpath pcbname)
	)
	t
)
)

procedure( boomflow_QuickExport_Run(outlineClass lineWidthMil doDrill doSetGerber doGerber doAsm doSmt doPdf doDxf doIpc)
prog((designPath designDir pcbname outRoot scrPath port)
	unless(axlDBGetDesign()
		return("QUICK_EXPORT_FAILED:No design is open.")
	)
	when(!stringp(outlineClass) || outlineClass == ""
		outlineClass = "OUTLINE"
	)
	outlineClass = upperCase(outlineClass)
	unless(member(outlineClass '("OUTLINE" "DESIGN_OUTLINE"))
		return("QUICK_EXPORT_FAILED:Unsupported board outline class. Use OUTLINE or DESIGN_OUTLINE.")
	)
	outlineClass = boomflow_QTE_ResolveOutlineClass(outlineClass)
	lineWidthMil = boomflow_QTE_ToFloat(lineWidthMil 6.0)
	when(lineWidthMil <= 0.0 lineWidthMil = 6.0)
	unless(doDrill || doSetGerber || doGerber || doAsm || doSmt || doPdf || doDxf || doIpc
		return("QUICK_EXPORT_FAILED:No export steps selected.")
	)

	designPath = boomflow_QTE_DesignPath()
	unless(designPath
		return("QUICK_EXPORT_FAILED:Unable to read the current design name.")
	)
	designDir = boomflow_QTE_DirOf(designPath)
	pcbname = boomflow_QTE_BaseName(designPath)
	outRoot = strcat(boomflow_QTE_StripTrailingSlash(designDir) "/Output")
	boomflow_QTE_EnsureDir(outRoot)

	if(doDrill then
		scrPath = strcat(boomflow_QTE_StripTrailingSlash(boomflow_QTE_WorkDir()) "/_boomflow_qte_legacy_drill.scr")
		boomflow_QTE_Step_AddDrill(4 4 nil scrPath strcat(scrPath ".done"))
		port = outfile(strcat(scrPath ".batch"))
		when(port
			fprintf(port "# Allegro script\nversion %s\n" sprintf(nil "%.1f" boomflow_QTE_ToFloat(car(errset(axlVersion('version) nil)) 17.2)))
			fprintf(port "skill errset(boomflow_QTE_LegacySyncRun(\"%s\" \"%s\" \"%s\" %L %L %L %L %L %L %L %L) t)\n"
				pcbname outRoot outlineClass lineWidthMil doSetGerber doGerber doAsm doSmt doPdf doDxf doIpc)
			close(port)
			axlShell(sprintf(nil "replay \"%s.batch\"" scrPath))
		)
		return(t)
	else
		boomflow_QTE_LegacySyncRun(pcbname outRoot outlineClass lineWidthMil doSetGerber doGerber doAsm doSmt doPdf doDxf doIpc)
		return(t)
	)
)
)
