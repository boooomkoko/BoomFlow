# BoomFlow OrCAD Capture Tool Module: Native Hover Tooltip
# Customizes OrCAD Capture's built-in schematic hover tooltip via the official
# `_cdnGetCustomToolTipForPageObjects` Tcl action hook (Capture 16.6+).
#
# Compatible with Tcl 8.4 (Capture 16.6) through Tcl 8.6 (SPB 17.2 / 17.4 / 22.1+).
# Lazily/auto-loaded and hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {
    variable hoverTooltipEnabled
    if {![info exists hoverTooltipEnabled]} { set hoverTooltipEnabled 1 }
    variable hoverTooltipRegistered
    if {![info exists hoverTooltipRegistered]} { set hoverTooltipRegistered 0 }
    variable hoverTooltipHeaderStyle
    if {![info exists hoverTooltipHeaderStyle]} { set hoverTooltipHeaderStyle "banner" }
    variable hoverTooltipFields
    if {![info exists hoverTooltipFields]} {
        set hoverTooltipFields [list "PCB Footprint" "Value" "Description" "Tolerance"]
    }
    variable hoverTooltipSkipEmpty
    if {![info exists hoverTooltipSkipEmpty]} { set hoverTooltipSkipEmpty 0 }
    variable hoverTooltipEmptyPlaceholder
    if {![info exists hoverTooltipEmptyPlaceholder]} { set hoverTooltipEmptyPlaceholder "-" }
    variable hoverTooltipMaxValueLength
    if {![info exists hoverTooltipMaxValueLength]} { set hoverTooltipMaxValueLength 96 }
    variable hoverTooltipMaxLines
    if {![info exists hoverTooltipMaxLines]} { set hoverTooltipMaxLines 16 }
    variable hoverTooltipShowAllProps
    if {![info exists hoverTooltipShowAllProps]} { set hoverTooltipShowAllProps 0 }
    variable hoverTooltipDisplayMode
    if {![info exists hoverTooltipDisplayMode]} { set hoverTooltipDisplayMode "popup" }
    variable hoverTooltipFixedPanelMode
    if {![info exists hoverTooltipFixedPanelMode]} { set hoverTooltipFixedPanelMode 0 }
    variable hoverPopupHostActive
    if {![info exists hoverPopupHostActive]} { set hoverPopupHostActive 0 }
    variable hoverPopupHostLastBeatMs
    if {![info exists hoverPopupHostLastBeatMs]} { set hoverPopupHostLastBeatMs 0 }
    variable hoverSelectPollTimerId
    if {![info exists hoverSelectPollTimerId]} { set hoverSelectPollTimerId "" }
    variable hoverLastSelectedKey
    if {![info exists hoverLastSelectedKey]} { set hoverLastSelectedKey "" }
    variable hoverLastEmitKey
    if {![info exists hoverLastEmitKey]} { set hoverLastEmitKey "" }
    variable hoverLastEmitMs
    if {![info exists hoverLastEmitMs]} { set hoverLastEmitMs 0 }
    variable hoverLastPartObj
    if {![info exists hoverLastPartObj]} { set hoverLastPartObj "" }
    variable hoverLastOccObj
    if {![info exists hoverLastOccObj]} { set hoverLastOccObj "" }
    variable hoverLastPageObj
    if {![info exists hoverLastPageObj]} { set hoverLastPageObj "" }
    variable hoverLastObjectId
    if {![info exists hoverLastObjectId]} { set hoverLastObjectId "" }
    variable hoverLastRefdes
    if {![info exists hoverLastRefdes]} { set hoverLastRefdes "" }
    variable hoverTooltipConfigPath
    if {![info exists hoverTooltipConfigPath]} { set hoverTooltipConfigPath "" }
    variable hoverTooltipConfigSig
    if {![info exists hoverTooltipConfigSig]} { set hoverTooltipConfigSig "" }
    variable hoverTooltipLastDiskCheckMs
    if {![info exists hoverTooltipLastDiskCheckMs]} { set hoverTooltipLastDiskCheckMs 0 }
    variable hoverTooltipExplicitConfig
    if {![info exists hoverTooltipExplicitConfig]} { set hoverTooltipExplicitConfig 0 }
}

proc ::BoomFlowCapture::hoverDecodeJsonString {rawText} {
    set out ""
    set len [string length $rawText]
    set i 0
    while {$i < $len} {
        set ch [string index $rawText $i]
        if {$ch eq "\\" && ($i + 1) < $len} {
            incr i
            set esc [string index $rawText $i]
            switch -exact -- $esc {
                "\"" { append out "\"" }
                "\\" { append out "\\" }
                "/"  { append out "/" }
                "n"  { append out "\n" }
                "r"  { append out "\r" }
                "t"  { append out "\t" }
                "b"  { append out "\b" }
                "f"  { append out "\f" }
                "u"  {
                    if {($i + 4) < $len} {
                        set hex [string range $rawText [expr {$i + 1}] [expr {$i + 4}]]
                        if {[regexp {^[0-9A-Fa-f]{4}$} $hex]} {
                            if {[scan $hex %x codePoint] == 1} {
                                append out [format %c $codePoint]
                                incr i 4
                            } else {
                                append out "\\u$hex"
                                incr i 4
                            }
                        } else {
                            append out "\\u"
                        }
                    } else {
                        append out "\\u"
                    }
                }
                default { append out $esc }
            }
        } else {
            append out $ch
        }
        incr i
    }
    return $out
}

proc ::BoomFlowCapture::hoverJsonGetDecodedString {jsonText key {defaultValue ""}} {
    set pat [format {"%s"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\.)*)"} $key]
    if {[regexp $pat $jsonText _ rawVal]} {
        return [::BoomFlowCapture::hoverDecodeJsonString $rawVal]
    }
    return $defaultValue
}

proc ::BoomFlowCapture::hoverJsonGetStringArray {jsonText key {defaultList {}}} {
    set keyToken "\"${key}\""
    set keyPos [string first $keyToken $jsonText]
    if {$keyPos < 0} {
        return $defaultList
    }
    set colonPos [string first ":" $jsonText [expr {$keyPos + [string length $keyToken]}]]
    if {$colonPos < 0} {
        return $defaultList
    }
    set openPos [string first "\[" $jsonText [expr {$colonPos + 1}]]
    if {$openPos < 0} {
        return $defaultList
    }

    set len [string length $jsonText]
    set result {}
    set i [expr {$openPos + 1}]
    set inString 0
    set escaped 0
    set buf ""

    while {$i < $len} {
        set ch [string index $jsonText $i]
        if {$inString} {
            if {$escaped} {
                append buf "\\" $ch
                set escaped 0
            } elseif {$ch eq "\\"} {
                set escaped 1
            } elseif {$ch eq "\""} {
                set decoded [string trim [::BoomFlowCapture::hoverDecodeJsonString $buf]]
                if {$decoded ne ""} {
                    lappend result $decoded
                }
                set buf ""
                set inString 0
            } else {
                append buf $ch
            }
        } else {
            if {$ch eq "\""} {
                set inString 1
                set escaped 0
                set buf ""
            } elseif {$ch eq "\]"} {
                break
            }
        }
        incr i
    }

    return $result
}

proc ::BoomFlowCapture::normalizeHoverHeaderStyle {rawStyle} {
    set lowered [string tolower [string trim "$rawStyle"]]
    if {$lowered eq "default" || $lowered eq "none" || $lowered eq "banner"} {
        return $lowered
    }
    return "banner"
}

proc ::BoomFlowCapture::normalizeHoverDisplayMode {rawMode} {
    set lowered [string tolower [string trim "$rawMode"]]
    if {$lowered eq "native"} {
        return "native"
    }
    return "popup"
}

proc ::BoomFlowCapture::isHoverPopupHostAlive {} {
    variable hoverPopupHostActive
    variable hoverPopupHostLastBeatMs
    variable bridgeMode
    variable routerPipe

    if {!$hoverPopupHostActive} {
        return 0
    }
    if {$bridgeMode ne "router" || $routerPipe eq ""} {
        return 0
    }
    if {$hoverPopupHostLastBeatMs > 0} {
        set elapsed [expr {[::BoomFlowCapture::nowMillis] - $hoverPopupHostLastBeatMs}]
        if {$elapsed > 45000} {
            return 0
        }
    }
    return 1
}

proc ::BoomFlowCapture::normalizeHoverFieldList {rawFields} {
    set seen {}
    set cleaned {}
    foreach field $rawFields {
        set trimmed [string trim "$field"]
        if {$trimmed eq ""} {
            continue
        }
        set lowered [string tolower $trimmed]
        if {[lsearch -exact $seen $lowered] >= 0} {
            continue
        }
        lappend seen $lowered
        lappend cleaned $trimmed
        if {[llength $cleaned] >= 40} {
            break
        }
    }
    return $cleaned
}

