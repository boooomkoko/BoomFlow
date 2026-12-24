# BoomFlow OrCAD Capture Tool Module: BOM Extraction & Cursor Pagination
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::isMoreSpecificPageName {currentPageName nextPageName} {
    set current [string trim "$currentPageName"]
    set next [string trim "$nextPageName"]
    if {$next eq "" || $next eq "Unknown Page"} {
        return 0
    }
    if {$current eq "" || $current eq "Unknown Page"} {
        return 1
    }
    if {[string equal -nocase $current $next]} {
        return 0
    }
    if {[string first "/" $next] >= 0 && [string first "/" $current] < 0} {
        return 1
    }
    if {[string length $next] > [string length $current] && [string equal -nocase [string range $next 0 [expr {[string length $current] - 1}]] $current]} {
        set sepChar [string index $next [string length $current]]
        if {[lsearch -exact [list ":" "/" "\\"] $sepChar] >= 0} {
            return 1
        }
    }
    return 0
}

proc ::BoomFlowCapture::appendPartsWithPage {listVarName pageMapVarName partObjs pageName} {
    upvar 1 $listVarName partList
    upvar 1 $pageMapVarName partPageMap
    foreach partObj $partObjs {
        if {[::BoomFlowCapture::isNullLike $partObj]} {
            continue
        }
        set objClass [::BoomFlowCapture::getDboClassName $partObj]
        if {[::BoomFlowCapture::isDefinitionObjectClass $objClass]} {
            continue
        }
        set key [string trim "$partObj"]
        if {$key eq ""} {
            continue
        }
        if {[dict exists $partPageMap $key]} {
            set currentPageName [dict get $partPageMap $key]
            if {[::BoomFlowCapture::isMoreSpecificPageName $currentPageName $pageName]} {
                dict set partPageMap $key $pageName
            }
            continue
        }
        lappend partList $key
        dict set partPageMap $key $pageName
    }
}

proc ::BoomFlowCapture::getBomCollectTarget {requestOffset requestLimit} {
    if {$requestLimit <= 0} {
        return 0
    }
    return [expr {$requestOffset + $requestLimit + 1}]
}

proc ::BoomFlowCapture::isBomCollectLimitReached {partCount collectTarget} {
    return [expr {$collectTarget > 0 && $partCount >= $collectTarget}]
}

proc ::BoomFlowCapture::remainingBomCollectCapacity {partCount collectTarget} {
    if {$collectTarget <= 0} {
        return 0
    }
    set remaining [expr {$collectTarget - $partCount}]
    if {$remaining < 0} {
        return 0
    }
    return $remaining
}

proc ::BoomFlowCapture::appendPartsWithPageLimited {listVarName pageMapVarName partObjs pageName collectTarget} {
    upvar 1 $listVarName partList
    upvar 1 $pageMapVarName partPageMap
    foreach partObj $partObjs {
        if {[::BoomFlowCapture::isBomCollectLimitReached [llength $partList] $collectTarget]} {
            return 1
        }
        if {[::BoomFlowCapture::isNullLike $partObj]} {
            continue
        }
        set objClass [::BoomFlowCapture::getDboClassName $partObj]
        if {[::BoomFlowCapture::isDefinitionObjectClass $objClass]} {
            continue
        }
        set key [string trim "$partObj"]
        if {$key eq ""} {
            continue
        }
        if {[dict exists $partPageMap $key]} {
            set currentPageName [dict get $partPageMap $key]
            if {[::BoomFlowCapture::isMoreSpecificPageName $currentPageName $pageName]} {
                dict set partPageMap $key $pageName
            }
            continue
        }
        lappend partList $key
        dict set partPageMap $key $pageName
    }
    return [::BoomFlowCapture::isBomCollectLimitReached [llength $partList] $collectTarget]
}

proc ::BoomFlowCapture::isLikelyPageName {name} {
    set text [string trim "$name"]
    if {$text eq ""} {
        return 0
    }
    if {[regexp -nocase {\.normal$} $text]} {
        return 0
    }
    if {[regexp -nocase {\.dsn$} $text]} {
        return 0
    }
    # Reject things that look like part numbers (IC names with mixed letters/digits)
    if {[regexp -nocase {^[A-Z]{2,}[0-9]{3,}} $text]} {
        return 0
    }
    # Reject SWIG handles
    if {[::BoomFlowCapture::isDboHandleText $text]} {
        return 0
    }
    return 1
}

