# BoomFlow Plugin: boomflow.refdes-renumber
# File: tcl/refdes_backannotate.tcl
#
# Native OrCAD Capture Tcl back-annotation engine (preview / apply).
# Compatibility: Pure 7-bit ASCII, Tcl 8.4+ (Cadence SPB 16.6 - 25.1).
# Namespace: Strictly enclosed inside ::BoomFlowPlugin::boomflow_refdes_renumber
# Top-level source declares ONLY variables and procs (zero init side effects).
# =============================================================================

namespace eval ::BoomFlowPlugin::boomflow_refdes_renumber {
    variable pluginVersion "0.4.0"

    proc _kvGet {kvList key defaultVal} {
        if {([llength $kvList] % 2) != 0} {
            return $defaultVal
        }
        foreach {k v} $kvList {
            if {$k eq $key} {
                return $v
            }
        }
        return $defaultVal
    }

    proc _toBool {val fallback} {
        set lower [string tolower [string trim "$val"]]
        if {$lower eq ""} {
            return $fallback
        }
        if {[lsearch -exact {1 true yes on} $lower] >= 0} {
            return 1
        }
        if {[lsearch -exact {0 false no off} $lower] >= 0} {
            return 0
        }
        return $fallback
    }

    proc _normPath {pathStr} {
        set norm [string map [list "\\" "/"] [string trim "$pathStr"]]
        while {[string length $norm] > 1 && [string index $norm end] eq "/"} {
            set norm [string range $norm 0 end-1]
        }
        return $norm
    }

    proc _sdkShouldCancel {} {
        if {[llength [info procs ::BoomFlowSdk::shouldCancel]] > 0} {
            return [::BoomFlowSdk::shouldCancel]
        }
        if {[llength [info procs ::BoomFlowPlugin::shouldCancel]] > 0} {
            return [::BoomFlowPlugin::shouldCancel]
        }
        return 0
    }

    proc _sdkProgress {pct msg} {
        if {[llength [info procs ::BoomFlowSdk::progress]] > 0} {
            return [::BoomFlowSdk::progress $pct $msg]
        }
        if {[llength [info procs ::BoomFlowPlugin::progress]] > 0} {
            return [::BoomFlowPlugin::progress $pct $msg]
        }
        return 0
    }

    proc _sdkJsonEscape {value} {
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

    proc _sdkJsonString {value} {
        if {[llength [info procs ::BoomFlowSdk::jsonString]] > 0} {
            return [::BoomFlowSdk::jsonString $value]
        }
        if {[llength [info procs ::BoomFlowPlugin::jsonString]] > 0} {
            return [::BoomFlowPlugin::jsonString $value]
        }
        return "\"[::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonEscape $value]\""
    }

    proc _sdkJsonArray {items} {
        if {[llength [info procs ::BoomFlowSdk::jsonArray]] > 0} {
            return [::BoomFlowSdk::jsonArray $items]
        }
        if {[llength [info procs ::BoomFlowPlugin::jsonArray]] > 0} {
            return [::BoomFlowPlugin::jsonArray $items]
        }
        return [format "\[%s\]" [join $items ","]]
    }

    proc _sdkJsonObject {pairs} {
        if {[llength [info procs ::BoomFlowSdk::jsonObject]] > 0} {
            return [::BoomFlowSdk::jsonObject $pairs]
        }
        if {[llength [info procs ::BoomFlowPlugin::jsonObject]] > 0} {
            return [::BoomFlowPlugin::jsonObject $pairs]
        }
        set chunks {}
        foreach {k v} $pairs {
            lappend chunks "[::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString $k]:$v"
        }
        return [format "{%s}" [join $chunks ","]]
    }

    proc _sdkOk {dataJson} {
        if {[llength [info procs ::BoomFlowSdk::ok]] > 0} {
            return [::BoomFlowSdk::ok $dataJson]
        }
        if {[llength [info procs ::BoomFlowPlugin::ok]] > 0} {
            return [::BoomFlowPlugin::ok $dataJson]
        }
        return [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonObject [list \
            "ok" "true" \
            "code" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString "OK"] \
            "data" $dataJson \
            "error" "null" \
        ]]
    }