proc ::BoomFlowCapture::resolveHoverTooltipConfigPath {} {
    variable hoverTooltipConfigPath
    variable scriptDir

    if {$hoverTooltipConfigPath ne ""} {
        return $hoverTooltipConfigPath
    }

    # 1. Check portable mode layout (<boomflow_root>/data/capture_hover_tooltip.json).
    #    Handles both versioned runtime (<root>/Cadence/runtime/<id>/Cadence/capture) via
    #    ::BoomFlowRuntime::stubRoot / parent walk and legacy/dev (<root>/Cadence/capture).
    set candidateRoots {}
    if {[info exists ::BoomFlowRuntime::stubRoot] && $::BoomFlowRuntime::stubRoot ne ""} {
        lappend candidateRoots $::BoomFlowRuntime::stubRoot
    }
    if {$scriptDir ne ""} {
        set cadenceDir [file dirname $scriptDir]
        set rootDir [file dirname $cadenceDir]
        set parentOfRoot [file dirname $rootDir]
        if {[string equal -nocase [file tail $parentOfRoot] "runtime"]} {
            set outerCadence [file dirname $parentOfRoot]
            if {[string equal -nocase [file tail $outerCadence] "Cadence"]} {
                lappend candidateRoots [file dirname $outerCadence]
            }
        }
        lappend candidateRoots $rootDir
    }
    foreach candRoot $candidateRoots {
        if {$candRoot eq ""} {
            continue
        }
        set portableDataFile [file join $candRoot "data" "capture_hover_tooltip.json"]
        if {[file exists $portableDataFile]} {
            return $portableDataFile
        }
        foreach marker {.portable portable.flag portable} {
            if {[file exists [file join $candRoot $marker]]} {
                return $portableDataFile
            }
        }
    }

    # 2. Standard Windows Tauri app_data_dir (%APPDATA%/com.boomflow.desktop/capture_hover_tooltip.json)
    if {[info exists ::env(APPDATA)] && $::env(APPDATA) ne ""} {
        return [file join $::env(APPDATA) "com.boomflow.desktop" "capture_hover_tooltip.json"]
    }

    # 3. Fallback temp bridge dir
    return [file join [::BoomFlowCapture::getBridgeDir] "capture_hover_tooltip.json"]
}

proc ::BoomFlowCapture::applyHoverTooltipConfigJson {jsonText} {
    variable hoverTooltipEnabled
    variable hoverTooltipHeaderStyle
    variable hoverTooltipFields
    variable hoverTooltipSkipEmpty
    variable hoverTooltipEmptyPlaceholder
    variable hoverTooltipMaxValueLength
    variable hoverTooltipMaxLines
    variable hoverTooltipShowAllProps
    variable hoverTooltipDisplayMode
    variable hoverTooltipFixedPanelMode
    variable hoverPopupHostActive
    variable hoverPopupHostLastBeatMs
    variable hoverTooltipConfigPath

    if {[::BoomFlowCapture::jsonHasKey $jsonText "configPath"]} {
        set customPath [string trim [::BoomFlowCapture::hoverJsonGetDecodedString $jsonText "configPath" ""]]
        if {$customPath ne ""} {
            set hoverTooltipConfigPath $customPath
        }
    }

    if {[::BoomFlowCapture::jsonHasKey $jsonText "enabled"]} {
        set hoverTooltipEnabled [::BoomFlowCapture::jsonGetBoolean $jsonText "enabled" $hoverTooltipEnabled]
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "displayMode"]} {
        set modeVal [::BoomFlowCapture::hoverJsonGetDecodedString $jsonText "displayMode" $hoverTooltipDisplayMode]
        set hoverTooltipDisplayMode [::BoomFlowCapture::normalizeHoverDisplayMode $modeVal]
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "fixedPanelMode"]} {
        set hoverTooltipFixedPanelMode [::BoomFlowCapture::jsonGetBoolean $jsonText "fixedPanelMode" $hoverTooltipFixedPanelMode]
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "popupHostActive"]} {
        set hostFlag [::BoomFlowCapture::jsonGetBoolean $jsonText "popupHostActive" $hoverPopupHostActive]
        set hoverPopupHostActive $hostFlag
        if {$hostFlag} {
            set hoverPopupHostLastBeatMs [::BoomFlowCapture::nowMillis]
        }
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "headerStyle"]} {
        set styleVal [::BoomFlowCapture::hoverJsonGetDecodedString $jsonText "headerStyle" $hoverTooltipHeaderStyle]
        set hoverTooltipHeaderStyle [::BoomFlowCapture::normalizeHoverHeaderStyle $styleVal]
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "fields"]} {
        set parsedFields [::BoomFlowCapture::hoverJsonGetStringArray $jsonText "fields" $hoverTooltipFields]
        set hoverTooltipFields [::BoomFlowCapture::normalizeHoverFieldList $parsedFields]
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "skipEmpty"]} {
        set hoverTooltipSkipEmpty [::BoomFlowCapture::jsonGetBoolean $jsonText "skipEmpty" $hoverTooltipSkipEmpty]
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "emptyPlaceholder"]} {
        set placeholder [::BoomFlowCapture::hoverJsonGetDecodedString $jsonText "emptyPlaceholder" "-"]
        set placeholder [string map [list "\r" "" "\n" ""] $placeholder]
        if {[string length $placeholder] > 16} {
            set placeholder [string range $placeholder 0 15]
        }
        set hoverTooltipEmptyPlaceholder $placeholder
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "maxValueLength"]} {
        set maxLen [::BoomFlowCapture::jsonGetInt $jsonText "maxValueLength" $hoverTooltipMaxValueLength]
        if {$maxLen < 0} {
            set maxLen 0
        } elseif {$maxLen > 0 && $maxLen < 16} {
            set maxLen 16
        } elseif {$maxLen > 300} {
            set maxLen 300
        }
        set hoverTooltipMaxValueLength $maxLen
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "maxLines"]} {
        set maxL [::BoomFlowCapture::jsonGetInt $jsonText "maxLines" $hoverTooltipMaxLines]
        if {$maxL < 2} {
            set maxL 2
        } elseif {$maxL > 40} {
            set maxL 40
        }
        set hoverTooltipMaxLines $maxL
    }
    if {[::BoomFlowCapture::jsonHasKey $jsonText "showAllProperties"]} {
        set hoverTooltipShowAllProps [::BoomFlowCapture::jsonGetBoolean $jsonText "showAllProperties" $hoverTooltipShowAllProps]
    }
}

proc ::BoomFlowCapture::isHoverRegisterActionAvailable {} {
    return [expr {[llength [info commands RegisterAction]] > 0 ? 1 : 0}]
}

proc ::BoomFlowCapture::syncHoverTooltipRegistration {} {
    variable hoverTooltipEnabled
    variable hoverTooltipRegistered

    if {![::BoomFlowCapture::isHoverRegisterActionAvailable]} {
        set hoverTooltipRegistered 0
        return 0
    }

    if {[llength [info commands UnregisterAction]] > 0} {
        catch {UnregisterAction "_cdnGetCustomToolTipForPageObjects"}
    }

    if {$hoverTooltipEnabled} {
        set rc [catch {
            RegisterAction "_cdnGetCustomToolTipForPageObjects" \
                "::BoomFlowCapture::hoverTooltipEnabler" \
                "" \
                "::BoomFlowCapture::getCustomTooltipForPageObjects" \
                ""
        } err]
        if {$rc == 0} {
            set hoverTooltipRegistered 1
            return 1
        }
        ::BoomFlowCapture::log "hover tooltip RegisterAction failed: $err"
        set hoverTooltipRegistered 0
        return 0
    }

    set hoverTooltipRegistered 0
    return 1
}

proc ::BoomFlowCapture::loadHoverTooltipConfigFromDisk {{force 0} {syncReg 1}} {
    variable hoverTooltipConfigSig
    variable hoverTooltipLastDiskCheckMs

    set nowMs [::BoomFlowCapture::nowMillis]
    if {!$force && $hoverTooltipLastDiskCheckMs > 0 && ($nowMs - $hoverTooltipLastDiskCheckMs) < 3000} {
        return 0
    }
    set hoverTooltipLastDiskCheckMs $nowMs

    set cfgPath [::BoomFlowCapture::resolveHoverTooltipConfigPath]
    if {$cfgPath eq "" || ![file exists $cfgPath]} {
        return 0
    }

    set sig [::BoomFlowCapture::getFileSignature $cfgPath]
    if {!$force && $sig ne "" && $sig eq $hoverTooltipConfigSig} {
        return 0
    }

    set content ""
    if {[catch {
        set fh [open $cfgPath r]
        fconfigure $fh -encoding utf-8
        set content [read $fh]
        close $fh
    } readErr]} {
        ::BoomFlowCapture::debugLog "hover tooltip config read failed ($cfgPath): $readErr"
        return 0
    }

    set hoverTooltipConfigSig $sig
    if {[string trim $content] eq ""} {
        return 0
    }

    ::BoomFlowCapture::applyHoverTooltipConfigJson $content
    if {$syncReg} {
        ::BoomFlowCapture::syncHoverTooltipRegistration
    }
    return 1
}

