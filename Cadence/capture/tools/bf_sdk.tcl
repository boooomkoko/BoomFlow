# BoomFlow OrCAD Capture Plugin SDK v1 (Pure ASCII, Tcl 8.4+ compatible)
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl (depends on dbo_common).
# Provides:
#   - Bounded Tcl 8.4 recursive-descent JSON parser & serializer (ZERO eval!)
#   - Plugin registry, strict ::BoomFlowPlugin::<publisher>_<name>::* enforcement
#   - Request Drop-box dispatcher with replay guard, expectedDesign, and deadlineMs checks
#   - Safe DBO scoped iterators (withParts / withProps) returning plain value snapshots
#     with hierarchical Occurrence-aware effective properties (source: occurrence|instance)
#   - Out-of-band cancel polling, progress events, and page-grid-aware unit conversions

namespace eval ::BoomFlowCapture {}

namespace eval ::BoomFlowPlugin {
    variable sdkVersion 1
    variable maxJsonBytes 4194304
    variable maxJsonDepth 32
    variable maxConsumedReqs 4096
    variable maxInlineResponseBytes 32768
    variable scriptDir
    if {![info exists scriptDir]} { set scriptDir "" }
    set _bfSdkPath [info script]
    if {$_bfSdkPath ne ""} {
        set scriptDir [file dirname [file normalize $_bfSdkPath]]
    }
    variable dropboxDir
    if {![info exists dropboxDir]} { set dropboxDir "" }
    variable activeCancelFlag
    if {![info exists activeCancelFlag]} { set activeCancelFlag "" }
    variable activeReqId
    if {![info exists activeReqId]} { set activeReqId "" }
    variable activePluginId
    if {![info exists activePluginId]} { set activePluginId "" }
    variable activeDropboxDir
    if {![info exists activeDropboxDir]} { set activeDropboxDir "" }
    variable hostDispatchActive
    if {![info exists hostDispatchActive]} { set hostDispatchActive 0 }
    variable hostDispatchTable
    catch {array unset hostDispatchTable}
    array set hostDispatchTable {
        bf_host_export_schematic_ir_v1 ::BoomFlowIrApplier::export_schematic_ir_v1
        export_schematic_ir_v1         ::BoomFlowIrApplier::export_schematic_ir_v1
        bf_host_apply_mutations_v1     ::BoomFlowIrApplier::apply_mutations_v1
        apply_mutations_v1             ::BoomFlowIrApplier::apply_mutations_v1
        bf_host_export_draft_v1        ::BoomFlowIrApplier::export_draft_v1
        bf_host_virtual_form_draft_v1  ::BoomFlowIrApplier::export_draft_v1
        export_draft_v1                ::BoomFlowIrApplier::export_draft_v1
    }
    variable registry
    if {[info exists registry] && ![array exists registry]} { unset registry }
    if {![array exists registry]} { array set registry {} }
    variable consumedReqs
    if {[info exists consumedReqs] && ![array exists consumedReqs]} { unset consumedReqs }
    if {![array exists consumedReqs]} { array set consumedReqs {} }
    variable consumedOrder
    if {![info exists consumedOrder]} { set consumedOrder {} }
    variable mockActiveDesign
    if {![info exists mockActiveDesign]} { set mockActiveDesign "" }
}

# ==============================================================================
# Key-Value List Helpers (Pure Tcl 8.4, zero associative-map extension required)
# ==============================================================================

proc ::BoomFlowPlugin::_kvExists {kvList key} {
    set n [llength $kvList]
    if {($n % 2) != 0} {
        return 0
    }
    foreach {k v} $kvList {
        if {$k eq $key} {
            return 1
        }
    }
    return 0
}

proc ::BoomFlowPlugin::_kvGet {kvList key {defaultValue ""}} {
    set n [llength $kvList]
    if {($n % 2) != 0} {
        return $defaultValue
    }
    foreach {k v} $kvList {
        if {$k eq $key} {
            return $v
        }
    }
    return $defaultValue
}

proc ::BoomFlowPlugin::_kvKeys {kvList} {
    set keys {}
    set n [llength $kvList]
    if {($n % 2) != 0} {
        return $keys
    }
    foreach {k v} $kvList {
        lappend keys $k
    }
    return $keys
}

proc ::BoomFlowPlugin::_nowEpochMs {} {
    return [expr {wide([clock seconds]) * 1000}]
}

proc ::BoomFlowPlugin::_hasNonAscii {text} {
    if {$text eq ""} {
        return 0
    }
    return [regexp {[^\x00-\x7f]} $text]
}

proc ::BoomFlowPlugin::_pathHasTraversal {pathText} {
    set norm [string map [list "\\" "/"] $pathText]
    foreach seg [split $norm "/"] {
        if {$seg eq ".."} {
            return 1
        }
    }
    return 0
}

proc ::BoomFlowPlugin::_normPath {pathText} {
    set norm [string map [list "\\" "/"] [string trim $pathText]]
    while {[string length $norm] > 1 && [string index $norm end] eq "/"} {
        set norm [string range $norm 0 end-1]
    }
    return $norm
}

# ==============================================================================
# JSON Serializer & Standard Envelope Helpers
# ==============================================================================

proc ::BoomFlowPlugin::jsonEscape {value} {
    set out ""
    set len [string length $value]
    for {set i 0} {$i < $len} {incr i} {
        set ch [string index $value $i]
        scan $ch %c code
        if {$code == 34} {
            append out "\\\""
        } elseif {$code == 92} {
            append out "\\\\"
        } elseif {$code == 8} {
            append out "\\b"
        } elseif {$code == 12} {
            append out "\\f"
        } elseif {$code == 10} {
            append out "\\n"
        } elseif {$code == 13} {
            append out "\\r"
        } elseif {$code == 9} {
            append out "\\t"
        } elseif {$code >= 0 && $code < 32} {
            append out [format "\\u%04x" $code]
        } else {
            append out $ch
        }
    }
    return $out
}

proc ::BoomFlowPlugin::jsonString {value} {
    return "\"[::BoomFlowPlugin::jsonEscape $value]\""
}

proc ::BoomFlowPlugin::jsonArray {jsonItems} {
    return [format "\[%s\]" [join $jsonItems ","]]
}

proc ::BoomFlowPlugin::jsonObject {pairs} {
    set chunks {}
    foreach {key valJson} $pairs {
        lappend chunks "[::BoomFlowPlugin::jsonString $key]:$valJson"
    }
    return [format "{%s}" [join $chunks ","]]
}

proc ::BoomFlowPlugin::ok {{dataJson "null"}} {
    if {[string trim $dataJson] eq ""} {
        set dataJson "null"
    }
    return [::BoomFlowPlugin::jsonObject [list \
        "ok" "true" \
        "code" [::BoomFlowPlugin::jsonString "OK"] \
        "data" $dataJson \
        "error" "null" \
    ]]
}

proc ::BoomFlowPlugin::err {code message {detailJson ""}} {
    if {$code eq ""} {
        set code "ERROR"
    }
    set errPairs [list \
        "code" [::BoomFlowPlugin::jsonString $code] \
        "message" [::BoomFlowPlugin::jsonString $message] \
    ]
    if {$detailJson ne ""} {
        lappend errPairs "detail" $detailJson
    }
    return [::BoomFlowPlugin::jsonObject [list \
        "ok" "false" \
        "code" [::BoomFlowPlugin::jsonString $code] \
        "data" "null" \
        "error" [::BoomFlowPlugin::jsonObject $errPairs] \
    ]]
}

# ==============================================================================
# Bounded Recursive-Descent JSON Parser (Tcl 8.4 compatible, ZERO eval!)
# ==============================================================================

proc ::BoomFlowPlugin::_jsonSkipWs {src len posVar} {
    upvar 1 $posVar pos
    while {$pos < $len} {
        set ch [string index $src $pos]
        if {$ch eq " " || $ch eq "\t" || $ch eq "\n" || $ch eq "\r"} {
            incr pos
        } else {
            break
        }
    }
}

proc ::BoomFlowPlugin::_jsonParseHex4 {src len posVar} {
    upvar 1 $posVar pos
    if {[expr {$pos + 4}] > $len} {
        return -code error -errorcode "JSON_INVALID_ESCAPE" "Truncated unicode escape at pos $pos"
    }
    set hex [string range $src $pos [expr {$pos + 3}]]
    if {![regexp {\A[0-9A-Fa-f]{4}\Z} $hex]} {
        return -code error -errorcode "JSON_INVALID_ESCAPE" "Invalid unicode escape '\\u$hex' at pos $pos"
    }
    scan $hex %x val
    incr pos 4
    return $val
}

proc ::BoomFlowPlugin::_jsonParseString {src len posVar} {
    upvar 1 $posVar pos
    if {$pos >= $len || [string index $src $pos] ne "\""} {
        return -code error -errorcode "JSON_EXPECTED_STRING" "Expected opening quote at pos $pos"
    }
    incr pos
    set out ""
    set runStart $pos
    while {$pos < $len} {
        set ch [string index $src $pos]
        if {$ch eq "\""} {
            if {$pos > $runStart} {
                append out [string range $src $runStart [expr {$pos - 1}]]
            }
            incr pos
            return $out
        }
        if {$ch eq "\\"} {
            if {$pos > $runStart} {
                append out [string range $src $runStart [expr {$pos - 1}]]
            }
            incr pos
            if {$pos >= $len} {
                return -code error -errorcode "JSON_UNTERMINATED_STRING" "Unterminated escape at pos $pos"
            }
            set esc [string index $src $pos]
            incr pos
            switch -exact -- $esc {
                "\"" { append out "\"" }
                "\\" { append out "\\" }
                "/"  { append out "/" }
                "b"  { append out "\b" }
                "f"  { append out "\f" }
                "n"  { append out "\n" }
                "r"  { append out "\r" }
                "t"  { append out "\t" }
                "u"  {
                    set u1 [::BoomFlowPlugin::_jsonParseHex4 $src $len pos]
                    if {$u1 == 0} {
                        return -code error -errorcode "JSON_INVALID_ESCAPE" "NUL escape not allowed"
                    }
                    if {$u1 >= 55296 && $u1 <= 56319} {
                        if {[expr {$pos + 1}] >= $len || [string range $src $pos [expr {$pos + 1}]] ne "\\u"} {
                            return -code error -errorcode "JSON_INVALID_ESCAPE" "Lone high surrogate at pos $pos"
                        }
                        incr pos 2
                        set u2 [::BoomFlowPlugin::_jsonParseHex4 $src $len pos]
                        if {$u2 < 56320 || $u2 > 57343} {
                            return -code error -errorcode "JSON_INVALID_ESCAPE" "Invalid low surrogate at pos $pos"
                        }
                        set cp [expr {65536 + (($u1 - 55296) * 1024) + ($u2 - 56320)}]
                        if {[catch {set chOut [format %c $cp]}] == 0} {
                            append out $chOut
                        } else {
                            append out [format %c $u1]
                            append out [format %c $u2]
                        }
                    } elseif {$u1 >= 56320 && $u1 <= 57343} {
                        return -code error -errorcode "JSON_INVALID_ESCAPE" "Lone low surrogate at pos $pos"
                    } else {
                        append out [format %c $u1]
                    }
                }
                default {
                    return -code error -errorcode "JSON_INVALID_ESCAPE" "Unsupported escape '\\$esc' at pos $pos"
                }
            }
            set runStart $pos
            continue
        }
        scan $ch %c code
        if {$code >= 0 && $code < 32} {
            return -code error -errorcode "JSON_INVALID_STRING" "Unescaped control char inside string at pos $pos"
        }
        incr pos
    }
    return -code error -errorcode "JSON_UNTERMINATED_STRING" "Unterminated string literal"
}

