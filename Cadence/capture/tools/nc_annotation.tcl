# BoomFlow OrCAD Capture Tool Module: NC Value Prefix & Color Annotation
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::getDefaultObjectColor {} {
    if {[info exists ::DboValue_DEFAULT_OBJECT_COLOR]} {
        return $::DboValue_DEFAULT_OBJECT_COLOR
    }
    return 48
}

proc ::BoomFlowCapture::getGreyObjectColor {} {
    if {[info exists ::DboValue_COLOR45]} {
        return $::DboValue_COLOR45
    }
    return 45
}

proc ::BoomFlowCapture::getObjectColorSafe {obj {fallback -1}} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return $fallback
    }
    set status [::BoomFlowCapture::getSharedDboState]
    foreach args [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $obj GetColor $args] rc value
        if {$rc == 0 && [string is integer -strict $value]} {
            return [expr {int($value)}]
        }
    }
    return $fallback
}

proc ::BoomFlowCapture::setObjectColorSafe {obj color} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return 0
    }
    set status [::BoomFlowCapture::newDboState]
    foreach args [list [list $color] [list $status $color] [list $color $status]] {
        lassign [::BoomFlowCapture::invokeMethod $obj SetColor $args] rc result
        if {$rc == 0 && ![::BoomFlowCapture::dboStateFailed $result]} {
            catch {$obj MarkModified [::BoomFlowCapture::newDboState]}
            catch {$obj MarkModified}
            return 1
        }
    }
    return 0
}

proc ::BoomFlowCapture::setDisplayPropColorSafe {displayPropObj color {ownerObj ""}} {
    if {[::BoomFlowCapture::isNullLike $displayPropObj]} {
        return 0
    }
    set changed 0
    set status [::BoomFlowCapture::newDboState]
    foreach args [list [list $color] [list $status $color] [list $color $status]] {
        lassign [::BoomFlowCapture::invokeMethod $displayPropObj SetColor $args] rc result
        if {$rc == 0 && ![::BoomFlowCapture::dboStateFailed $result]} {
            set changed 1
            catch {$displayPropObj MarkModified [::BoomFlowCapture::newDboState]}
            catch {$displayPropObj MarkModified}
            if {![::BoomFlowCapture::isNullLike $ownerObj]} {
                catch {$ownerObj MarkModified [::BoomFlowCapture::newDboState]}
                catch {$ownerObj MarkModified}
            }
            break
        }
    }
    return $changed
}

proc ::BoomFlowCapture::setDisplayPropTypeSafe {displayPropObj displayType} {
    if {[::BoomFlowCapture::isNullLike $displayPropObj]} {
        return 0
    }
    set status [::BoomFlowCapture::newDboState]
    foreach args [list [list $displayType] [list $status $displayType] [list $displayType $status]] {
        lassign [::BoomFlowCapture::invokeMethod $displayPropObj SetDisplayType $args] rc result
        if {$rc == 0 && ![::BoomFlowCapture::dboStateFailed $result]} {
            catch {$displayPropObj MarkModified [::BoomFlowCapture::newDboState]}
            catch {$displayPropObj MarkModified}
            return 1
        }
    }
    return 0
}

proc ::BoomFlowCapture::getPartAnnotationDisplayProps {partObj} {
    set props {}
    set valueProp [::BoomFlowCapture::getObjectDisplayPropByName $partObj "Value"]
    if {![::BoomFlowCapture::isNullLike $valueProp]} {
        ::BoomFlowCapture::appendUniqueObject props $valueProp
    }
    set refProp [::BoomFlowCapture::getObjectDisplayPropByName $partObj "Part Reference"]
    if {[::BoomFlowCapture::isNullLike $refProp]} {
        set refProp [::BoomFlowCapture::getObjectDisplayPropByName $partObj "Reference"]
    }
    if {![::BoomFlowCapture::isNullLike $refProp]} {
        ::BoomFlowCapture::appendUniqueObject props $refProp
    }
    return $props
}