proc ::BoomFlowCapture::initHoverTooltip {} {
    set loaded [::BoomFlowCapture::loadHoverTooltipConfigFromDisk 1 1]
    if {!$loaded} {
        ::BoomFlowCapture::syncHoverTooltipRegistration
    }
    catch {::BoomFlowCapture::syncHoverSelectionWatcher}
    return $loaded
}

proc ::BoomFlowCapture::hoverTooltipEnabler {args} {
    variable hoverTooltipEnabled
    # Never invoke UnregisterAction/RegisterAction re-entrantly while Capture's
    # OrTclActionMgr::EvaluatePredicate is actively evaluating this action.
    catch {::BoomFlowCapture::loadHoverTooltipConfigFromDisk 0 0}
    if {$hoverTooltipEnabled} {
        return true
    }
    return false
}

proc ::BoomFlowCapture::isHoverTooltipPartObject {obj} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return 0
    }
    set className [::BoomFlowCapture::getDboClassName $obj]
    if {$className ne ""} {
        if {[regexp -nocase {(Pin|PortInst|Port|Wire|Alias|OffPage|Connector|TitleBlock|Graphic|Comment|Bus|Net|DisplayProp|Arc|Line|Box|Ellipse|Polygon|Polyline|Bezier|BitMap|OleEmbed)} $className]} {
            return 0
        }
        if {[regexp -nocase {^Dbo(PlacedInst|PartInst|CompInst|InstOccurrence)$} $className]} {
            return 1
        }
        if {[regexp -nocase {PartInst(Occ)?$} $className]} {
            return 1
        }
    }

    # Fast type check using shared DboState (avoids per-hover SWIG allocation)
    set status [::BoomFlowCapture::getSharedDboState]
    set objType ""
    foreach typeArgs [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $obj GetObjectType $typeArgs] rc val
        if {$rc == 0 && $val ne ""} {
            set objType $val
            break
        }
    }
    if {$objType ne ""} {
        if {[info exists ::DboBaseObject_PART_INST] && $objType == $::DboBaseObject_PART_INST} {
            return 1
        }
        if {[catch {expr {$objType == 13}} isPart13] == 0 && $isPart13} {
            return 1
        }
    }
    return 0
}

proc ::BoomFlowCapture::resolveHoverPartOccurrence {pObj pSchOcc} {
    if {[::BoomFlowCapture::isNullLike $pObj] || [::BoomFlowCapture::isNullLike $pSchOcc]} {
        return ""
    }
    set status [::BoomFlowCapture::getSharedDboState]

    # Primary: DboInstOccurrence::GetInstOccurrence(pInst, status)
    foreach occArgs [list [list $pObj $status] [list $pObj]] {
        lassign [::BoomFlowCapture::invokeMethod $pSchOcc GetInstOccurrence $occArgs] rc occObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $occObj] && "$occObj" ne "$pObj"} {
            return $occObj
        }
    }

    # Secondary: DboBaseObject::GetObjectOccurrence(pParentSchematicOcc)
    lassign [::BoomFlowCapture::invokeMethod $pObj GetObjectOccurrence [list $pSchOcc]] rc occObj
    if {$rc == 0 && ![::BoomFlowCapture::isNullLike $occObj] && "$occObj" ne "$pObj"} {
        return $occObj
    }

    return ""
}

proc ::BoomFlowCapture::hoverReadPropDirect {obj propName} {
    if {[::BoomFlowCapture::isNullLike $obj] || $propName eq ""} {
        return ""
    }

    lassign [::BoomFlowCapture::makeUntrackedCString $propName] nameCStr nameOwned
    lassign [::BoomFlowCapture::makeUntrackedCString ""] valCStr valOwned

    set extracted ""
    set rc [catch {set retState [$obj GetEffectivePropStringValue $nameCStr $valCStr]}]
    if {$rc == 0} {
        set okFlag 1
        if {![::BoomFlowCapture::isNullLike $retState]} {
            if {[catch {set okVal [$retState OK]}] == 0 && [string is integer -strict $okVal]} {
                set okFlag [expr {$okVal != 0}]
            }
            catch {$retState -delete}
        }
        if {$okFlag} {
            set extracted [::BoomFlowCapture::cstringToString $valCStr]
        }
    }

    ::BoomFlowCapture::deleteUntrackedCString $nameCStr $nameOwned
    ::BoomFlowCapture::deleteUntrackedCString $valCStr $valOwned

    return $extracted
}

proc ::BoomFlowCapture::isHoverReadOnlyPropName {propName} {
    set lowered [string tolower [string trim "$propName"]]
    return [expr {[lsearch -exact {
        "source library"
        "source package"
        "source part"
        "primitive"
        "graphic"
        "occurrence"
        "split part"
        "implementation path"
        "implementation type"
        "id"
    } $lowered] >= 0}]
}

proc ::BoomFlowCapture::isHoverCoreNonDeletableProp {propName} {
    set lowered [string tolower [string trim "$propName"]]
    return [expr {[lsearch -exact {
        "part reference"
        "reference"
        "value"
        "pcb footprint"
    } $lowered] >= 0}]
}

proc ::BoomFlowCapture::hoverCollectEffectivePropsDetailed {obj} {
    set propDict [dict create]
    set readOnlyDict [dict create]
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return [dict create props $propDict readOnly $readOnlyDict]
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set usedEffectiveIter 0

    if {[llength [info commands DboTclHelper_sMakeDboValueType]] > 0 && [llength [info commands DboTclHelper_sMakeInt]] > 0} {
        set iterObj ""
        foreach createArgs [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $obj NewEffectivePropsIter $createArgs] rc candidate
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                set iterObj $candidate
                break
            }
        }

        if {![::BoomFlowCapture::isNullLike $iterObj]} {
            lassign [::BoomFlowCapture::makeUntrackedCString ""] nameCStr nameOwned
            lassign [::BoomFlowCapture::makeUntrackedCString ""] valCStr valOwned
            lassign [::BoomFlowCapture::makeUntrackedDboValueType] propType propTypeOwned
            lassign [::BoomFlowCapture::makeUntrackedInt 0] editablePtr editableOwned

            if {$propType ne "" && $editablePtr ne ""} {
                set guard 0
                while {$guard < 250} {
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
                    set pName [string trim [::BoomFlowCapture::cstringToString $nameCStr]]
                    if {$pName eq ""} {
                        continue
                    }
                    set pVal [::BoomFlowCapture::cstringToString $valCStr]
                    dict set propDict $pName $pVal

                    set isEditable 1
                    if {[llength [info commands DboTclHelper_sGetInt]] > 0} {
                        if {[catch {set edVal [DboTclHelper_sGetInt $editablePtr]}] == 0 && [string is integer -strict $edVal]} {
                            set isEditable [expr {$edVal != 0}]
                        }
                    }
                    if {!$isEditable || [::BoomFlowCapture::isHoverReadOnlyPropName $pName]} {
                        dict set readOnlyDict $pName 1
                    }
                }
            }

            catch {delete_DboEffectivePropsIter $iterObj}
            catch {$iterObj -delete}
            ::BoomFlowCapture::deleteUntrackedCString $nameCStr $nameOwned
            ::BoomFlowCapture::deleteUntrackedCString $valCStr $valOwned
            ::BoomFlowCapture::deleteUntrackedInt $editablePtr $editableOwned
            ::BoomFlowCapture::deleteUntrackedDboValueType $propType $propTypeOwned
        }
    }

    if {!$usedEffectiveIter} {
        foreach createMethod {NewUserPropsIter NewPropsIter} {
            lassign [::BoomFlowCapture::invokeMethod $obj $createMethod [list $status]] createRc iterObj
            if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
                continue
            }
            set guard 0
            while {$guard < 200} {
                incr guard
                set propObj ""
                foreach nextMethod {NextUserProp NextProp Next} {
                    lassign [::BoomFlowCapture::invokeMethod $iterObj $nextMethod [list $status]] nextRc candidate
                    if {$nextRc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                        set propObj $candidate
                        break
                    }
                }
                if {[::BoomFlowCapture::isNullLike $propObj]} {
                    break
                }
                set pName [::BoomFlowCapture::tryGetTextByMethod $propObj GetName]
                if {$pName eq ""} {
                    continue
                }
                set pVal [::BoomFlowCapture::tryGetTextByMethod $propObj GetStringValue]
                if {![dict exists $propDict $pName] || [dict get $propDict $pName] eq ""} {
                    dict set propDict $pName $pVal
                }
                if {[::BoomFlowCapture::isHoverReadOnlyPropName $pName]} {
                    dict set readOnlyDict $pName 1
                }
            }
            catch {delete_DboUserPropsIter $iterObj}
            catch {$iterObj -delete}
            break
        }
    }

    return [dict create props $propDict readOnly $readOnlyDict]
}

