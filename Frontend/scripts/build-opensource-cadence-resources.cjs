const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const CADENCE_RESOURCE_STAGE = path.join("src-tauri", "generated", "opensource-cadence");
const OPENSOURCE_TAURI_CONFIG = path.join("src-tauri", "generated", "tauri.opensource-resources.json");
const NSIS_RESOURCE_MANIFEST = path.join("src-tauri", "generated", "boomflow-resource-manifest.nsh");
const GO_ENV = "BOOMFLOW_GO";
const BRIDGE_SERVER_EXE = "boomflow_bridge_server.exe";
const BRIDGE_WIRE_VERSION = 2;

function trim(value) {
  return String(value || "").trim();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function removeIfExists(target) {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function copyRecursive(source, target, filter) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    ensureDir(target);
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      copyRecursive(
        path.join(source, entry.name),
        path.join(target, entry.name),
        filter
      );
    }
    return;
  }

  if (!filter(source)) {
    return;
  }

  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
}

function findOnPath(commandName) {
  const pathEnv = process.env.PATH || "";
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, commandName.endsWith(ext) ? commandName : `${commandName}${ext}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return "";
}

function resolveGo() {
  const configured = trim(process.env[GO_ENV]);
  if (configured) {
    if (!fs.existsSync(configured)) {
      throw new Error(`${GO_ENV} does not exist: ${configured}`);
    }
    return configured;
  }

  const pathCandidate = findOnPath("go.exe") || findOnPath("go");
  if (pathCandidate) return pathCandidate;

  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    localAppData ? path.join(localAppData, "Programs", "go", "bin", "go.exe") : "",
    "C:\\Program Files\\Go\\bin\\go.exe",
    "D:\\Program Files\\Go\\bin\\go.exe"
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return "";
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: options.stdio || "inherit",
      cwd: options.cwd,
      env: options.env || process.env,
      shell: false
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`${command} terminated by signal ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`${command} failed with exit code ${code}`));
        return;
      }
      resolve();
    });
  });
}

async function buildNativeBridgeServer(repoRoot, outputPath) {
  const nativeRoot = path.join(repoRoot, "Native", "cadence_bridge_server");
  const goMod = path.join(nativeRoot, "go.mod");
  const prebuiltPath = path.join(repoRoot, "Cadence", BRIDGE_SERVER_EXE);

  const goPath = resolveGo();
  if (goPath && fs.existsSync(goMod)) {
    ensureDir(path.dirname(outputPath));
    await run(
      goPath,
      ["build", "-trimpath", "-ldflags=-s -w", "-o", outputPath, "."],
      {
        cwd: nativeRoot,
        env: { ...process.env, CGO_ENABLED: "0" }
      }
    );
    if (!fs.existsSync(outputPath)) {
      throw new Error(`Native bridge server build did not create binary: ${outputPath}`);
    }
    return outputPath;
  }

  if (fs.existsSync(prebuiltPath)) {
    ensureDir(path.dirname(outputPath));
    fs.copyFileSync(prebuiltPath, outputPath);
    return outputPath;
  }

  throw new Error(
    [
      `Cannot build ${BRIDGE_SERVER_EXE} because Go was not found.`,
      `Install Go 1.21+ or set ${GO_ENV}=path\\to\\go.exe.`
    ].join("\n")
  );
}

function readAppVersion(projectRoot) {
  const tauriConfPath = path.join(projectRoot, "src-tauri", "tauri.conf.json");
  const raw = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  const ver = trim(raw.version).replace(/[^A-Za-z0-9._-]+/g, "_");
  return ver || "0.0.0";
}

function collectStagedFilesSorted(baseDir, currentDir = baseDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectStagedFilesSorted(baseDir, fullPath, acc);
    } else if (entry.isFile()) {
      const relPosix = path.relative(baseDir, fullPath).replace(/\\/g, "/");
      const relWin = relPosix.replace(/\//g, "\\");
      const size = fs.statSync(fullPath).size;
      acc.push({ fullPath, relPosix, relWin, size });
    }
  }
  return acc;
}