proc ::BoomFlowCapture::applyPartAnnotationColor {partObj targetColor} {
    set changed 0
    if {[::BoomFlowCapture::setObjectColorSafe $partObj $targetColor]} {
        incr changed
    }
    foreach dp [::BoomFlowCapture::getPartAnnotationDisplayProps $partObj] {
        if {[::BoomFlowCapture::setDisplayPropColorSafe $dp $targetColor $partObj]} {
            incr changed
        }
    }
    return $changed
}

proc ::BoomFlowCapture::restorePartAnnotationColor {partObj normalColor greyColor {force 1}} {
    set changed 0
    set partColor [::BoomFlowCapture::getObjectColorSafe $partObj -1]
    if {$force || $partColor == $greyColor || $partColor == 0} {
        if {[::BoomFlowCapture::setObjectColorSafe $partObj $normalColor]} {
            incr changed
        }
    }
    foreach dp [::BoomFlowCapture::getPartAnnotationDisplayProps $partObj] {
        set dpColor [::BoomFlowCapture::getObjectColorSafe $dp -1]
        if {$force || $dpColor == $greyColor || $dpColor == 0} {
            if {[::BoomFlowCapture::setDisplayPropColorSafe $dp $normalColor $partObj]} {
                incr changed
            }
        }
    }
    return $changed
}

proc ::BoomFlowCapture::hidePartDisplayProp {partObj propName {normalColor ""}} {
    if {$normalColor eq ""} {
        set normalColor [::BoomFlowCapture::getDefaultObjectColor]
    }
    set displayPropObj [::BoomFlowCapture::getObjectDisplayPropByName $partObj $propName]
    if {[::BoomFlowCapture::isNullLike $displayPropObj]} {
        return 0
    }
    set hidden [::BoomFlowCapture::setDisplayPropTypeSafe $displayPropObj 0]
    ::BoomFlowCapture::setDisplayPropColorSafe $displayPropObj $normalColor $partObj
    catch {$partObj MarkModified [::BoomFlowCapture::newDboState]}
    catch {$partObj MarkModified}
    return $hidden
}

proc ::BoomFlowCapture::valueHasPrefix {value prefix} {
    if {$prefix eq ""} {
        return 0
    }
    set prefixLen [string length $prefix]
    if {[string length $value] < $prefixLen} {
        return 0
    }
    set head [string range $value 0 [expr {$prefixLen - 1}]]
    return [string equal -nocase $head $prefix]
}

proc ::BoomFlowCapture::valueWithPrefix {value prefix} {
    if {$prefix eq ""} {
        return $value
    }
    if {[::BoomFlowCapture::valueHasPrefix $value $prefix]} {
        set rest [string range $value [string length $prefix] end]
        return "${prefix}${rest}"
    }
    return "${prefix}${value}"
}

proc ::BoomFlowCapture::valueWithoutPrefix {value prefix} {
    if {$prefix eq ""} {
        return $value
    }
    set result $value
    set prefixLen [string length $prefix]
    set guard 0
    while {$guard < 8 && [::BoomFlowCapture::valueHasPrefix $result $prefix]} {
        set result [string range $result $prefixLen end]
        incr guard
    }
    return $result
}