proc ::BoomFlowCapture::hoverCollectAllEffectiveProps {obj} {
    set detailed [::BoomFlowCapture::hoverCollectEffectivePropsDetailed $obj]
    return [dict get $detailed props]
}

proc ::BoomFlowCapture::isHoverInternalNoiseProp {propName} {
    set lowered [string tolower [string trim "$propName"]]
    return [expr {[lsearch -exact {
        "id"
        "primitive"
        "graphic"
        "occurrence"
        "split part"
        "color"
        "implementation path"
        "implementation type"
        "implementation"
        "location x-coordinate"
        "location y-coordinate"
    } $lowered] >= 0}]
}

proc ::BoomFlowCapture::formatHoverPropValue {rawVal maxLen} {
    set text [string map [list "\r\n" " " "\r" " " "\n" " " "\t" " "] "$rawVal"]
    regsub -all {[ ]{2,}} $text " " text
    set text [string trim $text]
    if {$maxLen > 0 && [string length $text] > $maxLen} {
        if {$maxLen <= 3} {
            set text [string range $text 0 [expr {$maxLen - 1}]]
        } else {
            set text "[string range $text 0 [expr {$maxLen - 4}]]..."
        }
    }
    return $text
}

proc ::BoomFlowCapture::buildHoverTooltipTextForPart {pObj pSchOcc pName} {
    variable hoverTooltipHeaderStyle
    variable hoverTooltipFields
    variable hoverTooltipSkipEmpty
    variable hoverTooltipEmptyPlaceholder
    variable hoverTooltipMaxValueLength
    variable hoverTooltipMaxLines
    variable hoverTooltipShowAllProps

    set cleanName [string trim "$pName"]
    set occObj [::BoomFlowCapture::resolveHoverPartOccurrence $pObj $pSchOcc]

    # Phase 1: Fast direct property lookup for configured fields
    array set resolvedVals {}
    set missingFields {}
    foreach field $hoverTooltipFields {
        set val ""
        if {$occObj ne ""} {
            set val [::BoomFlowCapture::hoverReadPropDirect $occObj $field]
        }
        if {$val eq ""} {
            set val [::BoomFlowCapture::hoverReadPropDirect $pObj $field]
        }
        set resolvedVals($field) $val
        if {$val eq ""} {
            lappend missingFields $field
        }
    }

    # Phase 2: Only iterate all effective properties when needed (case mismatch fallback or showAllProperties)
    set allPropsDict [dict create]
    set needFullScan [expr {$hoverTooltipShowAllProps || [llength $missingFields] > 0}]
    if {$needFullScan} {
        set partProps [::BoomFlowCapture::hoverCollectAllEffectiveProps $pObj]
        set occProps [dict create]
        if {$occObj ne ""} {
            set occProps [::BoomFlowCapture::hoverCollectAllEffectiveProps $occObj]
        }
        # Merge: instance props first, occurrence props override non-empty values
        set allPropsDict $partProps
        dict for {ok ov} $occProps {
            if {$ov ne "" || ![dict exists $allPropsDict $ok]} {
                dict set allPropsDict $ok $ov
            }
        }

        # Build case-insensitive lookup table
        array set lowerMap {}
        dict for {k v} $allPropsDict {
            set lk [string tolower [string trim "$k"]]
            if {$lk ne "" && (![info exists lowerMap($lk)] || $lowerMap($lk) eq "")} {
                set lowerMap($lk) $v
            }
        }
        foreach field $missingFields {
            set lf [string tolower [string trim "$field"]]
            if {[info exists lowerMap($lf)] && $lowerMap($lf) ne ""} {
                set resolvedVals($field) $lowerMap($lf)
            }
        }
    }

    # Phase 3: Format final multi-line tooltip text
    set lines {}
    if {$hoverTooltipHeaderStyle eq "banner"} {
        if {$cleanName ne ""} {
            if {[string index $cleanName 0] eq "\[" && [string index $cleanName end] eq "\]"} {
                lappend lines "==== $cleanName ===="
            } else {
                lappend lines "==== \[$cleanName \] ===="
            }
        }
    } elseif {$hoverTooltipHeaderStyle eq "default"} {
        if {$cleanName ne ""} {
            lappend lines $cleanName
        }
    }

    set bodyCount 0
    set emittedLower {}
    foreach field $hoverTooltipFields {
        if {$bodyCount >= $hoverTooltipMaxLines} {
            break
        }
        set rawVal ""
        if {[info exists resolvedVals($field)]} {
            set rawVal $resolvedVals($field)
        }
        set fmtVal [::BoomFlowCapture::formatHoverPropValue $rawVal $hoverTooltipMaxValueLength]
        lappend emittedLower [string tolower [string trim "$field"]]
        if {$fmtVal eq ""} {
            if {$hoverTooltipSkipEmpty} {
                continue
            }
            set fmtVal $hoverTooltipEmptyPlaceholder
        }
        lappend lines "${field}: ${fmtVal}"
        incr bodyCount
    }

    if {$hoverTooltipShowAllProps && $bodyCount < $hoverTooltipMaxLines} {
        set extraKeys {}
        dict for {k v} $allPropsDict {
            set cleanKey [string trim "$k"]
            if {$cleanKey eq ""} {
                continue
            }
            set lk [string tolower $cleanKey]
            if {[lsearch -exact $emittedLower $lk] >= 0} {
                continue
            }
            if {[::BoomFlowCapture::isHoverInternalNoiseProp $cleanKey]} {
                continue
            }
            set fmtExtra [::BoomFlowCapture::formatHoverPropValue $v $hoverTooltipMaxValueLength]
            if {$fmtExtra eq ""} {
                continue
            }
            lappend extraKeys [list $cleanKey $fmtExtra]
        }
        set sortedExtra [lsort -dictionary -index 0 $extraKeys]
        foreach pair $sortedExtra {
            if {$bodyCount >= $hoverTooltipMaxLines} {
                break
            }
            set ek [lindex $pair 0]
            set ev [lindex $pair 1]
            lappend lines "${ek}: ${ev}"
            incr bodyCount
        }
    }

    if {[llength $lines] == 0} {
        return $pName
    }
    return [::BoomFlowCapture::joinHoverTooltipLinesBounded $lines $pName]
}

proc ::BoomFlowCapture::hoverSystemByteLength {text} {
    set byteLen [string length $text]
    if {[catch {set encoded [encoding convertto $text]}] == 0} {
        set byteLen [string length $encoded]
    }
    return $byteLen
}

proc ::BoomFlowCapture::joinHoverTooltipLinesBounded {lines fallback} {
    # Capture 17.2's COrSchematicView skips UpdateTipText when strlen > 1024 bytes.
    # Keep assembled text safely under 980 system-codepage bytes and use CRLF for Win32 CToolTipCtrl.
    set maxBytes 980
    set sep "\r\n"
    set out ""
    foreach line $lines {
        set candidate [expr {$out eq "" ? $line : "${out}${sep}${line}"}]
        if {[::BoomFlowCapture::hoverSystemByteLength $candidate] <= $maxBytes} {
            set out $candidate
        } else {
            if {$out eq ""} {
                set out [string range $line 0 240]
            } else {
                set withEllipsis "${out}${sep}..."
                if {[::BoomFlowCapture::hoverSystemByteLength $withEllipsis] <= $maxBytes} {
                    set out $withEllipsis
                }
            }
            break
        }
    }
    if {$out eq ""} {
        return $fallback
    }
    return $out
}

proc ::BoomFlowCapture::getHoverPartIdFast {partObj} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return ""
    }
    set status [::BoomFlowCapture::getSharedDboState]
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetId $status] rc objId
    if {$rc == 0} {
        set cleaned [string trim "$objId"]
        if {$cleaned ne "" && ![::BoomFlowCapture::isNullLike $cleaned]} {
            return $cleaned
        }
    }
    return ""
}

proc ::BoomFlowCapture::getHoverPartOccurrenceCount {partObj} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return 0
    }
    set status [::BoomFlowCapture::getSharedDboState]
    foreach args [list [list] [list $status]] {
        lassign [::BoomFlowCapture::invokeMethod $partObj GetOccurrencesCount $args] rc val
        if {$rc == 0 && [string is integer -strict $val] && $val >= 0} {
            return [expr {int($val)}]
        }
    }
    return 0
}

proc ::BoomFlowCapture::getHoverSchClickSeq {} {
    variable hoverSchClickSeq
    if {[info exists hoverSchClickSeq] && [string is integer -strict $hoverSchClickSeq] && $hoverSchClickSeq > 0} {
        return $hoverSchClickSeq
    }
    return 0
}