function computeContentRuntimeId(appVersion, runtimeCadenceDir) {
  const files = collectStagedFilesSorted(runtimeCadenceDir);
  const hasher = crypto.createHash("sha256");
  const payloadFiles = {};
  for (const file of files) {
    const bytes = fs.readFileSync(file.fullPath);
    payloadFiles[file.relPosix] = crypto.createHash("sha256").update(bytes).digest("hex");
    hasher.update(file.relPosix, "utf8");
    hasher.update("\0", "utf8");
    hasher.update(bytes);
    hasher.update("\0", "utf8");
  }
  const shortHash = hasher.digest("hex").slice(0, 8);
  return {
    runtimeId: `${appVersion}-${shortHash}`,
    payloadFiles
  };
}

function buildPointerContent(runtimeId, appVersion) {
  return [
    `runtime=${runtimeId}`,
    `version=${appVersion}`,
    `bridge_wire=${BRIDGE_WIRE_VERSION}`,
    ""
  ].join("\r\n");
}

function buildAllegroStubScript() {
  return `; BoomFlow Allegro Stable Entrypoint Stub (Versioned Runtime Loader)
; allegro.ilinit always points to this fixed path. Actual runtime scripts and
; boomflow_bridge_server.exe live under Cadence/runtime/<id>/Cadence/ so OTA
; updates never overwrite files locked by running Allegro sessions.

unless(and(getd('boomflow_runtime_load_target) getd('boomflow_runtime_is_session_healthy))
procedure( boomflow_stub_strip_ws(raw)
let((s len)
	s = if(stringp(raw) then raw else "")
	len = strlen(s)
	while(len > 0 && member(substring(s 1 1) '(" " "\\t" "\\r" "\\n" "\\""))
		s = if(len <= 1 then "" else substring(s 2 len - 1))
		len = strlen(s)
	)
	while(len > 0 && member(substring(s len 1) '(" " "\\t" "\\r" "\\n" "\\""))
		s = if(len <= 1 then "" else substring(s 1 len - 1))
		len = strlen(s)
	)
	s
)
)

procedure( boomflow_stub_root_from_script(rawPath)
prog((p lower parts root)
	p = boomflow_stub_strip_ws(rawPath)
	when(p == ""
		return(nil)
	)
	p = axlOSSlash(p)
	lower = lowerCase(p)
	parts = parseString(p "/\\\\")
	root = nil
	when(rexMatchp("/cadence/allegro/boomflow_bridge\\\\.il$" lower) && length(parts) >= 4
		root = buildString(reverse(cdddr(reverse(parts))) "/")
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

procedure( boomflow_stub_extract_load_path(line)
prog((trimmed lower rest semi q1 q2 cand candLower)
	unless(stringp(line)
		return(nil)
	)
	trimmed = boomflow_stub_strip_ws(line)
	when(trimmed == "" || substring(trimmed 1 1) == ";"
		return(nil)
	)
	lower = lowerCase(line)
	unless(rexMatchp("boomflow_bridge\\\\.il" lower)
		return(nil)
	)
	rest = line
	while(rest && rest != ""
		q1 = nindex(rest "\\"")
		semi = nindex(rest ";")
		when(semi && (!q1 || semi < q1)
			return(nil)
		)
		unless(q1
			return(nil)
		)
		rest = if(q1 >= strlen(rest) then "" else substring(rest q1 + 1 strlen(rest) - q1))
		q2 = nindex(rest "\\"")
		unless(q2
			return(nil)
		)
		cand = if(q2 <= 1 then "" else substring(rest 1 q2 - 1))
		when(cand != ""
			candLower = lowerCase(cand)
			when(rexMatchp("boomflow_bridge\\\\.il$" candLower)
				return(cand)
			)
		)
		rest = if(q2 >= strlen(rest) then "" else substring(rest q2 + 1 strlen(rest) - q2))
	)
	return(nil)
)
)

procedure( boomflow_stub_resolve_root(@optional loadedScriptPath)
prog((root tt file port line cand resolved)
	when(stringp(loadedScriptPath) && loadedScriptPath != ""
		root = boomflow_stub_root_from_script(loadedScriptPath)
		when(root
			return(root)
		)
	)
	tt = setof(x0 getSkillPath() (isFile(strcat(x0 "/allegro.ilinit")) == t))
	foreach(dir tt
		unless(root
			file = strcat(axlOSSlash(dir) "/allegro.ilinit")
			port = infile(file)
			when(port
				while(gets(line port)
					cand = boomflow_stub_extract_load_path(line)
					when(cand
						resolved = boomflow_stub_root_from_script(cand)
						when(resolved
							root = resolved
						)
					)
				)
				close(port)
			)
		)
	)
	when(root && root != ""
		return(root)
	)
	return(axlOSSlash(getWorkingDir()))
)
)

procedure( boomflow_runtime_is_safe_id(rtId)
	and(
		stringp(rtId)
		rtId != ""
		!rexMatchp("[/\\\\\\\\]" rtId)
		!rexMatchp("\\\\.\\\\." rtId)
		substring(rtId 1 1) != "."
	)
)

procedure( boomflow_runtime_file_sig(filePath)
let((mt sz)
	if(stringp(filePath) && isFile(filePath) then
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

procedure( boomflow_runtime_read_pointer(pointerFile)
prog((port line trimmed rtId)
	unless(stringp(pointerFile) && isFile(pointerFile)
		return(nil)
	)
	rtId = nil
	port = infile(pointerFile)
	when(port
		while(gets(line port)
			trimmed = boomflow_stub_strip_ws(line)
			when(strncmp(trimmed "runtime=" 8) == 0 && strlen(trimmed) > 8
				let((val)
					val = boomflow_stub_strip_ws(substring(trimmed 9 strlen(trimmed) - 8))
					when(boomflow_runtime_is_safe_id(val)
						rtId = val
					)
				)
			)
		)
		close(port)
	)
	return(rtId)
)
)

procedure( boomflow_runtime_find_fallback(stubRoot)
prog((rtRoot entries bestId bestMtime candCore candComplete mtRet mt)
	rtRoot = strcat(stubRoot "/Cadence/runtime")
	unless(isDir(rtRoot)
		return(nil)
	)
	entries = car(errset(getDirFiles(rtRoot) nil))
	bestId = nil
	bestMtime = -1
	foreach(name entries
		when(boomflow_runtime_is_safe_id(name)
			candComplete = strcat(rtRoot "/" name "/Cadence/.complete")
			candCore = strcat(rtRoot "/" name "/Cadence/allegro/boomflow_bridge.il")
			when(isFile(candComplete) && isFile(candCore)
				mtRet = errset(fileTimeModified(candComplete) nil)
				mt = if(mtRet && numberp(car(mtRet)) then car(mtRet) else 0)
				when(bestId == nil || mt > bestMtime
					bestId = name
					bestMtime = mt
				)
			)
		)
	)
	return(bestId)
)
)

procedure( boomflow_runtime_is_session_healthy()
	and(
		boundp('boomflow_global)
		boomflow_global->RuntimeLoaded == t
		or(
			boomflow_global->BridgeDeferredInitTimerId != nil
			boomflow_global->BridgeReadyTimerId != nil
			and(
				getd('boomflow_bridge_is_tcp_server_alive)
				car(errset(boomflow_bridge_is_tcp_server_alive() nil)) == t
				boomflow_global->BridgeTcpPort != nil
			)
		)
	)
)

procedure( boomflow_runtime_load_target(stubRoot @optional forceReload)
prog((pointerFile pointerSig rtId targetCore prevRtId loadRet prevRoot prevPath prevInstall prevLoaded prevSigs)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	unless(stringp(stubRoot) && stubRoot != ""
		return(nil)
	)
	pointerFile = strcat(stubRoot "/Cadence/current.txt")
	pointerSig = boomflow_runtime_file_sig(pointerFile)
	rtId = boomflow_runtime_read_pointer(pointerFile)
	targetCore = if(rtId then strcat(stubRoot "/Cadence/runtime/" rtId "/Cadence/allegro/boomflow_bridge.il") else nil)
	unless(targetCore && isFile(targetCore)
		when(boomflow_global->RuntimeLoaded
			error("BoomFlow Allegro runtime unavailable; keeping the current session.\\n")
		)
		rtId = boomflow_runtime_find_fallback(stubRoot)
		targetCore = if(rtId then strcat(stubRoot "/Cadence/runtime/" rtId "/Cadence/allegro/boomflow_bridge.il") else nil)
	)
	unless(targetCore && isFile(targetCore)
		printf(">>BoomFlow runtime missing under %s/Cadence/runtime; launch BoomFlow once to repair.\\n" stubRoot)
		return(nil)
	)
	prevRtId = boomflow_global->RuntimeId
	when(!forceReload && equal(prevRtId rtId) && boomflow_runtime_is_session_healthy()
		boomflow_global->PointerSig = pointerSig
		return(t)
	)
	; The core's initialization needs provisional paths. Commit the pointer only after load.
	prevRoot = boomflow_global->ActiveRuntimeRoot
	prevPath = boomflow_global->ScriptPath
	prevInstall = boomflow_global->InstallPath
	prevLoaded = boomflow_global->RuntimeLoaded
	prevSigs = boomflow_global->ToolFileSigs
	boomflow_global->RuntimeId = rtId
	boomflow_global->ActiveRuntimeRoot = strcat(stubRoot "/Cadence/runtime/" rtId)
	boomflow_global->ScriptPath = targetCore
	when(prevRtId && !equal(prevRtId rtId)
		boomflow_global->ToolFileSigs = nil
	)
	if(getd('boomflow_load_skill_quiet) then
		loadRet = errset(boomflow_load_skill_quiet(targetCore) t)
	else
		loadRet = errset(load(targetCore) t)
	)
	if(loadRet && car(loadRet) then
		boomflow_global->StubRoot = stubRoot
		boomflow_global->PointerFile = pointerFile
		boomflow_global->PointerSig = pointerSig
		return(t)
	else
		boomflow_global->RuntimeId = prevRtId
		boomflow_global->ActiveRuntimeRoot = prevRoot
		boomflow_global->ScriptPath = prevPath
		boomflow_global->InstallPath = prevInstall
		boomflow_global->RuntimeLoaded = prevLoaded
		boomflow_global->ToolFileSigs = prevSigs
		error(sprintf(nil "BoomFlow failed to load runtime %s (%s)\\n" rtId targetCore))
	)
)
)

procedure( boomflow_runtime_maybe_switch(@optional verifyPointer)
prog((pointerFile curSig nextRt)
	unless(boundp('boomflow_global) && stringp(boomflow_global->StubRoot) && boomflow_global->StubRoot != ""
		return(nil)
	)
	pointerFile = or(boomflow_global->PointerFile strcat(boomflow_global->StubRoot "/Cadence/current.txt"))
	curSig = boomflow_runtime_file_sig(pointerFile)
	when(!verifyPointer && curSig && equal(curSig boomflow_global->PointerSig) && boomflow_global->RuntimeId
		return(nil)
	)
	nextRt = boomflow_runtime_read_pointer(pointerFile)
	unless(nextRt
		when(verifyPointer
			error("BoomFlow runtime pointer unavailable.\\n")
		)
		return(nil)
	)
	when(nextRt && !equal(nextRt boomflow_global->RuntimeId)
		return(boomflow_runtime_load_target(boomflow_global->StubRoot t))
	)
	when(curSig
		boomflow_global->PointerSig = curSig
	)
	return(nil)
)
)
) ; end unless stub procedures already defined

let((bfStubPath bfRet bfSimp bfStubRoot)
	bfStubPath = nil
	when(boundp('piport) && piport
		bfRet = errset(get_filename(piport) nil)
		when(bfRet && stringp(car(bfRet))
			bfStubPath = boomflow_stub_strip_ws(car(bfRet))
			when(bfStubPath != "" && getd('simplifyFilename)
				bfSimp = errset(simplifyFilename(bfStubPath) nil)
				when(bfSimp && stringp(car(bfSimp)) && isFile(boomflow_stub_strip_ws(car(bfSimp)))
					bfStubPath = boomflow_stub_strip_ws(car(bfSimp))
				)
			)
		)
	)
	unless(boundp('boomflow_global)
		defvar(boomflow_global ncons(nil))
	)
	when(stringp(bfStubPath) && bfStubPath != ""
		boomflow_global->StubScriptPath = bfStubPath
	)
	bfStubRoot = boomflow_stub_resolve_root(or(bfStubPath boomflow_global->StubScriptPath))
	; Pass nil so secondary allegro.ilinit hooks (e.g. share/pcb/etc + user pcbenv) become
	; instant no-ops when the same runtime is already healthy/scheduled, while offline sessions
	; or newer current.txt runtime pointers still load/restart immediately.
	boomflow_runtime_load_target(bfStubRoot nil)
)
`;
}