proc ::BoomFlowCapture::ncDecodeJsonString {rawText} {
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
                        if {[regexp {^[0-9A-Fa-f]{4}$} $hex] && [scan $hex %x codePoint] == 1} {
                            append out [format %c $codePoint]
                            incr i 4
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

proc ::BoomFlowCapture::ncJsonGetDecodedString {jsonText key {defaultValue ""}} {
    set pat [format {"%s"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\.)*)"} $key]
    if {[regexp $pat $jsonText _ rawVal]} {
        return [::BoomFlowCapture::ncDecodeJsonString $rawVal]
    }
    return $defaultValue
}

proc ::BoomFlowCapture::isProtectedNcCustomPropName {propName} {
    set lowered [string tolower [string trim "$propName"]]
    return [expr {[lsearch -exact {
        "part reference"
        "reference"
        "reference designator"
        "refdes"
        "ref des"
        "value"
        "pcb footprint"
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
        "name"
    } $lowered] >= 0}]
}

proc ::BoomFlowCapture::isPartEntryNc {partObj occObj ncConfig} {
    set valuePrefix [dict get $ncConfig valuePrefix]
    set customPropEnabled [dict get $ncConfig customPropEnabled]
    set customPropName [dict get $ncConfig customPropName]
    set customPropValue [dict get $ncConfig customPropValue]

    if {$valuePrefix ne ""} {
        set curVal [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj {Value VALUE} 1]
        if {[::BoomFlowCapture::valueHasPrefix $curVal $valuePrefix]} {
            return 1
        }
    }

    if {$customPropEnabled && $customPropName ne ""} {
        set curPropVal [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj [list $customPropName] 1]
        if {$customPropValue ne ""} {
            if {[string equal -nocase [string trim "$curPropVal"] [string trim "$customPropValue"]]} {
                return 1
            }
        } elseif {[string trim "$curPropVal"] ne ""} {
            return 1
        }
    }

    return 0
}

proc ::BoomFlowCapture::areAllPartOccurrencesNc {partObj ncConfig status} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return 0
    }
    set occObjs [::BoomFlowCapture::getOccurrencesFromObject $partObj $status]
    if {[llength $occObjs] == 0} {
        return [::BoomFlowCapture::isPartEntryNc $partObj "" $ncConfig]
    }
    foreach rawOcc $occObjs {
        set instOcc [::BoomFlowCapture::castToInstOccurrence $rawOcc]
        if {![::BoomFlowCapture::isPartEntryNc $partObj $instOcc $ncConfig]} {
            return 0
        }
    }
    return 1
}