proc ::BoomFlowPlugin::_jsonParseNumber {src len posVar} {
    upvar 1 $posVar pos
    set startPos $pos
    if {$pos < $len && [string index $src $pos] eq "-"} {
        incr pos
    }
    if {$pos >= $len} {
        return -code error -errorcode "JSON_INVALID_NUMBER" "Incomplete number at pos $pos"
    }
    set ch [string index $src $pos]
    if {$ch eq "0"} {
        incr pos
        if {$pos < $len} {
            set nextCh [string index $src $pos]
            if {[regexp {\A[0-9]\Z} $nextCh]} {
                return -code error -errorcode "JSON_INVALID_NUMBER" "Leading zero not allowed at pos $pos"
            }
        }
    } elseif {[regexp {\A[1-9]\Z} $ch]} {
        incr pos
        while {$pos < $len && [regexp {\A[0-9]\Z} [string index $src $pos]]} {
            incr pos
        }
    } else {
        return -code error -errorcode "JSON_INVALID_NUMBER" "Expected digit at pos $pos"
    }
    set isFloat 0
    if {$pos < $len && [string index $src $pos] eq "."} {
        set isFloat 1
        incr pos
        set fracCount 0
        while {$pos < $len && [regexp {\A[0-9]\Z} [string index $src $pos]]} {
            incr pos
            incr fracCount
        }
        if {$fracCount == 0} {
            return -code error -errorcode "JSON_INVALID_NUMBER" "Expected digit after decimal at pos $pos"
        }
    }
    if {$pos < $len} {
        set ech [string index $src $pos]
        if {$ech eq "e" || $ech eq "E"} {
            set isFloat 1
            incr pos
            if {$pos < $len} {
                set signCh [string index $src $pos]
                if {$signCh eq "+" || $signCh eq "-"} {
                    incr pos
                }
            }
            set expCount 0
            while {$pos < $len && [regexp {\A[0-9]\Z} [string index $src $pos]]} {
                incr pos
                incr expCount
            }
            if {$expCount == 0} {
                return -code error -errorcode "JSON_INVALID_NUMBER" "Expected digit inside exponent at pos $pos"
            }
        }
    }
    set numStr [string range $src $startPos [expr {$pos - 1}]]
    if {$isFloat} {
        if {[catch {expr {double($numStr)}} parsed] != 0} {
            return -code error -errorcode "JSON_NUMBER_OUT_OF_RANGE" "Number out of range: $numStr"
        }
        if {$parsed != $parsed || $parsed >= 1.0e308 || $parsed <= -1.0e308} {
            return -code error -errorcode "JSON_NUMBER_OUT_OF_RANGE" "Non-finite number: $numStr"
        }
        return $parsed
    } else {
        if {[catch {expr {wide($numStr)}} parsed] == 0} {
            return $parsed
        }
        if {[catch {expr {double($numStr)}} parsed] == 0} {
            return $parsed
        }
        return -code error -errorcode "JSON_NUMBER_OUT_OF_RANGE" "Integer out of range: $numStr"
    }
}

proc ::BoomFlowPlugin::_jsonParseObject {src len posVar depth} {
    variable maxJsonDepth
    upvar 1 $posVar pos
    if {$depth > $maxJsonDepth} {
        return -code error -errorcode "JSON_MAX_DEPTH_EXCEEDED" "Maximum JSON nesting depth ($maxJsonDepth) exceeded"
    }
    incr pos
    ::BoomFlowPlugin::_jsonSkipWs $src $len pos
    set pairs {}
    if {$pos < $len && [string index $src $pos] eq "\}"} {
        incr pos
        return [list "object" $pairs]
    }
    array set seenKeys {}
    while {1} {
        ::BoomFlowPlugin::_jsonSkipWs $src $len pos
        if {$pos >= $len || [string index $src $pos] ne "\""} {
            return -code error -errorcode "JSON_EXPECTED_KEY" "Expected string key inside object at pos $pos"
        }
        set key [::BoomFlowPlugin::_jsonParseString $src $len pos]
        if {[info exists seenKeys($key)]} {
            return -code error -errorcode "JSON_DUPLICATE_KEY" "Duplicate JSON object key: $key"
        }
        set seenKeys($key) 1
        ::BoomFlowPlugin::_jsonSkipWs $src $len pos
        if {$pos >= $len || [string index $src $pos] ne ":"} {
            return -code error -errorcode "JSON_EXPECTED_COLON" "Expected ':' after object key at pos $pos"
        }
        incr pos
        set valNode [::BoomFlowPlugin::_jsonParseValue $src $len pos $depth]
        lappend pairs $key $valNode
        ::BoomFlowPlugin::_jsonSkipWs $src $len pos
        if {$pos >= $len} {
            return -code error -errorcode "JSON_UNTERMINATED_OBJECT" "Unterminated JSON object"
        }
        set ch [string index $src $pos]
        if {$ch eq ","} {
            incr pos
            continue
        } elseif {$ch eq "\}"} {
            incr pos
            break
        } else {
            return -code error -errorcode "JSON_EXPECTED_COMMA_OR_BRACE" "Expected ',' or closing brace at pos $pos"
        }
    }
    return [list "object" $pairs]
}

proc ::BoomFlowPlugin::_jsonParseArray {src len posVar depth} {
    variable maxJsonDepth
    upvar 1 $posVar pos
    if {$depth > $maxJsonDepth} {
        return -code error -errorcode "JSON_MAX_DEPTH_EXCEEDED" "Maximum JSON nesting depth ($maxJsonDepth) exceeded"
    }
    incr pos
    ::BoomFlowPlugin::_jsonSkipWs $src $len pos
    set items {}
    if {$pos < $len && [string index $src $pos] eq "\]"} {
        incr pos
        return [list "array" $items]
    }
    while {1} {
        set elemNode [::BoomFlowPlugin::_jsonParseValue $src $len pos $depth]
        lappend items $elemNode
        ::BoomFlowPlugin::_jsonSkipWs $src $len pos
        if {$pos >= $len} {
            return -code error -errorcode "JSON_UNTERMINATED_ARRAY" "Unterminated JSON array"
        }
        set ch [string index $src $pos]
        if {$ch eq ","} {
            incr pos
            continue
        } elseif {$ch eq "\]"} {
            incr pos
            break
        } else {
            return -code error -errorcode "JSON_EXPECTED_COMMA_OR_BRACKET" "Expected ',' or closing bracket at pos $pos"
        }
    }
    return [list "array" $items]
}

proc ::BoomFlowPlugin::_jsonParseValue {src len posVar depth} {
    upvar 1 $posVar pos
    ::BoomFlowPlugin::_jsonSkipWs $src $len pos
    if {$pos >= $len} {
        return -code error -errorcode "JSON_UNEXPECTED_EOF" "Unexpected end of JSON input"
    }
    set ch [string index $src $pos]
    if {$ch eq "\{"} {
        return [::BoomFlowPlugin::_jsonParseObject $src $len pos [expr {$depth + 1}]]
    }
    if {$ch eq "\["} {
        return [::BoomFlowPlugin::_jsonParseArray $src $len pos [expr {$depth + 1}]]
    }
    if {$ch eq "\""} {
        return [list "string" [::BoomFlowPlugin::_jsonParseString $src $len pos]]
    }
    if {$ch eq "t"} {
        if {[string range $src $pos [expr {$pos + 3}]] eq "true"} {
            incr pos 4
            return [list "bool" 1]
        }
        return -code error -errorcode "JSON_INVALID_LITERAL" "Invalid literal at pos $pos"
    }
    if {$ch eq "f"} {
        if {[string range $src $pos [expr {$pos + 4}]] eq "false"} {
            incr pos 5
            return [list "bool" 0]
        }
        return -code error -errorcode "JSON_INVALID_LITERAL" "Invalid literal at pos $pos"
    }
    if {$ch eq "n"} {
        if {[string range $src $pos [expr {$pos + 3}]] eq "null"} {
            incr pos 4
            return [list "null" ""]
        }
        return -code error -errorcode "JSON_INVALID_LITERAL" "Invalid literal at pos $pos"
    }
    if {$ch eq "-" || [regexp {\A[0-9]\Z} $ch]} {
        return [list "number" [::BoomFlowPlugin::_jsonParseNumber $src $len pos]]
    }
    return -code error -errorcode "JSON_UNEXPECTED_TOKEN" "Unexpected token '$ch' at pos $pos"
}

proc ::BoomFlowPlugin::jsonParseTyped {text} {
    variable maxJsonBytes
    set len [string length $text]
    if {$len > $maxJsonBytes} {
        return -code error -errorcode "JSON_TOO_LARGE" "JSON input exceeds maximum size ($maxJsonBytes bytes)"
    }
    set pos 0
    set node [::BoomFlowPlugin::_jsonParseValue $text $len pos 0]
    ::BoomFlowPlugin::_jsonSkipWs $text $len pos
    if {$pos < $len} {
        return -code error -errorcode "JSON_TRAILING_DATA" "Unexpected trailing data at pos $pos"
    }
    return $node
}

