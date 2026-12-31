# BoomFlow OrCAD Capture Bridge (Modular Core Host)
# Usage inside OrCAD Capture Tcl console:
#   source ".../Cadence/capture/capture_bridge.tcl"
# Feature modules under tools/*.tcl are loaded lazily on demand and auto
# hot-reloaded whenever their file mtime or size changes.

# Tcl 8.4 compatibility layer for OrCAD Capture 16.6 (which embeds tcl84.dll).
# On Tcl 8.5+ / 8.6 (SPB 17.2+), native ::lassign and ::dict are used directly
# with zero overhead because these fallback procs are only defined when absent.
namespace eval ::BoomFlowCapture {
    if {[llength [info commands ::lassign]] == 0} {
        proc ::BoomFlowCapture::lassign {listVal args} {
            set listLen [llength $listVal]
            set idx 0
            foreach varName $args {
                if {$idx < $listLen} {
                    uplevel 1 [list set $varName [lindex $listVal $idx]]
                } else {
                    uplevel 1 [list set $varName ""]
                }
                incr idx
            }
            if {$idx < $listLen} {
                return [lrange $listVal $idx end]
            }
            return ""
        }
    }

    if {[llength [info commands ::dict]] == 0} {
        catch {package require dict}
    }

    if {[llength [info commands ::dict]] == 0} {
        proc ::BoomFlowCapture::_dictValidate {dictVal} {
            if {[catch {llength $dictVal} len] != 0 || ($len % 2) != 0} {
                return -code error "missing value to go with key"
            }
        }

        proc ::BoomFlowCapture::_dictSetNested {dictVal keys value} {
            ::BoomFlowCapture::_dictValidate $dictVal
            array set _bfMap $dictVal
            set k [lindex $keys 0]
            if {[llength $keys] == 1} {
                set _bfMap($k) $value
            } else {
                set subDict {}
                if {[info exists _bfMap($k)]} {
                    set subDict $_bfMap($k)
                }
                set _bfMap($k) [::BoomFlowCapture::_dictSetNested $subDict [lrange $keys 1 end] $value]
            }
            return [array get _bfMap]
        }

        proc ::BoomFlowCapture::_dictUnsetNested {dictVal keys} {
            ::BoomFlowCapture::_dictValidate $dictVal
            array set _bfMap $dictVal
            set k [lindex $keys 0]
            if {[llength $keys] == 1} {
                if {[info exists _bfMap($k)]} {
                    unset _bfMap($k)
                }
            } else {
                if {[info exists _bfMap($k)]} {
                    set _bfMap($k) [::BoomFlowCapture::_dictUnsetNested $_bfMap($k) [lrange $keys 1 end]]
                }
            }
            return [array get _bfMap]
        }

        proc ::BoomFlowCapture::dict {subcmd args} {
            set argc [llength $args]
            switch -exact -- $subcmd {
                "create" {
                    if {($argc % 2) != 0} {
                        return -code error "wrong # args: should be \"dict create ?key value ...?\""
                    }
                    array set _bfMap $args
                    return [array get _bfMap]
                }
                "get" {
                    if {$argc < 1} {
                        return -code error "wrong # args: should be \"dict get dictionary ?key ...?\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    if {$argc == 1} {
                        array set _bfMap $d
                        return [array get _bfMap]
                    }
                    foreach key [lrange $args 1 end] {
                        ::BoomFlowCapture::_dictValidate $d
                        array unset _bfMap
                        array set _bfMap $d
                        if {![info exists _bfMap($key)]} {
                            return -code error "key \"$key\" not known in dictionary"
                        }
                        set d $_bfMap($key)
                    }
                    return $d
                }
                "exists" {
                    if {$argc < 2} {
                        return -code error "wrong # args: should be \"dict exists dictionary key ?key ...?\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    set level 0
                    foreach key [lrange $args 1 end] {
                        if {$level > 0} {
                            if {[catch {llength $d} len] != 0 || ($len % 2) != 0} {
                                return 0
                            }
                        }
                        array unset _bfMap
                        array set _bfMap $d
                        if {![info exists _bfMap($key)]} {
                            return 0
                        }
                        set d $_bfMap($key)
                        incr level
                    }
                    return 1
                }
                "set" {
                    if {$argc < 3} {
                        return -code error "wrong # args: should be \"dict set varName key ?key ...? value\""
                    }
                    set varName [lindex $args 0]
                    set keys [lrange $args 1 end-1]
                    set val [lindex $args end]
                    upvar 1 $varName _bfDictTarget
                    if {![info exists _bfDictTarget]} {
                        set _bfDictTarget {}
                    }
                    set _bfDictTarget [::BoomFlowCapture::_dictSetNested $_bfDictTarget $keys $val]
                    return $_bfDictTarget
                }
                "unset" {
                    if {$argc < 2} {
                        return -code error "wrong # args: should be \"dict unset varName key ?key ...?\""
                    }
                    set varName [lindex $args 0]
                    set keys [lrange $args 1 end]
                    upvar 1 $varName _bfDictTarget
                    if {![info exists _bfDictTarget]} {
                        set _bfDictTarget {}
                    }
                    set _bfDictTarget [::BoomFlowCapture::_dictUnsetNested $_bfDictTarget $keys]
                    return $_bfDictTarget
                }
                "size" {
                    if {$argc != 1} {
                        return -code error "wrong # args: should be \"dict size dictionary\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    array set _bfMap $d
                    return [array size _bfMap]
                }
                "keys" {
                    if {$argc < 1 || $argc > 2} {
                        return -code error "wrong # args: should be \"dict keys dictionary ?globPattern?\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    array set _bfMap $d
                    if {$argc == 2} {
                        return [array names _bfMap [lindex $args 1]]
                    }
                    return [array names _bfMap]
                }
                "values" {
                    if {$argc < 1 || $argc > 2} {
                        return -code error "wrong # args: should be \"dict values dictionary ?globPattern?\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    array set _bfMap $d
                    set vals {}
                    set hasPat [expr {$argc == 2}]
                    set pat [expr {$hasPat ? [lindex $args 1] : "*"}]
                    foreach k [array names _bfMap] {
                        if {!$hasPat || [string match $pat $_bfMap($k)]} {
                            lappend vals $_bfMap($k)
                        }
                    }
                    return $vals
                }
                "for" {
                    if {$argc != 3} {
                        return -code error "wrong # args: should be \"dict for {keyVar valueVar} dictionary script\""
                    }
                    set vars [lindex $args 0]
                    set d [lindex $args 1]
                    set body [lindex $args 2]
                    if {[llength $vars] != 2} {
                        return -code error "must have exactly two variable names"
                    }
                    ::BoomFlowCapture::_dictValidate $d
                    array set _bfMap $d
                    set flat [array get _bfMap]
                    set kVar [lindex $vars 0]
                    set vVar [lindex $vars 1]
                    set code [catch {uplevel 1 [list foreach [list $kVar $vVar] $flat $body]} result]
                    if {$code == 0} {
                        return ""
                    } elseif {$code == 2} {
                        return -code return $result
                    } elseif {$code == 1} {
                        return -code error -errorinfo $::errorInfo -errorcode $::errorCode $result
                    } else {
                        return -code $code $result
                    }
                }
                "replace" {
                    if {$argc < 1 || (($argc - 1) % 2) != 0} {
                        return -code error "wrong # args: should be \"dict replace dictionary ?key value ...?\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    array set _bfMap $d
                    array set _bfMap [lrange $args 1 end]
                    return [array get _bfMap]
                }
                "remove" {
                    if {$argc < 1} {
                        return -code error "wrong # args: should be \"dict remove dictionary ?key ...?\""
                    }
                    set d [lindex $args 0]
                    ::BoomFlowCapture::_dictValidate $d
                    array set _bfMap $d
                    foreach key [lrange $args 1 end] {
                        if {[info exists _bfMap($key)]} {
                            unset _bfMap($key)
                        }
                    }
                    return [array get _bfMap]
                }
                "merge" {
                    array set _bfMap {}
                    foreach d $args {
                        ::BoomFlowCapture::_dictValidate $d
                        array set _bfMap $d
                    }
                    return [array get _bfMap]
                }
                "append" {
                    if {$argc < 2} {
                        return -code error "wrong # args: should be \"dict append varName key ?value ...?\""
                    }
                    set varName [lindex $args 0]
                    set key [lindex $args 1]
                    upvar 1 $varName _bfDictTarget
                    if {![info exists _bfDictTarget]} {
                        set _bfDictTarget {}
                    }
                    ::BoomFlowCapture::_dictValidate $_bfDictTarget
                    array set _bfMap $_bfDictTarget
                    if {![info exists _bfMap($key)]} {
                        set _bfMap($key) ""
                    }
                    foreach chunk [lrange $args 2 end] {
                        append _bfMap($key) $chunk
                    }
                    set _bfDictTarget [array get _bfMap]
                    return $_bfDictTarget
                }
                "lappend" {
                    if {$argc < 2} {
                        return -code error "wrong # args: should be \"dict lappend varName key ?value ...?\""
                    }
                    set varName [lindex $args 0]
                    set key [lindex $args 1]
                    upvar 1 $varName _bfDictTarget
                    if {![info exists _bfDictTarget]} {
                        set _bfDictTarget {}
                    }
                    ::BoomFlowCapture::_dictValidate $_bfDictTarget
                    array set _bfMap $_bfDictTarget
                    if {![info exists _bfMap($key)]} {
                        set _bfMap($key) {}
                    }
                    foreach item [lrange $args 2 end] {
                        lappend _bfMap($key) $item
                    }
                    set _bfDictTarget [array get _bfMap]
                    return $_bfDictTarget
                }
                "incr" {
                    if {$argc < 2 || $argc > 3} {
                        return -code error "wrong # args: should be \"dict incr varName key ?increment?\""
                    }
                    set varName [lindex $args 0]
                    set key [lindex $args 1]
                    set delta [expr {$argc == 3 ? [lindex $args 2] : 1}]
                    upvar 1 $varName _bfDictTarget
                    if {![info exists _bfDictTarget]} {
                        set _bfDictTarget {}
                    }
                    ::BoomFlowCapture::_dictValidate $_bfDictTarget
                    array set _bfMap $_bfDictTarget
                    if {![info exists _bfMap($key)]} {
                        set _bfMap($key) 0
                    }
                    incr _bfMap($key) $delta
                    set _bfDictTarget [array get _bfMap]
                    return $_bfDictTarget
                }
                default {
                    return -code error "bad option \"$subcmd\": must be append, create, exists, for, get, incr, keys, lappend, merge, remove, replace, set, size, unset, or values"
                }
            }
        }
    }

    variable bridgePort
    if {![info exists bridgePort]} { set bridgePort 8330 }
    variable bridgeServer
    if {![info exists bridgeServer]} { set bridgeServer "" }
    variable bridgeMode
    if {![info exists bridgeMode]} { set bridgeMode "" }
    variable routerPipe
    if {![info exists routerPipe]} { set routerPipe "" }
    variable routerReadyPort
    if {![info exists routerReadyPort]} { set routerReadyPort 0 }
    variable routerStartDone
    if {![info exists routerStartDone]} { set routerStartDone 0 }
    variable bridgeInstanceId
    if {![info exists bridgeInstanceId]} { set bridgeInstanceId "" }
    variable bridgeServerRuntimeId
    if {![info exists bridgeServerRuntimeId]} { set bridgeServerRuntimeId "" }
    variable bridgeServerBinaryPath
    if {![info exists bridgeServerBinaryPath]} { set bridgeServerBinaryPath "" }
    variable intentionalStop
    if {![info exists intentionalStop]} { set intentionalStop 0 }
    variable routerReconnectTimerId
    if {![info exists routerReconnectTimerId]} { set routerReconnectTimerId "" }
    variable routerReconnectAttempts
    if {![info exists routerReconnectAttempts]} { set routerReconnectAttempts 0 }
    variable deferredRestartTimerId
    if {![info exists deferredRestartTimerId]} { set deferredRestartTimerId "" }
    variable started
    if {![info exists started]} { set started 0 }
    variable verbose
    if {![info exists verbose]} { set verbose 0 }
    variable partPropsCache
    if {[info exists partPropsCache] && ![array exists partPropsCache]} { unset partPropsCache }
    if {![array exists partPropsCache]} { array set partPropsCache {} }
    variable sharedDboState
    if {![info exists sharedDboState]} { set sharedDboState "" }
    variable scriptDir
    if {![info exists scriptDir]} { set scriptDir "" }
    variable scriptPath
    if {![info exists scriptPath]} { set scriptPath "" }
    variable offpageLibPath
    if {![info exists offpageLibPath]} { set offpageLibPath "" }
    variable lastPlacedOffpageObj
    if {![info exists lastPlacedOffpageObj]} { set lastPlacedOffpageObj "" }
    set _scriptPath [info script]
    if {$_scriptPath ne ""} {
        set scriptPath [file normalize $_scriptPath]
        # Strip Windows extended-length path prefix (//?/ or \\?\)
        if {[string match "//?/*" $scriptPath]} {
            set scriptPath [string range $scriptPath 4 end]
        } elseif {[string match "\\\\?\\*" $scriptPath]} {
            set scriptPath [string range $scriptPath 4 end]
        }
        set scriptDir [file dirname $scriptPath]
    }
    variable coreSignature
    if {![info exists coreSignature]} { set coreSignature "" }
    variable designPollTimerId
    if {![info exists designPollTimerId]} { set designPollTimerId "" }
    variable lastActiveDesignPath
    if {![info exists lastActiveDesignPath]} { set lastActiveDesignPath "" }
    variable nativeEventHooksRegistered
    if {![info exists nativeEventHooksRegistered]} { set nativeEventHooksRegistered 0 }
    variable contextSyncTimerId
    if {![info exists contextSyncTimerId]} { set contextSyncTimerId "" }
    variable contextSyncPendingReason
    if {![info exists contextSyncPendingReason]} { set contextSyncPendingReason "" }
    variable contextSyncPendingCmd
    if {![info exists contextSyncPendingCmd]} { set contextSyncPendingCmd "" }
    variable contextSyncPendingModified
    if {![info exists contextSyncPendingModified]} { set contextSyncPendingModified 0 }
    variable contextSyncRunning
    if {![info exists contextSyncRunning]} { set contextSyncRunning 0 }
    variable lastActiveDesignKey
    if {![info exists lastActiveDesignKey]} { set lastActiveDesignKey "" }
    variable lastActivePageKey
    if {![info exists lastActivePageKey]} { set lastActivePageKey "" }
    variable lastSelectionKey
    if {![info exists lastSelectionKey]} { set lastSelectionKey "" }
    variable hoverSchClickSeq
    if {![info exists hoverSchClickSeq]} { set hoverSchClickSeq 0 }
    variable documentEpoch
    if {![info exists documentEpoch]} { set documentEpoch 1 }
    variable designRevision
    if {![info exists designRevision]} { set designRevision 1 }
    variable hmacKey "boomflow-bridge-hmac-v1-9f3a7c2e8d1b"
    variable clientAuth
    if {![info exists clientAuth]} { set clientAuth [dict create] }
    variable moduleSignatures
    if {[info exists moduleSignatures] && ![array exists moduleSignatures]} { unset moduleSignatures }
    if {![array exists moduleSignatures]} { array set moduleSignatures {} }
    variable moduleMtimes
    if {[info exists moduleMtimes] && ![array exists moduleMtimes]} { unset moduleMtimes }
    if {![array exists moduleMtimes]} { array set moduleMtimes {} }
    variable moduleDeps
    catch {array unset moduleDeps}
    array set moduleDeps {
        dbo_common      {}
        design_session  {dbo_common}
        bom             {dbo_common}
        reannotate      {dbo_common}
        nc_annotation   {dbo_common}
        library_place   {dbo_common}
        offpage_common  {dbo_common}
        offpage         {dbo_common offpage_common}
        offpage_audit    {dbo_common offpage_common}
        debug_selection  {dbo_common offpage_common}
        property_manager {dbo_common}
        hover_tooltip    {dbo_common}
        bf_sdk           {dbo_common}
        bf_ir_applier    {dbo_common bf_sdk}
    }
    variable commandModules
    catch {array unset commandModules}
    array set commandModules {
        getOpenDesigns          {design_session}
        setActiveDesign         {design_session}
        debugSelection          {debug_selection}
        getBomData              {bom}
        reannotate              {reannotate}
        inspectSelectedParts    {nc_annotation}
        annotateSelectedParts   {nc_annotation}
        createOffpage           {offpage}
        inspectOffpageSelection {offpage}
        flipOffpageDirection    {offpage}
        realignOffpageNames     {offpage}
        auditOffpage            {offpage_audit}
        selectOffpageByNet      {offpage_audit}
        previewOffpage          {offpage_audit}
        applyOffpage            {offpage_audit}
        placeFromLibrary        {library_place}
        getPropertyManagerData  {property_manager}
        locateCapturePart       {property_manager}
        updatePartProperties    {property_manager}
        deletePartProperty      {property_manager}
        batchApplyPropertyEdits {property_manager}
        getHoverTooltipStatus         {hover_tooltip}
        setHoverTooltipConfig         {hover_tooltip}
        getHoverTooltipAvailableProps {hover_tooltip}
        setHoverPopupHostState        {hover_tooltip}
        updateHoverPartProperty       {hover_tooltip}
        getSelectedHoverPart          {hover_tooltip}
        pluginSetDropboxDir           {bf_sdk}
        pluginRegister                {bf_sdk}
        pluginUnregister              {bf_sdk}
        pluginDispatch                {bf_sdk bf_ir_applier}
        pluginList                    {bf_sdk}
    }
}

proc ::BoomFlowCapture::getDocumentEpoch {} {
    variable documentEpoch
    if {![info exists documentEpoch] || ![string is integer -strict $documentEpoch] || $documentEpoch < 1} {
        set documentEpoch 1
    }
    return $documentEpoch
}

proc ::BoomFlowCapture::getDesignRevision {} {
    variable designRevision
    if {![info exists designRevision] || ![string is integer -strict $designRevision] || $designRevision < 1} {
        set designRevision 1
    }
    return $designRevision
}

proc ::BoomFlowCapture::bumpDesignRevision {} {
    variable designRevision
    if {![info exists designRevision] || ![string is integer -strict $designRevision] || $designRevision < 1} {
        set designRevision 1
    }
    incr designRevision
    return $designRevision
}

proc ::BoomFlowCapture::log {message} {
    puts "BoomFlow Capture Bridge: $message"
}

proc ::BoomFlowCapture::debugLog {message} {
    variable verbose
    if {!$verbose} {
        return
    }
    ::BoomFlowCapture::log $message
}

proc ::BoomFlowCapture::jsonEscape {value} {
    set text [string map [list "\\" "\\\\" "\"" "\\\"" "\n" "\\n" "\r" "\\r" "\t" "\\t"] $value]
    # Remove any remaining control characters (U+0000 - U+001F) that could break JSON
    regsub -all {[\x00-\x08\x0b\x0c\x0e-\x1f]} $text "" text
    return $text
}

proc ::BoomFlowCapture::hasNonAscii {value} {
    if {$value eq ""} {
        return 0
    }
    return [regexp {[^\x00-\x7f]} $value]
}

proc ::BoomFlowCapture::getTempDir {} {
    set candidate ""
    if {[info exists ::env(TEMP)] && $::env(TEMP) ne ""} {
        set candidate $::env(TEMP)
    } elseif {[info exists ::env(TMP)] && $::env(TMP) ne ""} {
        set candidate $::env(TMP)
    } else {
        set candidate "/tmp"
    }
    if {[::BoomFlowCapture::hasNonAscii $candidate]} {
        set pubDir ""
        if {[info exists ::env(PUBLIC)] && $::env(PUBLIC) ne "" && ![::BoomFlowCapture::hasNonAscii $::env(PUBLIC)]} {
            set pubDir $::env(PUBLIC)
        } else {
            set pubDir "C:/Users/Public"
        }
        set fallback [file join $pubDir "boomflow_temp"]
        catch {file mkdir $fallback}
        return $fallback
    }
    return $candidate
}

proc ::BoomFlowCapture::getBridgeDir {} {
    return [file join [::BoomFlowCapture::getTempDir] "boomflow_capture_bridge"]
}

proc ::BoomFlowCapture::getRouterBinaryPath {} {
    variable scriptDir

    if {$scriptDir eq ""} {
        return ""
    }
    set parentCandidate [file join [file dirname $scriptDir] "boomflow_bridge_server.exe"]
    if {[file exists $parentCandidate]} {
        return $parentCandidate
    }
    set localCandidate [file join $scriptDir "boomflow_bridge_server.exe"]
    if {[file exists $localCandidate]} {
        return $localCandidate
    }
    return ""
}

proc ::BoomFlowCapture::getRouterScriptPath {} {
    variable scriptDir

    if {$scriptDir eq ""} {
        return ""
    }
    return [file join $scriptDir "capture_router_server.js"]
}

proc ::BoomFlowCapture::nowMillis {} {
    if {[catch {clock clicks -milliseconds} clicks] == 0} {
        set mask32 [expr {(wide(65536) * 65536) - 1}]
        return [expr {wide($clicks) & $mask32}]
    }
    return [expr {wide([clock seconds]) * 1000}]
}

proc ::BoomFlowCapture::getBridgeInstanceId {} {
    variable bridgeInstanceId

    if {$bridgeInstanceId eq ""} {
        set stamp [::BoomFlowCapture::nowMillis]
        set pid "unknown"
        catch {set pid [pid]}
        set bridgeInstanceId "capture-$pid-$stamp"
    }
    return $bridgeInstanceId
}

proc ::BoomFlowCapture::buildOkResponse {id resultJson} {
    return "{\"id\":\"[::BoomFlowCapture::jsonEscape $id]\",\"status\":\"OK\",\"result\":$resultJson}"
}

proc ::BoomFlowCapture::buildErrorResponse {id code message} {
    return "{\"id\":\"[::BoomFlowCapture::jsonEscape $id]\",\"error\":\"[::BoomFlowCapture::jsonEscape $code]\",\"message\":\"[::BoomFlowCapture::jsonEscape $message]\"}"
}

proc ::BoomFlowCapture::jsonString {value} {
    return "\"[::BoomFlowCapture::jsonEscape $value]\""
}

proc ::BoomFlowCapture::jsonArray {items} {
    return [format "\[%s\]" [join $items ","]]
}

proc ::BoomFlowCapture::jsonObject {pairs} {
    set chunks {}
    foreach {key valueJson} $pairs {
        lappend chunks "\"[::BoomFlowCapture::jsonEscape $key]\":$valueJson"
    }
    return [format "{%s}" [join $chunks ","]]
}

proc ::BoomFlowCapture::jsonGetString {jsonText key {defaultValue ""}} {
    if {[regexp [format {"%s"[ \t\r\n]*:[ \t\r\n]*"([^"]*)"} $key] $jsonText _ value]} {
        return [string trim "$value"]
    }
    return $defaultValue
}

proc ::BoomFlowCapture::jsonGetRawString {jsonText key {defaultValue ""}} {
    if {[regexp [format {"%s"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\.)*)"} $key] $jsonText _ rawValue]} {
        return [string map [list {\\} "\\" {\"} "\"" {\/} "/" {\n} "\n" {\r} "\r" {\t} "\t"] $rawValue]
    }
    return $defaultValue
}

proc ::BoomFlowCapture::jsonGetBoolean {jsonText key {defaultValue 0}} {
    if {[regexp [format {"%s"[ \t\r\n]*:[ \t\r\n]*(true|false|1|0)} $key] $jsonText _ value]} {
        set lowered [string tolower [string trim "$value"]]
        return [expr {$lowered eq "true" || $lowered eq "1"}]
    }
    if {[regexp [format {"%s"[ \t\r\n]*:[ \t\r\n]*"(true|false|1|0)"} $key] $jsonText _ value]} {
        set lowered [string tolower [string trim "$value"]]
        return [expr {$lowered eq "true" || $lowered eq "1"}]
    }
    return $defaultValue
}

proc ::BoomFlowCapture::jsonHasKey {jsonText key} {
    return [expr {[regexp [format {"%s"[ \t\r\n]*:} $key] $jsonText] ? 1 : 0}]
}

proc ::BoomFlowCapture::jsonGetInt {jsonText key {defaultValue 0}} {
    if {[regexp [format {"%s"[ \t\r\n]*:[ \t\r\n]*"?(-?[0-9]+)"?} $key] $jsonText _ value]} {
        if {[catch {set parsed [expr {int($value)}]}] == 0} {
            return $parsed
        }
    }
    return $defaultValue
}

proc ::BoomFlowCapture::parseRequest {line} {
    set id ""
    set command ""
    set paramsJson "{}"

    if {[regexp {"id"[ \t\r\n]*:[ \t\r\n]*"([^"]+)"} $line _ idMatch]} {
        set id $idMatch
    }
    if {[regexp {"command"[ \t\r\n]*:[ \t\r\n]*"([^"]+)"} $line _ commandMatch]} {
        set command $commandMatch
    }
    set paramsKey "\"params\""
    set paramsPos [string first $paramsKey $line]
    if {$paramsPos >= 0} {
        set colonPos [string first ":" $line [expr {$paramsPos + [string length $paramsKey]}]]
        if {$colonPos >= 0} {
            set firstBrace [string first "\173" $line [expr {$colonPos + 1}]]
            if {$firstBrace >= 0} {
                set depth 0
                set inString 0
                set escaped 0
                set lastBrace -1
                for {set idx $firstBrace} {$idx < [string length $line]} {incr idx} {
                    set ch [string index $line $idx]
                    if {$escaped} {
                        set escaped 0
                        continue
                    }
                    if {$ch eq "\\"} {
                        set escaped 1
                        continue
                    }
                    if {$ch eq "\""} {
                        set inString [expr {!$inString}]
                        continue
                    }
                    if {$inString} {
                        continue
                    }
                    scan $ch %c chCode
                    if {$chCode == 123} {
                        incr depth
                    } elseif {$chCode == 125} {
                        incr depth -1
                        if {$depth == 0} {
                            set lastBrace $idx
                            break
                        }
                    }
                }
                if {$lastBrace >= $firstBrace} {
                    set paramsJson [string range $line $firstBrace $lastBrace]
                }
            }
        }
    }

    return [dict create id $id command $command paramsJson $paramsJson]
}

proc ::BoomFlowCapture::parseRouterRequestLine {line} {
    set text [string trim $line]
    set channel "builtin"
    set prefix ""
    if {[string match "REQUEST:*" $text]} {
        set prefix "REQUEST:"
        set channel "builtin"
    } elseif {[string match "PLUGIN:*" $text]} {
        set prefix "PLUGIN:"
        set channel "plugin"
    } else {
        return ""
    }

    set rest [string range $text [string length $prefix] end]
    set splitAt [string first ":" $rest]
    if {$splitAt < 0} {
        return ""
    }

    set requestId [string range $rest 0 [expr {$splitAt - 1}]]
    set payload [string range $rest [expr {$splitAt + 1}] end]
    if {$requestId eq "" || $payload eq ""} {
        return ""
    }

    if {$channel eq "plugin"} {
        if {[regexp {\Areq_[0-9a-f]{32}\Z} $payload]} {
            set paramsJson [format "{\"handle\":\"%s\"}" $payload]
            return [dict create id $requestId command "pluginDispatch" paramsJson $paramsJson routerRequestId $requestId channel "plugin"]
        }
        set parsed [::BoomFlowCapture::parseRequest $payload]
        if {[dict get $parsed id] eq ""} {
            dict set parsed id $requestId
        }
        # PLUGIN channel strictly allows only pluginDispatch (fail closed on any other command)
        if {[dict get $parsed command] ne "pluginDispatch"} {
            dict set parsed command "__invalid_plugin_channel_command__"
        }
        dict set parsed routerRequestId $requestId
        dict set parsed channel "plugin"
        return $parsed
    }

    set parsed [::BoomFlowCapture::parseRequest $payload]
    if {[dict get $parsed id] eq ""} {
        dict set parsed id $requestId
    }
    dict set parsed routerRequestId $requestId
    dict set parsed channel "builtin"
    return $parsed
}

proc ::BoomFlowCapture::getFileSignature {filePath} {
    if {$filePath eq "" || ![file exists $filePath]} {
        return ""
    }
    set mtime 0
    set size 0
    catch {set mtime [file mtime $filePath]}
    catch {set size [file size $filePath]}
    return "${mtime}:${size}"
}

proc ::BoomFlowCapture::getToolsDir {} {
    variable scriptDir
    if {$scriptDir eq ""} {
        return ""
    }
    return [file join $scriptDir "tools"]
}

proc ::BoomFlowCapture::getModulePath {moduleName} {
    set toolsDir [::BoomFlowCapture::getToolsDir]
    if {$toolsDir eq ""} {
        return ""
    }
    return [file join $toolsDir "${moduleName}.tcl"]
}

proc ::BoomFlowCapture::invalidateModules {{moduleList ""}} {
    variable moduleSignatures
    variable moduleMtimes
    variable offpageLibPath

    set cleared {}
    if {[llength $moduleList] == 0} {
        set cleared [lsort [array names moduleSignatures]]
        catch {array unset moduleSignatures}
        catch {array unset moduleMtimes}
        array set moduleSignatures {}
        array set moduleMtimes {}
        set offpageLibPath ""
        return $cleared
    }

    foreach mod $moduleList {
        if {[info exists moduleSignatures($mod)]} {
            unset moduleSignatures($mod)
            lappend cleared $mod
        }
        if {[info exists moduleMtimes($mod)]} {
            unset moduleMtimes($mod)
        }
    }
    return $cleared
}

proc ::BoomFlowCapture::_ensureModuleLoadedInternal {moduleName force visitedVar} {
    variable moduleDeps
    variable moduleSignatures
    variable moduleMtimes
    upvar 1 $visitedVar visited

    if {[lsearch -exact $visited $moduleName] >= 0} {
        return 0
    }
    lappend visited $moduleName

    set reloadedAny 0
    if {[info exists moduleDeps($moduleName)]} {
        foreach dep $moduleDeps($moduleName) {
            if {[::BoomFlowCapture::_ensureModuleLoadedInternal $dep $force visited]} {
                set reloadedAny 1
            }
        }
    }

    set modPath [::BoomFlowCapture::getModulePath $moduleName]
    if {$modPath eq "" || ![file exists $modPath]} {
        return -code error "Capture module not found: $moduleName ($modPath)"
    }

    set sig [::BoomFlowCapture::getFileSignature $modPath]
    set mtime 0
    catch {set mtime [file mtime $modPath]}
    set alreadyLoaded [info exists moduleSignatures($moduleName)]
    if {!$force && $alreadyLoaded && $moduleSignatures($moduleName) eq $sig} {
        return $reloadedAny
    }

    set rc [catch {uplevel #0 [list source $modPath]} err]
    if {$rc != 0} {
        ::BoomFlowCapture::log "failed to load module $moduleName ($modPath): $err"
        return -code error "Failed to load Capture module '$moduleName': $err"
    }

    set moduleSignatures($moduleName) $sig
    set moduleMtimes($moduleName) $mtime
    if {$alreadyLoaded} {
        ::BoomFlowCapture::log "hot-reloaded module: $moduleName"
    } else {
        ::BoomFlowCapture::debugLog "loaded module: $moduleName"
    }
    return 1
}

proc ::BoomFlowCapture::ensureModuleLoaded {moduleName {force 0}} {
    set visited {}
    return [::BoomFlowCapture::_ensureModuleLoadedInternal $moduleName $force visited]
}

proc ::BoomFlowCapture::ensureModulesLoaded {moduleList {force 0}} {
    set visited {}
    set reloadedAny 0
    foreach moduleName $moduleList {
        if {[::BoomFlowCapture::_ensureModuleLoadedInternal $moduleName $force visited]} {
            set reloadedAny 1
        }
    }
    return $reloadedAny
}

proc ::BoomFlowCapture::ensureCommandModules {command} {
    variable commandModules
    if {![info exists commandModules($command)]} {
        return 0
    }
    return [::BoomFlowCapture::ensureModulesLoaded $commandModules($command) 0]
}

proc ::BoomFlowCapture::maybeHotReloadCore {} {
    variable scriptPath
    variable coreSignature

    if {[llength [info procs ::BoomFlowRuntime::maybeSwitch]] > 0} {
        set switched 0
        set swRc [catch {set switched [::BoomFlowRuntime::maybeSwitch]} swErr]
        if {$swRc != 0} {
            ::BoomFlowCapture::log "runtime switch failed: $swErr"
            return -code error "Failed to switch Capture runtime: $swErr"
        }
        if {$switched} {
            return 1
        }
    }

    if {$scriptPath eq "" || ![file exists $scriptPath]} {
        return 0
    }
    set sig [::BoomFlowCapture::getFileSignature $scriptPath]
    if {$sig eq "" || $sig eq $coreSignature} {
        return 0
    }

    set rc [catch {uplevel #0 [list source $scriptPath]} err]
    if {$rc != 0} {
        ::BoomFlowCapture::log "core hot-reload failed ($scriptPath): $err"
        return -code error "Failed to hot-reload Capture core: $err"
    }

    ::BoomFlowCapture::invalidateModules
    ::BoomFlowCapture::log "hot-reloaded core: $scriptPath"
    return 1
}

proc ::BoomFlowCapture::listModulesJson {} {
    variable moduleDeps
    variable moduleSignatures
    variable moduleMtimes
    variable scriptPath
    variable coreSignature

    set items {}
    foreach mod [lsort [array names moduleDeps]] {
        set modPath [::BoomFlowCapture::getModulePath $mod]
        set loaded [info exists moduleSignatures($mod)]
        set loadedMtime 0
        if {[info exists moduleMtimes($mod)]} {
            set loadedMtime $moduleMtimes($mod)
        }
        set currentSig [::BoomFlowCapture::getFileSignature $modPath]
        set stale 0
        if {$loaded && $currentSig ne "" && $currentSig ne $moduleSignatures($mod)} {
            set stale 1
        }
        lappend items [::BoomFlowCapture::jsonObject [list \
            "name" [::BoomFlowCapture::jsonString $mod] \
            "path" [::BoomFlowCapture::jsonString $modPath] \
            "exists" [expr {[file exists $modPath] ? "true" : "false"}] \
            "loaded" [expr {$loaded ? "true" : "false"}] \
            "stale" [expr {$stale ? "true" : "false"}] \
            "mtime" $loadedMtime \
        ]]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "corePath" [::BoomFlowCapture::jsonString $scriptPath] \
        "coreSignature" [::BoomFlowCapture::jsonString $coreSignature] \
        "loadedCount" [llength [array names moduleSignatures]] \
        "totalCount" [llength [array names moduleDeps]] \
        "modules" [::BoomFlowCapture::jsonArray $items] \
    ]]
}

proc ::BoomFlowCapture::dispatchCommand {id command paramsJson} {
    if {[info exists ::BoomFlowCapture::commandModules($command)]} {
        if {[catch {::BoomFlowCapture::ensureCommandModules $command} loadErr]} {
            return [::BoomFlowCapture::buildErrorResponse $id "MODULE_LOAD_ERROR" $loadErr]
        }
    }

    switch -exact -- $command {
        "debugSelection" {
            set resultJson [::BoomFlowCapture::debugSelectionJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "realignOffpageNames" {
            set resultJson [::BoomFlowCapture::realignSelectedOffpageNamesJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "listModules" {
            set resultJson [::BoomFlowCapture::listModulesJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "reload" {
            variable scriptPath
            set restartBridge [::BoomFlowCapture::jsonGetBoolean $paramsJson "restart" 0]
            set invalidated [lsort [array names ::BoomFlowCapture::moduleSignatures]]
            set invalidatedItems {}
            foreach mod $invalidated {
                lappend invalidatedItems [::BoomFlowCapture::jsonString $mod]
            }
            set reloadOk 0
            set reloadErr ""
            if {[llength [info procs ::BoomFlowRuntime::loadActive]] > 0} {
                if {[catch {::BoomFlowRuntime::loadActive 1} reloadErr] == 0} {
                    if {$reloadErr eq "1"} {
                        set reloadOk 1
                    } else {
                        set reloadErr "Capture runtime loader did not load the requested core"
                    }
                }
            } elseif {$scriptPath ne "" && [file exists $scriptPath]} {
                if {[catch {uplevel #0 [list source $scriptPath]} reloadErr] == 0} {
                    ::BoomFlowCapture::invalidateModules
                    set reloadOk 1
                }
            } else {
                set reloadErr "Script path not found: $scriptPath"
            }
            if {!$reloadOk} {
                return [::BoomFlowCapture::buildErrorResponse $id "RELOAD_FAILED" $reloadErr]
            }
            set mode "hot"
            if {$restartBridge} {
                set mode "restart"
                ::BoomFlowCapture::scheduleDeferredRestart
            }
            set activeRtId ""
            if {[info exists ::BoomFlowRuntime::activeRuntimeId]} {
                set activeRtId $::BoomFlowRuntime::activeRuntimeId
            }
            set bridgeRtId ""
            if {[info exists ::BoomFlowCapture::bridgeServerRuntimeId]} {
                set bridgeRtId $::BoomFlowCapture::bridgeServerRuntimeId
            }
            set resultJson [::BoomFlowCapture::jsonObject [list \
                "reloaded" "true" \
                "mode" [::BoomFlowCapture::jsonString $mode] \
                "path" [::BoomFlowCapture::jsonString $::BoomFlowCapture::scriptPath] \
                "runtimeId" [::BoomFlowCapture::jsonString $activeRtId] \
                "bridgeRuntimeId" [::BoomFlowCapture::jsonString $bridgeRtId] \
                "invalidatedModules" [::BoomFlowCapture::jsonArray $invalidatedItems] \
            ]]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "ping" {
            set currentPort 0
            if {[info exists ::BoomFlowCapture::bridgePort]} {
                set currentPort $::BoomFlowCapture::bridgePort
            }
            set loadedCount [llength [array names ::BoomFlowCapture::moduleSignatures]]
            set activeRtId ""
            if {[info exists ::BoomFlowRuntime::activeRuntimeId]} {
                set activeRtId $::BoomFlowRuntime::activeRuntimeId
            }
            set bridgeRtId ""
            if {[info exists ::BoomFlowCapture::bridgeServerRuntimeId]} {
                set bridgeRtId $::BoomFlowCapture::bridgeServerRuntimeId
            }
            return [::BoomFlowCapture::buildOkResponse $id [::BoomFlowCapture::jsonObject [list \
                "pong" "true" \
                "bridge" [::BoomFlowCapture::jsonString "boomflow-capture-bridge"] \
                "port" $currentPort \
                "modular" "true" \
                "loadedModules" $loadedCount \
                "runtimeId" [::BoomFlowCapture::jsonString $activeRtId] \
                "bridgeRuntimeId" [::BoomFlowCapture::jsonString $bridgeRtId] \
            ]]]
        }
        "getBomData" {
            set resultJson [::BoomFlowCapture::getBomDataResultJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "reannotate" {
            set resultJson [::BoomFlowCapture::reannotateRefdes $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "annotateSelectedParts" {
            set resultJson [::BoomFlowCapture::annotateSelectedPartsJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "inspectSelectedParts" {
            set resultJson [::BoomFlowCapture::inspectSelectedPartsJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "previewOffpage" {
            set resultJson [::BoomFlowCapture::previewOffpageConnectors $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "applyOffpage" {
            set resultJson [::BoomFlowCapture::applyOffpageConnectors $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "createOffpage" {
            if {[catch {set resultJson [::BoomFlowCapture::createOffpageConnectors $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "CREATE_OFFPAGE_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "inspectOffpageSelection" {
            set resultJson [::BoomFlowCapture::inspectOffpageSelectionJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "flipOffpageDirection" {
            if {[catch {set resultJson [::BoomFlowCapture::flipOffpageDirectionJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "FLIP_OFFPAGE_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "auditOffpage" {
            if {[catch {set resultJson [::BoomFlowCapture::auditOffpageJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "AUDIT_OFFPAGE_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "selectOffpageByNet" {
            set resultJson [::BoomFlowCapture::selectOffpageByNetJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "testPlaceWire" {
            set x1 [::BoomFlowCapture::jsonGetString $paramsJson x1 6.30]
            set y1 [::BoomFlowCapture::jsonGetString $paramsJson y1 2.10]
            set x2 [::BoomFlowCapture::jsonGetString $paramsJson x2 6.90]
            set y2 [::BoomFlowCapture::jsonGetString $paramsJson y2 2.10]
            ::BoomFlowCapture::log "testPlaceWire: ($x1,$y1)->($x2,$y2)"
            if {[catch {PlaceWire $x1 $y1 $x2 $y2} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PLACE_WIRE_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id "{\"placed\":true}"]
        }
        "placeFromLibrary" {
            set resultJson [::BoomFlowCapture::placeFromLibrary $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "getOpenDesigns" {
            set resultJson [::BoomFlowCapture::getOpenDesignsJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "setActiveDesign" {
            set resultJson [::BoomFlowCapture::setActiveDesignJson $paramsJson]
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "getPropertyManagerData" {
            if {[catch {set resultJson [::BoomFlowCapture::getPropertyManagerDataJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PROPERTY_MANAGER_READ_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "locateCapturePart" {
            if {[catch {set resultJson [::BoomFlowCapture::locateCapturePartJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "LOCATE_PART_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "updatePartProperties" {
            if {[catch {set resultJson [::BoomFlowCapture::updatePartPropertiesJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "UPDATE_PART_PROPERTY_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "deletePartProperty" {
            if {[catch {set resultJson [::BoomFlowCapture::deletePartPropertyJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "DELETE_PART_PROPERTY_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "batchApplyPropertyEdits" {
            if {[catch {set resultJson [::BoomFlowCapture::batchApplyPropertyEditsJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "BATCH_APPLY_PROPERTY_EDITS_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "getHoverTooltipStatus" {
            if {[catch {set resultJson [::BoomFlowCapture::getHoverTooltipStatusJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "HOVER_TOOLTIP_STATUS_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "setHoverTooltipConfig" {
            if {[catch {set resultJson [::BoomFlowCapture::setHoverTooltipConfigJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "HOVER_TOOLTIP_CONFIG_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "getHoverTooltipAvailableProps" {
            if {[catch {set resultJson [::BoomFlowCapture::getHoverTooltipAvailablePropsJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "HOVER_TOOLTIP_PROPS_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "setHoverPopupHostState" {
            if {[catch {set resultJson [::BoomFlowCapture::setHoverPopupHostStateJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "HOVER_POPUP_HOST_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "updateHoverPartProperty" {
            if {[catch {set resultJson [::BoomFlowCapture::updateHoverPartPropertyJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "HOVER_EDIT_PROPERTY_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "getSelectedHoverPart" {
            if {[catch {set resultJson [::BoomFlowCapture::getSelectedHoverPartJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "HOVER_SELECTED_PART_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "pluginSetDropboxDir" {
            if {[catch {set resultJson [::BoomFlowCapture::pluginSetDropboxDirJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PLUGIN_DROPBOX_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "pluginRegister" {
            if {[catch {set resultJson [::BoomFlowCapture::pluginRegisterJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PLUGIN_REGISTER_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "pluginUnregister" {
            if {[catch {set resultJson [::BoomFlowCapture::pluginUnregisterJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PLUGIN_UNREGISTER_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "pluginDispatch" {
            if {[catch {set resultJson [::BoomFlowCapture::pluginDispatchJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PLUGIN_DISPATCH_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        "pluginList" {
            if {[catch {set resultJson [::BoomFlowCapture::pluginListJson $paramsJson]} err]} {
                return [::BoomFlowCapture::buildErrorResponse $id "PLUGIN_LIST_ERROR" $err]
            }
            return [::BoomFlowCapture::buildOkResponse $id $resultJson]
        }
        default {
            return [::BoomFlowCapture::buildErrorResponse $id "UNKNOWN_COMMAND" "Unknown command: $command"]
        }
    }
}

proc ::BoomFlowCapture::generateChallenge {} {
    set hex ""
    for {set i 0} {$i < 32} {incr i} {
        append hex [format "%02x" [expr {int(rand() * 256)}]]
    }
    return $hex
}

proc ::BoomFlowCapture::computeHmac {challenge} {
    variable hmacKey
    # Use the sha2 package if available, otherwise fall back to simple verification
    if {[catch {package require sha256}] == 0} {
        return [::sha2::hmac -hex -key $hmacKey $challenge]
    }
    # Fallback: try Tcllib sha256 with alternate namespace
    if {[llength [info commands ::sha2::hmac]] > 0} {
        return [::sha2::hmac -hex -key $hmacKey $challenge]
    }
    # Last resort: skip HMAC verification (accept any hmac field)
    return ""
}

proc ::BoomFlowCapture::handleClient {sock} {
    variable clientAuth

    if {[eof $sock]} {
        catch {dict unset clientAuth $sock}
        catch {close $sock}
        return
    }

    set readLen [gets $sock line]
    if {$readLen < 0} {
        return
    }

    set line [string trim $line]
    if {$line eq ""} {
        return
    }

    # Check authentication state
    set authenticated 0
    set challenge ""
    if {[info exists clientAuth] && [dict exists $clientAuth $sock]} {
        set authInfo [dict get $clientAuth $sock]
        set authenticated [dict get $authInfo authenticated]
        set challenge [dict get $authInfo challenge]
    }

    if {!$authenticated} {
        # First message from client should contain hmac field
        set clientHmac ""
        if {[regexp {"hmac"[ \t]*:[ \t]*"([^"]+)"} $line _ hmacMatch]} {
            set clientHmac $hmacMatch
        }

        set expectedHmac [::BoomFlowCapture::computeHmac $challenge]
        # Verify HMAC (if server can compute it; empty expectedHmac = skip check)
        if {$expectedHmac ne "" && $clientHmac ne $expectedHmac} {
            set response [::BoomFlowCapture::buildErrorResponse "auth" "AUTH_FAILED" "HMAC verification failed."]
            set response [string map [list "\n" "" "\r" ""] $response]
            catch {puts $sock $response; flush $sock}
            catch {dict unset clientAuth $sock}
            catch {close $sock}
            return
        }

        # Mark as authenticated
        dict set clientAuth $sock [dict create authenticated 1 challenge $challenge]
    }

    # Process the actual command
    set request [::BoomFlowCapture::parseRequest $line]
    set id [dict get $request id]
    set command [dict get $request command]
    set paramsJson [dict get $request paramsJson]

    if {$id eq ""} {
        set response [::BoomFlowCapture::buildErrorResponse "unknown" "INVALID_REQUEST" "Missing request id"]
    } elseif {$command eq ""} {
        set response [::BoomFlowCapture::buildErrorResponse $id "INVALID_REQUEST" "Missing command"]
    } else {
        set rc [catch {
            if {$command ne "reload"} {
                ::BoomFlowCapture::maybeHotReloadCore
            }
            set response [::BoomFlowCapture::dispatchCommand $id $command $paramsJson]
        } err]
        if {$rc != 0} {
            set response [::BoomFlowCapture::buildErrorResponse $id "CAPTURE_COMMAND_ERROR" $err]
        }
    }

    # Sanitize: ensure response has no embedded newlines (would break line-delimited protocol)
    set response [string map [list "\n" "" "\r" ""] $response]
    ::BoomFlowCapture::debugLog "Response length: [string length $response] chars for command=$command"
    catch {puts $sock $response; flush $sock}
}

proc ::BoomFlowCapture::handleRouterReadable {} {
    variable routerPipe
    variable intentionalStop

    if {$routerPipe eq ""} {
        return
    }

    if {[eof $routerPipe]} {
        set wasIntentional $intentionalStop
        ::BoomFlowCapture::log "router pipe closed"
        ::BoomFlowCapture::stopBridge
        if {!$wasIntentional} {
            ::BoomFlowCapture::scheduleUnexpectedReconnect
        }
        return
    }

    set readLen [gets $routerPipe line]
    if {$readLen < 0} {
        return
    }

    set request [::BoomFlowCapture::parseRouterRequestLine $line]
    if {$request eq ""} {
        ::BoomFlowCapture::debugLog "router ignored line: $line"
        return
    }

    set routerRequestId [dict get $request routerRequestId]
    set id [dict get $request id]
    set command [dict get $request command]
    set paramsJson [dict get $request paramsJson]

    if {$id eq ""} {
        set response [::BoomFlowCapture::buildErrorResponse "unknown" "INVALID_REQUEST" "Missing request id"]
    } elseif {$command eq ""} {
        set response [::BoomFlowCapture::buildErrorResponse $id "INVALID_REQUEST" "Missing command"]
    } else {
        set rc [catch {
            if {$command ne "reload"} {
                ::BoomFlowCapture::maybeHotReloadCore
            }
            set response [::BoomFlowCapture::dispatchCommand $id $command $paramsJson]
        } err]
        if {$rc != 0} {
            set response [::BoomFlowCapture::buildErrorResponse $id "CAPTURE_COMMAND_ERROR" $err]
        }
    }

    set response [string map [list "\n" "" "\r" ""] $response]
    catch {puts $routerPipe "RESPONSE:$routerRequestId:$response"; flush $routerPipe}
    if {$command ne "" && [lsearch -exact {
        locateCapturePart
        selectOffpageByNet
        setActiveDesign
        annotateSelectedParts
        createOffpage
        flipOffpageDirection
        applyOffpage
        reannotate
        updatePartProperties
        deletePartProperty
        batchApplyPropertyEdits
        updateHoverPartProperty
    } $command] >= 0} {
        catch {::BoomFlowCapture::syncNativeContextBaseline 0}
    }
}

proc ::BoomFlowCapture::acceptClient {sock addr port} {
    variable clientAuth

    fconfigure $sock -buffering line -translation lf -encoding utf-8

    # Generate and send challenge for HMAC authentication
    set challenge [::BoomFlowCapture::generateChallenge]
    if {![info exists clientAuth]} {
        set clientAuth [dict create]
    }
    dict set clientAuth $sock [dict create authenticated 0 challenge $challenge]

    set challengeJson [format "{\"challenge\":\"%s\"}" [::BoomFlowCapture::jsonEscape $challenge]]
    catch {puts $sock $challengeJson; flush $sock}

    fileevent $sock readable [list ::BoomFlowCapture::handleClient $sock]
}

proc ::BoomFlowCapture::emitEvent {topic payloadJson} {
    variable routerPipe

    if {$routerPipe eq "" || $topic eq ""} {
        return 0
    }
    set safeTopic [string trim $topic]
    if {$safeTopic eq ""} {
        return 0
    }
    set sanitized [string map [list "\n" " " "\r" " "] $payloadJson]
    if {[string trim $sanitized] eq ""} {
        set sanitized "{}"
    }
    set rc [catch {puts $routerPipe "EVENT:${safeTopic}:${sanitized}"; flush $routerPipe}]
    return [expr {$rc == 0 ? 1 : 0}]
}

proc ::BoomFlowCapture::cancelDesignWatcher {} {
    variable designPollTimerId
    variable contextSyncTimerId
    if {$designPollTimerId ne ""} {
        catch {after cancel $designPollTimerId}
        set designPollTimerId ""
    }
    if {$contextSyncTimerId ne ""} {
        catch {after cancel $contextSyncTimerId}
        set contextSyncTimerId ""
    }
    if {[llength [info procs ::BoomFlowCapture::pollActiveDesignChange]] > 0} {
        catch {rename ::BoomFlowCapture::pollActiveDesignChange ""}
    }
}

proc ::BoomFlowCapture::ensureDboCommonForContext {} {
    if {[llength [info procs ::BoomFlowCapture::getActiveDesignObject]] == 0 ||
        [llength [info procs ::BoomFlowCapture::getActivePageObject]] == 0} {
        catch {::BoomFlowCapture::ensureModuleLoaded "dbo_common" 0}
    }
    if {[llength [info procs ::BoomFlowCapture::tryGetObjectPath]] == 0} {
        catch {::BoomFlowCapture::ensureModuleLoaded "design_session" 0}
    }
}

proc ::BoomFlowCapture::captureCurrentContextSnapshot {} {
    ::BoomFlowCapture::ensureDboCommonForContext

    set activeDesignPath ""
    set activeDesignName ""
    set openDesignPaths {}
    set openDesignCount 0
    set activeDesignObj ""
    set status ""
    if {[llength [info procs ::BoomFlowCapture::getSharedDboState]] > 0} {
        set status [::BoomFlowCapture::getSharedDboState]
    }

    if {[info exists ::DboSession_s_pDboSession] &&
        $::DboSession_s_pDboSession ne "" &&
        $::DboSession_s_pDboSession ne "NULL" &&
        [llength [info procs ::BoomFlowCapture::getActiveDesignObject]] > 0} {
        set sessionObj $::DboSession_s_pDboSession
        catch {
            set activeDesignObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
            if {![::BoomFlowCapture::isNullLike $activeDesignObj]} {
                if {[llength [info procs ::BoomFlowCapture::tryGetObjectPath]] > 0} {
                    set activeDesignPath [::BoomFlowCapture::tryGetObjectPath $activeDesignObj]
                }
                if {[llength [info procs ::BoomFlowCapture::tryGetObjectName]] > 0} {
                    set activeDesignName [::BoomFlowCapture::tryGetObjectName $activeDesignObj]
                }
                if {$activeDesignPath eq ""} {
                    set activeDesignPath $activeDesignName
                }
                if {$activeDesignName eq "" && $activeDesignPath ne ""} {
                    set activeDesignName [file tail $activeDesignPath]
                }
            }
        }

        # Collect open designs list quickly so opening/closing a second .DSN is detected immediately
        catch {
            set iterObj ""
            foreach createArgs [list [list $status] [list]] {
                set _invRes [::BoomFlowCapture::invokeMethod $sessionObj NewDesignsIter $createArgs]
                set rc [lindex $_invRes 0]
                set cand [lindex $_invRes 1]
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $cand]} {
                    set iterObj $cand
                    break
                }
            }
            if {![::BoomFlowCapture::isNullLike $iterObj]} {
                set seenPaths [dict create]
                while {1} {
                    set dObj ""
                    foreach nextArgs [list [list $status] [list]] {
                        set _nextRes [::BoomFlowCapture::invokeMethod $iterObj NextDesign $nextArgs]
                        set nRc [lindex $_nextRes 0]
                        set nCand [lindex $_nextRes 1]
                        if {$nRc == 0 && ![::BoomFlowCapture::isNullLike $nCand]} {
                            set dObj $nCand
                            break
                        }
                    }
                    if {[::BoomFlowCapture::isNullLike $dObj]} {
                        break
                    }
                    set dPath ""
                    if {[llength [info procs ::BoomFlowCapture::tryGetObjectPath]] > 0} {
                        set dPath [::BoomFlowCapture::tryGetObjectPath $dObj]
                    }
                    if {$dPath eq "" && [llength [info procs ::BoomFlowCapture::tryGetObjectName]] > 0} {
                        set dPath [::BoomFlowCapture::tryGetObjectName $dObj]
                    }
                    set dLower [string tolower [string trim "$dPath"]]
                    if {$dLower ne "" && ![dict exists $seenPaths $dLower]} {
                        dict set seenPaths $dLower 1
                        lappend openDesignPaths $dLower
                    }
                }
                catch {delete_DboSessionDesignsIter $iterObj}
            }
        }
    }

    if {[llength $openDesignPaths] == 0 && $activeDesignPath ne ""} {
        lappend openDesignPaths [string tolower [string trim "$activeDesignPath"]]
    }
    set openDesignPaths [lsort -unique $openDesignPaths]
    set openDesignCount [llength $openDesignPaths]
    set designKey "[string tolower [string trim $activeDesignPath]]|[join $openDesignPaths {;}]"

    set rawPageName ""
    set schematicName ""
    set pageName ""
    set schOccId ""
    set hierPath ""
    set activePageObj ""
    if {[llength [info procs ::BoomFlowCapture::getActivePageObject]] > 0} {
        catch {
            set activePageObj [::BoomFlowCapture::getActivePageObject]
            if {![::BoomFlowCapture::isNullLike $activePageObj]} {
                set rawPageName [::BoomFlowCapture::tryGetObjectName $activePageObj]
                set schObj [::BoomFlowCapture::getOwnerObject $activePageObj]
                if {![::BoomFlowCapture::isNullLike $schObj]} {
                    set schematicName [::BoomFlowCapture::tryGetObjectName $schObj]
                }
                if {$schematicName ne "" && $rawPageName ne ""} {
                    set pageName "${schematicName}/${rawPageName}"
                } else {
                    set pageName $rawPageName
                }
                if {[llength [info procs ::BoomFlowCapture::getActiveSchematicOccurrence]] > 0} {
                    set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $activeDesignObj $activePageObj $status]
                    if {![::BoomFlowCapture::isNullLike $activeSchOcc]} {
                        if {[llength [info procs ::BoomFlowCapture::getOccurrenceIdSafe]] > 0} {
                            set schOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]
                        }
                        foreach m {GetHierPathName GetRefPathName GetPathName} {
                            set cand [::BoomFlowCapture::tryGetTextByMethod $activeSchOcc $m]
                            if {$cand ne ""} {
                                set hierPath [::BoomFlowCapture::normalizeHierPath $cand]
                                break
                            }
                        }
                    }
                }
            }
        }
    }
    set pageKey "[string tolower [string trim $activeDesignPath]]|${schematicName}|${rawPageName}|${schOccId}|${hierPath}"

    set selectedCount 0
    set selTokens {}
    if {[llength [info commands GetSelectedObjects]] > 0} {
        catch {
            set rawSel [GetSelectedObjects]
            set selectedCount [llength $rawSel]
            if {$selectedCount > 0} {
                if {$selectedCount <= 64} {
                    foreach obj $rawSel {
                        lappend selTokens [string trim "$obj"]
                    }
                    set selTokens [lsort $selTokens]
                } else {
                    # Keep large marquee selections (e.g. Ctrl+A) O(1)
                    foreach obj [lrange $rawSel 0 15] {
                        lappend selTokens [string trim "$obj"]
                    }
                    lappend selTokens "..."
                    foreach obj [lrange $rawSel end-15 end] {
                        lappend selTokens [string trim "$obj"]
                    }
                }
            }
        }
    }
    set selectionKey "${pageKey}|${selectedCount}|[join $selTokens {,}]"

    return [dict create \
        designPath $activeDesignPath \
        designName $activeDesignName \
        openDesignCount $openDesignCount \
        designKey $designKey \
        schematicName $schematicName \
        rawPageName $rawPageName \
        pageName $pageName \
        schOccId $schOccId \
        hierPath $hierPath \
        pageKey $pageKey \
        selectedCount $selectedCount \
        selectionKey $selectionKey \
    ]
}

proc ::BoomFlowCapture::syncNativeContextBaseline {{emitDesignIfPresent 0}} {
    variable started
    variable bridgeMode
    variable routerPipe
    variable lastActiveDesignPath
    variable lastActiveDesignKey
    variable lastActivePageKey
    variable lastSelectionKey

    if {!$started || $bridgeMode ne "router" || $routerPipe eq ""} {
        return 0
    }
    set snap [::BoomFlowCapture::captureCurrentContextSnapshot]
    set designPath [dict get $snap designPath]
    set designName [dict get $snap designName]
    set openCount [dict get $snap openDesignCount]
    set designKey [dict get $snap designKey]
    set pageKey [dict get $snap pageKey]
    set selectionKey [dict get $snap selectionKey]

    set lastActiveDesignPath $designPath
    set lastActiveDesignKey $designKey
    set lastActivePageKey $pageKey
    set lastSelectionKey $selectionKey

    if {$emitDesignIfPresent && $designPath ne ""} {
        set payload [::BoomFlowCapture::jsonObject [list \
            "name" [::BoomFlowCapture::jsonString $designName] \
            "path" [::BoomFlowCapture::jsonString $designPath] \
            "openCount" $openCount \
            "reason" [::BoomFlowCapture::jsonString "init"] \
        ]]
        ::BoomFlowCapture::emitEvent "capture.design.changed" $payload
    }
    return 1
}

proc ::BoomFlowCapture::flushNativeContextSync {} {
    variable started
    variable bridgeMode
    variable routerPipe
    variable contextSyncTimerId
    variable contextSyncPendingReason
    variable contextSyncPendingCmd
    variable contextSyncPendingModified
    variable contextSyncRunning
    variable lastActiveDesignPath
    variable lastActiveDesignKey
    variable lastActivePageKey
    variable lastSelectionKey

    set contextSyncTimerId ""
    set reason $contextSyncPendingReason
    set cmdName $contextSyncPendingCmd
    set pendingModified $contextSyncPendingModified
    set contextSyncPendingReason ""
    set contextSyncPendingCmd ""
    set contextSyncPendingModified 0

    if {!$started || $bridgeMode ne "router" || $routerPipe eq "" || $contextSyncRunning} {
        return
    }

    set contextSyncRunning 1
    catch {
        set snap [::BoomFlowCapture::captureCurrentContextSnapshot]
        set designPath [dict get $snap designPath]
        set designName [dict get $snap designName]
        set openCount [dict get $snap openDesignCount]
        set designKey [dict get $snap designKey]
        set schematicName [dict get $snap schematicName]
        set rawPageName [dict get $snap rawPageName]
        set pageName [dict get $snap pageName]
        set schOccId [dict get $snap schOccId]
        set hierPath [dict get $snap hierPath]
        set pageKey [dict get $snap pageKey]
        set selectedCount [dict get $snap selectedCount]
        set selectionKey [dict get $snap selectionKey]

        set designChanged 0
        set pageChanged 0
        set selectionChanged 0

        if {$designKey ne $lastActiveDesignKey} {
            variable documentEpoch
            variable designRevision
            set lastActiveDesignKey $designKey
            set lastActiveDesignPath $designPath
            incr documentEpoch
            incr designRevision
            set designChanged 1
            set payload [::BoomFlowCapture::jsonObject [list \
                "name" [::BoomFlowCapture::jsonString $designName] \
                "path" [::BoomFlowCapture::jsonString $designPath] \
                "openCount" $openCount \
                "reason" [::BoomFlowCapture::jsonString $reason] \
            ]]
            ::BoomFlowCapture::emitEvent "capture.design.changed" $payload
        }

        if {$pageKey ne $lastActivePageKey} {
            set lastActivePageKey $pageKey
            if {$rawPageName ne ""} {
                set pageChanged 1
                set payload [::BoomFlowCapture::jsonObject [list \
                    "designPath" [::BoomFlowCapture::jsonString $designPath] \
                    "schematicName" [::BoomFlowCapture::jsonString $schematicName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $rawPageName] \
                    "pageName" [::BoomFlowCapture::jsonString $pageName] \
                    "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
                    "schOccId" [::BoomFlowCapture::jsonString $schOccId] \
                    "reason" [::BoomFlowCapture::jsonString $reason] \
                ]]
                ::BoomFlowCapture::emitEvent "capture.page.changed" $payload
            }
        }

        if {$selectionKey ne $lastSelectionKey || $designChanged || $pageChanged} {
            set lastSelectionKey $selectionKey
            set selectionChanged 1
            set payload [::BoomFlowCapture::jsonObject [list \
                "selectedCount" $selectedCount \
                "designPath" [::BoomFlowCapture::jsonString $designPath] \
                "schematicName" [::BoomFlowCapture::jsonString $schematicName] \
                "rawPageName" [::BoomFlowCapture::jsonString $rawPageName] \
                "pageName" [::BoomFlowCapture::jsonString $pageName] \
                "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
                "schOccId" [::BoomFlowCapture::jsonString $schOccId] \
                "reason" [::BoomFlowCapture::jsonString $reason] \
                "cmd" [::BoomFlowCapture::jsonString $cmdName] \
            ]]
            ::BoomFlowCapture::emitEvent "capture.selection.changed" $payload
        }

        if {$pendingModified} {
            ::BoomFlowCapture::bumpDesignRevision
            set payload [::BoomFlowCapture::jsonObject [list \
                "reason" [::BoomFlowCapture::jsonString $reason] \
                "designPath" [::BoomFlowCapture::jsonString $designPath] \
                "schematicName" [::BoomFlowCapture::jsonString $schematicName] \
                "rawPageName" [::BoomFlowCapture::jsonString $rawPageName] \
                "pageName" [::BoomFlowCapture::jsonString $pageName] \
                "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
            ]]
            ::BoomFlowCapture::emitEvent "capture.schematic.modified" $payload
        }

        if {[llength [info procs ::BoomFlowCapture::handleNativeSelectionForHoverPanel]] > 0} {
            catch {::BoomFlowCapture::handleNativeSelectionForHoverPanel $reason $cmdName $selectionChanged}
        }
    }
    set contextSyncRunning 0
}

proc ::BoomFlowCapture::scheduleNativeContextSync {reason {cmdName ""} {isModified 0}} {
    variable started
    variable bridgeMode
    variable routerPipe
    variable contextSyncTimerId
    variable contextSyncPendingReason
    variable contextSyncPendingCmd
    variable contextSyncPendingModified

    if {!$started || $bridgeMode ne "router" || $routerPipe eq ""} {
        return
    }
    if {$contextSyncTimerId ne ""} {
        catch {after cancel $contextSyncTimerId}
        set contextSyncTimerId ""
    }
    if {$contextSyncPendingReason eq "" || $reason eq "sch_cmd" || $reason eq "connect" || $reason eq "page_struct"} {
        set contextSyncPendingReason $reason
    }
    if {$cmdName ne ""} {
        set contextSyncPendingCmd $cmdName
    }
    if {$isModified} {
        set contextSyncPendingModified 1
    }
    # Single-shot debounce (never repeats) so Capture finishes committing DBO/UI state
    # before we inspect selection/page/design and push one coalesced event.
    set contextSyncTimerId [after 35 ::BoomFlowCapture::flushNativeContextSync]
}

proc ::BoomFlowCapture::onNativeEventEnabler {args} {
    variable started
    variable bridgeMode
    variable routerPipe
    if {$started && $bridgeMode eq "router" && $routerPipe ne ""} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::onNativeExitEnabler {args} {
    variable started
    return [expr {$started ? 1 : 0}]
}

proc ::BoomFlowCapture::onNativeSchViewCmdEnabler {args} {
    variable started
    variable bridgeMode
    variable routerPipe
    if {!$started || $bridgeMode ne "router" || $routerPipe eq ""} {
        return 0
    }
    set cmdName [string trim "[lindex $args 0]"]
    if {$cmdName ne "" && [lsearch -exact {
        OnMouseMove
        OnNcMouseMove
        OnPaint
        OnEraseBkgnd
        OnSetCursor
        OnTimer
        OnToolHitTest
    } $cmdName] >= 0} {
        return 0
    }
    return 1
}

proc ::BoomFlowCapture::onNativeSchViewCmdComplete {args} {
    variable hoverSchClickSeq
    set cmdName [string trim "[lindex $args 0]"]
    if {$cmdName eq "OnLButtonUp" || $cmdName eq "OnLButtonDown" || $cmdName eq "OnLButtonDblClk"} {
        if {![info exists hoverSchClickSeq] || ![string is integer -strict $hoverSchClickSeq]} {
            set hoverSchClickSeq 0
        }
        incr hoverSchClickSeq
    }
    ::BoomFlowCapture::scheduleNativeContextSync "sch_cmd" $cmdName 0
}

proc ::BoomFlowCapture::onNativeScopeChange {args} {
    set scopeName [string trim "[lindex $args 0]"]
    ::BoomFlowCapture::scheduleNativeContextSync "scope" $scopeName 0
}

proc ::BoomFlowCapture::onNativeAppMsg {args} {
    set msgName [string trim "[lindex $args 0]"]
    ::BoomFlowCapture::scheduleNativeContextSync "app_msg" $msgName 0
}

proc ::BoomFlowCapture::onNativePostConnect {args} {
    ::BoomFlowCapture::scheduleNativeContextSync "connect" "" 1
}

proc ::BoomFlowCapture::onNativePageStructureChange {args} {
    ::BoomFlowCapture::scheduleNativeContextSync "page_struct" "" 1
}

proc ::BoomFlowCapture::onNativeCaptureExit {args} {
    variable intentionalStop
    set intentionalStop 1
    catch {::BoomFlowCapture::stopBridge}
}

proc ::BoomFlowCapture::registerNativeEventHooks {} {
    variable nativeEventHooksRegistered

    if {[llength [info commands RegisterAction]] == 0} {
        return 0
    }
    if {$nativeEventHooksRegistered} {
        return 1
    }

    # Register once per Capture session (NEVER call UnregisterAction on shared hooks so
    # Cadence's built-in handlers like capFootprintViewer & capTCLMenu remain intact).
    # Per OrCAD Capture Tcl/Tk Extensions docs, multiple callbacks on an action are
    # invoked in sequence.
    catch {RegisterAction "_cdnOrSchViewCmdComplete" "::BoomFlowCapture::onNativeSchViewCmdEnabler" "" "::BoomFlowCapture::onNativeSchViewCmdComplete" ""}
    catch {RegisterAction "ScopeChangeTag" "::BoomFlowCapture::onNativeEventEnabler" "" "::BoomFlowCapture::onNativeScopeChange" ""}
    catch {RegisterAction "_cdnOnHandleAppMsg" "::BoomFlowCapture::onNativeEventEnabler" "" "::BoomFlowCapture::onNativeAppMsg" ""}
    catch {RegisterAction "_cdnOrPostConnect" "::BoomFlowCapture::onNativeEventEnabler" "" "::BoomFlowCapture::onNativePostConnect" ""}
    catch {RegisterAction "_cdnOrOnNewSchematicPage" "::BoomFlowCapture::onNativeEventEnabler" "" "::BoomFlowCapture::onNativePageStructureChange" ""}
    catch {RegisterAction "_cdnOrOnSchematicPageAttributeChange" "::BoomFlowCapture::onNativeEventEnabler" "" "::BoomFlowCapture::onNativePageStructureChange" ""}
    catch {RegisterAction "_cdnOrAtCaptureExit" "::BoomFlowCapture::onNativeExitEnabler" "" "::BoomFlowCapture::onNativeCaptureExit" ""}

    set nativeEventHooksRegistered 1
    return 1
}

proc ::BoomFlowCapture::scheduleDeferredRestart {} {
    variable deferredRestartTimerId
    if {$deferredRestartTimerId ne ""} {
        catch {after cancel $deferredRestartTimerId}
        set deferredRestartTimerId ""
    }
    set deferredRestartTimerId [after 80 ::BoomFlowCapture::runDeferredRestart]
}

proc ::BoomFlowCapture::runDeferredRestart {} {
    variable deferredRestartTimerId
    variable bridgePort
    variable intentionalStop
    set deferredRestartTimerId ""
    if {$intentionalStop} {
        return
    }
    set targetPort $bridgePort
    if {![string is integer -strict $targetPort] || $targetPort <= 0} {
        set targetPort 8330
    }
    set intentionalStop 1
    ::BoomFlowCapture::stopBridge
    set intentionalStop 0
    ::BoomFlowCapture::restartOrRetry $targetPort
}

proc ::BoomFlowCapture::restartOrRetry {targetPort} {
    variable routerReconnectAttempts
    if {[catch {::BoomFlowCapture::startBridge $targetPort} err]} {
        ::BoomFlowCapture::log "bridge restart failed: $err"
        ::BoomFlowCapture::scheduleUnexpectedReconnect
        return
    }
    set routerReconnectAttempts 0
    # stopBridge cancels the hover selection watcher; re-arm it on recovery.
    catch {::BoomFlowCapture::initHoverTooltipOnStartup}
}

proc ::BoomFlowCapture::scheduleUnexpectedReconnect {} {
    variable routerReconnectTimerId
    variable routerReconnectAttempts
    variable intentionalStop
    if {$intentionalStop || $routerReconnectAttempts >= 3} {
        return
    }
    if {$routerReconnectTimerId ne ""} {
        return
    }
    incr routerReconnectAttempts
    set delayMs [expr {500 * $routerReconnectAttempts}]
    ::BoomFlowCapture::log "router exited unexpectedly; retrying in ${delayMs}ms (${routerReconnectAttempts}/3)"
    set routerReconnectTimerId [after $delayMs ::BoomFlowCapture::runUnexpectedReconnect]
}

proc ::BoomFlowCapture::runUnexpectedReconnect {} {
    variable routerReconnectTimerId
    variable bridgePort
    variable intentionalStop
    set routerReconnectTimerId ""
    if {$intentionalStop} {
        return
    }
    if {[llength [info procs ::BoomFlowRuntime::maybeSwitch]] > 0} {
        catch {::BoomFlowRuntime::maybeSwitch}
    }
    set targetPort $bridgePort
    if {![string is integer -strict $targetPort] || $targetPort <= 0} {
        set targetPort 8330
    }
    ::BoomFlowCapture::restartOrRetry $targetPort
}

proc ::BoomFlowCapture::stopBridge {} {
    variable bridgeServer
    variable routerPipe
    variable routerReadyPort
    variable routerStartDone
    variable bridgeMode
    variable started
    variable lastActiveDesignPath
    variable lastActiveDesignKey
    variable lastActivePageKey
    variable lastSelectionKey
    variable routerReconnectTimerId
    variable deferredRestartTimerId
    variable bridgeServerRuntimeId
    variable bridgeServerBinaryPath

    if {$deferredRestartTimerId ne ""} {
        catch {after cancel $deferredRestartTimerId}
        set deferredRestartTimerId ""
    }
    if {$routerReconnectTimerId ne ""} {
        catch {after cancel $routerReconnectTimerId}
        set routerReconnectTimerId ""
    }
    ::BoomFlowCapture::cancelDesignWatcher
    catch {::BoomFlowCapture::cancelHoverSelectionWatcher}
    set lastActiveDesignPath ""
    set lastActiveDesignKey ""
    set lastActivePageKey ""
    set lastSelectionKey ""

    if {$bridgeServer ne ""} {
        catch {close $bridgeServer}
        set bridgeServer ""
    }
    if {$routerPipe ne ""} {
        catch {fileevent $routerPipe readable ""}
        catch {puts $routerPipe "SHUTDOWN"; flush $routerPipe}
        catch {close $routerPipe}
        set routerPipe ""
    }
    set routerReadyPort 0
    set routerStartDone 0
    set bridgeMode ""
    set bridgeServerRuntimeId ""
    set bridgeServerBinaryPath ""
    set started 0
    ::BoomFlowCapture::log "stopped"
}

proc ::BoomFlowCapture::startBridge {{port 8330}} {
    variable bridgePort
    variable bridgeServer
    variable bridgeMode
    variable routerPipe
    variable routerReadyPort
    variable routerStartDone
    variable started
    variable intentionalStop
    variable routerReconnectAttempts
    variable bridgeServerRuntimeId
    variable bridgeServerBinaryPath

    if {$started} {
        ::BoomFlowCapture::log "already running on port $bridgePort"
        return $bridgePort
    }

    set intentionalStop 0
    set bridgePort $port
    set routerBin [::BoomFlowCapture::getRouterBinaryPath]
    set routerScript [::BoomFlowCapture::getRouterScriptPath]
    set activeRtId ""
    if {[info exists ::BoomFlowRuntime::activeRuntimeId]} {
        set activeRtId $::BoomFlowRuntime::activeRuntimeId
    }
    set routerCmd ""
    if {$routerBin ne "" && [file exists $routerBin]} {
        set instanceId [::BoomFlowCapture::getBridgeInstanceId]
        set routerCmd [list | $routerBin --mode capture --port $bridgePort --instance-id $instanceId]
        if {$activeRtId ne ""} {
            lappend routerCmd --runtime-id $activeRtId
        }
    } elseif {$routerScript ne "" && [file exists $routerScript]} {
        set instanceId [::BoomFlowCapture::getBridgeInstanceId]
        set routerCmd [list | node $routerScript --port $bridgePort --instance-id $instanceId]
    }
    if {$routerCmd ne ""} {
        set routerRc [catch {open $routerCmd r+} pipeOrError]
        if {$routerRc == 0} {
            set routerPipe $pipeOrError
            fconfigure $routerPipe -buffering line -translation lf -encoding utf-8 -blocking 0
            set startMs [::BoomFlowCapture::nowMillis]
            set startupError ""
            set waitIter 0
            while {$waitIter < 60} {
                incr waitIter
                set elapsedMs [expr {[::BoomFlowCapture::nowMillis] - $startMs}]
                if {$elapsedMs >= 2500} {
                    break
                }
                if {[eof $routerPipe]} {
                    set startupError "router process exited"
                    break
                }
                set readLen [gets $routerPipe line]
                if {$readLen >= 0} {
                    set line [string trim $line]
                    if {[regexp {^READY:([0-9]+)$} $line _ readyPort]} {
                        set routerReadyPort $readyPort
                        set routerStartDone 1
                        break
                    }
                    ::BoomFlowCapture::debugLog "router startup: $line"
                }
                catch {update}
                after 50
            }

            if {$routerStartDone} {
                fileevent $routerPipe readable [list ::BoomFlowCapture::handleRouterReadable]
                set bridgeMode "router"
                set bridgeServerRuntimeId $activeRtId
                set bridgeServerBinaryPath $routerBin
                set routerReconnectAttempts 0
                set started 1
                ::BoomFlowCapture::cancelDesignWatcher
                ::BoomFlowCapture::registerNativeEventHooks
                catch {::BoomFlowCapture::syncNativeContextBaseline 1}
                ::BoomFlowCapture::log "started router on port $routerReadyPort"
                return $routerReadyPort
            }

            catch {close $routerPipe}
            set routerPipe ""
            ::BoomFlowCapture::log "router start failed: [expr {$startupError ne "" ? $startupError : "timeout waiting for READY"}]"
        } else {
            ::BoomFlowCapture::log "router start failed: $pipeOrError"
        }
    } else {
        ::BoomFlowCapture::log "router script not found; using legacy Tcl socket"
    }

    set rc [catch {socket -server ::BoomFlowCapture::acceptClient $bridgePort} serverOrError]
    if {$rc != 0} {
        return -code error "failed to listen on port $bridgePort: $serverOrError"
    }
    set bridgeServer $serverOrError
    set bridgeMode "legacy"
    set started 1

    ::BoomFlowCapture::log "started legacy socket on port $bridgePort"
    return $bridgePort
}

# Auto-initialize native Capture hover tooltip from persisted config if present
# (works standalone even when BoomFlow desktop app is not running).
proc ::BoomFlowCapture::initHoverTooltipOnStartup {} {
    if {[llength [info commands RegisterAction]] == 0} {
        return 0
    }
    set rc [catch {
        ::BoomFlowCapture::ensureModuleLoaded "hover_tooltip" 0
        ::BoomFlowCapture::initHoverTooltip
    } err]
    if {$rc != 0} {
        ::BoomFlowCapture::debugLog "hover tooltip startup init skipped: $err"
        return 0
    }
    return 1
}

# Record core file signature for automatic hot-reload detection.
if {$::BoomFlowCapture::scriptPath ne "" && [file exists $::BoomFlowCapture::scriptPath]} {
    set ::BoomFlowCapture::coreSignature [::BoomFlowCapture::getFileSignature $::BoomFlowCapture::scriptPath]
}

# A versioned loader invokes this only after committing the new runtime ID.
proc ::BoomFlowCapture::initializeAfterSource {} {
    if {[info exists ::BOOMFLOW_CAPTURE_NO_AUTOSTART] && $::BOOMFLOW_CAPTURE_NO_AUTOSTART} {
        return
    }
    if {!$::BoomFlowCapture::started && !$::BoomFlowCapture::intentionalStop} {
        if {[catch {::BoomFlowCapture::startBridge $::BoomFlowCapture::bridgePort} err]} {
            ::BoomFlowCapture::log "start failed: $err"
        }
    }
    # On hot-reload over a running bridge, cancel any legacy polling timer and ensure
    # native event hooks + baseline context are active immediately.
    if {$::BoomFlowCapture::started && $::BoomFlowCapture::bridgeMode eq "router"} {
        catch {::BoomFlowCapture::cancelDesignWatcher}
        catch {::BoomFlowCapture::registerNativeEventHooks}
        catch {::BoomFlowCapture::syncNativeContextBaseline 0}
    }
    catch {::BoomFlowCapture::initHoverTooltipOnStartup}
}

if {![info exists ::BoomFlowRuntime::loading] || !$::BoomFlowRuntime::loading} {
    ::BoomFlowCapture::initializeAfterSource
}