proc ::BoomFlowCapture::annotatePartNc {partObj ncConfig action {occObj ""}} {
    set status [::BoomFlowCapture::getSharedDboState]
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    if {[::BoomFlowCapture::isNullLike $partObj] && ![::BoomFlowCapture::isNullLike $instOcc]} {
        set partObj [::BoomFlowCapture::getPartInstFromOccurrence $instOcc $status]
    }

    set valuePrefix [dict get $ncConfig valuePrefix]
    set greyColor [dict get $ncConfig greyColor]
    set normalColor [dict get $ncConfig normalColor]
    set greyPart [dict get $ncConfig greyPart]
    set customPropEnabled [dict get $ncConfig customPropEnabled]
    set customPropName [dict get $ncConfig customPropName]
    set customPropValue [dict get $ncConfig customPropValue]
    set customPropClearMode [dict get $ncConfig customPropClearMode]
    set customPropClearValue [dict get $ncConfig customPropClearValue]

    set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
    set isMultiChannel [expr {$occCount > 1 && ![::BoomFlowCapture::isNullLike $instOcc]}]

    set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $instOcc 1]
    if {$refdes eq ""} {
        set refdes [::BoomFlowCapture::tryGetObjectName $partObj]
    }
    if {$refdes eq ""} {
        set refdes [string trim "$partObj"]
    }

    set oldValue [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {Value VALUE} 1]
    set oldCustomVal ""
    if {$customPropEnabled && $customPropName ne ""} {
        set oldCustomVal [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc [list $customPropName] 1]
    }

    set effectiveAction $action
    if {$effectiveAction eq "toggle"} {
        if {[::BoomFlowCapture::isPartEntryNc $partObj $instOcc $ncConfig]} {
            set effectiveAction "clear"
        } else {
            set effectiveAction "mark"
        }
    }

    set changed 0
    set finalValue $oldValue
    set finalCustomVal $oldCustomVal

    if {$effectiveAction eq "clear"} {
        # Clean up legacy NCC=NC property if left over from an older bridge version
        if {!($customPropEnabled && [string equal -nocase $customPropName "NCC"])} {
            set legacyNcc [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {NCC} 1]
            if {[string equal -nocase $legacyNcc "NC"]} {
                if {!$isMultiChannel && ![::BoomFlowCapture::isNullLike $partObj]} {
                    ::BoomFlowCapture::hidePartDisplayProp $partObj "NCC" $normalColor
                }
                ::BoomFlowCapture::deletePartPropertySmart $partObj $instOcc "NCC" $status
            }
        }

        if {$valuePrefix ne ""} {
            set newValue [::BoomFlowCapture::valueWithoutPrefix $oldValue $valuePrefix]
            if {$newValue ne $oldValue} {
                if {[::BoomFlowCapture::setPartPropertySmart $partObj $instOcc "Value" $newValue $status]} {
                    set finalValue $newValue
                    incr changed
                } else {
                    return [dict create \
                        ok 0 \
                        refdes $refdes \
                        action $effectiveAction \
                        oldValue $oldValue \
                        newValue $oldValue \
                        customPropName $customPropName \
                        oldCustomPropValue $oldCustomVal \
                        newCustomPropValue $oldCustomVal \
                        error "Failed to restore Value." \
                    ]
                }
            }
        }

        if {$customPropEnabled && $customPropName ne ""} {
            set propOk 1
            if {$customPropClearMode eq "empty"} {
                if {$oldCustomVal ne ""} {
                    set propOk [::BoomFlowCapture::setPartPropertySmart $partObj $instOcc $customPropName "" $status]
                    if {$propOk} {
                        set finalCustomVal ""
                        incr changed
                    }
                }
            } elseif {$customPropClearMode eq "restore"} {
                if {$oldCustomVal ne $customPropClearValue} {
                    set propOk [::BoomFlowCapture::setPartPropertySmart $partObj $instOcc $customPropName $customPropClearValue $status]
                    if {$propOk} {
                        set finalCustomVal $customPropClearValue
                        incr changed
                    }
                }
            } else {
                # Default clear mode: delete property
                if {!$isMultiChannel && ![::BoomFlowCapture::isNullLike $partObj]} {
                    ::BoomFlowCapture::hidePartDisplayProp $partObj $customPropName $normalColor
                }
                set propOk [::BoomFlowCapture::deletePartPropertySmart $partObj $instOcc $customPropName $status]
                if {$propOk} {
                    set finalCustomVal ""
                    if {$oldCustomVal ne ""} {
                        incr changed
                    }
                }
            }
            if {!$propOk} {
                return [dict create \
                    ok 0 \
                    refdes $refdes \
                    action $effectiveAction \
                    oldValue $oldValue \
                    newValue $finalValue \
                    customPropName $customPropName \
                    oldCustomPropValue $oldCustomVal \
                    newCustomPropValue $finalCustomVal \
                    error "Failed to clear custom property '$customPropName'." \
                ]
            }
        }

        if {![::BoomFlowCapture::isNullLike $partObj]} {
            ::BoomFlowCapture::restorePartAnnotationColor $partObj $normalColor $greyColor $greyPart
            catch {$partObj MarkModified [::BoomFlowCapture::newDboState]}
            catch {$partObj MarkModified}
        }
        return [dict create \
            ok 1 \
            refdes $refdes \
            action $effectiveAction \
            oldValue $oldValue \
            newValue $finalValue \
            customPropName $customPropName \
            oldCustomPropValue $oldCustomVal \
            newCustomPropValue $finalCustomVal \
            changedCount $changed \
        ]
    }

    # Mark action: optionally prepend NC/*** before Value and/or add/update custom property
    if {$valuePrefix ne ""} {
        set newValue [::BoomFlowCapture::valueWithPrefix $oldValue $valuePrefix]
        if {$newValue ne $oldValue} {
            if {[::BoomFlowCapture::setPartPropertySmart $partObj $instOcc "Value" $newValue $status]} {
                set finalValue $newValue
                incr changed
            } else {
                return [dict create \
                    ok 0 \
                    refdes $refdes \
                    action $effectiveAction \
                    oldValue $oldValue \
                    newValue $oldValue \
                    customPropName $customPropName \
                    oldCustomPropValue $oldCustomVal \
                    newCustomPropValue $oldCustomVal \
                    error "Failed to update Value." \
                ]
            }
        }
    }

    if {$customPropEnabled && $customPropName ne ""} {
        if {[::BoomFlowCapture::setPartPropertySmart $partObj $instOcc $customPropName $customPropValue $status]} {
            set finalCustomVal $customPropValue
            if {$oldCustomVal ne $customPropValue} {
                incr changed
            }
        } else {
            return [dict create \
                ok 0 \
                refdes $refdes \
                action $effectiveAction \
                oldValue $oldValue \
                newValue $finalValue \
                customPropName $customPropName \
                oldCustomPropValue $oldCustomVal \
                newCustomPropValue $oldCustomVal \
                error "Failed to set custom property '$customPropName'." \
            ]
        }
    }

    if {$greyPart && ![::BoomFlowCapture::isNullLike $partObj]} {
        # For reused multi-channel blocks, only grey out the shared symbol when every channel is NC
        # so populated sibling channels do not falsely render as grey.
        if {!$isMultiChannel || [::BoomFlowCapture::areAllPartOccurrencesNc $partObj $ncConfig $status]} {
            ::BoomFlowCapture::applyPartAnnotationColor $partObj $greyColor
        }
    }

    if {![::BoomFlowCapture::isNullLike $partObj]} {
        catch {$partObj MarkModified [::BoomFlowCapture::newDboState]}
        catch {$partObj MarkModified}
    }
    return [dict create \
        ok 1 \
        refdes $refdes \
        action $effectiveAction \
        oldValue $oldValue \
        newValue $finalValue \
        customPropName $customPropName \
        oldCustomPropValue $oldCustomVal \
        newCustomPropValue $finalCustomVal \
        changedCount $changed \
    ]
}