proc ::BoomFlowPlugin::jsonUnwrap {node} {
    set nType [lindex $node 0]
    set nVal [lindex $node 1]
    if {$nType eq "object"} {
        set out {}
        foreach {k child} $nVal {
            lappend out $k [::BoomFlowPlugin::jsonUnwrap $child]
        }
        return $out
    }
    if {$nType eq "array"} {
        set out {}
        foreach child $nVal {
            lappend out [::BoomFlowPlugin::jsonUnwrap $child]
        }
        return $out
    }
    return $nVal
}

proc ::BoomFlowPlugin::jsonParse {text} {
    return [::BoomFlowPlugin::jsonUnwrap [::BoomFlowPlugin::jsonParseTyped $text]]
}

proc ::BoomFlowPlugin::_typedObjHas {typedPairs key} {
    foreach {k v} $typedPairs {
        if {$k eq $key} {
            return 1
        }
    }
    return 0
}

proc ::BoomFlowPlugin::_typedObjGetNode {typedPairs key} {
    foreach {k v} $typedPairs {
        if {$k eq $key} {
            return $v
        }
    }
    return [list "missing" ""]
}

# ==============================================================================
# Validation, Namespace Enforcement & Plugin Registry
# ==============================================================================

proc ::BoomFlowPlugin::isValidHandle {handle} {
    if {[string length $handle] != 36} {
        return 0
    }
    return [regexp {\Areq_[0-9a-f]{32}\Z} $handle]
}

proc ::BoomFlowPlugin::isValidRequestId {reqId} {
    set len [string length $reqId]
    if {$len < 1 || $len > 128} {
        return 0
    }
    if {[string index $reqId 0] eq "." || [string index $reqId end] eq "."} {
        return 0
    }
    if {[string first ".." $reqId] >= 0} {
        return 0
    }
    return [regexp {\A[A-Za-z0-9._-]+\Z} $reqId]
}

proc ::BoomFlowPlugin::isValidPluginId {pluginId} {
    set len [string length $pluginId]
    if {$len < 3 || $len > 128} {
        return 0
    }
    if {[string first ".." $pluginId] >= 0} {
        return 0
    }
    if {![regexp {\A[a-z][a-z0-9_-]*[._][a-z0-9][a-z0-9._-]*\Z} $pluginId]} {
        return 0
    }
    return 1
}

proc ::BoomFlowPlugin::expectedPluginNamespace {pluginId} {
    if {![::BoomFlowPlugin::isValidPluginId $pluginId]} {
        return ""
    }
    set safeSeg [string map [list "." "_" "-" "_"] $pluginId]
    if {![regexp {\A[a-z][a-z0-9_]*_[a-z0-9_]+\Z} $safeSeg]} {
        return ""
    }
    return "::BoomFlowPlugin::${safeSeg}::"
}

proc ::BoomFlowPlugin::isValidPluginProc {pluginId procName} {
    set expectedPrefix [::BoomFlowPlugin::expectedPluginNamespace $pluginId]
    if {$expectedPrefix eq ""} {
        return 0
    }
    if {[string first $expectedPrefix $procName] != 0} {
        return 0
    }
    set leaf [string range $procName [string length $expectedPrefix] end]
    if {$leaf eq ""} {
        return 0
    }
    # Strictly single leaf identifier inside ::BoomFlowPlugin::<publisher>_<name>::*
    if {![regexp {\A[A-Za-z_][A-Za-z0-9_]*\Z} $leaf]} {
        return 0
    }
    return 1
}

proc ::BoomFlowPlugin::setDropboxDir {dirPath} {
    variable dropboxDir
    set clean [string trim $dirPath]
    if {$clean eq ""} {
        return [::BoomFlowPlugin::err "INVALID_DROPBOX_DIR" "Drop-box directory must be non-empty"]
    }
    if {[::BoomFlowPlugin::_hasNonAscii $clean]} {
        return [::BoomFlowPlugin::err "ENCODING_UNSUPPORTED" "Drop-box directory must be pure ASCII"]
    }
    if {[::BoomFlowPlugin::_pathHasTraversal $clean]} {
        return [::BoomFlowPlugin::err "INVALID_DROPBOX_DIR" "Drop-box directory must not contain traversal segments"]
    }
    set norm [::BoomFlowPlugin::_normPath $clean]
    if {![file isdirectory $norm]} {
        catch {file mkdir $norm}
    }
    if {![file isdirectory $norm]} {
        return [::BoomFlowPlugin::err "DROPBOX_DIR_NOT_FOUND" "Drop-box directory does not exist" [::BoomFlowPlugin::jsonString $norm]]
    }
    set dropboxDir $norm
    return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonObject [list "dropboxDir" [::BoomFlowPlugin::jsonString $norm]]]]
}

proc ::BoomFlowPlugin::registerPlugin {pluginId version pluginDir commandsList {optDropboxDir ""}} {
    variable registry

    if {![::BoomFlowPlugin::isValidPluginId $pluginId]} {
        return [::BoomFlowPlugin::err "INVALID_PLUGIN_ID" "Invalid pluginId (expected <publisher>.<name> or <publisher>_<name>)"]
    }
    if {$version eq "" || [::BoomFlowPlugin::_hasNonAscii $version]} {
        return [::BoomFlowPlugin::err "INVALID_VERSION" "Version must be a non-empty ASCII string"]
    }
    set normDir ""
    if {$pluginDir ne ""} {
        if {[::BoomFlowPlugin::_hasNonAscii $pluginDir]} {
            return [::BoomFlowPlugin::err "ENCODING_UNSUPPORTED" "pluginDir must be pure ASCII"]
        }
        if {[::BoomFlowPlugin::_pathHasTraversal $pluginDir]} {
            return [::BoomFlowPlugin::err "INVALID_PLUGIN_DIR" "pluginDir must not contain traversal segments"]
        }
        set normDir [::BoomFlowPlugin::_normPath $pluginDir]
    }
    if {$optDropboxDir ne ""} {
        set dbRes [::BoomFlowPlugin::setDropboxDir $optDropboxDir]
        if {[string first "\"ok\":false" $dbRes] >= 0} {
            return $dbRes
        }
    }
    set expectedNs [::BoomFlowPlugin::expectedPluginNamespace $pluginId]
    set validCmds {}
    if {[info exists registry($pluginId)]} {
        set prevEntry $registry($pluginId)
        set prevVer [::BoomFlowPlugin::_kvGet $prevEntry version ""]
        set prevDir [::BoomFlowPlugin::_kvGet $prevEntry pluginDir ""]
        if {$prevVer eq $version && $prevDir eq $normDir} {
            foreach prevCmd [::BoomFlowPlugin::_kvGet $prevEntry commands {}] {
                if {[::BoomFlowPlugin::isValidPluginProc $pluginId $prevCmd] && [lsearch -exact $validCmds $prevCmd] < 0} {
                    lappend validCmds $prevCmd
                }
            }
        }
    }
    foreach cmdProc $commandsList {
        if {![::BoomFlowPlugin::isValidPluginProc $pluginId $cmdProc]} {
            return [::BoomFlowPlugin::err "NAMESPACE_VIOLATION" \
                "Plugin command proc must reside strictly inside ${expectedNs}*" \
                [::BoomFlowPlugin::jsonString $cmdProc]]
        }
        if {[lsearch -exact $validCmds $cmdProc] < 0} {
            lappend validCmds $cmdProc
        }
    }
    set registry($pluginId) [list \
        pluginId $pluginId \
        version $version \
        pluginDir $normDir \
        namespace $expectedNs \
        commands $validCmds \
    ]
    return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonObject [list \
        "pluginId" [::BoomFlowPlugin::jsonString $pluginId] \
        "version" [::BoomFlowPlugin::jsonString $version] \
        "namespace" [::BoomFlowPlugin::jsonString $expectedNs] \
        "commandCount" [llength $validCmds] \
    ]]]
}

proc ::BoomFlowPlugin::unregisterPlugin {pluginId} {
    variable registry
    if {$pluginId eq ""} {
        return [::BoomFlowPlugin::err "INVALID_PLUGIN_ID" "pluginId must be non-empty"]
    }
    set existed 0
    if {[info exists registry($pluginId)]} {
        unset registry($pluginId)
        set existed 1
    }
    return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonObject [list \
        "pluginId" [::BoomFlowPlugin::jsonString $pluginId] \
        "unregistered" [expr {$existed ? "true" : "false"}] \
    ]]]
}

proc ::BoomFlowPlugin::listPlugins {} {
    variable registry
    set items {}
    foreach pid [lsort [array names registry]] {
        set entry $registry($pid)
        set cmdItems {}
        foreach c [::BoomFlowPlugin::_kvGet $entry commands {}] {
            lappend cmdItems [::BoomFlowPlugin::jsonString $c]
        }
        lappend items [::BoomFlowPlugin::jsonObject [list \
            "pluginId" [::BoomFlowPlugin::jsonString [::BoomFlowPlugin::_kvGet $entry pluginId ""]] \
            "version" [::BoomFlowPlugin::jsonString [::BoomFlowPlugin::_kvGet $entry version ""]] \
            "pluginDir" [::BoomFlowPlugin::jsonString [::BoomFlowPlugin::_kvGet $entry pluginDir ""]] \
            "namespace" [::BoomFlowPlugin::jsonString [::BoomFlowPlugin::_kvGet $entry namespace ""]] \
            "commands" [::BoomFlowPlugin::jsonArray $cmdItems] \
        ]]
    }
    return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonObject [list \
        "plugins" [::BoomFlowPlugin::jsonArray $items] \
    ]]]
}

proc ::BoomFlowPlugin::_recordConsumedRequest {reqId} {
    variable consumedReqs
    variable consumedOrder
    variable maxConsumedReqs

    set consumedReqs($reqId) 1
    lappend consumedOrder $reqId
    while {[llength $consumedOrder] > $maxConsumedReqs} {
        set oldest [lindex $consumedOrder 0]
        set consumedOrder [lrange $consumedOrder 1 end]
        if {$oldest ne "" && $oldest ne $reqId && [info exists consumedReqs($oldest)]} {
            unset consumedReqs($oldest)
        }
    }
}