proc ::BoomFlowCapture::resolvePartPageName {partObj fallbackPageName {lightweight 0}} {
    set schematicName ""
    if {$fallbackPageName ne "" && $fallbackPageName ne "Unknown Page"} {
        set schematicName [string trim "$fallbackPageName"]
    }

    # If the caller already mapped the part from an actual schematic page,
    # trust that page. Part properties sometimes report reversed paths such as
    # "01 POWER/SCHEMATIC1", which should not override "SCHEMATIC1/01 POWER".
    if {[string first "/" $schematicName] >= 0} {
        return $schematicName
    }

    # Try reading explicit page fields from part properties.
    set explicitPageName [::BoomFlowCapture::tryGetPropertyValue $partObj {
        "Page Name"
        PageName
        "Schematic Page"
        "Schematic Name"
        "Sheet Name"
        Sheet
        Page
        "Page Path"
        "Sheet Path"
    }]
    if {$explicitPageName ne "" && [::BoomFlowCapture::isLikelyPageName $explicitPageName]} {
        return [::BoomFlowCapture::composeSchematicPageName $schematicName $explicitPageName]
    }

    # Fallback: scan all discovered properties for anything page/sheet-like.
    # Skipped in lightweight mode to avoid the expensive all-property iteration
    # (the dominant source of native-object churn on large designs).
    if {!$lightweight} {
    set allProps [::BoomFlowCapture::getAllPartPropertiesCached $partObj]
    if {[dict size $allProps] > 0} {
        set propPageName [::BoomFlowCapture::lookupFromPropDict $allProps {
            "Page Name"
            PageName
            "Schematic Page"
            "Schematic Name"
            "Sheet Name"
            Sheet
            Page
            "Page Path"
            "Sheet Path"
        }]
        if {$propPageName ne "" && [::BoomFlowCapture::isLikelyPageName $propPageName]} {
            return [::BoomFlowCapture::composeSchematicPageName $schematicName $propPageName]
        }

        dict for {pKey pVal} $allProps {
            if {$pVal eq ""} {
                continue
            }
            if {![regexp -nocase {(page|sheet)} $pKey]} {
                continue
            }
            if {[::BoomFlowCapture::isLikelyPageName $pVal]} {
                return [::BoomFlowCapture::composeSchematicPageName $schematicName $pVal]
            }
        }
    }
    }

    # Walk related owner/container links to find the nearest page-like object.
    set partName [::BoomFlowCapture::tryGetObjectName $partObj]
    set frontier [list $partObj]
    set seenObjIds [dict create]
    set firstChainName ""
    set specificChainName ""
    for {set depth 0} {$depth < 8 && [llength $frontier] > 0} {incr depth} {
        set nextFrontier {}
        foreach currentObj $frontier {
            if {[::BoomFlowCapture::isNullLike $currentObj]} {
                continue
            }
            set objId [string trim "$currentObj"]
            if {$objId eq "" || [dict exists $seenObjIds $objId]} {
                continue
            }
            dict set seenObjIds $objId 1

            set maybeName [::BoomFlowCapture::tryGetObjectName $currentObj]
            if {[::BoomFlowCapture::isLikelyPageName $maybeName] && $maybeName ne $partName} {
                if {$schematicName ne ""} {
                    if {[string equal -nocase $schematicName $maybeName]} {
                        # Keep searching for a more specific child page name.
                    } else {
                        set specificChainName $maybeName
                    }
                }
                if {$schematicName eq "" && $firstChainName eq ""} {
                    set firstChainName $maybeName
                } elseif {$schematicName eq "" && ![string equal -nocase $firstChainName $maybeName]} {
                    return [::BoomFlowCapture::composeSchematicPageName $firstChainName $maybeName]
                }
            }

            foreach method {
                GetPage
                GetContainingPage
                GetSheet
                GetContainingSheet
                GetView
                GetCurrentView
                GetOwner
                GetParent
                GetContainer
                GetSchematic
                GetRootSchematic
                GetOccurrence
                GetOwnerOccurrence
                GetRootOccurrence
            } {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $currentObj $method [::BoomFlowCapture::getSharedDboState]] rc candidate
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    lappend nextFrontier $candidate
                }
            }
        }
        set frontier $nextFrontier
    }

    if {$schematicName ne "" && $specificChainName ne ""} {
        return [::BoomFlowCapture::composeSchematicPageName $schematicName $specificChainName]
    }
    if {$schematicName ne ""} {
        return $schematicName
    }
    if {$firstChainName ne ""} {
        return $firstChainName
    }
    return $fallbackPageName
}