proc ::BoomFlowCapture::inspectSelectedPartsJson {paramsJson} {
    set customPropEnabled [::BoomFlowCapture::jsonGetBoolean $paramsJson customPropEnabled 0]
    set customPropName [string trim [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson customPropName ""]]
    set customPropValue [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson customPropValue ""]
    if {$customPropName eq ""} {
        set customPropEnabled 0
    }

    if {[::BoomFlowCapture::jsonHasKey $paramsJson ncPrefix]} {
        set ncPrefix [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson ncPrefix ""]
    } else {
        set ncPrefix "NC/"
    }
    if {$ncPrefix eq "" && !$customPropEnabled} {
        set ncPrefix "NC/"
    }

    set ncConfig [dict create \
        valuePrefix $ncPrefix \
        customPropEnabled $customPropEnabled \
        customPropName $customPropName \
        customPropValue $customPropValue \
    ]

    set selectedEntries [::BoomFlowCapture::collectSelectedPartEntries]
    set itemJsonList {}
    foreach entry $selectedEntries {
        set partObj [dict get $entry partObj]
        set occObj [dict get $entry occObj]
        set occId [dict get $entry occId]
        set occCount [dict get $entry occCount]
        set hierPath [dict get $entry hierPath]

        set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
        if {$refdes eq ""} {
            set refdes [::BoomFlowCapture::tryGetObjectName $partObj]
        }
        if {$refdes eq ""} {
            set refdes [string trim "$partObj"]
        }
        set currentValue [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj {Value VALUE} 1]
        set curCustomVal ""
        if {$customPropEnabled && $customPropName ne ""} {
            set curCustomVal [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $occObj [list $customPropName] 1]
        }
        set isNc [::BoomFlowCapture::isPartEntryNc $partObj $occObj $ncConfig]

        set partColor [::BoomFlowCapture::getObjectColorSafe $partObj -1]
        set valueProp [::BoomFlowCapture::getObjectDisplayPropByName $partObj "Value"]
        set valueColor [::BoomFlowCapture::getObjectColorSafe $valueProp -1]

        lappend itemJsonList [::BoomFlowCapture::jsonObject [list \
            "refdes" [::BoomFlowCapture::jsonString $refdes] \
            "value" [::BoomFlowCapture::jsonString $currentValue] \
            "isNc" [expr {$isNc ? "true" : "false"}] \
            "partColor" $partColor \
            "valueColor" $valueColor \
            "occId" [::BoomFlowCapture::jsonString $occId] \
            "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
            "occurrenceCount" $occCount \
            "customPropValue" [::BoomFlowCapture::jsonString $curCustomVal] \
        ]]
    }

    set count [llength $itemJsonList]
    set message [format "%d selected part(s) inspected." $count]
    return [::BoomFlowCapture::jsonObject [list \
        "selectedCount" $count \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
    ]]
}