function buildCaptureStubScript() {
  return `# BoomFlow OrCAD Capture Stable Entrypoint Stub (Versioned Runtime Loader)
# capAutoLoad/boomflow_autoload.tcl always points to this fixed path. Actual runtime
# scripts, OFF-PAGE.OLB, and boomflow_bridge_server.exe live under
# Cadence/runtime/<id>/Cadence/ so OTA updates never touch files locked by Capture.
# Compatible with Tcl 8.4+ (SPB 16.6 through 25.1).

namespace eval ::BoomFlowRuntime {
    variable stubPath
    if {![info exists stubPath]} { set stubPath "" }
    variable stubRoot
    if {![info exists stubRoot]} { set stubRoot "" }
    variable pointerFile
    if {![info exists pointerFile]} { set pointerFile "" }
    variable pointerSig
    if {![info exists pointerSig]} { set pointerSig "" }
    variable activeRuntimeId
    if {![info exists activeRuntimeId]} { set activeRuntimeId "" }
    variable activeCorePath
    if {![info exists activeCorePath]} { set activeCorePath "" }

    set _self [info script]
    if {$_self ne ""} {
        set stubPath [file normalize $_self]
        if {[string match "//?/*" $stubPath]} {
            set stubPath [string range $stubPath 4 end]
        } elseif {[string match "\\\\\\\\?\\\\*" $stubPath]} {
            set stubPath [string range $stubPath 4 end]
        }
        set stubRoot [file dirname [file dirname [file dirname $stubPath]]]
        set pointerFile [file join $stubRoot "Cadence" "current.txt"]
    }
}

proc ::BoomFlowRuntime::isSafeId {rtId} {
    if {$rtId eq ""} {
        return 0
    }
    if {[string match ".*" $rtId]} {
        return 0
    }
    return [regexp {^[A-Za-z0-9][A-Za-z0-9._-]*$} $rtId]
}

proc ::BoomFlowRuntime::fileSig {filePath} {
    if {$filePath eq "" || ![file exists $filePath]} {
        return ""
    }
    set mt 0
    set sz 0
    catch {set mt [file mtime $filePath]}
    catch {set sz [file size $filePath]}
    return "\${mt}:\${sz}"
}

proc ::BoomFlowRuntime::readPointer {filePath} {
    if {$filePath eq "" || ![file exists $filePath]} {
        return ""
    }
    set rtId ""
    if {[catch {
        set fh [open $filePath r]
        set content [read $fh]
        close $fh
        foreach rawLine [split $content "\\n"] {
            set line [string trim $rawLine]
            if {[regexp {^runtime=(.+)$} $line _ val]} {
                set cand [string trim $val]
                if {[::BoomFlowRuntime::isSafeId $cand]} {
                    set rtId $cand
                }
            }
        }
    }]} {
        return ""
    }
    return $rtId
}

proc ::BoomFlowRuntime::findFallback {rootDir} {
    set rtDir [file join $rootDir "Cadence" "runtime"]
    if {![file isdirectory $rtDir]} {
        return ""
    }
    set bestId ""
    set bestMtime -1
    foreach entry [glob -nocomplain -directory $rtDir *] {
        if {![file isdirectory $entry]} {
            continue
        }
        set name [file tail $entry]
        if {![::BoomFlowRuntime::isSafeId $name]} {
            continue
        }
        set completeMarker [file join $entry "Cadence" ".complete"]
        set coreFile [file join $entry "Cadence" "capture" "capture_bridge.tcl"]
        if {[file exists $completeMarker] && [file exists $coreFile]} {
            set mt 0
            catch {set mt [file mtime $completeMarker]}
            if {$bestId eq "" || $mt > $bestMtime} {
                set bestId $name
                set bestMtime $mt
            }
        }
    }
    return $bestId
}

proc ::BoomFlowRuntime::loadActive {{force 0}} {
    variable stubRoot
    variable pointerFile
    variable pointerSig
    variable activeRuntimeId
    variable activeCorePath
    variable loading

    if {$stubRoot eq ""} {
        return -code error "Capture runtime root is missing"
    }
    if {$pointerFile eq ""} {
        set pointerFile [file join $stubRoot "Cadence" "current.txt"]
    }

    set curSig [::BoomFlowRuntime::fileSig $pointerFile]
    set rtId [::BoomFlowRuntime::readPointer $pointerFile]
    set targetCore ""
    if {$rtId ne ""} {
        set targetCore [file join $stubRoot "Cadence" "runtime" $rtId "Cadence" "capture" "capture_bridge.tcl"]
    }
    if {$targetCore eq "" || ![file exists $targetCore]} {
        if {$activeRuntimeId ne "" || ([info exists ::BoomFlowCapture::started] && $::BoomFlowCapture::started)} {
            return -code error "Capture runtime unavailable; keeping the current session"
        }
        set rtId [::BoomFlowRuntime::findFallback $stubRoot]
        if {$rtId ne ""} {
            set targetCore [file join $stubRoot "Cadence" "runtime" $rtId "Cadence" "capture" "capture_bridge.tcl"]
        }
    }
    if {$targetCore eq "" || ![file exists $targetCore]} {
        return -code error "Capture runtime missing under [file join $stubRoot Cadence runtime]"
    }

    if {!$force && $activeRuntimeId eq $rtId && $activeCorePath eq $targetCore} {
        set pointerSig $curSig
        return 0
    }

    # Defer startup and module invalidation until the entire core has been sourced.
    set previous {}
    foreach key {scriptDir scriptPath coreSignature} {
        if {[info exists ::BoomFlowCapture::$key]} {
            lappend previous $key [set ::BoomFlowCapture::$key]
        }
    }
    set loading 1
    set rc [catch {uplevel #0 [list source $targetCore]} err]
    set loading 0
    if {$rc != 0} {
        foreach {key value} $previous {
            set ::BoomFlowCapture::$key $value
        }
        return -code error "Failed to load Capture runtime $rtId ($targetCore): $err"
    }
    set activeRuntimeId $rtId
    set pointerSig $curSig
    set activeCorePath $targetCore
    if {[llength [info procs ::BoomFlowCapture::invalidateModules]] > 0} {
        ::BoomFlowCapture::invalidateModules
    }
    if {[llength [info procs ::BoomFlowCapture::initializeAfterSource]] > 0} {
        ::BoomFlowCapture::initializeAfterSource
    }
    return 1
}

proc ::BoomFlowRuntime::maybeSwitch {} {
    variable pointerFile
    variable pointerSig
    variable activeRuntimeId

    if {$pointerFile eq ""} {
        return 0
    }
    set curSig [::BoomFlowRuntime::fileSig $pointerFile]
    if {$curSig ne "" && $curSig eq $pointerSig && $activeRuntimeId ne ""} {
        return 0
    }
    set nextRt [::BoomFlowRuntime::readPointer $pointerFile]
    if {$nextRt eq ""} {
        return 0
    }
    if {$nextRt ne "" && $nextRt ne $activeRuntimeId} {
        return [::BoomFlowRuntime::loadActive 1]
    }
    if {$curSig ne ""} {
        set pointerSig $curSig
    }
    return 0
}

::BoomFlowRuntime::loadActive 1
`;
}