proc ::BoomFlowCapture::getAllPartProperties {partObj} {
    set propDict [dict create]
    set status [::BoomFlowCapture::newDboState]

    # Iterate all properties using NewPropsIter/NextProp pattern
    foreach createMethod {NewPropsIter NewPropIter NewDisplayPropsIter NewEffectivePropsIter NewUserPropsIter} {
        foreach createArgs [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $partObj $createMethod $createArgs] createRc iterObj
            if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
                continue
            }

            set iterCount 0
            while {$iterCount < 200} {
                incr iterCount
                set hasNext 0
                set propObj ""
                foreach nextMethod {NextProp NextDisplayProp NextEffectiveProp NextUserProp Next} {
                    foreach nextArgs [list [list $status] [list]] {
                        lassign [::BoomFlowCapture::invokeMethod $iterObj $nextMethod $nextArgs] nextRc candidate
                        if {$nextRc == 0} {
                            set hasNext 1
                            set propObj $candidate
                            break
                        }
                    }
                    if {$hasNext} { break }
                }

                if {!$hasNext || [::BoomFlowCapture::isNullLike $propObj]} {
                    break
                }

                # Extract property name
                set pName ""
                foreach nameMethod {GetName GetDisplayName GetId} {
                    set nameVal [::BoomFlowCapture::tryGetTextByMethod $propObj $nameMethod]
                    if {$nameVal ne ""} {
                        set pName $nameVal
                        break
                    }
                }
                if {$pName eq ""} {
                    continue
                }

                # Extract property value
                set pValue ""
                foreach valueMethod {GetStringValue GetEffectiveStringValue GetValue GetDisplayValue} {
                    set valueVal [::BoomFlowCapture::tryGetTextByMethod $propObj $valueMethod]
                    if {$valueVal ne ""} {
                        set pValue $valueVal
                        break
                    }
                }

                # Filter: if value equals the property name, it's likely returning
                # the name instead of the value (common Dbo API misinterpretation)
                if {$pValue eq $pName || [string tolower $pValue] eq [string tolower $pName]} {
                    set pValue ""
                }

                if {$pName ne "" && $pValue ne ""} {
                    dict set propDict $pName $pValue
                }
            }

            if {[dict size $propDict] > 0} {
                return $propDict
            }
        }
    }
    return $propDict
}

proc ::BoomFlowCapture::clearPartPropsCache {} {
    variable partPropsCache
    array unset partPropsCache
    array set partPropsCache {}
}

proc ::BoomFlowCapture::getAllPartPropertiesCached {partObj} {
    variable partPropsCache

    set key [string trim "$partObj"]
    if {$key eq ""} {
        return [dict create]
    }
    if {[info exists partPropsCache($key)]} {
        return $partPropsCache($key)
    }

    set props [::BoomFlowCapture::getAllPartProperties $partObj]
    set partPropsCache($key) $props
    return $props
}

proc ::BoomFlowCapture::lookupFromPropDict {propDict candidates} {
    foreach name $candidates {
        if {[dict exists $propDict $name]} {
            set v [dict get $propDict $name]
            if {$v ne ""} {
                return $v
            }
        }
    }
    # Case-insensitive fallback
    foreach name $candidates {
        set lowerName [string tolower $name]
        dict for {key val} $propDict {
            if {[string tolower $key] eq $lowerName && $val ne ""} {
                return $val
            }
        }
    }
    return ""
}

proc ::BoomFlowCapture::cleanPartName {name} {
    set text [string trim "$name"]
    if {$text eq ""} {
        return ""
    }
    set removedNormalSuffix 0

    # Remove OrCAD internal instance suffixes like _0.Normal, _1.Normal, .Normal.
    if {[regexp -nocase {_[0-9]+\.Normal$} $text]} {
        set removedNormalSuffix 1
        regsub -nocase {_[0-9]+\.Normal$} $text "" text
    } elseif {[regexp -nocase {\.Normal$} $text]} {
        set removedNormalSuffix 1
        regsub -nocase {\.Normal$} $text "" text
    }

    # Only strip trailing _0/_1... after a Normal suffix was observed.
    if {$removedNormalSuffix} {
        regsub {_[0-9]+$} $text "" text
    }
    return [string trim $text]
}