proc ::BoomFlowCapture::annotateSelectedPartsJson {paramsJson} {
    set action [string tolower [::BoomFlowCapture::jsonGetString $paramsJson action "toggle"]]
    if {[lsearch -exact {mark clear toggle} $action] < 0} {
        set action "toggle"
    }

    set defaultGreyColor [::BoomFlowCapture::getGreyObjectColor]
    set defaultNormalColor [::BoomFlowCapture::getDefaultObjectColor]
    set greyColor [::BoomFlowCapture::jsonGetInt $paramsJson greyColor $defaultGreyColor]
    set normalColor [::BoomFlowCapture::jsonGetInt $paramsJson normalColor $defaultNormalColor]
    # Guard against legacy normalColor=0 (COLOR0 is Pink in OrCAD Capture's 48-color palette)
    if {$normalColor <= 0} {
        set normalColor $defaultNormalColor
    }

    set customPropEnabled [::BoomFlowCapture::jsonGetBoolean $paramsJson customPropEnabled 0]
    set customPropName [string trim [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson customPropName ""]]
    set customPropValue [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson customPropValue ""]
    set customPropClearMode [string tolower [string trim [::BoomFlowCapture::jsonGetString $paramsJson customPropClearMode "delete"]]]
    if {[lsearch -exact {delete empty restore} $customPropClearMode] < 0} {
        set customPropClearMode "delete"
    }
    set customPropClearValue [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson customPropClearValue ""]

    if {$customPropEnabled} {
        if {$customPropName eq ""} {
            return -code error "Custom NC property name is required when enabled."
        }
        if {[::BoomFlowCapture::isProtectedNcCustomPropName $customPropName]} {
            return -code error "Protected system property '$customPropName' cannot be used as a custom NC property."
        }
    }

    if {[::BoomFlowCapture::jsonHasKey $paramsJson valuePrefix]} {
        set valuePrefix [::BoomFlowCapture::ncJsonGetDecodedString $paramsJson valuePrefix ""]
    } else {
        set valuePrefix "NC/"
    }
    if {$valuePrefix eq "" && !($customPropEnabled && $customPropName ne "")} {
        set valuePrefix "NC/"
    }

    set ncConfig [dict create \
        valuePrefix $valuePrefix \
        greyColor $greyColor \
        normalColor $normalColor \
        greyPart [::BoomFlowCapture::jsonGetBoolean $paramsJson greyPart 1] \
        customPropEnabled $customPropEnabled \
        customPropName $customPropName \
        customPropValue $customPropValue \
        customPropClearMode $customPropClearMode \
        customPropClearValue $customPropClearValue \
    ]

    set selectedEntries [::BoomFlowCapture::collectSelectedPartEntries]
    if {[llength $selectedEntries] == 0} {
        return [::BoomFlowCapture::jsonObject [list \
            "processedCount" 0 \
            "successCount" 0 \
            "failedCount" 0 \
            "markedCount" 0 \
            "clearedCount" 0 \
            "items" "\[\]" \
            "failures" "\[\]" \
            "message" [::BoomFlowCapture::jsonString "No selected part instances found."] \
        ]]
    }

    set successCount 0
    set failedCount 0
    set markedCount 0
    set clearedCount 0
    set itemJsonList {}
    set failureJsonList {}
    foreach entry $selectedEntries {
        set partObj [dict get $entry partObj]
        set occObj [dict get $entry occObj]
        set occId [dict get $entry occId]
        if {[catch {set result [::BoomFlowCapture::annotatePartNc $partObj $ncConfig $action $occObj]} err]} {
            set fallbackRef [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
            if {$fallbackRef eq ""} {
                set fallbackRef [::BoomFlowCapture::tryGetObjectName $partObj]
            }
            incr failedCount
            lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                "refdes" [::BoomFlowCapture::jsonString $fallbackRef] \
                "error" [::BoomFlowCapture::jsonString $err] \
            ]]
            lappend itemJsonList [::BoomFlowCapture::jsonObject [list \
                "refdes" [::BoomFlowCapture::jsonString $fallbackRef] \
                "action" [::BoomFlowCapture::jsonString $action] \
                "oldValue" "\"\"" \
                "newValue" "\"\"" \
                "ok" "false" \
                "error" [::BoomFlowCapture::jsonString $err] \
                "occId" [::BoomFlowCapture::jsonString $occId] \
                "customPropName" [::BoomFlowCapture::jsonString $customPropName] \
                "oldCustomPropValue" "\"\"" \
                "newCustomPropValue" "\"\"" \
            ]]
            continue
        }
        set itemOk [dict get $result ok]
        set itemRef [dict get $result refdes]
        set itemAction [dict get $result action]
        set itemOldVal [dict get $result oldValue]
        set itemNewVal [dict get $result newValue]
        set itemCustomName ""
        set itemOldCustom ""
        set itemNewCustom ""
        if {[dict exists $result customPropName]} { set itemCustomName [dict get $result customPropName] }
        if {[dict exists $result oldCustomPropValue]} { set itemOldCustom [dict get $result oldCustomPropValue] }
        if {[dict exists $result newCustomPropValue]} { set itemNewCustom [dict get $result newCustomPropValue] }
        set itemError ""
        if {[dict exists $result error]} {
            set itemError [dict get $result error]
        }

        lappend itemJsonList [::BoomFlowCapture::jsonObject [list \
            "refdes" [::BoomFlowCapture::jsonString $itemRef] \
            "action" [::BoomFlowCapture::jsonString $itemAction] \
            "oldValue" [::BoomFlowCapture::jsonString $itemOldVal] \
            "newValue" [::BoomFlowCapture::jsonString $itemNewVal] \
            "ok" [expr {$itemOk ? "true" : "false"}] \
            "error" [::BoomFlowCapture::jsonString $itemError] \
            "occId" [::BoomFlowCapture::jsonString $occId] \
            "customPropName" [::BoomFlowCapture::jsonString $itemCustomName] \
            "oldCustomPropValue" [::BoomFlowCapture::jsonString $itemOldCustom] \
            "newCustomPropValue" [::BoomFlowCapture::jsonString $itemNewCustom] \
        ]]

        if {$itemOk} {
            incr successCount
            if {$itemAction eq "clear"} {
                incr clearedCount
            } else {
                incr markedCount
            }
        } else {
            incr failedCount
            lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                "refdes" [::BoomFlowCapture::jsonString $itemRef] \
                "error" [::BoomFlowCapture::jsonString $itemError] \
            ]]
        }
    }

    set activePage [::BoomFlowCapture::getActivePageObject]
    if {![::BoomFlowCapture::isNullLike $activePage]} {
        catch {$activePage MarkModified [::BoomFlowCapture::newDboState]}
        catch {$activePage MarkModified}
        catch {DboTclHelper_sEvalPage $activePage}
    }
    if {[llength [info commands ZoomRedraw]] > 0} {
        catch {ZoomRedraw}
    } elseif {[llength [info commands Menu]] > 0} {
        catch {Menu "View::Zoom::Redraw"}
    }

    set message [format "NC annotation complete: %d marked, %d cleared, %d failed." $markedCount $clearedCount $failedCount]
    return [::BoomFlowCapture::jsonObject [list \
        "processedCount" [llength $selectedEntries] \
        "successCount" $successCount \
        "failedCount" $failedCount \
        "markedCount" $markedCount \
        "clearedCount" $clearedCount \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
        "failures" [::BoomFlowCapture::jsonArray $failureJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
    ]]
}