proc ::BoomFlowPlugin::_getCurrentActiveDesignPath {} {
    variable mockActiveDesign
    if {$mockActiveDesign ne ""} {
        return $mockActiveDesign
    }
    if {[info exists ::DboSession_s_pDboSession] &&
        [llength [info procs ::BoomFlowCapture::getActiveDesignObject]] > 0 &&
        [llength [info procs ::BoomFlowCapture::getSharedDboState]] > 0} {
        set status [::BoomFlowCapture::getSharedDboState]
        set dObj ""
        catch {set dObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]}
        if {$dObj ne "" && ![::BoomFlowCapture::isNullLike $dObj]} {
            set p ""
            if {[llength [info procs ::BoomFlowCapture::tryGetObjectPath]] > 0} {
                catch {set p [::BoomFlowCapture::tryGetObjectPath $dObj]}
            }
            if {$p eq "" && [llength [info procs ::BoomFlowCapture::tryGetObjectName]] > 0} {
                catch {set p [::BoomFlowCapture::tryGetObjectName $dObj]}
            }
            if {$p ne ""} {
                return $p
            }
        }
    }
    return ""
}

proc ::BoomFlowPlugin::_designMatches {expectedDesign} {
    if {$expectedDesign eq ""} {
        return 1
    }
    set cur [::BoomFlowPlugin::_getCurrentActiveDesignPath]
    if {$cur eq ""} {
        return 0
    }
    set expNorm [string tolower [::BoomFlowPlugin::_normPath $expectedDesign]]
    set curNorm [string tolower [::BoomFlowPlugin::_normPath $cur]]
    if {$expNorm eq $curNorm} {
        return 1
    }
    set expTail [file tail $expNorm]
    set curTail [file tail $curNorm]
    if {$expTail ne "" && $expTail eq $curTail} {
        return 1
    }
    return 0
}

proc ::BoomFlowPlugin::_readFileBounded {filePath maxBytes} {
    if {![file exists $filePath] || ![file isfile $filePath]} {
        return [list 0 "REQUEST_NOT_FOUND" "Drop-box request file not found"]
    }
    set fsize 0
    if {[catch {set fsize [file size $filePath]}] == 0 && $fsize > $maxBytes} {
        return [list 0 "REQUEST_TOO_LARGE" "Drop-box request file exceeds maximum size"]
    }
    if {[catch {set fd [open $filePath r]} openErr]} {
        return [list 0 "REQUEST_OPEN_FAILED" "Failed to open request file: $openErr"]
    }
    fconfigure $fd -encoding utf-8 -translation auto
    set readRc [catch {set data [read $fd [expr {$maxBytes + 1}]]} readErr]
    catch {close $fd}
    if {$readRc != 0} {
        return [list 0 "REQUEST_READ_FAILED" "Failed to read request file: $readErr"]
    }
    if {[string length $data] > $maxBytes} {
        return [list 0 "REQUEST_TOO_LARGE" "Drop-box request payload exceeded byte limit"]
    }
    return [list 1 "OK" $data]
}

proc ::BoomFlowPlugin::maybeSpillResponse {reqId dataJson {optDropboxDir ""} {optLimit 0}} {
    variable dropboxDir
    variable activeDropboxDir
    variable maxInlineResponseBytes

    set limit $maxInlineResponseBytes
    if {[string is integer -strict $optLimit] && $optLimit > 0} {
        set limit $optLimit
    }
    set byteLen [string bytelength $dataJson]
    if {$byteLen <= $limit} {
        return [::BoomFlowPlugin::ok $dataJson]
    }

    set dir $optDropboxDir
    if {$dir eq ""} {
        set dir $activeDropboxDir
    }
    if {$dir eq ""} {
        set dir $dropboxDir
    }
    if {$dir eq "" || [::BoomFlowPlugin::_hasNonAscii $dir] || [::BoomFlowPlugin::_pathHasTraversal $dir] || ![file isdirectory $dir]} {
        return [::BoomFlowPlugin::err "DROPBOX_NOT_CONFIGURED" "Cannot spill large response: dropboxDir is unavailable"]
    }
    set safeReqId $reqId
    if {![::BoomFlowPlugin::isValidRequestId $safeReqId]} {
        set safeReqId "resp"
    }
    set normDir [::BoomFlowPlugin::_normPath $dir]
    set tmpPath [file join $normDir "resp_${safeReqId}.tmp"]
    set respPath [file join $normDir "resp_${safeReqId}.json"]

    if {[catch {
        set fd [open $tmpPath w]
        fconfigure $fd -encoding utf-8 -translation lf
        puts -nonewline $fd $dataJson
        close $fd
    } writeErr]} {
        catch {file delete -force $tmpPath}
        return [::BoomFlowPlugin::err "RESPONSE_SPILL_FAILED" "Failed to write response spill file: $writeErr"]
    }
    if {[catch {file rename -force $tmpPath $respPath} renErr]} {
        catch {file delete -force $tmpPath}
        return [::BoomFlowPlugin::err "RESPONSE_SPILL_FAILED" "Failed to finalize response spill file: $renErr"]
    }
    set writtenSize 0
    if {![file exists $respPath] || [catch {set writtenSize [file size $respPath]}] != 0 || $writtenSize <= 0} {
        return [::BoomFlowPlugin::err "RESPONSE_SPILL_FAILED" "Response spill file verification failed"]
    }
    return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonObject [list \
        "responseFile" [::BoomFlowPlugin::jsonString $respPath] \
        "byteLength" $writtenSize \
    ]]]
}