proc ::BoomFlowCapture::buildBomItemJson {pageName partObj {lightweight 0} {occObj ""} {hierPath ""} {occCount 0}} {
    set status [::BoomFlowCapture::getSharedDboState]
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    set occId [::BoomFlowCapture::getOccurrenceIdSafe $instOcc $status]
    set objectKey [expr {$occId ne "" ? "occ:$occId" : [string trim "$partObj"]}]

    if {$lightweight} {
        set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $instOcc 1]
        if {[::BoomFlowCapture::isClearlyInvalidRefdes $refdes]} {
            return ""
        }
        return [::BoomFlowCapture::jsonObject [list \
            "refdes" [::BoomFlowCapture::jsonString $refdes] \
            "value" [::BoomFlowCapture::jsonString ""] \
            "footprint" [::BoomFlowCapture::jsonString ""] \
            "partName" [::BoomFlowCapture::jsonString ""] \
            "quantity" 1 \
            "schematicPage" [::BoomFlowCapture::jsonString $pageName] \
            "objectKey" [::BoomFlowCapture::jsonString $objectKey] \
            "occId" [::BoomFlowCapture::jsonString $occId] \
            "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
            "occurrenceCount" $occCount \
            "properties" "{}" \
        ]]
    }

    set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $instOcc 1]
    if {[::BoomFlowCapture::isClearlyInvalidRefdes $refdes]} {
        set refdes ""
    }

    set value [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {Value VALUE} 1]
    set footprint [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {"PCB Footprint" Footprint} 1]
    set partName [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {"Part Name" Part Device PartNumber} 1]

    set needsRefdesUpgrade [expr {$refdes eq "" || [::BoomFlowCapture::isWeakRefdes $refdes]}]

    # If any key field is empty (or refdes is weak), try the property iteration fallback.
    set allProps [dict create]
    if {$value eq "" || $footprint eq "" || $partName eq "" || $needsRefdesUpgrade} {
        set propSource [expr {![::BoomFlowCapture::isNullLike $instOcc] ? $instOcc : $partObj}]
        set allProps [::BoomFlowCapture::getAllPartPropertiesCached $propSource]
        if {[dict size $allProps] == 0 && ![::BoomFlowCapture::isNullLike $partObj] && "$propSource" ne "$partObj"} {
            set allProps [::BoomFlowCapture::getAllPartPropertiesCached $partObj]
        }
        if {[dict size $allProps] > 0} {
            if {$needsRefdesUpgrade} {
                set propRefdes [::BoomFlowCapture::normalizeRefdesToken \
                    [::BoomFlowCapture::lookupFromPropDict $allProps \
                        {"Part Reference" "Reference Designator" "Ref Des" REFDES RefDes Refdes "Component Reference" Designator Reference Name}]]
                if {[::BoomFlowCapture::isClearlyInvalidRefdes $propRefdes]} {
                    set propRefdes ""
                }
                if {[::BoomFlowCapture::looksLikeFullRefdes $propRefdes]} {
                    set refdes $propRefdes
                } elseif {$refdes eq "" || [::BoomFlowCapture::isWeakRefdes $refdes]} {
                    set refdes $propRefdes
                }
            }
            if {$value eq ""} {
                set value [::BoomFlowCapture::lookupFromPropDict $allProps {Value VALUE Val}]
            }
            if {$footprint eq ""} {
                set footprint [::BoomFlowCapture::lookupFromPropDict $allProps {"PCB Footprint" Footprint FOOTPRINT "PCB_Footprint"}]
            }
            if {$partName eq ""} {
                set partName [::BoomFlowCapture::lookupFromPropDict $allProps {"Part Name" Part PART Device PartNumber "Part Number" "Source Part"}]
            }
        }
    }

    if {$partName eq ""} {
        set partName [::BoomFlowCapture::tryGetObjectName $partObj]
    }

    # Clean OrCAD internal suffixes from partName (e.g. INA193AIDBVR_0.Normal -> INA193AIDBVR)
    set partName [::BoomFlowCapture::cleanPartName $partName]

    # Drop objects that do not look like BOM components.
    if {$refdes eq "" && $value eq "" && $footprint eq "" && $partName eq ""} {
        return ""
    }

    # Build all-properties JSON including iterated properties
    set propPairs [list \
        "Reference" [::BoomFlowCapture::jsonString $refdes] \
        "Value" [::BoomFlowCapture::jsonString $value] \
        "Footprint" [::BoomFlowCapture::jsonString $footprint] \
        "PartName" [::BoomFlowCapture::jsonString $partName] \
    ]

    # Include all discovered properties in the properties map
    if {[dict size $allProps] > 0} {
        dict for {pKey pVal} $allProps {
            if {[lsearch -exact {Reference Value Footprint PartName} $pKey] < 0} {
                lappend propPairs $pKey [::BoomFlowCapture::jsonString $pVal]
            }
        }
    }

    set propsJson [::BoomFlowCapture::jsonObject $propPairs]

    return [::BoomFlowCapture::jsonObject [list \
        "refdes" [::BoomFlowCapture::jsonString $refdes] \
        "value" [::BoomFlowCapture::jsonString $value] \
        "footprint" [::BoomFlowCapture::jsonString $footprint] \
        "partName" [::BoomFlowCapture::jsonString $partName] \
        "quantity" 1 \
        "schematicPage" [::BoomFlowCapture::jsonString $pageName] \
        "objectKey" [::BoomFlowCapture::jsonString $objectKey] \
        "occId" [::BoomFlowCapture::jsonString $occId] \
        "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
        "occurrenceCount" $occCount \
        "properties" $propsJson \
    ]]
}