proc ::BoomFlowCapture::buildHoverPartSnapshotJson {pObj occObj pageObj defaultHeader} {
    set status [::BoomFlowCapture::getSharedDboState]
    set objectId [::BoomFlowCapture::getHoverPartIdFast $pObj]

    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $pObj GetOwner $status] oRc ownerCandidate
        if {$oRc == 0 && ![::BoomFlowCapture::isNullLike $ownerCandidate]} {
            set pageObj $ownerCandidate
        }
    }
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        set pageObj [::BoomFlowCapture::getActivePageObject]
    }
    set pageName ""
    if {![::BoomFlowCapture::isNullLike $pageObj]} {
        set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
    }

    set partDetailed [::BoomFlowCapture::hoverCollectEffectivePropsDetailed $pObj]
    set mergedProps [dict get $partDetailed props]
    set readOnlyMap [dict get $partDetailed readOnly]

    set occCount [::BoomFlowCapture::getHoverPartOccurrenceCount $pObj]
    set hasOccurrence [expr {$occCount > 1 ? 1 : 0}]
    if {![::BoomFlowCapture::isNullLike $occObj]} {
        set occDetailed [::BoomFlowCapture::hoverCollectEffectivePropsDetailed $occObj]
        set occProps [dict get $occDetailed props]
        set occRo [dict get $occDetailed readOnly]
        dict for {ok ov} $occProps {
            if {$ov ne "" || ![dict exists $mergedProps $ok]} {
                dict set mergedProps $ok $ov
            }
        }
        dict for {rk rv} $occRo {
            if {$rv} {
                dict set readOnlyMap $rk 1
            }
        }
    }

    set refdes ""
    if {![::BoomFlowCapture::isNullLike $occObj]} {
        set refdes [::BoomFlowCapture::hoverReadPropDirect $occObj "Part Reference"]
    }
    if {$refdes eq ""} {
        set refdes [::BoomFlowCapture::resolvePartRefdesLightweight $pObj]
    }
    if {$refdes eq "" && [dict exists $mergedProps "Part Reference"]} {
        set refdes [dict get $mergedProps "Part Reference"]
    }

    set value ""
    if {[dict exists $mergedProps "Value"]} {
        set value [dict get $mergedProps "Value"]
    }
    if {$value eq ""} {
        set value [::BoomFlowCapture::hoverReadPropDirect $pObj "Value"]
    }

    set cleanHeader [string trim "$defaultHeader"]
    if {$cleanHeader eq "" && $refdes ne ""} {
        if {$value ne ""} {
            set cleanHeader "\[/${refdes} Value: ${value} Ref: ${refdes} \]"
        } else {
            set cleanHeader "\[/${refdes} Ref: ${refdes} \]"
        }
    }

    set propPairs {}
    set roItems {}
    dict for {k v} $mergedProps {
        set cleanKey [string trim "$k"]
        if {$cleanKey eq "" || [::BoomFlowCapture::isHoverInternalNoiseProp $cleanKey]} {
            continue
        }
        lappend propPairs $cleanKey [::BoomFlowCapture::jsonString $v]
        if {[dict exists $readOnlyMap $cleanKey] || [::BoomFlowCapture::isHoverReadOnlyPropName $cleanKey]} {
            lappend roItems [::BoomFlowCapture::jsonString $cleanKey]
        }
    }

    set occObj [::BoomFlowCapture::castToInstOccurrence $occObj]
    set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
    set hierPath ""
    if {![::BoomFlowCapture::isNullLike $occObj]} {
        lassign [::BoomFlowCapture::invokeMethod $occObj GetParent [list]] pRc parentObj
        if {$pRc == 0 && ![::BoomFlowCapture::isNullLike $parentObj]} {
            set parentOcc [::BoomFlowCapture::castToInstOccurrence $parentObj]
            foreach m {GetHierPathName GetRefPathName GetPathName} {
                set cand [::BoomFlowCapture::tryGetTextByMethod $parentOcc $m]
                if {$cand ne ""} {
                    set hierPath [::BoomFlowCapture::normalizeHierPath $cand]
                    break
                }
            }
        }
    }

    set schClickSeq [::BoomFlowCapture::getHoverSchClickSeq]

    return [::BoomFlowCapture::jsonObject [list \
        "objectId" [::BoomFlowCapture::jsonString $objectId] \
        "occId" [::BoomFlowCapture::jsonString $occId] \
        "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
        "refdes" [::BoomFlowCapture::jsonString $refdes] \
        "value" [::BoomFlowCapture::jsonString $value] \
        "pageName" [::BoomFlowCapture::jsonString $pageName] \
        "defaultHeader" [::BoomFlowCapture::jsonString $cleanHeader] \
        "hasOccurrence" [expr {$hasOccurrence ? "true" : "false"}] \
        "occurrenceCount" $occCount \
        "properties" [::BoomFlowCapture::jsonObject $propPairs] \
        "readOnlyProps" [::BoomFlowCapture::jsonArray $roItems] \
        "schClickSeq" $schClickSeq \
    ]]
}

proc ::BoomFlowCapture::emitHoverPartPopupEvent {pObj pSchOcc pName} {
    variable hoverLastEmitKey
    variable hoverLastEmitMs
    variable hoverLastPartObj
    variable hoverLastOccObj
    variable hoverLastPageObj
    variable hoverLastObjectId
    variable hoverLastRefdes

    set occObj [::BoomFlowCapture::resolveHoverPartOccurrence $pObj $pSchOcc]
    set status [::BoomFlowCapture::getSharedDboState]
    set pageObj ""
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $pObj GetOwner $status] oRc ownerCandidate
    if {$oRc == 0 && ![::BoomFlowCapture::isNullLike $ownerCandidate]} {
        set pageObj $ownerCandidate
    }
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        set pageObj [::BoomFlowCapture::getActivePageObject]
    }

    set objectId [::BoomFlowCapture::getHoverPartIdFast $pObj]
    set emitKey [expr {$objectId ne "" ? $objectId : "$pObj"}]
    set nowMs [::BoomFlowCapture::nowMillis]

    set hoverLastPartObj $pObj
    set hoverLastOccObj $occObj
    set hoverLastPageObj $pageObj
    set hoverLastObjectId $objectId

    # Throttle repeated identical Capture tooltip polls while cursor stays on the same part
    if {$emitKey eq $hoverLastEmitKey && ($nowMs - $hoverLastEmitMs) < 220} {
        return 1
    }

    set payloadJson [::BoomFlowCapture::buildHoverPartSnapshotJson $pObj $occObj $pageObj $pName]
    set hoverLastRefdes [::BoomFlowCapture::hoverJsonGetDecodedString $payloadJson "refdes" ""]
    set sent [::BoomFlowCapture::emitEvent "capture.hover.part" $payloadJson]
    if {$sent} {
        set hoverLastEmitKey $emitKey
        set hoverLastEmitMs $nowMs
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::resolveSingleSelectedHoverPart {} {
    if {[llength [info commands GetSelectedObjects]] == 0} {
        return [list "" "" "" ""]
    }
    if {[catch {set rawSel [GetSelectedObjects]}] != 0} {
        return [list "" "" "" ""]
    }
    if {[llength $rawSel] == 0} {
        return [list "" "" "" ""]
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set matchedPart ""
    set matchedOcc ""
    set matchedKey ""
    set partCount 0

    foreach selObj $rawSel {
        if {[::BoomFlowCapture::isNullLike $selObj]} {
            continue
        }

        set candidatePart ""
        set candidateOcc ""
        set className [::BoomFlowCapture::getDboClassName $selObj]

        if {[string equal -nocase $className "DboInstOccurrence"]} {
            set candidateOcc $selObj
            foreach m {GetInst GetPartInst GetPlacedInst GetObject} {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $selObj $m $status] rc instObj
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $instObj]} {
                    set candidatePart $instObj
                    break
                }
            }
            if {$candidatePart eq ""} {
                set candidatePart $selObj
            }
        } elseif {[::BoomFlowCapture::isHoverTooltipPartObject $selObj]} {
            set candidatePart $selObj
        } elseif {[regexp -nocase {DisplayProp} $className]} {
            # Clicking a component RefDes/Value label selects DboDisplayProp; promote to owning part
            lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $selObj GetOwner $status] rc ownerObj
            if {$rc == 0 && [::BoomFlowCapture::isHoverTooltipPartObject $ownerObj]} {
                set candidatePart $ownerObj
            } else {
                return [list "" "" "" ""]
            }
        } else {
            # Non-part object selected (wire, net alias, port, marquee with wires, etc.)
            return [list "" "" "" ""]
        }

        if {[::BoomFlowCapture::isNullLike $candidatePart]} {
            return [list "" "" "" ""]
        }

        set objId [::BoomFlowCapture::getHoverPartIdFast $candidatePart]
        set key [expr {$objId ne "" ? $objId : "$candidatePart"}]

        if {$partCount == 0} {
            set matchedPart $candidatePart
            set matchedOcc $candidateOcc
            set matchedKey $key
            set partCount 1
        } elseif {$key ne $matchedKey} {
            # Ignore multi-component marquee selection in single-click fixed panel mode
            return [list "" "" "" ""]
        } elseif {$matchedOcc eq "" && $candidateOcc ne ""} {
            set matchedOcc $candidateOcc
        }
    }

    if {$partCount != 1 || [::BoomFlowCapture::isNullLike $matchedPart]} {
        return [list "" "" "" ""]
    }

    set pageObj ""
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $matchedPart GetOwner $status] oRc ownerCandidate
    if {$oRc == 0 && ![::BoomFlowCapture::isNullLike $ownerCandidate]} {
        set pageObj $ownerCandidate
    }
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        set pageObj [::BoomFlowCapture::getActivePageObject]
    }

    # Resolve the active SchematicView's Occurrence (yellow column) when clicking a part in fixed-panel mode
    if {[::BoomFlowCapture::isNullLike $matchedOcc]} {
        set activeDesign ""
        if {[info exists ::DboSession_s_pDboSession] && ![::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
            set activeDesign [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
        }
        set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $activeDesign $pageObj $status]
        set matchedOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $matchedPart $activeSchOcc $status]
    }
    set occId [::BoomFlowCapture::getOccurrenceIdSafe $matchedOcc $status]
    if {$occId ne ""} {
        set matchedKey "occ:$occId"
    }

    return [list $matchedPart $matchedOcc $pageObj $matchedKey]
}