proc ::BoomFlowPlugin::_ensureIrApplierLoaded {} {
    variable scriptDir
    if {[llength [info procs ::BoomFlowIrApplier::export_schematic_ir_v1]] > 0 &&
        [llength [info procs ::BoomFlowIrApplier::apply_mutations_v1]] > 0 &&
        [llength [info procs ::BoomFlowIrApplier::export_draft_v1]] > 0} {
        return 1
    }
    if {[llength [info procs ::BoomFlowCapture::ensureModuleLoaded]] > 0} {
        if {[catch {::BoomFlowCapture::ensureModuleLoaded "bf_ir_applier" 0}] == 0} {
            if {[llength [info procs ::BoomFlowIrApplier::export_schematic_ir_v1]] > 0} {
                return 1
            }
        }
    }
    if {$scriptDir ne ""} {
        set cand [file join $scriptDir "bf_ir_applier.tcl"]
        if {[file exists $cand]} {
            if {[catch {uplevel #0 [list source $cand]}] == 0} {
                return [expr {[llength [info procs ::BoomFlowIrApplier::export_schematic_ir_v1]] > 0 ? 1 : 0}]
            }
        }
    }
    return 0
}

proc ::BoomFlowPlugin::dispatch {handle {optDropboxDir ""}} {
    variable dropboxDir
    variable registry
    variable consumedReqs
    variable activeCancelFlag
    variable activeReqId
    variable activePluginId
    variable activeDropboxDir
    variable hostDispatchActive
    variable hostDispatchTable
    variable maxJsonBytes

    # 1. Validate handle strictly (^req_[0-9a-f]{32}$)
    if {![::BoomFlowPlugin::isValidHandle $handle]} {
        return [::BoomFlowPlugin::err "INVALID_HANDLE" "Invalid plugin request handle"]
    }

    # 2. Resolve drop-box directory
    set dir $dropboxDir
    if {$optDropboxDir ne ""} {
        if {[::BoomFlowPlugin::_hasNonAscii $optDropboxDir] || [::BoomFlowPlugin::_pathHasTraversal $optDropboxDir]} {
            return [::BoomFlowPlugin::err "INVALID_DROPBOX_DIR" "Invalid dropboxDir override"]
        }
        set normOpt [::BoomFlowPlugin::_normPath $optDropboxDir]
        if {[file isdirectory $normOpt]} {
            set dir $normOpt
        }
    }
    if {$dir eq "" || ![file isdirectory $dir]} {
        return [::BoomFlowPlugin::err "DROPBOX_NOT_CONFIGURED" "Plugin drop-box directory is not configured"]
    }

    # 3. Single-pass bounded read of <dropboxDir>/<handle>.json
    set reqPath [file join $dir "${handle}.json"]
    set readRes [::BoomFlowPlugin::_readFileBounded $reqPath $maxJsonBytes]
    if {![lindex $readRes 0]} {
        return [::BoomFlowPlugin::err [lindex $readRes 1] [lindex $readRes 2]]
    }
    set rawJson [lindex $readRes 2]

    # 4. Parse with bounded Tcl 8.4 JSON parser (NO eval!)
    if {[catch {set rootNode [::BoomFlowPlugin::jsonParseTyped $rawJson]} parseErr]} {
        set errCode "JSON_PARSE_ERROR"
        if {[info exists ::errorCode] && $::errorCode ne "" && $::errorCode ne "NONE"} {
            set errCode [lindex $::errorCode 0]
        }
        return [::BoomFlowPlugin::err $errCode $parseErr]
    }
    if {[lindex $rootNode 0] ne "object"} {
        return [::BoomFlowPlugin::err "INVALID_REQUEST_SHAPE" "Drop-box request root must be a JSON object"]
    }
    set reqPairs [lindex $rootNode 1]

    # Verify handle match if present inside payload
    if {[::BoomFlowPlugin::_typedObjHas $reqPairs "handle"]} {
        set hNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "handle"]
        if {[lindex $hNode 0] ne "string" || [lindex $hNode 1] ne $handle} {
            return [::BoomFlowPlugin::err "HANDLE_MISMATCH" "Payload handle does not match requested drop-box handle"]
        }
    }

    # 5. Request ID validation & one-time replay guard
    set reqIdNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "requestId"]
    if {[lindex $reqIdNode 0] ne "string" || ![::BoomFlowPlugin::isValidRequestId [lindex $reqIdNode 1]]} {
        return [::BoomFlowPlugin::err "INVALID_REQUEST_ID" "Missing or invalid requestId"]
    }
    set reqId [lindex $reqIdNode 1]
    if {[info exists consumedReqs($reqId)]} {
        return [::BoomFlowPlugin::err "REPLAY_REJECTED" "Request ID has already been consumed"]
    }
    ::BoomFlowPlugin::_recordConsumedRequest $reqId

    # 6. Check expectedDesign when provided
    set expDesign ""
    if {[::BoomFlowPlugin::_typedObjHas $reqPairs "expectedDesign"]} {
        set expNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "expectedDesign"]
        if {[lindex $expNode 0] eq "string"} {
            set expDesign [lindex $expNode 1]
            if {$expDesign ne "" && ![::BoomFlowPlugin::_designMatches $expDesign]} {
                return [::BoomFlowPlugin::err "STALE_DROPPED" "Active design does not match expectedDesign" [::BoomFlowPlugin::jsonString $expDesign]]
            }
        }
    }

    # 7. Check deadlineMs when provided
    set deadlineMs 0
    if {[::BoomFlowPlugin::_typedObjHas $reqPairs "deadlineMs"]} {
        set dlNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "deadlineMs"]
        if {[lindex $dlNode 0] eq "number"} {
            set deadlineMs [lindex $dlNode 1]
            if {$deadlineMs > 0} {
                set nowMs [::BoomFlowPlugin::_nowEpochMs]
                if {$nowMs > $deadlineMs} {
                    return [::BoomFlowPlugin::err "STALE_DROPPED" "Request deadline exceeded"]
                }
            }
        }
    }

    # 8. Resolve target: fixed internal host dispatch table OR registered plugin proc
    set procName ""
    set fnNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "function"]
    if {[lindex $fnNode 0] eq "string" && [lindex $fnNode 1] ne ""} {
        set procName [lindex $fnNode 1]
    } else {
        set pNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "proc"]
        if {[lindex $pNode 0] eq "string" && [lindex $pNode 1] ne ""} {
            set procName [lindex $pNode 1]
        }
    }
    if {$procName eq ""} {
        return [::BoomFlowPlugin::err "MISSING_TARGET" "Drop-box payload missing function/proc"]
    }

    set pluginId ""
    set pidNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "pluginId"]
    if {[lindex $pidNode 0] eq "string"} {
        set pluginId [lindex $pidNode 1]
    }

    set isHostDispatch 0
    set targetProc ""
    if {[info exists hostDispatchTable($procName)]} {
        set isHostDispatch 1
        set targetProc $hostDispatchTable($procName)
        if {$pluginId eq ""} {
            set pluginId "boomflow.host"
        }
        ::BoomFlowPlugin::_ensureIrApplierLoaded
        if {[llength [info procs $targetProc]] == 0} {
            return [::BoomFlowPlugin::err "HOST_FUNCTION_NOT_LOADED" "Internal host IR/applier proc is not loaded" [::BoomFlowPlugin::jsonString $procName]]
        }
    } elseif {[string match "bf_host_*" $procName] || [string match "::BoomFlowIrApplier::*" $procName]} {
        return [::BoomFlowPlugin::err "HOST_FUNCTION_NOT_ALLOWED" "Unknown or disallowed host dispatcher proc" [::BoomFlowPlugin::jsonString $procName]]
    } else {
        if {$pluginId eq ""} {
            return [::BoomFlowPlugin::err "MISSING_TARGET" "Drop-box payload missing pluginId"]
        }
        if {![::BoomFlowPlugin::isValidPluginProc $pluginId $procName]} {
            return [::BoomFlowPlugin::err "NAMESPACE_VIOLATION" \
                "Command proc must reside strictly inside ::BoomFlowPlugin::<publisher>_<name>::*" \
                [::BoomFlowPlugin::jsonString $procName]]
        }
        if {![info exists registry($pluginId)]} {
            return [::BoomFlowPlugin::err "PLUGIN_NOT_REGISTERED" "Plugin is not registered for this session" [::BoomFlowPlugin::jsonString $pluginId]]
        }
        set entry $registry($pluginId)
        set allowedCmds [::BoomFlowPlugin::_kvGet $entry commands {}]
        if {[lsearch -exact $allowedCmds $procName] < 0} {
            return [::BoomFlowPlugin::err "FUNCTION_NOT_REGISTERED" "Command proc is not registered for this plugin" [::BoomFlowPlugin::jsonString $procName]]
        }
        # Strictly verify proc via info procs (never allow invoking built-in commands)
        if {[llength [info procs $procName]] == 0} {
            return [::BoomFlowPlugin::err "FUNCTION_NOT_LOADED" "Registered plugin proc is not loaded" [::BoomFlowPlugin::jsonString $procName]]
        }
        set targetProc $procName
    }

    # Extract args (supports structured "args" or stringified "argsJson")
    set argsNode [list "object" {}]
    set argsVal {}
    if {[::BoomFlowPlugin::_typedObjHas $reqPairs "args"]} {
        set argsNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "args"]
        set argsVal [::BoomFlowPlugin::jsonUnwrap $argsNode]
    } elseif {[::BoomFlowPlugin::_typedObjHas $reqPairs "argsJson"]} {
        set ajNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "argsJson"]
        if {[lindex $ajNode 0] eq "string" && [lindex $ajNode 1] ne ""} {
            if {[catch {set argsNode [::BoomFlowPlugin::jsonParseTyped [lindex $ajNode 1]]} argsErr]} {
                return [::BoomFlowPlugin::err "INVALID_ARGS_JSON" "Failed to parse argsJson: $argsErr"]
            }
            set argsVal [::BoomFlowPlugin::jsonUnwrap $argsNode]
        }
    }

    set cmdId ""
    set cidNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "commandId"]
    if {[lindex $cidNode 0] eq "string"} { set cmdId [lindex $cidNode 1] }
    set opId ""
    set oidNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "operationId"]
    if {[lindex $oidNode 0] eq "string"} { set opId [lindex $oidNode 1] }
    set sessionId ""
    set sidNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "sessionId"]
    if {[lindex $sidNode 0] eq "string"} { set sessionId [lindex $sidNode 1] }
    set docEpoch 1
    set epNode [::BoomFlowPlugin::_typedObjGetNode $reqPairs "documentEpoch"]
    if {[lindex $epNode 0] eq "number"} { set docEpoch [lindex $epNode 1] }

    set ctx [list \
        requestId $reqId \
        pluginId $pluginId \
        commandId $cmdId \
        handle $handle \
        expectedDesign $expDesign \
        deadlineMs $deadlineMs \
        operationId $opId \
        sessionId $sessionId \
        documentEpoch $docEpoch \
        dropboxDir $dir \
        argsNode $argsNode \
        reqPairs $reqPairs \
    ]

    # 9. Set out-of-band cancel & progress context and invoke proc directly (NO eval!)
    set activeCancelFlag [file join $dir "cancel_${reqId}.flag"]
    set activeReqId $reqId
    set activePluginId $pluginId
    set activeDropboxDir $dir

    if {[::BoomFlowPlugin::shouldCancel]} {
        set activeCancelFlag ""
        set activeReqId ""
        set activePluginId ""
        set activeDropboxDir ""
        return [::BoomFlowPlugin::err "CANCELLED" "Plugin request was cancelled before execution"]
    }

    if {$isHostDispatch} {
        set hostDispatchActive 1
        set callRc [catch {set callRes [$targetProc $argsVal $ctx]} callErr]
        set hostDispatchActive 0
    } else {
        set procArgs [info args $targetProc]
        set argCount [llength $procArgs]
        set hasVarArgs [expr {[lsearch -exact $procArgs "args"] >= 0}]
        if {!$hasVarArgs && $argCount == 0} {
            set callRc [catch {set callRes [$targetProc]} callErr]
        } elseif {!$hasVarArgs && $argCount == 1} {
            set callRc [catch {set callRes [$targetProc $argsVal]} callErr]
        } else {
            set callRc [catch {set callRes [$targetProc $argsVal $ctx]} callErr]
        }
    }

    set activeCancelFlag ""
    set activeReqId ""
    set activePluginId ""
    set activeDropboxDir ""

    if {$callRc != 0} {
        return [::BoomFlowPlugin::err [expr {$isHostDispatch ? "HOST_EXEC_ERROR" : "PLUGIN_EXEC_ERROR"}] $callErr]
    }
    if {[string first "\{\"ok\":" $callRes] == 0} {
        return $callRes
    }
    return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonString $callRes]]
}

# ==============================================================================
# Out-of-Band Cancel & Progress Events
# ==============================================================================

proc ::BoomFlowPlugin::shouldCancel {} {
    variable activeCancelFlag
    if {$activeCancelFlag ne "" && [file exists $activeCancelFlag]} {
        return 1
    }
    return 0
}

proc ::BoomFlowPlugin::progress {pct message} {
    variable activeReqId
    variable activePluginId

    set clamped 0
    if {[string is double -strict $pct]} {
        set clamped [expr {double($pct)}]
        if {$clamped < 0.0} { set clamped 0.0 }
        if {$clamped > 100.0} { set clamped 100.0 }
    }
    set payload [::BoomFlowPlugin::jsonObject [list \
        "requestId" [::BoomFlowPlugin::jsonString $activeReqId] \
        "pluginId" [::BoomFlowPlugin::jsonString $activePluginId] \
        "percent" $clamped \
        "message" [::BoomFlowPlugin::jsonString $message] \
    ]]
    if {[llength [info procs ::BoomFlowCapture::emitEvent]] > 0} {
        return [::BoomFlowCapture::emitEvent "plugin.progress" $payload]
    }
    return 0
}

# ==============================================================================
# Page-Grid-Aware Unit Conversion Helpers
# ==============================================================================

proc ::BoomFlowPlugin::_normalizeUnit {unit} {
    set u [string tolower [string trim $unit]]
    switch -exact -- $u {
        "mil" - "mils" { return "mil" }
        "inch" - "inches" - "in" { return "inch" }
        "mm" - "millimeter" - "millimeters" { return "mm" }
        "um" - "micron" - "microns" { return "um" }
        "cm" - "centimeter" - "centimeters" { return "cm" }
        "doc" { return "doc" }
        default { return "" }
    }
}

proc ::BoomFlowPlugin::_unitToMilsFactor {normUnit} {
    switch -exact -- $normUnit {
        "mil"  { return 1.0 }
        "inch" { return 1000.0 }
        "mm"   { return [expr {1000.0 / 25.4}] }
        "um"   { return [expr {1.0 / 25.4}] }
        "cm"   { return [expr {10000.0 / 25.4}] }
        default { return 0.0 }
    }
}