proc ::BoomFlowCapture::getBomDataCursorResultJson {paramsJson} {
    set designName "Capture"
    set itemJsonList {}
    set message "MVP bridge connected. No parts found in active design."
    set errorDetail ""
    set pageCount 0
    set startPageIndex [::BoomFlowCapture::jsonGetInt $paramsJson pageIndex 0]
    set startPartIndex [::BoomFlowCapture::jsonGetInt $paramsJson partIndex 0]
    set requestLimit [::BoomFlowCapture::jsonGetInt $paramsJson limit 300]
    if {$startPageIndex < 0} { set startPageIndex 0 }
    if {$startPartIndex < 0} { set startPartIndex 0 }
    if {$requestLimit <= 0} { set requestLimit 300 }
    if {$requestLimit > 300} { set requestLimit 300 }
    set nextPageIndex $startPageIndex
    set nextPartIndex $startPartIndex
    set hasMore 0

    ::BoomFlowCapture::clearPartPropsCache

    set rc [catch {
        if {![info exists ::DboSession_s_pDboSession]} {
            error "DboSession_s_pDboSession is unavailable."
        }

        set sessionObj $::DboSession_s_pDboSession
        if {[::BoomFlowCapture::isNullLike $sessionObj]} {
            error "Dbo session object is empty."
        }

        if {[llength [info commands DboSession]] > 0} {
            catch {DboSession -this $sessionObj}
        }
        set status [::BoomFlowCapture::newDboState]

        set useActiveDesignOnly [::BoomFlowCapture::jsonGetBoolean $paramsJson useActiveDesign 0]
        set designPath [expr {$useActiveDesignOnly ? "" : [::BoomFlowCapture::jsonGetString $paramsJson designPath ""]}]
        set designObj ""
        if {$designPath ne ""} {
            set pathCString [::BoomFlowCapture::makeCString $designPath]
            foreach method {GetDesignAndSchematics GetDesign} {
                if {[catch {set designObj [$sessionObj $method $pathCString $status]}] == 0 && ![::BoomFlowCapture::isNullLike $designObj]} {
                    break
                }
                set designObj ""
            }
        }
        if {[::BoomFlowCapture::isNullLike $designObj]} {
            set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
        }
        if {[::BoomFlowCapture::isNullLike $designObj]} {
            error "Unable to resolve active design object."
        }

        set maybeDesignName [::BoomFlowCapture::tryGetObjectName $designObj]
        if {$maybeDesignName ne ""} {
            set designName $maybeDesignName
        }

        # Walk active root schematic + all reachable hierarchical sub-schematics & reused channels
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 0]
        set totalHierPages [llength $hierPages]
        ::BoomFlowCapture::log [format "getBomData(cursor): begin startPage=%d startPart=%d limit=%d hierPages=%d" \
            $startPageIndex $startPartIndex $requestLimit $totalHierPages]

        set selectedEntries {}
        set seenEntryKeys [dict create]
        set pageGlobalIndex 0

        foreach hPage $hierPages {
            if {$pageGlobalIndex < $startPageIndex} {
                incr pageGlobalIndex
                continue
            }

            incr pageCount
            set pageObj [dict get $hPage pageObj]
            set pageName [dict get $hPage pageName]
            set schOcc [dict get $hPage schOcc]
            set hierPath [dict get $hPage hierPath]
            set isSchContainer [dict get $hPage isSchematicContainer]
            set skipCount [expr {$pageGlobalIndex == $startPageIndex ? $startPartIndex : 0}]

            set remaining [expr {$requestLimit - [llength $selectedEntries]}]
            if {$remaining <= 0} {
                set hasMore 1
                set nextPageIndex $pageGlobalIndex
                set nextPartIndex $skipCount
                break
            }

            set probeLimit [expr {$remaining + 1}]
            if {$isSchContainer} {
                set rawLimit [expr {$skipCount + $probeLimit}]
                set pagePartObjs [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "cursor-schematic-parts" 0 0 $rawLimit]
                set filtered {}
                foreach p $pagePartObjs {
                    if {![::BoomFlowCapture::isHierarchicalBlockPart $p $status]} {
                        lappend filtered $p
                    }
                }
                set pagePartObjs $filtered
                if {$skipCount > 0} {
                    set pagePartObjs [lrange $pagePartObjs $skipCount end]
                }
                if {[llength $pagePartObjs] > $probeLimit} {
                    set pagePartObjs [lrange $pagePartObjs 0 [expr {$probeLimit - 1}]]
                }
            } else {
                set pagePartObjs [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pageObj $status "cursor-page-parts" $probeLimit $skipCount]
            }

            set hasOverflow [expr {[llength $pagePartObjs] > $remaining}]
            set usablePartObjs [expr {$hasOverflow ? [lrange $pagePartObjs 0 [expr {$remaining - 1}]] : $pagePartObjs}]

            foreach partObj $usablePartObjs {
                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $schOcc $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set dedupKey [expr {$occId ne "" ? "occ:$occId" : "${pageGlobalIndex}::[string trim $partObj]"}]
                if {[dict exists $seenEntryKeys $dedupKey]} {
                    continue
                }
                dict set seenEntryKeys $dedupKey 1
                lappend selectedEntries [dict create \
                    partObj $partObj \
                    occObj $occObj \
                    pageName $pageName \
                    hierPath $hierPath \
                    occCount $occCount \
                ]
            }

            if {$hasOverflow} {
                set hasMore 1
                set nextPageIndex $pageGlobalIndex
                set nextPartIndex [expr {$skipCount + $remaining}]
                break
            }

            set nextPageIndex [expr {$pageGlobalIndex + 1}]
            set nextPartIndex 0

            if {[llength $selectedEntries] >= $requestLimit && $nextPageIndex < $totalHierPages} {
                set hasMore 1
                break
            }
            incr pageGlobalIndex
        }

        set buildIndex 0
        foreach entry $selectedEntries {
            set partObj [dict get $entry partObj]
            set occObj [dict get $entry occObj]
            set pageName [dict get $entry pageName]
            set hierPath [dict get $entry hierPath]
            set occCount [dict get $entry occCount]
            set itemJson [::BoomFlowCapture::buildBomItemJson $pageName $partObj 1 $occObj $hierPath $occCount]
            if {$itemJson ne ""} {
                lappend itemJsonList $itemJson
            }
            incr buildIndex
        }

        ::BoomFlowCapture::log [format "getBomData(cursor): hierPages=%d pagesScanned=%d returned=%d startPage=%d startPart=%d nextPage=%d nextPart=%d hasMore=%d" \
            $totalHierPages $pageCount [llength $itemJsonList] $startPageIndex $startPartIndex $nextPageIndex $nextPartIndex $hasMore]

        if {[llength $itemJsonList] > 0} {
            set message [format "BOM extracted from active design (%d parts)." [llength $itemJsonList]]
        }
    } errorMessage]

    if {$rc != 0} {
        set message "BOM extraction failed. Returning empty result."
        set errorDetail "$errorMessage"
        ::BoomFlowCapture::log "getBomData(cursor) failed: $errorDetail"
    }

    set resultPairs [list \
        "designName" [::BoomFlowCapture::jsonString $designName] \
        "totalParts" [llength $itemJsonList] \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
        "paginationMode" [::BoomFlowCapture::jsonString "cursor"] \
        "returnedCount" [llength $itemJsonList] \
        "nextPageIndex" $nextPageIndex \
        "nextPartIndex" $nextPartIndex \
        "hasMore" [expr {$hasMore ? "true" : "false"}] \
    ]

    if {$errorDetail ne ""} {
        lappend resultPairs "errorDetail" [::BoomFlowCapture::jsonString $errorDetail]
    }

    return [::BoomFlowCapture::jsonObject $resultPairs]
}