function createNsisResourceManifest(projectRoot, stageRoot, runtimeId) {
  const manifestPath = path.join(projectRoot, NSIS_RESOURCE_MANIFEST);
  ensureDir(path.dirname(manifestPath));
  const files = collectStagedFilesSorted(stageRoot);
  const lines = [
    "; Auto-generated by Frontend/scripts/build-opensource-cadence-resources.cjs - DO NOT EDIT",
    `!define BOOMFLOW_STAGED_RUNTIME_ID "${runtimeId}"`,
    `!define BOOMFLOW_STAGED_RESOURCE_COUNT ${files.length}`,
    "!macro BoomFlowVerifyStagedResources errPathVar errCodeVar",
    "  !define bfStagedVerifyUid ${__LINE__}",
    "  StrCpy ${errPathVar} \"\"",
    "  StrCpy ${errCodeVar} 0"
  ];
  for (const file of files) {
    const escapedPath = file.relWin.replace(/\$/g, "$$").replace(/"/g, "$\\\"");
    lines.push(
      `  !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\\${escapedPath}" ${file.size} \${errPathVar} \${errCodeVar}`,
      `  \${If} \${errCodeVar} <> 0`,
      `    Goto bf_staged_verify_fail_\${bfStagedVerifyUid}`,
      `  \${EndIf}`
    );
  }
  lines.push(
    "  Goto bf_staged_verify_ok_${bfStagedVerifyUid}",
    "  bf_staged_verify_fail_${bfStagedVerifyUid}:",
    "  bf_staged_verify_ok_${bfStagedVerifyUid}:",
    "  !undef bfStagedVerifyUid",
    "!macroend",
    ""
  );
  fs.writeFileSync(manifestPath, `\uFEFF${lines.join("\r\n")}`, "utf8");
  return { manifestPath, fileCount: files.length };
}