proc ::BoomFlowPlugin::getPageGridInfo {{pageObj ""}} {
    set gran 100.0
    set isMetric 0
    set targetPage $pageObj
    if {$targetPage eq "" && [llength [info procs ::BoomFlowCapture::getActivePageObject]] > 0} {
        catch {set targetPage [::BoomFlowCapture::getActivePageObject]}
    }
    if {$targetPage ne "" &&
        [llength [info procs ::BoomFlowCapture::isNullLike]] > 0 &&
        ![::BoomFlowCapture::isNullLike $targetPage]} {
        set status [::BoomFlowCapture::getSharedDboState]
        set gRes [::BoomFlowCapture::invokeMethodWithOptionalStatus $targetPage GetPhysicalGranularity $status]
        if {[lindex $gRes 0] == 0 && [string is double -strict [lindex $gRes 1]] && [lindex $gRes 1] > 0} {
            set gran [expr {double([lindex $gRes 1])}]
        }
        set mRes [::BoomFlowCapture::invokeMethodWithOptionalStatus $targetPage GetIsMetric $status]
        if {[lindex $mRes 0] == 0 && [string is integer -strict [lindex $mRes 1]]} {
            set isMetric [expr {[lindex $mRes 1] != 0 ? 1 : 0}]
        } else {
            # Heuristic when GetIsMetric is absent: standard Capture metric granularity is ~3.937 or 10/mm
            if {$gran > 2.0 && $gran < 20.0} {
                set isMetric 1
            }
        }
    }
    set userUnit [expr {$isMetric ? "mm" : "inch"}]
    # Only report 100-mil grid alignment on inch pages; metric pages keep actual mm grid
    set gridStepMils [expr {$isMetric ? [expr {2.54 * (1000.0 / 25.4)}] : 100.0}]
    set snapTo100Mil [expr {!$isMetric ? 1 : 0}]
    return [list \
        unit $userUnit \
        isMetric $isMetric \
        granularity $gran \
        gridStepMils $gridStepMils \
        snapTo100Mil $snapTo100Mil \
    ]
}

proc ::BoomFlowPlugin::convertUnits {val fromUnit toUnit} {
    if {![string is double -strict $val]} {
        return -code error -errorcode "UNIT_ERROR" "Value must be numeric: $val"
    }
    set fNorm [::BoomFlowPlugin::_normalizeUnit $fromUnit]
    set tNorm [::BoomFlowPlugin::_normalizeUnit $toUnit]
    if {$fNorm eq "" || $fNorm eq "doc" || $tNorm eq "" || $tNorm eq "doc"} {
        return -code error -errorcode "UNIT_ERROR" "Unsupported unit conversion: $fromUnit -> $toUnit"
    }
    set fFac [::BoomFlowPlugin::_unitToMilsFactor $fNorm]
    set tFac [::BoomFlowPlugin::_unitToMilsFactor $tNorm]
    return [expr {(double($val) * $fFac) / $tFac}]
}

proc ::BoomFlowPlugin::toDocUnits {val unit {gridInfo ""}} {
    if {![string is double -strict $val]} {
        return -code error -errorcode "UNIT_ERROR" "Value must be numeric: $val"
    }
    set srcUnit [::BoomFlowPlugin::_normalizeUnit $unit]
    if {$srcUnit eq ""} {
        return -code error -errorcode "UNIT_ERROR" "Unsupported unit: $unit"
    }
    if {$srcUnit eq "doc"} {
        return [expr {double($val)}]
    }
    if {$gridInfo eq ""} {
        set gridInfo [::BoomFlowPlugin::getPageGridInfo]
    }
    set pageUnit [::BoomFlowPlugin::_kvGet $gridInfo unit "inch"]
    set gran [expr {double([::BoomFlowPlugin::_kvGet $gridInfo granularity 100.0])}]
    set inPageUserUnits [::BoomFlowPlugin::convertUnits $val $srcUnit $pageUnit]
    return [expr {$inPageUserUnits * $gran}]
}

proc ::BoomFlowPlugin::fromDocUnits {docVal targetUnit {gridInfo ""}} {
    if {![string is double -strict $docVal]} {
        return -code error -errorcode "UNIT_ERROR" "Value must be numeric: $docVal"
    }
    set dstUnit [::BoomFlowPlugin::_normalizeUnit $targetUnit]
    if {$dstUnit eq ""} {
        return -code error -errorcode "UNIT_ERROR" "Unsupported target unit: $targetUnit"
    }
    if {$dstUnit eq "doc"} {
        return [expr {double($docVal)}]
    }
    if {$gridInfo eq ""} {
        set gridInfo [::BoomFlowPlugin::getPageGridInfo]
    }
    set pageUnit [::BoomFlowPlugin::_kvGet $gridInfo unit "inch"]
    set gran [expr {double([::BoomFlowPlugin::_kvGet $gridInfo granularity 100.0])}]
    if {$gran == 0.0} {
        return -code error -errorcode "UNIT_ERROR" "Invalid zero page granularity"
    }
    set inPageUserUnits [expr {double($docVal) / $gran}]
    return [::BoomFlowPlugin::convertUnits $inPageUserUnits $pageUnit $dstUnit]
}

# ==============================================================================
# Safe DBO Scoped Iterators (Plain Value Snapshots, Zero Pointer Leakage)
# ==============================================================================

# Pure deterministic merger for Instance + Occurrence property snapshots.
# Returns list of plain value snapshot kv-lists with:
#   name, value, source ("occurrence" or "instance"), hierPath,
#   instanceValue, occurrenceValue, readOnly
proc ::BoomFlowPlugin::computeEffectivePropsSnapshot {instPropsKv occPropsKv hierPath {readOnlyKv ""}} {
    array set instMap {}
    array set occMap {}
    array set roMap {}
    set keyOrder {}
    array set seenKey {}

    foreach {k v} $instPropsKv {
        set instMap($k) $v
        if {![info exists seenKey($k)]} {
            set seenKey($k) 1
            lappend keyOrder $k
        }
    }
    foreach {k v} $occPropsKv {
        if {$k eq "ID"} {
            continue
        }
        set occMap($k) $v
        if {![info exists seenKey($k)]} {
            set seenKey($k) 1
            lappend keyOrder $k
        }
    }
    foreach {k v} $readOnlyKv {
        set roMap($k) [expr {$v ? 1 : 0}]
    }

    set snapshots {}
    foreach k $keyOrder {
        set hasInst [info exists instMap($k)]
        set hasOcc [info exists occMap($k)]
        if {$hasInst} {
            set instVal $instMap($k)
        } else {
            set instVal ""
        }
        if {$hasOcc} {
            set occVal $occMap($k)
        } else {
            set occVal ""
        }
        set isRo 0
        if {[info exists roMap($k)] && $roMap($k)} {
            set isRo 1
        }

        set source "instance"
        set effVal $instVal
        if {$hasOcc} {
            if {!$hasInst || ($occVal ne "" && $occVal ne $instVal)} {
                set source "occurrence"
                set effVal $occVal
            }
        }
        lappend snapshots [list \
            name $k \
            value $effVal \
            source $source \
            hierPath $hierPath \
            instanceValue $instVal \
            occurrenceValue $occVal \
            readOnly $isRo \
        ]
    }
    return $snapshots
}

# Internal helper: collects plain property name->value kv-list and readOnly kv-list
# from a single DBO object using ONLY untracked temporary handles and scoped
# iterator deletion (NEVER calls global pointer-table release).
proc ::BoomFlowPlugin::_collectScopedObjectProps {obj status} {
    set propKv {}
    set roKv {}
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return [list $propKv $roKv]
    }
    array set propMap {}
    array set roMap {}
    set usedEffectiveIter 0

    if {[llength [info commands DboTclHelper_sMakeDboValueType]] > 0 &&
        [llength [info commands DboTclHelper_sMakeInt]] > 0} {
        set iterObj ""
        foreach createArgs [list [list $status] [list]] {
            set cRes [::BoomFlowCapture::invokeMethod $obj NewEffectivePropsIter $createArgs]
            if {[lindex $cRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $cRes 1]]} {
                set iterObj [lindex $cRes 1]
                break
            }
        }
        if {![::BoomFlowCapture::isNullLike $iterObj]} {
            set nAlloc [::BoomFlowCapture::makeUntrackedCString ""]
            set nameCStr [lindex $nAlloc 0]
            set nameOwned [lindex $nAlloc 1]

            set vAlloc [::BoomFlowCapture::makeUntrackedCString ""]
            set valCStr [lindex $vAlloc 0]
            set valOwned [lindex $vAlloc 1]

            set tAlloc [::BoomFlowCapture::makeUntrackedDboValueType]
            set propType [lindex $tAlloc 0]
            set propTypeOwned [lindex $tAlloc 1]

            set eAlloc [::BoomFlowCapture::makeUntrackedInt 0]
            set editablePtr [lindex $eAlloc 0]
            set editableOwned [lindex $eAlloc 1]

            catch {
                if {$propType ne "" && $editablePtr ne ""} {
                    set guard 0
                    while {$guard < 300} {
                        incr guard
                        set nextRc [catch {set retState [$iterObj NextEffectiveProp $nameCStr $valCStr $propType $editablePtr]}]
                        if {$nextRc != 0 || [::BoomFlowCapture::isNullLike $retState]} {
                            break
                        }
                        set isOk 0
                        if {[catch {set okVal [$retState OK]}] == 0 && [string is integer -strict $okVal] && $okVal == 1} {
                            set isOk 1
                        }
                        catch {$retState -delete}
                        if {!$isOk} {
                            break
                        }
                        set usedEffectiveIter 1
                        set cleanName [string trim [::BoomFlowCapture::cstringToString $nameCStr]]
                        if {$cleanName eq ""} {
                            continue
                        }
                        set propMap($cleanName) [::BoomFlowCapture::cstringToString $valCStr]
                        set isEditable 1
                        if {[llength [info commands DboTclHelper_sGetInt]] > 0} {
                            if {[catch {set edVal [DboTclHelper_sGetInt $editablePtr]}] == 0 && [string is integer -strict $edVal]} {
                                set isEditable [expr {$edVal != 0}]
                            }
                        }
                        if {!$isEditable} {
                            set roMap($cleanName) 1
                        }
                    }
                }
            }
            catch {delete_DboInstOccurrenceEffectivePropsIter $iterObj}
            catch {delete_DboEffectivePropsIter $iterObj}
            catch {$iterObj -delete}
            ::BoomFlowCapture::deleteUntrackedCString $nameCStr $nameOwned
            ::BoomFlowCapture::deleteUntrackedCString $valCStr $valOwned
            ::BoomFlowCapture::deleteUntrackedInt $editablePtr $editableOwned
            ::BoomFlowCapture::deleteUntrackedDboValueType $propType $propTypeOwned
        }
    }

    if {!$usedEffectiveIter} {
        foreach createMethod {NewUserPropsIter NewPropsIter NewDisplayPropsIter} {
            foreach createArgs [list [list $status] [list]] {
                set cRes [::BoomFlowCapture::invokeMethod $obj $createMethod $createArgs]
                set createRc [lindex $cRes 0]
                set iterObj [lindex $cRes 1]
                if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
                    continue
                }
                catch {
                    set guard 0
                    while {$guard < 250} {
                        incr guard
                        set hasNext 0
                        set propObj ""
                        foreach nextMethod {NextUserProp NextProp NextDisplayProp Next} {
                            foreach nextArgs [list [list $status] [list]] {
                                set nRes [::BoomFlowCapture::invokeMethod $iterObj $nextMethod $nextArgs]
                                if {[lindex $nRes 0] == 0} {
                                    set hasNext 1
                                    set propObj [lindex $nRes 1]
                                    break
                                }
                            }
                            if {$hasNext} { break }
                        }
                        if {!$hasNext || [::BoomFlowCapture::isNullLike $propObj]} {
                            break
                        }
                        set pName ""
                        foreach nm {GetName GetDisplayName} {
                            set cand [::BoomFlowCapture::tryGetTextByMethod $propObj $nm]
                            if {$cand ne ""} {
                                set pName $cand
                                break
                            }
                        }
                        if {$pName eq ""} { continue }
                        set pVal ""
                        foreach vm {GetStringValue GetEffectiveStringValue GetValue GetDisplayValue} {
                            set candVal [::BoomFlowCapture::tryGetTextByMethod $propObj $vm]
                            if {$candVal ne ""} {
                                set pVal $candVal
                                break
                            }
                        }
                        if {![info exists propMap($pName)] || $propMap($pName) eq ""} {
                            set propMap($pName) $pVal
                        }
                    }
                }
                catch {delete_DboUserPropsIter $iterObj}
                catch {delete_DboDisplayPropsIter $iterObj}
                catch {$iterObj -delete}
                break
            }
        }
    }

    return [list [array get propMap] [array get roMap]]
}