proc ::BoomFlowCapture::getBomDataResultJson {paramsJson} {
    if {[string equal -nocase [::BoomFlowCapture::jsonGetString $paramsJson paginationMode ""] "cursor"]} {
        return [::BoomFlowCapture::getBomDataCursorResultJson $paramsJson]
    }

    set designName "Capture"
    set itemJsonList {}
    set message "MVP bridge connected. No parts found in active design."
    set errorDetail ""
    set pageCount 0
    set directDesignPartCount 0
    set expandedDesignPartCount 0

    ::BoomFlowCapture::clearPartPropsCache

    # Optional request controls (all backward compatible):
    #   lightweight: skip footprint/partName + all-properties iteration (refdes/value/page only)
    #   offset/limit: paginate over the collected part list so a single request does a
    #                 bounded amount of native work and returns a bounded payload.
    set lightweight [::BoomFlowCapture::jsonGetBoolean $paramsJson lightweight 0]
    set requestOffset [::BoomFlowCapture::jsonGetInt $paramsJson offset 0]
    set requestLimit [::BoomFlowCapture::jsonGetInt $paramsJson limit 0]
    if {$requestOffset < 0} { set requestOffset 0 }
    if {$requestLimit < 0} { set requestLimit 0 }
    set totalCandidates 0
    set sliceNextOffset $requestOffset
    set sliceHasMore 0
    set collectTarget [::BoomFlowCapture::getBomCollectTarget $requestOffset $requestLimit]

    set rc [catch {
        if {![info exists ::DboSession_s_pDboSession]} {
            error "DboSession_s_pDboSession is unavailable."
        }

        set sessionObj $::DboSession_s_pDboSession
        if {[::BoomFlowCapture::isNullLike $sessionObj]} {
            error "Dbo session object is empty."
        }

        if {[llength [info commands DboSession]] > 0} {
            catch {DboSession -this $sessionObj}
        }
        set status [::BoomFlowCapture::newDboState]

        # If a specific design path is requested, load that design;
        # otherwise fall back to the currently active design.
        set designPath [::BoomFlowCapture::jsonGetString $paramsJson designPath ""]
        set designObj ""
        if {$designPath ne ""} {
            set pathCString [::BoomFlowCapture::makeCString $designPath]
            foreach method {GetDesignAndSchematics GetDesign} {
                if {[catch {set designObj [$sessionObj $method $pathCString $status]}] == 0 && ![::BoomFlowCapture::isNullLike $designObj]} {
                    break
                }
                set designObj ""
            }
        }
        if {[::BoomFlowCapture::isNullLike $designObj]} {
            set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
        }
        if {[::BoomFlowCapture::isNullLike $designObj]} {
            error "Unable to resolve active design object."
        }

        set maybeDesignName [::BoomFlowCapture::tryGetObjectName $designObj]
        if {$maybeDesignName ne ""} {
            set designName $maybeDesignName
        }

        set readAllPages [expr {!($lightweight && $requestLimit > 0)}]
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status $readAllPages]

        set collectedEntries {}
        set seenEntryKeys [dict create]
        set pageIdx 0

        foreach hPage $hierPages {
            if {[::BoomFlowCapture::isBomCollectLimitReached [llength $collectedEntries] $collectTarget]} {
                break
            }
            incr pageCount
            set pageObj [dict get $hPage pageObj]
            set pageName [dict get $hPage pageName]
            set schOcc [dict get $hPage schOcc]
            set hierPath [dict get $hPage hierPath]
            set isSchContainer [dict get $hPage isSchematicContainer]

            set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $collectedEntries] $collectTarget]
            if {$isSchContainer} {
                set rawParts [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "bom-schematic-parts" 0 0 $remaining]
                set pageParts {}
                foreach p $rawParts {
                    if {![::BoomFlowCapture::isHierarchicalBlockPart $p $status]} {
                        lappend pageParts $p
                    }
                }
            } else {
                set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pageObj $status "bom-hier-page-parts" $remaining]
            }

            foreach partObj $pageParts {
                if {[::BoomFlowCapture::isBomCollectLimitReached [llength $collectedEntries] $collectTarget]} {
                    break
                }
                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $schOcc $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set dedupKey [expr {$occId ne "" ? "occ:$occId" : "${pageIdx}::[string trim $partObj]"}]
                if {[dict exists $seenEntryKeys $dedupKey]} {
                    continue
                }
                dict set seenEntryKeys $dedupKey 1
                lappend collectedEntries [dict create \
                    partObj $partObj \
                    occObj $occObj \
                    pageName $pageName \
                    hierPath $hierPath \
                    occCount $occCount \
                ]
            }
            incr pageIdx
        }

        # Fallback: design-level parts if hierarchical page traversal yielded nothing
        if {[llength $collectedEntries] == 0 && !($lightweight && $requestLimit > 0)} {
            set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $collectedEntries] $collectTarget]
            set designPartObjs [::BoomFlowCapture::getPartObjectsFromContainer $designObj $status "design-parts" 1 1 $remaining]
            set directDesignPartCount [llength $designPartObjs]
            set expandedDesignPartObjs [::BoomFlowCapture::expandDefinitionPartsToInstances $designPartObjs $status "design-parts-expand"]
            set expandedDesignPartCount [llength $expandedDesignPartObjs]
            foreach partObj $expandedDesignPartObjs {
                if {[::BoomFlowCapture::isHierarchicalBlockPart $partObj $status]} {
                    continue
                }
                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj "" $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set dedupKey [expr {$occId ne "" ? "occ:$occId" : [string trim "$partObj"]}]
                if {[dict exists $seenEntryKeys $dedupKey]} {
                    continue
                }
                dict set seenEntryKeys $dedupKey 1
                set resolvedPage [::BoomFlowCapture::resolvePartPageName $partObj "Unknown Page" $lightweight]
                lappend collectedEntries [dict create \
                    partObj $partObj \
                    occObj $occObj \
                    pageName $resolvedPage \
                    hierPath "" \
                    occCount $occCount \
                ]
            }
        }

        set totalCandidates [llength $collectedEntries]
        set sliceStart $requestOffset
        if {$sliceStart > $totalCandidates} {
            set sliceStart $totalCandidates
        }
        if {$requestLimit > 0} {
            set sliceEnd [expr {$sliceStart + $requestLimit}]
            if {$sliceEnd > $totalCandidates} {
                set sliceEnd $totalCandidates
            }
        } else {
            set sliceEnd $totalCandidates
        }
        set sliceNextOffset $sliceEnd
        set sliceHasMore [expr {$sliceEnd < $totalCandidates ? 1 : 0}]

        set sliceEntries {}
        if {$sliceEnd > $sliceStart} {
            set sliceEntries [lrange $collectedEntries $sliceStart [expr {$sliceEnd - 1}]]
        }
        foreach entry $sliceEntries {
            set partObj [dict get $entry partObj]
            set occObj [dict get $entry occObj]
            set pageName [dict get $entry pageName]
            set hierPath [dict get $entry hierPath]
            set occCount [dict get $entry occCount]
            set itemJson [::BoomFlowCapture::buildBomItemJson $pageName $partObj $lightweight $occObj $hierPath $occCount]
            if {$itemJson ne ""} {
                lappend itemJsonList $itemJson
            }
        }

        ::BoomFlowCapture::log [format "getBomData: hierPages=%d uniqueParts=%d directDesignParts=%d expandedDesignParts=%d" \
            $pageCount [llength $collectedEntries] $directDesignPartCount $expandedDesignPartCount]

        if {[llength $itemJsonList] > 0} {
            set message [format "BOM extracted from active design (%d parts)." [llength $itemJsonList]]
        } else {
            set message [format "No BOM parts detected in active design. pages=%d directDesignParts=%d" $pageCount $directDesignPartCount]
        }
    } errorMessage]

    if {$rc != 0} {
        set message "BOM extraction failed. Returning empty result."
        set errorDetail "$errorMessage"
        ::BoomFlowCapture::log "getBomData failed: $errorDetail"
    }

    set resultPairs [list \
        "designName" [::BoomFlowCapture::jsonString $designName] \
        "totalParts" [llength $itemJsonList] \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
        "total" $totalCandidates \
        "offset" $requestOffset \
        "returnedCount" [llength $itemJsonList] \
        "nextOffset" $sliceNextOffset \
        "hasMore" [expr {$sliceHasMore ? "true" : "false"}] \
    ]

    if {$errorDetail ne ""} {
        lappend resultPairs "errorDetail" [::BoomFlowCapture::jsonString $errorDetail]
    }

    return [::BoomFlowCapture::jsonObject $resultPairs]
}