proc ::BoomFlowCapture::shouldRunHoverSelectionWatcher {} {
    variable hoverTooltipEnabled
    variable hoverTooltipDisplayMode
    variable hoverTooltipFixedPanelMode

    if {!$hoverTooltipEnabled} {
        return 0
    }
    if {$hoverTooltipDisplayMode ne "popup"} {
        return 0
    }
    if {!$hoverTooltipFixedPanelMode} {
        return 0
    }
    if {![::BoomFlowCapture::isHoverPopupHostAlive]} {
        return 0
    }
    return 1
}

proc ::BoomFlowCapture::cancelHoverSelectionWatcher {} {
    variable hoverSelectPollTimerId
    if {$hoverSelectPollTimerId ne ""} {
        catch {after cancel $hoverSelectPollTimerId}
        set hoverSelectPollTimerId ""
    }
}

proc ::BoomFlowCapture::syncHoverSelectionWatcher {} {
    variable hoverLastSelectedKey

    # Cancel any legacy 140ms polling timer left over from an older hot-reloaded version.
    ::BoomFlowCapture::cancelHoverSelectionWatcher
    if {[llength [info procs ::BoomFlowCapture::pollHoverSelectionChange]] > 0} {
        catch {rename ::BoomFlowCapture::pollHoverSelectionChange ""}
    }

    if {[::BoomFlowCapture::shouldRunHoverSelectionWatcher]} {
        if {[llength [info procs ::BoomFlowCapture::registerNativeEventHooks]] > 0} {
            catch {::BoomFlowCapture::registerNativeEventHooks}
        }
        # Capture current selection key silently so stale selection does not auto-pop
        # before a fresh user click; native _cdnOrSchViewCmdComplete pushes every click.
        catch {
            lassign [::BoomFlowCapture::resolveSingleSelectedHoverPart] _p _o _pg curKey
            set hoverLastSelectedKey $curKey
        }
    } else {
        set hoverLastSelectedKey ""
    }
}

proc ::BoomFlowCapture::handleNativeSelectionForHoverPanel {{reason ""} {cmdName ""} {selectionChanged 1}} {
    variable hoverLastSelectedKey
    variable hoverLastPartObj
    variable hoverLastOccObj
    variable hoverLastPageObj
    variable hoverLastObjectId
    variable hoverLastRefdes

    if {![::BoomFlowCapture::shouldRunHoverSelectionWatcher]} {
        set hoverLastSelectedKey ""
        return 0
    }

    set emitted 0
    catch {
        lassign [::BoomFlowCapture::resolveSingleSelectedHoverPart] partObj occObj pageObj selKey
        if {$selKey eq ""} {
            set hadSelected [expr {$hoverLastSelectedKey ne ""}]
            set hoverLastSelectedKey ""
            set isClickCmd [expr {$reason eq "sch_cmd" && ($cmdName eq "OnLButtonUp" || $cmdName eq "OnRButtonUp")}]
            if {$hadSelected || $isClickCmd || $selectionChanged} {
                set schClickSeq [::BoomFlowCapture::getHoverSchClickSeq]
                set clearPayload [::BoomFlowCapture::jsonObject [list \
                    "reason" [::BoomFlowCapture::jsonString $reason] \
                    "cmd" [::BoomFlowCapture::jsonString $cmdName] \
                    "schClickSeq" $schClickSeq \
                ]]
                set emitted [::BoomFlowCapture::emitEvent "capture.select.cleared" $clearPayload]
            }
        } elseif {$selKey ne $hoverLastSelectedKey || ($reason eq "sch_cmd" && $cmdName eq "OnLButtonUp")} {
            set hoverLastSelectedKey $selKey
            set hoverLastPartObj $partObj
            set hoverLastOccObj $occObj
            set hoverLastPageObj $pageObj
            set hoverLastObjectId [::BoomFlowCapture::getHoverPartIdFast $partObj]
            set payloadJson [::BoomFlowCapture::buildHoverPartSnapshotJson $partObj $occObj $pageObj ""]
            set hoverLastRefdes [::BoomFlowCapture::hoverJsonGetDecodedString $payloadJson "refdes" ""]
            set emitted [::BoomFlowCapture::emitEvent "capture.select.part" $payloadJson]
        }
    }
    return $emitted
}

proc ::BoomFlowCapture::getSelectedHoverPartJson {{paramsJson "{}"}} {
    variable hoverLastSelectedKey
    variable hoverLastPartObj
    variable hoverLastOccObj
    variable hoverLastPageObj
    variable hoverLastObjectId
    variable hoverLastRefdes

    set schClickSeq [::BoomFlowCapture::getHoverSchClickSeq]

    lassign [::BoomFlowCapture::resolveSingleSelectedHoverPart] partObj occObj pageObj selKey
    if {$selKey eq "" || [::BoomFlowCapture::isNullLike $partObj]} {
        set hoverLastSelectedKey ""
        return [::BoomFlowCapture::jsonObject [list \
            "part" "null" \
            "schClickSeq" $schClickSeq \
        ]]
    }

    set hoverLastSelectedKey $selKey
    set hoverLastPartObj $partObj
    set hoverLastOccObj $occObj
    set hoverLastPageObj $pageObj
    set hoverLastObjectId [::BoomFlowCapture::getHoverPartIdFast $partObj]
    set partJson [::BoomFlowCapture::buildHoverPartSnapshotJson $partObj $occObj $pageObj ""]
    set hoverLastRefdes [::BoomFlowCapture::hoverJsonGetDecodedString $partJson "refdes" ""]
    return [::BoomFlowCapture::jsonObject [list \
        "part" $partJson \
        "schClickSeq" $schClickSeq \
    ]]
}

proc ::BoomFlowCapture::getCustomTooltipForPageObjects {pObj pSchOcc pName} {
    variable hoverTooltipEnabled
    variable hoverTooltipDisplayMode
    variable hoverTooltipFixedPanelMode

    if {!$hoverTooltipEnabled} {
        return $pName
    }

    set rc [catch {
        if {![::BoomFlowCapture::isHoverTooltipPartObject $pObj]} {
            return $pName
        }
        if {$hoverTooltipDisplayMode eq "popup" && [::BoomFlowCapture::isHoverPopupHostAlive]} {
            if {$hoverTooltipFixedPanelMode} {
                # Fixed panel mode: only single-clicking a component updates the property panel.
                return ""
            }
            if {[::BoomFlowCapture::emitHoverPartPopupEvent $pObj $pSchOcc $pName]} {
                # Return empty string so Capture suppresses its duplicate native tooltip via TTM_POP
                return ""
            }
        }
        return [::BoomFlowCapture::buildHoverTooltipTextForPart $pObj $pSchOcc $pName]
    } result]

    if {$rc == 0 || $rc == 2} {
        return $result
    }
    return $pName
}