proc ::BoomFlowPlugin::_getPartObjectIdSafe {partObj status} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return ""
    }
    set r [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetId $status]
    if {[lindex $r 0] == 0} {
        set cleaned [string trim "[lindex $r 1]"]
        if {$cleaned ne "" && ![::BoomFlowCapture::isNullLike $cleaned]} {
            return $cleaned
        }
    }
    return ""
}

# Scoped iterator over physical parts of the active Capture design.
# Invokes callbackProc with ONLY a plain value snapshot kv-list (no raw DBO pointers):
#   objectId, occId, schOccId, occCount, hierPath, pageName, schematicName,
#   rawPageName, isReusedSchematic, refdes, value, footprint, sourcePart, partKey
# Options (optional kv-list): pageFilter, maxParts
proc ::BoomFlowPlugin::withParts {callbackProc {optionsKv ""}} {
    if {[llength [info procs ::BoomFlowCapture::getActiveDesignObject]] == 0} {
        return -code error -errorcode "DBO_UNAVAILABLE" "dbo_common.tcl is not loaded"
    }
    if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        return -code error -errorcode "DBO_NO_SESSION" "Active Capture DBO session is unavailable"
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set designObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return -code error -errorcode "DBO_NO_DESIGN" "No active Capture design"
    }

    set pageFilter [::BoomFlowPlugin::_kvGet $optionsKv pageFilter ""]
    set maxParts [::BoomFlowPlugin::_kvGet $optionsKv maxParts 0]
    set hierInfo [::BoomFlowCapture::getDesignHierarchyInfo $designObj $status]
    set preferOcc [::BoomFlowPlugin::_kvGet $hierInfo preferOccurrence 1]
    set pageEntries [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]

    set visited 0
    set stopped 0
    foreach entry $pageEntries {
        if {$stopped || [::BoomFlowPlugin::shouldCancel]} {
            break
        }
        set pageObj [::BoomFlowPlugin::_kvGet $entry pageObj ""]
        set pageName [::BoomFlowPlugin::_kvGet $entry pageName ""]
        set schematicName [::BoomFlowPlugin::_kvGet $entry schematicName ""]
        set rawPageName [::BoomFlowPlugin::_kvGet $entry rawPageName ""]
        set schOcc [::BoomFlowPlugin::_kvGet $entry schOcc ""]
        set schOccId [::BoomFlowPlugin::_kvGet $entry schOccId ""]
        set hierPath [::BoomFlowPlugin::_kvGet $entry hierPath ""]
        set isReused [::BoomFlowPlugin::_kvGet $entry isReusedSchematic 0]

        if {$pageFilter ne "" && ![string equal -nocase $pageName $pageFilter] && ![string equal -nocase $rawPageName $pageFilter]} {
            continue
        }
        if {[::BoomFlowCapture::isNullLike $pageObj]} {
            continue
        }

        set iterObj ""
        foreach createArgs [list [list $status] [list]] {
            set cRes [::BoomFlowCapture::invokeMethod $pageObj NewPartInstsIter $createArgs]
            if {[lindex $cRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $cRes 1]]} {
                set iterObj [lindex $cRes 1]
                break
            }
        }
        if {[::BoomFlowCapture::isNullLike $iterObj]} {
            continue
        }

        set iterErr ""
        set iterRc [catch {
            while {1} {
                if {$stopped || [::BoomFlowPlugin::shouldCancel]} {
                    break
                }
                set nextObj ""
                foreach nextArgs [list [list $status] [list]] {
                    set nRes [::BoomFlowCapture::invokeMethod $iterObj NextPartInst $nextArgs]
                    if {[lindex $nRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $nRes 1]]} {
                        set nextObj [lindex $nRes 1]
                        break
                    }
                }
                if {[::BoomFlowCapture::isNullLike $nextObj]} {
                    break
                }
                set partObj [::BoomFlowCapture::normalizeBomCandidateObject $nextObj $status]
                if {[::BoomFlowCapture::isNullLike $partObj]} {
                    set partObj $nextObj
                }
                set cls [::BoomFlowCapture::getDboClassName $partObj]
                if {[::BoomFlowCapture::isDefinitionObjectClass $cls] || ![::BoomFlowCapture::isLikelyBomObjectClass $cls]} {
                    continue
                }
                if {[::BoomFlowCapture::isHierarchicalBlockPart $partObj $status]} {
                    continue
                }

                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $schOcc $status]
                set objId [::BoomFlowPlugin::_getPartObjectIdSafe $partObj $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set useOcc [expr {$preferOcc || $occCount > 1}]

                set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj $useOcc]
                set valText [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj {"Value" "VALUE" "Part Value"} $useOcc]
                set fpText [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj {"PCB Footprint" "Footprint" "FOOTPRINT"} $useOcc]
                set srcPart [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj {"Source Part"} $useOcc]

                set snap [list \
                    objectId $objId \
                    occId $occId \
                    schOccId $schOccId \
                    occCount $occCount \
                    hierPath $hierPath \
                    pageName $pageName \
                    schematicName $schematicName \
                    rawPageName $rawPageName \
                    isReusedSchematic $isReused \
                    refdes $refdes \
                    value $valText \
                    footprint $fpText \
                    sourcePart $srcPart \
                    partKey "${hierPath}|${pageName}|${objId}|${occId}" \
                ]
                incr visited
                set cbRc [catch {set cbVal [$callbackProc $snap]} cbErr]
                if {$cbRc == 3 || ($cbRc == 0 && $cbVal eq "break")} {
                    set stopped 1
                    break
                }
                if {$cbRc != 0} {
                    return -code error $cbErr
                }
                if {$maxParts > 0 && $visited >= $maxParts} {
                    set stopped 1
                    break
                }
            }
        } iterErr]
        # Scoped deletion of ONLY the iterator allocated above (never global release!)
        catch {delete_DboPagePartInstsIter $iterObj}
        catch {$iterObj -delete}
        if {$iterRc != 0} {
            return -code error $iterErr
        }
    }
    return $visited
}