function createOpenSourceTauriConfig(projectRoot, stageRoot, options = {}) {
  const configPath = path.join(projectRoot, OPENSOURCE_TAURI_CONFIG);
  ensureDir(path.dirname(configPath));
  const relativeSource = path
    .relative(path.join(projectRoot, "src-tauri"), path.join(stageRoot, "Cadence"))
    .replace(/\\/g, "/");
  const hasSigningKey = Boolean(
    options.forceUpdaterArtifacts ||
      trim(process.env.TAURI_SIGNING_PRIVATE_KEY) ||
      trim(process.env.TAURI_SIGNING_PRIVATE_KEY_PATH)
  );
  const payload = {
    bundle: {
      createUpdaterArtifacts: hasSigningKey,
      resources: {
        [relativeSource]: "Cadence"
      }
    }
  };
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { configPath, hasSigningKey };
}

async function buildOpenSourceCadenceResources(projectRoot, options = {}) {
  const repoRoot = path.resolve(projectRoot, "..");
  const sourceCadenceRoot = path.join(repoRoot, "Cadence");
  const stageRoot = path.join(projectRoot, CADENCE_RESOURCE_STAGE);
  const stageCadenceRoot = path.join(stageRoot, "Cadence");
  const tempRawCadenceRoot = path.join(stageRoot, ".raw-cadence-tmp");
  const appVersion = readAppVersion(projectRoot);

  if (!fs.existsSync(sourceCadenceRoot)) {
    throw new Error(`Cadence source directory was not found: ${sourceCadenceRoot}`);
  }

  removeIfExists(stageRoot);
  ensureDir(tempRawCadenceRoot);

  copyRecursive(sourceCadenceRoot, tempRawCadenceRoot, (filePath) => {
    const normalized = filePath.replace(/\\/g, "/");
    if (/\/Cadence\/allegro\/tcp_bridge_server\.js$/i.test(normalized)) return false;
    if (/\/Cadence\/capture\/capture_router_server\.js$/i.test(normalized)) return false;
    if (/\/Cadence\/capture\/debug_bridge\.py$/i.test(normalized)) return false;
    if (/\/Cadence\/capture\/BRIDGE_DEBUG\.md$/i.test(normalized)) return false;
    if (/\/OFF-PAGE\.OLBlck$/i.test(normalized)) return false;
    if (/~$/.test(normalized)) return false;
    return true;
  });

  await buildNativeBridgeServer(repoRoot, path.join(tempRawCadenceRoot, BRIDGE_SERVER_EXE));

  const { runtimeId, payloadFiles } = computeContentRuntimeId(
    appVersion,
    tempRawCadenceRoot
  );
  const runtimeTargetRoot = path.join(stageCadenceRoot, "runtime", runtimeId, "Cadence");
  ensureDir(path.dirname(runtimeTargetRoot));
  fs.renameSync(tempRawCadenceRoot, runtimeTargetRoot);

  // `.complete` is deliberately NOT staged: NSIS writes it in POSTINSTALL only after every file
  // passed verification, and the portable bundler writes it after copying the tree. A marker
  // shipped as a resource would be extracted before the rest of the runtime.
  fs.writeFileSync(
    path.join(runtimeTargetRoot, "runtime_meta.json"),
    `${JSON.stringify(
      {
        schema: 1,
        runtimeId,
        appVersion,
        bridgeWireVersion: BRIDGE_WIRE_VERSION,
        payloadFileCount: Object.keys(payloadFiles).length,
        payloadFiles
      },
      null,
      2
    )}\r\n`,
    "utf8"
  );

  // Write stable entrypoint stubs at fixed $INSTDIR\Cadence\... paths
  ensureDir(path.join(stageCadenceRoot, "allegro"));
  ensureDir(path.join(stageCadenceRoot, "capture"));
  fs.writeFileSync(
    path.join(stageCadenceRoot, "allegro", "boomflow_bridge.il"),
    buildAllegroStubScript(),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageCadenceRoot, "capture", "capture_bridge.tcl"),
    buildCaptureStubScript(),
    "utf8"
  );

  // NSIS extracts current.next.txt alongside the new runtime and atomically promotes it to
  // current.txt inside NSIS_HOOK_POSTINSTALL only after every file passes verification.
  fs.writeFileSync(
    path.join(stageCadenceRoot, "current.next.txt"),
    buildPointerContent(runtimeId, appVersion),
    "utf8"
  );

  const { configPath } = createOpenSourceTauriConfig(projectRoot, stageRoot, options);
  const { manifestPath, fileCount } = createNsisResourceManifest(projectRoot, stageRoot, runtimeId);
  process.stdout.write(
    [
      "  Open-source Cadence resources prepared (versioned runtime layout):",
      `    Runtime ID: ${runtimeId}`,
      `    Stage: ${stageCadenceRoot}`,
      `    Tauri config: ${configPath}`,
      `    NSIS manifest: ${manifestPath} (${fileCount} files)`,
      "    Entrypoint stubs: Cadence/allegro/boomflow_bridge.il, Cadence/capture/capture_bridge.tcl",
      `    Bridge server: Cadence/runtime/${runtimeId}/Cadence/${BRIDGE_SERVER_EXE}`,
      ""
    ].join("\n")
  );
  return { stageRoot, runtimeId, configPath, manifestPath, fileCount };
}

module.exports = {
  CADENCE_RESOURCE_STAGE,
  OPENSOURCE_TAURI_CONFIG,
  NSIS_RESOURCE_MANIFEST,
  GO_ENV,
  BRIDGE_SERVER_EXE,
  BRIDGE_WIRE_VERSION,
  buildNativeBridgeServer,
  buildAllegroStubScript,
  buildCaptureStubScript,
  buildPointerContent,
  createNsisResourceManifest,
  buildOpenSourceCadenceResources
};

if (require.main === module) {
  buildOpenSourceCadenceResources(process.cwd()).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