proc ::BoomFlowCapture::buildHoverTooltipStatusJson {} {
    variable hoverTooltipEnabled
    variable hoverTooltipRegistered
    variable hoverTooltipHeaderStyle
    variable hoverTooltipFields
    variable hoverTooltipSkipEmpty
    variable hoverTooltipEmptyPlaceholder
    variable hoverTooltipMaxValueLength
    variable hoverTooltipMaxLines
    variable hoverTooltipShowAllProps
    variable hoverTooltipDisplayMode
    variable hoverTooltipFixedPanelMode

    set fieldItems {}
    foreach field $hoverTooltipFields {
        lappend fieldItems [::BoomFlowCapture::jsonString $field]
    }
    set cfgPath [::BoomFlowCapture::resolveHoverTooltipConfigPath]
    set hasRegCmd [::BoomFlowCapture::isHoverRegisterActionAvailable]
    set hostAlive [::BoomFlowCapture::isHoverPopupHostAlive]
    set schClickSeq [::BoomFlowCapture::getHoverSchClickSeq]

    return [::BoomFlowCapture::jsonObject [list \
        "enabled" [expr {$hoverTooltipEnabled ? "true" : "false"}] \
        "displayMode" [::BoomFlowCapture::jsonString $hoverTooltipDisplayMode] \
        "fixedPanelMode" [expr {$hoverTooltipFixedPanelMode ? "true" : "false"}] \
        "popupHostActive" [expr {$hostAlive ? "true" : "false"}] \
        "registered" [expr {$hoverTooltipRegistered ? "true" : "false"}] \
        "registerActionAvailable" [expr {$hasRegCmd ? "true" : "false"}] \
        "headerStyle" [::BoomFlowCapture::jsonString $hoverTooltipHeaderStyle] \
        "fields" [::BoomFlowCapture::jsonArray $fieldItems] \
        "skipEmpty" [expr {$hoverTooltipSkipEmpty ? "true" : "false"}] \
        "emptyPlaceholder" [::BoomFlowCapture::jsonString $hoverTooltipEmptyPlaceholder] \
        "maxValueLength" $hoverTooltipMaxValueLength \
        "maxLines" $hoverTooltipMaxLines \
        "showAllProperties" [expr {$hoverTooltipShowAllProps ? "true" : "false"}] \
        "configPath" [::BoomFlowCapture::jsonString $cfgPath] \
        "schClickSeq" $schClickSeq \
    ]]
}

proc ::BoomFlowCapture::setHoverPopupHostStateJson {paramsJson} {
    variable hoverPopupHostActive
    variable hoverPopupHostLastBeatMs
    variable hoverTooltipFixedPanelMode

    set active [::BoomFlowCapture::jsonGetBoolean $paramsJson "active" 1]
    set hoverPopupHostActive $active
    if {$active} {
        set hoverPopupHostLastBeatMs [::BoomFlowCapture::nowMillis]
    } else {
        set hoverPopupHostLastBeatMs 0
    }
    if {[::BoomFlowCapture::jsonHasKey $paramsJson "fixedPanelMode"]} {
        set hoverTooltipFixedPanelMode [::BoomFlowCapture::jsonGetBoolean $paramsJson "fixedPanelMode" $hoverTooltipFixedPanelMode]
    }
    ::BoomFlowCapture::syncHoverSelectionWatcher
    return [::BoomFlowCapture::buildHoverTooltipStatusJson]
}

proc ::BoomFlowCapture::resolveValidatedHoverOcc {partObj pageObj status} {
    variable hoverLastPartObj
    variable hoverLastOccObj
    variable hoverLastPageObj

    if {$hoverLastOccObj eq "" || [::BoomFlowCapture::isNullLike $hoverLastOccObj]} {
        return ""
    }
    if {"$partObj" ne "$hoverLastPartObj" || "$pageObj" ne "$hoverLastPageObj"} {
        return ""
    }
    # Verify the cached occurrence handle still belongs to the live part instance
    # so deleted/rebuilt parts (e.g. after Edit Part -> Update All) never become UAFs.
    set liveOccs [::BoomFlowCapture::getOccurrencesFromObject $partObj $status]
    if {[lsearch -exact $liveOccs $hoverLastOccObj] >= 0} {
        return $hoverLastOccObj
    }
    return ""
}

proc ::BoomFlowCapture::findHoverTargetPartFast {targetObjectId targetRefdes targetPageName {targetOccId ""}} {
    set status [::BoomFlowCapture::getSharedDboState]
    set designObj ""
    if {[info exists ::DboSession_s_pDboSession] && ![::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        set designObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
    }

    # 0. O(1) exact Occurrence ID lookup (safe across hierarchical & multi-channel designs)
    if {$targetOccId ne "" && ![::BoomFlowCapture::isNullLike $designObj]} {
        set occObj [::BoomFlowCapture::getOccurrenceById $designObj $targetOccId $status]
        if {![::BoomFlowCapture::isNullLike $occObj]} {
            set pObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]
            if {![::BoomFlowCapture::isNullLike $pObj]} {
                set pgObj [::BoomFlowCapture::getOwnerObject $pObj]
                if {[::BoomFlowCapture::isNullLike $pgObj]} {
                    set pgObj [::BoomFlowCapture::getActivePageObject]
                }
                return [list $pObj $occObj $pgObj]
            }
        }
    }

    # 1. Live active page scan (never dereference cached raw SWIG pointers directly)
    set activePage [::BoomFlowCapture::getActivePageObject]
    set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePage $status]
    if {![::BoomFlowCapture::isNullLike $activePage]} {
        set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $activePage $status "hoverEditActivePage" 0]
        foreach p $pageParts {
            set pid [::BoomFlowCapture::getHoverPartIdFast $p]
            if {$targetObjectId ne "" && $pid eq $targetObjectId} {
                set validOcc [::BoomFlowCapture::resolveValidatedHoverOcc $p $activePage $status]
                if {[::BoomFlowCapture::isNullLike $validOcc]} {
                    set validOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $p $activeSchOcc $status]
                }
                return [list $p $validOcc $activePage]
            }
        }
        if {$targetRefdes ne ""} {
            foreach p $pageParts {
                set occCand [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $p $activeSchOcc $status]
                set pref [::BoomFlowCapture::resolvePartRefdesEffective $p $occCand 1]
                if {[string equal -nocase $pref $targetRefdes]} {
                    set validOcc [::BoomFlowCapture::resolveValidatedHoverOcc $p $activePage $status]
                    if {[::BoomFlowCapture::isNullLike $validOcc]} {
                        set validOcc $occCand
                    }
                    return [list $p $validOcc $activePage]
                }
            }
        }
    }

    # 2. Full active hierarchy fallback (Root + sub-schematics + reused channels)
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
        foreach hPage $hierPages {
            set pgObj [dict get $hPage pageObj]
            set pgName [dict get $hPage rawPageName]
            set sOcc [dict get $hPage schOcc]
            if {$targetPageName ne "" && $targetObjectId eq "" && $targetOccId eq "" && ![string equal -nocase $pgName $targetPageName]} {
                continue
            }
            set pgParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pgObj $status "hoverEditPageParts" 0]
            foreach p $pgParts {
                set occCand [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $p $sOcc $status]
                set pid [::BoomFlowCapture::getHoverPartIdFast $p]
                if {$targetObjectId ne "" && $pid eq $targetObjectId} {
                    set validOcc [::BoomFlowCapture::resolveValidatedHoverOcc $p $pgObj $status]
                    if {[::BoomFlowCapture::isNullLike $validOcc]} {
                        set validOcc $occCand
                    }
                    return [list $p $validOcc $pgObj]
                }
                if {$targetRefdes ne ""} {
                    set pref [::BoomFlowCapture::resolvePartRefdesEffective $p $occCand 1]
                    if {[string equal -nocase $pref $targetRefdes]} {
                        set validOcc [::BoomFlowCapture::resolveValidatedHoverOcc $p $pgObj $status]
                        if {[::BoomFlowCapture::isNullLike $validOcc]} {
                            set validOcc $occCand
                        }
                        return [list $p $validOcc $pgObj]
                    }
                }
            }
        }
    }

    return [list "" "" ""]
}