# Scoped iterator over effective properties of a logical part target.
# targetSpec is a plain value kv-list (e.g. from withParts snapshot: objectId, occId, hierPath, pageName, refdes)
# NEVER accepts or leaks raw DBO pointers across callbacks.
# Invokes callbackProc with plain value kv-list:
#   name, value, source ("occurrence"|"instance"), hierPath, instanceValue, occurrenceValue, readOnly
proc ::BoomFlowPlugin::withProps {targetSpec callbackProc {optionsKv ""}} {
    if {[llength [info procs ::BoomFlowCapture::getActiveDesignObject]] == 0} {
        return -code error -errorcode "DBO_UNAVAILABLE" "dbo_common.tcl is not loaded"
    }
    if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        return -code error -errorcode "DBO_NO_SESSION" "Active Capture DBO session is unavailable"
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set designObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return -code error -errorcode "DBO_NO_DESIGN" "No active Capture design"
    }

    set targetOccId [string trim [::BoomFlowPlugin::_kvGet $targetSpec occId ""]]
    set targetObjId [string trim [::BoomFlowPlugin::_kvGet $targetSpec objectId ""]]
    set targetHier [::BoomFlowPlugin::_kvGet $targetSpec hierPath ""]
    set targetPage [::BoomFlowPlugin::_kvGet $targetSpec pageName ""]
    set targetRefdes [string trim [::BoomFlowPlugin::_kvGet $targetSpec refdes ""]]

    set partObj ""
    set occObj ""
    set resolvedHier $targetHier

    # Fast exact resolution by occId
    if {$targetOccId ne "" && [string is integer -strict $targetOccId]} {
        set occObj [::BoomFlowCapture::getOccurrenceById $designObj $targetOccId $status]
        if {![::BoomFlowCapture::isNullLike $occObj]} {
            set partObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]
        }
    }

    # Scoped lookup across hierarchical pages when occId alone did not resolve
    if {[::BoomFlowCapture::isNullLike $partObj] && [::BoomFlowCapture::isNullLike $occObj]} {
        set pageEntries [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
        set found 0
        foreach entry $pageEntries {
            if {$found} { break }
            set pObj [::BoomFlowPlugin::_kvGet $entry pageObj ""]
            set pName [::BoomFlowPlugin::_kvGet $entry pageName ""]
            set schOcc [::BoomFlowPlugin::_kvGet $entry schOcc ""]
            set hPath [::BoomFlowPlugin::_kvGet $entry hierPath ""]
            if {$targetPage ne "" && ![string equal -nocase $pName $targetPage]} {
                continue
            }
            if {$targetHier ne "" && $hPath ne $targetHier} {
                continue
            }
            if {[::BoomFlowCapture::isNullLike $pObj]} {
                continue
            }
            set iterObj ""
            foreach createArgs [list [list $status] [list]] {
                set cRes [::BoomFlowCapture::invokeMethod $pObj NewPartInstsIter $createArgs]
                if {[lindex $cRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $cRes 1]]} {
                    set iterObj [lindex $cRes 1]
                    break
                }
            }
            if {[::BoomFlowCapture::isNullLike $iterObj]} {
                continue
            }
            catch {
                while {1} {
                    set nextObj ""
                    foreach nextArgs [list [list $status] [list]] {
                        set nRes [::BoomFlowCapture::invokeMethod $iterObj NextPartInst $nextArgs]
                        if {[lindex $nRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $nRes 1]]} {
                            set nextObj [lindex $nRes 1]
                            break
                        }
                    }
                    if {[::BoomFlowCapture::isNullLike $nextObj]} {
                        break
                    }
                    set candPart [::BoomFlowCapture::normalizeBomCandidateObject $nextObj $status]
                    if {[::BoomFlowCapture::isNullLike $candPart]} { set candPart $nextObj }
                    set candOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $candPart $schOcc $status]
                    set candObjId [::BoomFlowPlugin::_getPartObjectIdSafe $candPart $status]
                    set candOccId [::BoomFlowCapture::getOccurrenceIdSafe $candOcc $status]
                    set matched 0
                    if {$targetOccId ne "" && $candOccId eq $targetOccId} {
                        set matched 1
                    } elseif {$targetObjId ne "" && $candObjId eq $targetObjId} {
                        set matched 1
                    } elseif {$targetRefdes ne ""} {
                        set candRef [::BoomFlowCapture::resolvePartRefdesEffective $candPart $candOcc 1]
                        if {[string equal -nocase $candRef $targetRefdes]} {
                            set matched 1
                        }
                    }
                    if {$matched} {
                        set partObj $candPart
                        set occObj $candOcc
                        set resolvedHier $hPath
                        set found 1
                        break
                    }
                }
            }
            catch {delete_DboPagePartInstsIter $iterObj}
            catch {$iterObj -delete}
        }
    }

    if {[::BoomFlowCapture::isNullLike $partObj] && [::BoomFlowCapture::isNullLike $occObj]} {
        return -code error -errorcode "TARGET_NOT_FOUND" "Target part could not be resolved"
    }

    set instPair [::BoomFlowPlugin::_collectScopedObjectProps $partObj $status]
    set instProps [lindex $instPair 0]
    set instRo [lindex $instPair 1]

    set occProps {}
    set occRo {}
    if {![::BoomFlowCapture::isNullLike $occObj]} {
        set occPair [::BoomFlowPlugin::_collectScopedObjectProps $occObj $status]
        set occProps [lindex $occPair 0]
        set occRo [lindex $occPair 1]
    }
    set combinedRo [concat $instRo $occRo]
    set propSnapshots [::BoomFlowPlugin::computeEffectivePropsSnapshot $instProps $occProps $resolvedHier $combinedRo]

    set count 0
    foreach snap $propSnapshots {
        if {[::BoomFlowPlugin::shouldCancel]} {
            break
        }
        incr count
        set cbRc [catch {set cbVal [$callbackProc $snap]} cbErr]
        if {$cbRc == 3 || ($cbRc == 0 && $cbVal eq "break")} {
            break
        }
        if {$cbRc != 0} {
            return -code error $cbErr
        }
    }
    return $count
}

# ==============================================================================
# Bridge Command Handlers (::BoomFlowCapture::plugin*Json)
# ==============================================================================

proc ::BoomFlowCapture::pluginSetDropboxDirJson {paramsJson} {
    if {[catch {set rootNode [::BoomFlowPlugin::jsonParseTyped $paramsJson]} parseErr]} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" $parseErr]
    }
    if {[lindex $rootNode 0] ne "object"} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" "params must be a JSON object"]
    }
    set pairs [lindex $rootNode 1]
    set dirPath ""
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "dropboxDir"]
    if {[lindex $n 0] eq "string"} { set dirPath [lindex $n 1] }
    return [::BoomFlowPlugin::setDropboxDir $dirPath]
}

proc ::BoomFlowCapture::pluginRegisterJson {paramsJson} {
    if {[catch {set rootNode [::BoomFlowPlugin::jsonParseTyped $paramsJson]} parseErr]} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" $parseErr]
    }
    if {[lindex $rootNode 0] ne "object"} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" "params must be a JSON object"]
    }
    set pairs [lindex $rootNode 1]
    set pluginId ""
    set version ""
    set pluginDir ""
    set optDropbox ""
    set entryRel ""
    set commands {}

    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "pluginId"]
    if {[lindex $n 0] eq "string"} { set pluginId [lindex $n 1] }
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "version"]
    if {[lindex $n 0] eq "string"} { set version [lindex $n 1] }
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "pluginDir"]
    if {[lindex $n 0] eq "string"} { set pluginDir [lindex $n 1] }
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "dropboxDir"]
    if {[lindex $n 0] eq "string"} { set optDropbox [lindex $n 1] }
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "entry"]
    if {[lindex $n 0] eq "string"} { set entryRel [lindex $n 1] }

    if {$pluginDir ne "" && $entryRel ne ""} {
        if {[::BoomFlowPlugin::_hasNonAscii $entryRel] || [::BoomFlowPlugin::_pathHasTraversal $entryRel]} {
            return [::BoomFlowPlugin::err "INVALID_PLUGIN_ENTRY" "Plugin entry path must be pure ASCII without traversal"]
        }
        set normEntry [::BoomFlowPlugin::_normPath $entryRel]
        set normDir [::BoomFlowPlugin::_normPath $pluginDir]
        set scriptFile [file join $normDir $normEntry]
        if {![file isfile $scriptFile]} {
            return [::BoomFlowPlugin::err "PLUGIN_SCRIPT_NOT_FOUND" "Plugin entry script file does not exist" [::BoomFlowPlugin::jsonString $scriptFile]]
        }
        if {[catch {uplevel #0 [list source $scriptFile]} srcErr]} {
            return [::BoomFlowPlugin::err "PLUGIN_SCRIPT_LOAD_FAILED" $srcErr]
        }
    }

    set cmdNode [::BoomFlowPlugin::_typedObjGetNode $pairs "commands"]
    if {[lindex $cmdNode 0] eq "missing"} {
        set cmdNode [::BoomFlowPlugin::_typedObjGetNode $pairs "functions"]
    }
    if {[lindex $cmdNode 0] eq "array"} {
        foreach elem [lindex $cmdNode 1] {
            if {[lindex $elem 0] ne "string"} {
                return [::BoomFlowPlugin::err "INVALID_COMMANDS" "Each command entry must be a string"]
            }
            lappend commands [lindex $elem 1]
        }
    } elseif {[lindex $cmdNode 0] ne "missing"} {
        return [::BoomFlowPlugin::err "INVALID_COMMANDS" "commands must be a JSON array of strings"]
    }

    return [::BoomFlowPlugin::registerPlugin $pluginId $version $pluginDir $commands $optDropbox]
}

proc ::BoomFlowCapture::pluginUnregisterJson {paramsJson} {
    if {[catch {set rootNode [::BoomFlowPlugin::jsonParseTyped $paramsJson]} parseErr]} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" $parseErr]
    }
    if {[lindex $rootNode 0] ne "object"} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" "params must be a JSON object"]
    }
    set pairs [lindex $rootNode 1]
    set pluginId ""
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "pluginId"]
    if {[lindex $n 0] eq "string"} { set pluginId [lindex $n 1] }
    return [::BoomFlowPlugin::unregisterPlugin $pluginId]
}

proc ::BoomFlowCapture::pluginDispatchJson {paramsJson} {
    if {[catch {set rootNode [::BoomFlowPlugin::jsonParseTyped $paramsJson]} parseErr]} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" $parseErr]
    }
    if {[lindex $rootNode 0] ne "object"} {
        return [::BoomFlowPlugin::err "INVALID_PARAMS_JSON" "params must be a JSON object"]
    }
    set pairs [lindex $rootNode 1]
    set handle ""
    set optDropbox ""
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "handle"]
    if {[lindex $n 0] eq "string"} { set handle [lindex $n 1] }
    set n [::BoomFlowPlugin::_typedObjGetNode $pairs "dropboxDir"]
    if {[lindex $n 0] eq "string"} { set optDropbox [lindex $n 1] }
    return [::BoomFlowPlugin::dispatch $handle $optDropbox]
}

proc ::BoomFlowCapture::pluginListJson {paramsJson} {
    return [::BoomFlowPlugin::listPlugins]
}

# ==============================================================================
# ::BoomFlowSdk & Global Cancel Compatibility Wrappers (Pure Tcl 8.4)
# ==============================================================================

namespace eval ::BoomFlowSdk {}

proc ::BoomFlowSdk::with_parts {callbackProc {optionsKv ""}} {
    return [::BoomFlowPlugin::withParts $callbackProc $optionsKv]
}

proc ::BoomFlowSdk::with_props {targetSpec callbackProc {optionsKv ""}} {
    return [::BoomFlowPlugin::withProps $targetSpec $callbackProc $optionsKv]
}

proc ::BoomFlowSdk::should_cancel {} {
    return [::BoomFlowPlugin::shouldCancel]
}

proc ::BoomFlowSdk::bf_should_cancel {} {
    return [::BoomFlowPlugin::shouldCancel]
}

proc ::BoomFlowPlugin::bf_should_cancel {} {
    return [::BoomFlowPlugin::shouldCancel]
}

if {[llength [info procs ::bf_should_cancel]] == 0} {
    proc ::bf_should_cancel {} {
        return [::BoomFlowPlugin::shouldCancel]
    }
}