    proc _sdkErr {code msg} {
        if {[llength [info procs ::BoomFlowSdk::err]] > 0} {
            return [::BoomFlowSdk::err $code $msg]
        }
        if {[llength [info procs ::BoomFlowPlugin::err]] > 0} {
            return [::BoomFlowPlugin::err $code $msg]
        }
        set errObj [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonObject [list \
            "code" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString $code] \
            "message" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString $msg] \
        ]]
        return [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonObject [list \
            "ok" "false" \
            "code" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString $code] \
            "data" "null" \
            "error" $errObj \
        ]]
    }

    proc _resolveActiveDesignPath {ctx} {
        set exp [::BoomFlowPlugin::boomflow_refdes_renumber::_kvGet $ctx expectedDesign ""]
        if {[llength [info procs ::BoomFlowPlugin::_getCurrentActiveDesignPath]] > 0} {
            set active ""
            catch {set active [::BoomFlowPlugin::_getCurrentActiveDesignPath]}
            if {$active ne ""} {
                return $active
            }
        }
        if {[llength [info procs ::BoomFlowSdk::getActiveDesignPath]] > 0} {
            set active ""
            catch {set active [::BoomFlowSdk::getActiveDesignPath]}
            if {$active ne ""} {
                return $active
            }
        }
        return $exp
    }

    proc _flatGet {flat key defaultVal} {
        if {([llength $flat] % 2) != 0} {
            return $defaultVal
        }
        foreach {k v} $flat {
            if {$k eq $key} {
                return $v
            }
        }
        return $defaultVal
    }

    proc _prefixOf {refdes} {
        set s [string trim "$refdes"]
        if {[regexp {^([A-Za-z_]+)} $s -> p]} {
            return $p
        }
        return ""
    }

    proc _baseRefdes {refdes} {
        set s [string trim "$refdes"]
        if {[regexp {^([A-Za-z_]+[0-9]+)[A-Za-z]$} $s -> base]} {
            return $base
        }
        return $s
    }

    proc _parseMapFile {path} {
        set fd [open $path r]
        fconfigure $fd -encoding utf-8
        set raw [read $fd]
        close $fd
        set trimmed [string trim $raw]
        if {$trimmed eq ""} {
            return -code error "Mapping file is empty"
        }
        set entries {}
        set firstCh [string index $trimmed 0]
        if {[string match -nocase "*.json" $path] || $firstCh eq "\{"} {
            set root [::BoomFlowPlugin::jsonParse $trimmed]
            set arr [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $root entries {}]
            foreach item $arr {
                set oldVal [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $item oldRefdes ""]
                if {$oldVal eq ""} {
                    set oldVal [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $item old ""]
                }
                set newVal [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $item newRefdes ""]
                if {$newVal eq ""} {
                    set newVal [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $item new ""]
                }
                set oldVal [string trim "$oldVal"]
                set newVal [string trim "$newVal"]
                if {$oldVal ne "" && $newVal ne ""} {
                    lappend entries [list $oldVal $newVal]
                }
            }
            return $entries
        }
        foreach line [split $raw "\n"] {
            set clean [string trim $line]
            if {$clean eq "" || [string index $clean 0] eq "#"} {
                continue
            }
            set arrowIdx [string first "->" $clean]
            if {$arrowIdx >= 0} {
                set left [string trim [string range $clean 0 [expr {$arrowIdx - 1}]]]
                set right [string trim [string range $clean [expr {$arrowIdx + 2}] end]]
                set toksL [regexp -all -inline {\S+} $left]
                set toksR [regexp -all -inline {\S+} $right]
                if {[llength $toksL] >= 1 && [llength $toksR] >= 1} {
                    lappend entries [list [lindex $toksL end] [lindex $toksR 0]]
                }
                continue
            }
            set toks [regexp -all -inline {\S+} $clean]
            if {[llength $toks] >= 2} {
                lappend entries [list [lindex $toks 0] [lindex $toks 1]]
            }
        }
        return $entries
    }

    proc _onScanPart {partObj occObj pageObj schObj pageName hierPath refdes occCount objectId occId} {
        variable scannedParts
        if {$refdes eq ""} {
            return ""
        }
        set base [::BoomFlowPlugin::boomflow_refdes_renumber::_baseRefdes $refdes]
        set key "${hierPath}|${pageName}|${objectId}|${occId}"
        lappend scannedParts [list $partObj $occObj $pageObj $schObj $pageName $hierPath $refdes $base $occCount $objectId $occId $key]
        return ""
    }

    proc _scanParts {designObj status} {
        variable scannedParts
        set scannedParts {}
        if {[::BoomFlowCapture::isNullLike $designObj]} {
            return 0
        }
        set pageEntries [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
        foreach entry $pageEntries {
            if {[::BoomFlowPlugin::boomflow_refdes_renumber::_sdkShouldCancel]} {
                break
            }
            set pageObj [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $entry pageObj ""]
            set schObj [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $entry schematicObj ""]
            set pageName [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $entry pageName ""]
            set hierPath [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $entry hierPath ""]
            set schOcc [::BoomFlowPlugin::boomflow_refdes_renumber::_flatGet $entry schOcc ""]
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
            set loopRc [catch {
                while {1} {
                    if {[::BoomFlowPlugin::boomflow_refdes_renumber::_sdkShouldCancel]} {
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
                    set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
                    if {$refdes eq ""} {
                        continue
                    }
                    set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                    set objId ""
                    if {[llength [info procs ::BoomFlowPlugin::_getPartObjectIdSafe]] > 0} {
                        catch {set objId [::BoomFlowPlugin::_getPartObjectIdSafe $partObj $status]}
                    }
                    if {$objId eq ""} {
                        set objId [::BoomFlowCapture::tryGetObjectName $partObj]
                    }
                    set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                    ::BoomFlowPlugin::boomflow_refdes_renumber::_onScanPart \
                        $partObj $occObj $pageObj $schObj $pageName $hierPath $refdes $occCount $objId $occId
                }
            } loopErr]
            catch {delete_DboPagePartInstsIter $iterObj}
            catch {$iterObj -delete}
            if {$loopRc != 0} {
                return -code error $loopErr
            }
        }
        return [llength $scannedParts]
    }

    proc _reverseList {items} {
        set out {}
        foreach item $items {
            set out [linsert $out 0 $item]
        }
        return $out
    }

    proc _setRefdesOnObj {obj newRef status} {
        if {[::BoomFlowCapture::isNullLike $obj]} {
            return 0
        }
        set cls ""
        catch {set cls [::BoomFlowCapture::getDboClassName $obj]}
        set fn ""
        if {[string equal -nocase $cls "DboPartInst"]} {
            set fn "DboPartInst_SetReference"
        } elseif {[string equal -nocase $cls "DboInstOccurrence"]} {
            set fn "DboInstOccurrence_SetReference"
        }
        if {$fn eq "" || [llength [info commands $fn]] == 0} {
            return 0
        }
        lassign [::BoomFlowCapture::makeUntrackedCString $newRef] valCStr valOwned
        set rc [catch {set retVal [$fn $obj $valCStr]} err]
        ::BoomFlowCapture::deleteUntrackedCString $valCStr $valOwned
        if {$rc != 0} {
            return 0
        }
        set failed 0
        catch {set failed [::BoomFlowCapture::dboStateFailed $retVal]}
        return [expr {$failed ? 0 : 1}]
    }

    proc _readRefdesAfter {partObj occObj} {
        set after ""
        catch {set after [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]}
        return $after
    }

    proc _refdesReadbackOk {after expected} {
        if {$after eq "" || $expected eq ""} {
            return 0
        }
        if {[string equal -nocase $after $expected]} {
            return 1
        }
        set base ""
        catch {set base [::BoomFlowCapture::stripRefdesUnitSuffix $after]}
        if {$base ne "" && [string equal -nocase $base $expected]} {
            return 1
        }
        return 0
    }

    proc _renameRefdesTarget {partObj occObj newRef status} {
        set okPart 0
        set okOcc 0
        if {![::BoomFlowCapture::isNullLike $partObj]} {
            catch {set okPart [::BoomFlowPlugin::boomflow_refdes_renumber::_setRefdesOnObj $partObj $newRef $status]}
        }
        if {![::BoomFlowCapture::isNullLike $occObj]} {
            catch {set okOcc [::BoomFlowPlugin::boomflow_refdes_renumber::_setRefdesOnObj $occObj $newRef $status]}
        }
        set ok [expr {$okPart || $okOcc}]
        set rb [::BoomFlowPlugin::boomflow_refdes_renumber::_readRefdesAfter $partObj $occObj]
        if {$ok && ![::BoomFlowPlugin::boomflow_refdes_renumber::_refdesReadbackOk $rb $newRef]} {
            set ok 0
        }
        if {$ok} {
            catch {$partObj MarkModified $status}
            catch {$partObj MarkModified}
            catch {$occObj MarkModified $status}
            catch {$occObj MarkModified}
        }
        return $ok
    }

    proc _matchEntries {mappingEntries scannedParts} {
        set rows {}
        set matchedCount 0
        set toChange 0
        set unchanged 0
        set notFound 0
        set ambiguous 0
        set prefixMismatch 0
        set invalidCount 0
        foreach me $mappingEntries {
            set oldRef [lindex $me 0]
            set newRef [lindex $me 1]
            set invalidFlag [lindex $me 2]
            set oldLower [string tolower $oldRef]
            set matches {}
            foreach part $scannedParts {
                set refdes [lindex $part 6]
                if {[string tolower $refdes] eq $oldLower} {
                    lappend matches $part
                }
            }
            if {[llength $matches] == 0} {
                foreach part $scannedParts {
                    set base [lindex $part 7]
                    if {[string tolower $base] eq $oldLower} {
                        lappend matches $part
                    }
                }
            }
            set status ""
            set currentRef ""
            set pageName ""
            set hierPath ""
            set target ""
            if {$invalidFlag ne ""} {
                set status "invalid"
                incr invalidCount
            } elseif {[llength $matches] > 1} {
                set status "ambiguous"
                incr ambiguous
                set currentRef [lindex [lindex $matches 0] 6]
                set pageName [lindex [lindex $matches 0] 4]
                set hierPath [lindex [lindex $matches 0] 5]
            } elseif {[llength $matches] == 0} {
                set status "not_found"
                incr notFound
            } else {
                set target [lindex $matches 0]
                set currentRef [lindex $target 6]
                set pageName [lindex $target 4]
                set hierPath [lindex $target 5]
                incr matchedCount
                set oldPrefix [string tolower [::BoomFlowPlugin::boomflow_refdes_renumber::_prefixOf [lindex $target 7]]]
                set newPrefix [string tolower [::BoomFlowPlugin::boomflow_refdes_renumber::_prefixOf $newRef]]
                if {$oldPrefix ne $newPrefix} {
                    set status "prefix_mismatch"
                    incr prefixMismatch
                } elseif {$currentRef eq $newRef} {
                    set status "unchanged"
                    incr unchanged
                } else {
                    set status "will_change"
                    incr toChange
                }
            }
            lappend rows [list $oldRef $newRef $currentRef $pageName $hierPath $status $target]
        }
        return [list $rows $matchedCount $toChange $unchanged $notFound $ambiguous $prefixMismatch $invalidCount]
    }

    proc _buildRowJson {rows} {
        set out {}
        foreach r $rows {
            lappend out [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonObject [list \
                "oldRefdes" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString [lindex $r 0]] \
                "newRefdes" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString [lindex $r 1]] \
                "currentRefdes" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString [lindex $r 2]] \
                "page" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString [lindex $r 3]] \
                "hierPath" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString [lindex $r 4]] \
                "status" [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonString [lindex $r 5]] \
            ]]
        }
        return [::BoomFlowPlugin::boomflow_refdes_renumber::_sdkJsonArray $out]
    }

    proc _writeBackAnnotateLog {dsnDir rows summaryText} {
        if {$dsnDir eq ""} {
            return ""
        }
        set logPath "${dsnDir}/BackAnnotate.log"
        if {[catch {
            set fd [open $logPath w]
            fconfigure $fd -encoding utf-8 -translation lf
            puts $fd "# BoomFlow Refdes Back Annotate Report"
            puts $fd "# ${summaryText}"
            foreach r $rows {
                puts $fd "[lindex $r 0] -> [lindex $r 1]  status=[lindex $r 5]  page=[lindex $r 3]  hier=[lindex $r 4]"
            }
            close $fd
        } err]} {
            return ""
        }
        return $logPath
    }

    proc run {{argsKv {}} {ctx {}}} {
        variable scannedParts
        set ns "::BoomFlowPlugin::boomflow_refdes_renumber"

        if {[${ns}::_sdkShouldCancel]} {
            return [${ns}::_sdkErr "CANCELLED" "Refdes back annotate was cancelled before starting"]
        }

        set modeRaw [string tolower [string trim [${ns}::_kvGet $argsKv mode "preview"]]]
        if {[lsearch -exact {preview apply} $modeRaw] < 0} {
            set mode "preview"
        } else {
            set mode $modeRaw
        }
        set mappingFileRaw [string trim [${ns}::_kvGet $argsKv mappingFile ""]]
        set saveDesign [${ns}::_toBool [${ns}::_kvGet $argsKv saveDesign 1] 1]
        set createBackup [${ns}::_toBool [${ns}::_kvGet $argsKv createBackup 1] 1]

        if {[llength [info commands ::BoomFlowCapture::getActiveDesignObject]] == 0} {
            return [${ns}::_sdkErr "DBO_UNAVAILABLE" "dbo_common.tcl is not loaded"]
        }
        if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
            return [${ns}::_sdkErr "DBO_NO_SESSION" "Active Capture DBO session is unavailable"]
        }
        set status [::BoomFlowCapture::getSharedDboState]
        set designObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
        if {[::BoomFlowCapture::isNullLike $designObj]} {
            return [${ns}::_sdkErr "DBO_NO_DESIGN" "No active Capture design"]
        }

        set dsnPath [${ns}::_normPath [${ns}::_resolveActiveDesignPath $ctx]]
        set dsnDir ""
        if {$dsnPath ne ""} {
            set dsnDir [file dirname $dsnPath]
            if {$dsnDir eq "."} {
                set dsnDir ""
            }
        }

        set mapPath ""
        if {$mappingFileRaw ne ""} {
            set mapPath [${ns}::_normPath $mappingFileRaw]
        } elseif {$dsnDir ne ""} {
            foreach cand [list "${dsnDir}/refdes-renumber.map.json" "${dsnDir}/Rename.log"] {
                if {[file isfile $cand]} {
                    set mapPath $cand
                    break
                }
            }
        }
        if {$mapPath eq "" || ![file isfile $mapPath]} {
            return [${ns}::_sdkErr "MAP_NOT_FOUND" "Refdes mapping file was not found (refdes-renumber.map.json or Rename.log in the DSN directory, or set mappingFile)"]
        }

        set parsedEntries {}
        if {[catch {set parsedEntries [${ns}::_parseMapFile $mapPath]} parseErr]} {
            return [${ns}::_sdkErr "MAP_PARSE_FAILED" "Failed to parse mapping file: $parseErr"]
        }
        if {[llength $parsedEntries] == 0} {
            return [${ns}::_sdkErr "MAP_EMPTY" "Mapping file contains no refdes entries"]
        }

        # Build normalized mapping entries with duplicate validation
        array set seenOld {}
        array set seenNew {}
        set mappingEntries {}
        set invalidCount 0
        foreach pair $parsedEntries {
            set oldRef [string trim [lindex $pair 0]]
            set newRef [string trim [lindex $pair 1]]
            if {$oldRef eq $newRef} {
                continue
            }
            set oldKey [string tolower $oldRef]
            set newKey [string tolower $newRef]
            set invalidFlag ""
            if {[info exists seenOld($oldKey)] && $seenOld($oldKey) ne $newRef} {
                set invalidFlag "duplicate_old"
            }
            if {[info exists seenNew($newKey)] && $seenNew($newKey) ne $oldRef} {
                set invalidFlag "duplicate_new"
            }
            if {![info exists seenOld($oldKey)]} {
                set seenOld($oldKey) $newRef
            }
            if {![info exists seenNew($newKey)]} {
                set seenNew($newKey) $oldRef
            }
            if {$invalidFlag ne ""} {
                incr invalidCount
            }
            lappend mappingEntries [list $oldRef $newRef $invalidFlag]
        }
        if {[llength $mappingEntries] == 0} {
            return [${ns}::_sdkErr "MAP_NO_CHANGES" "Mapping file contains no changed refdes entries"]
        }

        ${ns}::_sdkProgress 20 "Scanning Capture schematic parts"

        set scanErr ""
        if {[catch {${ns}::_scanParts $designObj $status} scanErr]} {
            return [${ns}::_sdkErr "CAPTURE_ENUM_FAILED" "Failed enumerating schematic parts: $scanErr"]
        }
        if {[${ns}::_sdkShouldCancel]} {
            return [${ns}::_sdkErr "CANCELLED" "Refdes back annotate was cancelled during schematic scan"]
        }

        set matchRes [${ns}::_matchEntries $mappingEntries $scannedParts]
        set rows [lindex $matchRes 0]
        set matchedCount [lindex $matchRes 1]
        set toChange [lindex $matchRes 2]
        set unchanged [lindex $matchRes 3]
        set notFound [lindex $matchRes 4]
        set ambiguous [lindex $matchRes 5]
        set prefixMismatch [lindex $matchRes 6]
        set invalidMatched [lindex $matchRes 7]

        set applied 0
        set failed 0
        set backupPath ""
        set logPath ""
        set saved 0
        set saveErr ""
        set warnings {}

        if {$mode eq "apply"} {
            if {$invalidCount > 0} {
                return [${ns}::_sdkErr "INVALID_MAPPING" "Mapping contains duplicate old/new refdes entries; resolve them before applying"]
            }
            if {[${ns}::_sdkShouldCancel]} {
                return [${ns}::_sdkErr "CANCELLED" "Refdes back annotate was cancelled before applying"]
            }

            set pending {}
            foreach r $rows {
                if {[lindex $r 5] eq "will_change" && [llength [lindex $r 6]] > 0} {
                    lappend pending $r
                }
            }

            if {$createBackup && [llength $pending] > 0} {
                if {$dsnPath eq "" || ![file isfile $dsnPath]} {
                    lappend warnings "DSN path is unavailable for backup; skipped automatic backup"
                } else {
                    set stamp [clock format [clock seconds] -format "%Y%m%d-%H%M%S"]
                    set backupPath "${dsnPath}.bak-${stamp}"
                    if {[catch {file copy -force $dsnPath $backupPath} bkErr]} {
                        return [${ns}::_sdkErr "BACKUP_FAILED" "Failed to back up DSN before apply: $bkErr"]
                    }
                }
            }

            # Two-phase rename to handle refdes swaps/cycles safely:
            # phase 1 renames every pending target to a unique temporary name,
            # phase 2 renames each temporary name to its final refdes.
            set pendingOps {}
            set tempSeq 0
            set phaseOneOk 1
            foreach r $rows {
                if {[lindex $r 5] ne "will_change"} {
                    continue
                }
                set target [lindex $r 6]
                set oldRef [lindex $r 0]
                set newRef [lindex $r 1]
                set partObj [lindex $target 0]
                set occObj [lindex $target 1]
                set pageObj [lindex $target 2]
                set schObj [lindex $target 3]
                if {[${ns}::_sdkShouldCancel]} {
                    lappend warnings "Cancelled by user; remaining entries were not applied"
                    set phaseOneOk 0
                    break
                }
                incr tempSeq
                set tempRef [format "BF_TMP_R_%04d" $tempSeq]
                set ok 0
                if {[catch {set ok [${ns}::_renameRefdesTarget $partObj $occObj $tempRef $status]} setErr]} {
                    set ok 0
                    lappend warnings "Failed to stage rename for $oldRef -> $newRef : $setErr"
                }
                if {!$ok} {
                    set phaseOneOk 0
                    lappend warnings "Failed to stage rename for $oldRef -> $newRef (temporary name $tempRef was rejected)"
                    break
                }
                lappend pendingOps [list $r $partObj $occObj $pageObj $schObj $oldRef $newRef $tempRef 0]
            }

            if {!$phaseOneOk} {
                # Roll back any staged temporary names back to their original refdes
                foreach op [${ns}::_reverseList $pendingOps] {
                    set pObj [lindex $op 1]
                    set oObj [lindex $op 2]
                    set origRef [lindex $op 5]
                    set tmpRef [lindex $op 7]
                    catch {${ns}::_renameRefdesTarget $pObj $oObj $origRef $status}
                    if {[${ns}::_readRefdesAfter $pObj $oObj] ne $origRef} {
                        lappend warnings "Rollback could not restore $origRef from $tmpRef"
                    }
                }
                set pendingOps {}
            }

            # Phase 2: temporary name -> final refdes
            set phaseTwoDone {}
            set phaseTwoOk [expr {[llength $pendingOps] > 0}]
            if {$phaseTwoOk} {
                set idx 0
                foreach op $pendingOps {
                    set pObj [lindex $op 1]
                    set oObj [lindex $op 2]
                    set origRef [lindex $op 5]
                    set finalRef [lindex $op 6]
                    set tmpRef [lindex $op 7]
                    set ok 0
                    if {[catch {set ok [${ns}::_renameRefdesTarget $pObj $oObj $finalRef $status]} setErr]} {
                        set ok 0
                        lappend warnings "Failed to set Part Reference for $origRef -> $finalRef : $setErr"
                    }
                    if {$ok} {
                        lset pendingOps $idx 8 1
                        lappend phaseTwoDone $idx
                    } else {
                        set phaseTwoOk 0
                        lappend warnings "Failed to apply final refdes $origRef -> $finalRef"
                        break
                    }
                    incr idx
                }
                if {!$phaseTwoOk} {
                    # Roll back everything: applied items -> original refdes, remaining staged items -> original refdes
                    foreach op [${ns}::_reverseList $pendingOps] {
                        set pObj [lindex $op 1]
                        set oObj [lindex $op 2]
                        set origRef [lindex $op 5]
                        set tmpRef [lindex $op 7]
                        set curRef [${ns}::_readRefdesAfter $pObj $oObj]
                        if {$curRef eq $origRef} {
                            continue
                        }
                        catch {${ns}::_renameRefdesTarget $pObj $oObj $origRef $status}
                        if {[${ns}::_readRefdesAfter $pObj $oObj] ne $origRef} {
                            lappend warnings "Rollback could not restore $origRef"
                        }
                    }
                }
            }

            set newRows {}
            array set touchedPages {}
            array set appliedRows {}
            if {$phaseTwoOk} {
                foreach op $pendingOps {
                    set r [lindex $op 0]
                    set rowKey [lindex $r 0]
                    set appliedRows($rowKey) 1
                    incr applied
                    set pObj [lindex $op 1]
                    set pageObj [lindex $op 3]
                    set schObj [lindex $op 4]
                    if {![::BoomFlowCapture::isNullLike $pageObj]} {
                        set pKey "$pageObj"
                        if {![info exists touchedPages($pKey)]} {
                            set touchedPages($pKey) [list $pageObj $schObj]
                        }
                    }
                }
            } elseif {[llength $pendingOps] > 0} {
                incr failed [llength $pendingOps]
            }
            foreach r $rows {
                set statusText [lindex $r 5]
                set rowKey [lindex $r 0]
                if {$statusText eq "will_change"} {
                    if {[info exists appliedRows($rowKey)]} {
                        set statusText "applied"
                    } else {
                        set statusText "failed"
                    }
                }
                lappend newRows [list [lindex $r 0] [lindex $r 1] [lindex $r 2] [lindex $r 3] [lindex $r 4] $statusText]
            }
            set rows $newRows

            # Refresh touched pages
            foreach pKey [array names touchedPages] {
                set pair $touchedPages($pKey)
                set pageObj [lindex $pair 0]
                catch {$pageObj MarkModified $status}
                catch {$pageObj MarkModified}
                catch {DboTclHelper_sEvalPage $pageObj}
            }
            if {[llength [info commands ZoomRedraw]] > 0} {
                catch {ZoomRedraw}
            }

            # Save design if requested
            if {$saveDesign && $applied > 0} {
                foreach pKey [array names touchedPages] {
                    set pair $touchedPages($pKey)
                    set pageObj [lindex $pair 0]
                    set schObj [lindex $pair 1]
                    if {![::BoomFlowCapture::isNullLike $schObj] && ![::BoomFlowCapture::isNullLike $pageObj]} {
                        catch {$schObj SavePage $pageObj}
                        catch {$schObj SavePage $pageObj $status}
                    }
                }
                if {[llength [info commands DboSession_SaveDesign]] > 0} {
                    set saveRes ""
                    set saveCaught [catch {set saveRes [DboSession_SaveDesign $::DboSession_s_pDboSession $designObj $status]} saveCatchErr]
                    if {$saveCaught} {
                        set saveCaught [catch {set saveRes [DboSession_SaveDesign $::DboSession_s_pDboSession $designObj]} saveCatchErr]
                    }
                    if {$saveCaught} {
                        set saveErr $saveCatchErr
                    } elseif {[llength [info procs ::BoomFlowCapture::dboStateFailed]] > 0} {
                        if {[::BoomFlowCapture::dboStateFailed $saveRes]} {
                            set saveErr "SaveDesign returned a failed DBO state"
                        } else {
                            set saved 1
                        }
                    } else {
                        set saved 1
                    }
                } else {
                    set saveErr "DboSession_SaveDesign is unavailable in this Capture session"
                }
                if {$saveErr ne ""} {
                    lappend warnings "Save design failed: $saveErr"
                }
            }
        }

        set summaryText "mode=${mode} mappingEntries=[llength $mappingEntries] matchedParts=${matchedCount} applied=${applied} failed=${failed} unchanged=${unchanged} notFound=${notFound} ambiguous=${ambiguous} prefixMismatch=${prefixMismatch} saved=${saved}"
        if {$mode eq "apply"} {
            set logPath [${ns}::_writeBackAnnotateLog $dsnDir $rows $summaryText]
        }
        set warningsJson {}
        foreach w $warnings {
            lappend warningsJson [${ns}::_sdkJsonString $w]
        }

        set summaryJson [${ns}::_sdkJsonObject [list \
            "mode" [${ns}::_sdkJsonString $mode] \
            "mappingFile" [${ns}::_sdkJsonString $mapPath] \
            "dsnPath" [${ns}::_sdkJsonString $dsnPath] \
            "mappingEntries" [llength $mappingEntries] \
            "matchedParts" $matchedCount \
            "toChange" $toChange \
            "applied" $applied \
            "failed" $failed \
            "unchanged" $unchanged \
            "notFound" $notFound \
            "ambiguous" $ambiguous \
            "prefixMismatch" $prefixMismatch \
            "invalid" $invalidCount \
            "backupPath" [${ns}::_sdkJsonString $backupPath] \
            "logPath" [${ns}::_sdkJsonString $logPath] \
            "saved" [expr {$saved ? "true" : "false"}] \
        ]]

        set payloadJson [${ns}::_sdkJsonObject [list \
            "summary" $summaryJson \
            "rows" [${ns}::_buildRowJson $rows] \
            "warnings" [${ns}::_sdkJsonArray $warningsJson] \
        ]]

        ${ns}::_sdkProgress 100 "Refdes back annotate complete"
        return [${ns}::_sdkOk $payloadJson]
    }
}