proc ::BoomFlowCapture::updateHoverPartPropertyJson {paramsJson} {
    variable hoverLastEmitKey
    variable hoverLastEmitMs

    set targetObjectId [string trim [::BoomFlowCapture::hoverJsonGetDecodedString $paramsJson "objectId" ""]]
    set targetOccId [string trim [::BoomFlowCapture::hoverJsonGetDecodedString $paramsJson "occId" ""]]
    set targetRefdes [string trim [::BoomFlowCapture::hoverJsonGetDecodedString $paramsJson "refdes" ""]]
    set targetPageName [string trim [::BoomFlowCapture::hoverJsonGetDecodedString $paramsJson "pageName" ""]]
    set propName [string trim [::BoomFlowCapture::hoverJsonGetDecodedString $paramsJson "propName" ""]]
    set propValue [::BoomFlowCapture::hoverJsonGetDecodedString $paramsJson "propValue" ""]
    set deleteFlag [::BoomFlowCapture::jsonGetBoolean $paramsJson "delete" 0]

    if {$propName eq ""} {
        return -code error "Property name is required."
    }
    if {[::BoomFlowCapture::isHoverReadOnlyPropName $propName]} {
        return -code error "Property '$propName' is read-only and cannot be modified."
    }
    if {$deleteFlag && [::BoomFlowCapture::isHoverCoreNonDeletableProp $propName]} {
        return -code error "Core property '$propName' cannot be deleted."
    }

    lassign [::BoomFlowCapture::findHoverTargetPartFast $targetObjectId $targetRefdes $targetPageName $targetOccId] partObj occObj pageObj
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return -code error "Target component was not found in the active schematic."
    }

    set status [::BoomFlowCapture::getSharedDboState]
    if {$deleteFlag} {
        set ok [::BoomFlowCapture::deletePartPropertySmart $partObj $occObj $propName $status]
    } else {
        set ok [::BoomFlowCapture::setPartPropertySmart $partObj $occObj $propName $propValue $status]
    }

    if {!$ok} {
        if {$deleteFlag} {
            return -code error "Failed to delete property '$propName'."
        }
        return -code error "Failed to update property '$propName'."
    }

    catch {$partObj MarkModified [::BoomFlowCapture::getSharedDboState]}
    catch {$partObj MarkModified}
    if {![::BoomFlowCapture::isNullLike $pageObj]} {
        catch {DboTclHelper_sEvalPage $pageObj}
    }
    if {[llength [info commands ZoomRedraw]] > 0} {
        catch {ZoomRedraw}
    } elseif {[llength [info commands Menu]] > 0} {
        catch {Menu "View::Zoom::Redraw"}
    }

    # Reset emit throttle so next hover reflects fresh state immediately
    set hoverLastEmitKey ""
    set hoverLastEmitMs 0

    set partJson [::BoomFlowCapture::buildHoverPartSnapshotJson $partObj $occObj $pageObj ""]
    return [::BoomFlowCapture::jsonObject [list \
        "updated" "true" \
        "deleted" [expr {$deleteFlag ? "true" : "false"}] \
        "propName" [::BoomFlowCapture::jsonString $propName] \
        "propValue" [::BoomFlowCapture::jsonString $propValue] \
        "part" $partJson \
    ]]
}

proc ::BoomFlowCapture::getHoverTooltipStatusJson {{paramsJson "{}"}} {
    catch {::BoomFlowCapture::loadHoverTooltipConfigFromDisk 0}
    return [::BoomFlowCapture::buildHoverTooltipStatusJson]
}

proc ::BoomFlowCapture::setHoverTooltipConfigJson {paramsJson} {
    variable hoverTooltipConfigSig
    variable hoverTooltipLastDiskCheckMs

    ::BoomFlowCapture::applyHoverTooltipConfigJson $paramsJson
    ::BoomFlowCapture::syncHoverTooltipRegistration
    ::BoomFlowCapture::syncHoverSelectionWatcher

    # Sync disk signature so the periodic check won't re-read what BoomFlow just pushed
    set cfgPath [::BoomFlowCapture::resolveHoverTooltipConfigPath]
    if {$cfgPath ne "" && [file exists $cfgPath]} {
        set hoverTooltipConfigSig [::BoomFlowCapture::getFileSignature $cfgPath]
    }
    set hoverTooltipLastDiskCheckMs [::BoomFlowCapture::nowMillis]

    return [::BoomFlowCapture::buildHoverTooltipStatusJson]
}

proc ::BoomFlowCapture::getHoverTooltipAvailablePropsJson {{paramsJson "{}"}} {
    set scope [string tolower [string trim [::BoomFlowCapture::jsonGetString $paramsJson "scope" "page"]]]
    if {$scope ne "design"} {
        set scope "page"
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set designName ""
    set activePageName ""
    set partObjs {}
    set samplePartObj ""

    # Prefer a currently selected part on the active page for the live preview sample
    if {[llength [info commands GetSelectedObjects]] > 0} {
        if {[catch {set selObjs [GetSelectedObjects]}] == 0} {
            foreach selObj $selObjs {
                if {[::BoomFlowCapture::isHoverTooltipPartObject $selObj]} {
                    set samplePartObj $selObj
                    break
                }
            }
        }
    }

    set activePage [::BoomFlowCapture::getActivePageObject]
    if {![::BoomFlowCapture::isNullLike $activePage]} {
        set activePageName [::BoomFlowCapture::tryGetObjectName $activePage]
    }

    set activeDesign ""
    if {[info exists ::DboSession_s_pDboSession] && ![::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        set activeDesign [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
        if {![::BoomFlowCapture::isNullLike $activeDesign]} {
            set designName [::BoomFlowCapture::tryGetObjectName $activeDesign]
        }
    }

    set maxScanParts [expr {$scope eq "design" ? 300 : 180}]

    if {$scope eq "page" && ![::BoomFlowCapture::isNullLike $activePage]} {
        set partObjs [::BoomFlowCapture::getPhysicalPartObjectsFromPage $activePage $status "hoverPropsPage" $maxScanParts]
    }

    if {[llength $partObjs] == 0 && ![::BoomFlowCapture::isNullLike $activeDesign]} {
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $activeDesign $status 1]
        set seenScanPages [dict create]
        foreach hPage $hierPages {
            set pgObj [dict get $hPage pageObj]
            set pgKey [string trim "$pgObj"]
            if {$pgKey eq "" || [dict exists $seenScanPages $pgKey]} {
                continue
            }
            dict set seenScanPages $pgKey 1
            set remaining [expr {$maxScanParts - [llength $partObjs]}]
            if {$remaining <= 0} {
                break
            }
            set pgParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pgObj $status "hoverPropsScan" $remaining]
            foreach po $pgParts {
                lappend partObjs $po
            }
            if {[llength $partObjs] >= $maxScanParts} {
                break
            }
        }
    }

    if {$samplePartObj ne "" && [lsearch -exact $partObjs $samplePartObj] < 0} {
        set partObjs [linsert $partObjs 0 $samplePartObj]
    }
    if {$samplePartObj eq "" && [llength $partObjs] > 0} {
        set samplePartObj [lindex $partObjs 0]
    }

    array set propNameMap {}
    set scannedCount 0
    set samplePropsDict [dict create]

    foreach partObj $partObjs {
        if {[::BoomFlowCapture::isNullLike $partObj]} {
            continue
        }
        incr scannedCount
        set pDict [::BoomFlowCapture::hoverCollectAllEffectiveProps $partObj]
        if {"$partObj" eq "$samplePartObj"} {
            set samplePropsDict $pDict
        }
        dict for {k v} $pDict {
            set cleanKey [string trim "$k"]
            if {$cleanKey eq ""} {
                continue
            }
            if {[::BoomFlowCapture::isHoverInternalNoiseProp $cleanKey]} {
                continue
            }
            set lk [string tolower $cleanKey]
            if {![info exists propNameMap($lk)]} {
                set propNameMap($lk) $cleanKey
            }
        }
    }

    # Sort discovered property names cleanly
    set discoveredNames {}
    foreach lk [array names propNameMap] {
        lappend discoveredNames $propNameMap($lk)
    }
    set discoveredNames [lsort -dictionary $discoveredNames]

    set propNameJsonItems {}
    foreach name $discoveredNames {
        lappend propNameJsonItems [::BoomFlowCapture::jsonString $name]
    }

    set sampleJson "null"
    if {$samplePartObj ne ""} {
        set sampleRef [::BoomFlowCapture::resolvePartRefdesLightweight $samplePartObj]
        set sampleVal ""
        if {[dict exists $samplePropsDict "Value"]} {
            set sampleVal [dict get $samplePropsDict "Value"]
        }
        if {$sampleVal eq ""} {
            set sampleVal [::BoomFlowCapture::hoverReadPropDirect $samplePartObj "Value"]
        }
        set defaultHeader ""
        if {$sampleRef ne "" && $sampleVal ne ""} {
            set defaultHeader "/${sampleRef} Value: ${sampleVal} Ref: ${sampleRef}"
        } elseif {$sampleRef ne ""} {
            set defaultHeader "/${sampleRef} Ref: ${sampleRef}"
        }

        set samplePropPairs {}
        dict for {k v} $samplePropsDict {
            set cleanKey [string trim "$k"]
            if {$cleanKey eq "" || [::BoomFlowCapture::isHoverInternalNoiseProp $cleanKey]} {
                continue
            }
            lappend samplePropPairs $cleanKey [::BoomFlowCapture::jsonString $v]
        }

        set sampleJson [::BoomFlowCapture::jsonObject [list \
            "refdes" [::BoomFlowCapture::jsonString $sampleRef] \
            "value" [::BoomFlowCapture::jsonString $sampleVal] \
            "defaultHeader" [::BoomFlowCapture::jsonString $defaultHeader] \
            "properties" [::BoomFlowCapture::jsonObject $samplePropPairs] \
        ]]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "scope" [::BoomFlowCapture::jsonString $scope] \
        "designName" [::BoomFlowCapture::jsonString $designName] \
        "activePageName" [::BoomFlowCapture::jsonString $activePageName] \
        "scannedParts" $scannedCount \
        "propertyNames" [::BoomFlowCapture::jsonArray $propNameJsonItems] \
        "samplePart" $sampleJson \
    ]]
}
