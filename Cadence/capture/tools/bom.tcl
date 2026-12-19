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

proc ::BoomFlowCapture::buildBomItemJson {pageName partObj {lightweight 0}} {
    if {$lightweight} {
        set refdes [::BoomFlowCapture::resolvePartRefdesLightweight $partObj]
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
            "objectKey" [::BoomFlowCapture::jsonString [string trim "$partObj"]] \
            "properties" "{}" \
        ]]
    }

    set refdes [::BoomFlowCapture::resolvePartRefdes $partObj]
    if {[::BoomFlowCapture::isClearlyInvalidRefdes $refdes]} {
        set refdes ""
    }

    set value [::BoomFlowCapture::tryGetPropertyValue $partObj {Value VALUE}]

    set footprint [::BoomFlowCapture::tryGetPropertyValue $partObj {"PCB Footprint" Footprint}]
    set partName [::BoomFlowCapture::tryGetPropertyValue $partObj {"Part Name" Part Device PartNumber}]

    set needsRefdesUpgrade [expr {$refdes eq "" || [::BoomFlowCapture::isWeakRefdes $refdes]}]

    # If any key field is empty (or refdes is weak), try the property iteration fallback.
    if {$value eq "" || $footprint eq "" || $partName eq "" || $needsRefdesUpgrade} {
        set allProps [::BoomFlowCapture::getAllPartPropertiesCached $partObj]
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
    if {[info exists allProps] && [dict size $allProps] > 0} {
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
        "objectKey" [::BoomFlowCapture::jsonString [string trim "$partObj"]] \
        "properties" $propsJson \
    ]]
}

proc ::BoomFlowCapture::getBomDataCursorResultJson {paramsJson} {
    set designName "Capture"
    set itemJsonList {}
    set message "MVP bridge connected. No parts found in active design."
    set errorDetail ""
    set schematicCount 0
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

        set schematicObjs [::BoomFlowCapture::collectDesignSchematicObjects $designObj $status "cursor-design-schematics"]
        set schematicObjs [::BoomFlowCapture::filterSchematicsToRoot $designObj $schematicObjs $status "cursor-bom"]
        set schematicCount [llength $schematicObjs]
        ::BoomFlowCapture::log [format "getBomData(cursor): begin startPage=%d startPart=%d limit=%d schematics=%d" \
            $startPageIndex $startPartIndex $requestLimit $schematicCount]

        if {[llength $schematicObjs] == 0} {
            foreach method {GetRootSchematic GetSchematic} {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj $method $status] candidateRc candidate
                if {$candidateRc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    lappend schematicObjs $candidate
                    set schematicCount [llength $schematicObjs]
                    break
                }
            }
        }

        set pageGlobalIndex 0
        set selectedPartObjs {}
        set partPageMap [dict create]
        set stopScan 0

        foreach schematicObj $schematicObjs {
            if {$stopScan} { break }

            set schematicName ""
            foreach nameMethod {GetPageName GetName GetDisplayName GetTitle} {
                set candidate [::BoomFlowCapture::tryGetTextByMethod $schematicObj $nameMethod]
                if {$candidate ne "" && ![regexp -nocase {\.dsn$} $candidate]} {
                    set schematicName $candidate
                    break
                }
            }
            if {$schematicName eq ""} {
                set schematicName "Schematic [expr {$pageGlobalIndex + 1}]"
            }

            set pageObjs [::BoomFlowCapture::collectSchematicPageObjects $schematicObj $status "cursor-schematic-pages" 0]
            if {[llength $pageObjs] == 0} {
                set pageObjs [list $schematicObj]
            }
            ::BoomFlowCapture::log [format "getBomData(cursor): schematic pageCandidates=%d startPage=%d" \
                [llength $pageObjs] $startPageIndex]

            foreach pageObj $pageObjs {
                if {$pageGlobalIndex < $startPageIndex} {
                    incr pageGlobalIndex
                    continue
                }

                incr pageCount
                set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
                if {$pageName eq ""} {
                    set pageName $schematicName
                }
                set pageName [::BoomFlowCapture::composeSchematicPageName $schematicName $pageName]
                set skipCount [expr {$pageGlobalIndex == $startPageIndex ? $startPartIndex : 0}]

                set remaining [expr {$requestLimit - [llength $selectedPartObjs]}]
                if {$remaining <= 0} {
                    set hasMore 1
                    set nextPageIndex $pageGlobalIndex
                    set nextPartIndex $skipCount
                    set stopScan 1
                    break
                }

                set probeLimit [expr {$remaining + 1}]
                if {[llength $pageObjs] == 1 && [string trim "$pageObj"] eq [string trim "$schematicObj"]} {
                    set rawLimit [expr {$skipCount + $probeLimit}]
                    ::BoomFlowCapture::log [format "getBomData(cursor): collect schematicPage=%d skip=%d limit=%d" \
                        $pageGlobalIndex $skipCount $rawLimit]
                    set pagePartObjs [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "cursor-schematic-parts" 0 0 $rawLimit]
                    if {$skipCount > 0} {
                        set pagePartObjs [lrange $pagePartObjs $skipCount end]
                    }
                    if {[llength $pagePartObjs] > $probeLimit} {
                        set pagePartObjs [lrange $pagePartObjs 0 [expr {$probeLimit - 1}]]
                    }
                } else {
                    ::BoomFlowCapture::log [format "getBomData(cursor): collect page=%d skip=%d limit=%d" \
                        $pageGlobalIndex $skipCount $probeLimit]
                    set pagePartObjs [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status "cursor-page-parts" $probeLimit $skipCount]
                }
                ::BoomFlowCapture::log [format "getBomData(cursor): collected page=%d parts=%d selectedBefore=%d" \
                    $pageGlobalIndex [llength $pagePartObjs] [llength $selectedPartObjs]]

                if {[llength $pagePartObjs] > $remaining} {
                    set usablePartObjs [lrange $pagePartObjs 0 [expr {$remaining - 1}]]
                    ::BoomFlowCapture::appendPartsWithPage selectedPartObjs partPageMap $usablePartObjs $pageName
                    set hasMore 1
                    set nextPageIndex $pageGlobalIndex
                    set nextPartIndex [expr {$skipCount + $remaining}]
                    set stopScan 1
                    break
                }

                ::BoomFlowCapture::appendPartsWithPage selectedPartObjs partPageMap $pagePartObjs $pageName
                set nextPageIndex [expr {$pageGlobalIndex + 1}]
                set nextPartIndex 0

                if {[llength $selectedPartObjs] >= $requestLimit} {
                    set hasMore 1
                    set stopScan 1
                    break
                }
                incr pageGlobalIndex
            }
        }

        set buildIndex 0
        foreach partObj $selectedPartObjs {
            set pageName "Unknown Page"
            if {[dict exists $partPageMap $partObj]} {
                set pageName [dict get $partPageMap $partObj]
            }
            set itemJson [::BoomFlowCapture::buildBomItemJson $pageName $partObj 1]
            if {$itemJson ne ""} {
                lappend itemJsonList $itemJson
            }
            incr buildIndex
            if {$buildIndex % 25 == 0} {
                ::BoomFlowCapture::log [format "getBomData(cursor): builtItems=%d" $buildIndex]
            }
        }

        ::BoomFlowCapture::log [format "getBomData(cursor): schematics=%d pagesScanned=%d returned=%d startPage=%d startPart=%d nextPage=%d nextPart=%d hasMore=%d" \
            $schematicCount $pageCount [llength $itemJsonList] $startPageIndex $startPartIndex $nextPageIndex $nextPartIndex $hasMore]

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
    set schematicCount 0
    set pageCount 0
    set directDesignPartCount 0
    set expandedDesignPartCount 0
    set directSchematicPartCount 0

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

        set uniquePartObjs {}
        set partPageMap [dict create]
        set schematicNameList {}

        set schematicObjs [::BoomFlowCapture::collectDesignSchematicObjects $designObj $status "design-schematics"]
        set schematicObjs [::BoomFlowCapture::filterSchematicsToRoot $designObj $schematicObjs $status "bom"]
        set schematicCount [llength $schematicObjs]

        # Phase 1: Try design-level pages only when no root/main schematic is available.
        if {[llength $schematicObjs] == 0} {
            set designPageObjs [::BoomFlowCapture::collectIteratorItemsAll \
                $designObj \
                $status \
                {NewPagesIter NewPageIter NewSheetsIter NewSheetIter NewViewsIter NewViewIter} \
                {NextPage NextSheet NextView Next} \
                "design-pages" \
            ]
            set designPageObjs [::BoomFlowCapture::sortPageObjectsByName $designPageObjs]

            foreach pageObj $designPageObjs {
                if {[::BoomFlowCapture::isBomCollectLimitReached [llength $uniquePartObjs] $collectTarget]} {
                    break
                }
                incr pageCount
                set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
                if {$pageName eq ""} {
                    set pageName "Unknown Page"
                }
                set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $uniquePartObjs] $collectTarget]
                set pagePartObjs [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "design-page-parts" 0 0 $remaining]
                if {[::BoomFlowCapture::appendPartsWithPageLimited uniquePartObjs partPageMap $pagePartObjs $pageName $collectTarget]} {
                    break
                }
            }
        }

        # Phase 2: Iterate schematics -- in OrCAD Dbo, each schematic IS a page
        # Also try direct GetSchematic/GetRootSchematic methods
        if {[llength $schematicObjs] == 0} {
            foreach method {GetRootSchematic GetSchematic} {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj $method $status] rc candidate
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    lappend schematicObjs $candidate
                    set schematicCount [llength $schematicObjs]
                    ::BoomFlowCapture::log "getBomData: Got schematic via $method"
                    break
                }
            }
        }

        foreach schematicObj $schematicObjs {
            if {[::BoomFlowCapture::isBomCollectLimitReached [llength $uniquePartObjs] $collectTarget]} {
                break
            }
            # Try GetPageName first (most specific), then generic name methods
            set schematicName ""
            foreach nameMethod {GetPageName GetName GetDisplayName GetTitle} {
                set candidate [::BoomFlowCapture::tryGetTextByMethod $schematicObj $nameMethod]
                if {$candidate ne "" && ![regexp -nocase {\.dsn$} $candidate]} {
                    set schematicName $candidate
                    break
                }
            }
            if {$schematicName eq ""} {
                set schematicName "Schematic [expr {$pageCount + 1}]"
            }
            if {[lsearch -exact $schematicNameList $schematicName] < 0} {
                lappend schematicNameList $schematicName
            }

            # Phase 3: Some designs have sub-pages under schematics
            set readAllPages [expr {!($lightweight && $requestLimit > 0)}]
            set pageObjs [::BoomFlowCapture::collectSchematicPageObjects $schematicObj $status "schematic-pages" $readAllPages]

            if {[llength $pageObjs] > 0} {
                set partCountBeforePages [llength $uniquePartObjs]
                foreach pageObj $pageObjs {
                    if {[::BoomFlowCapture::isBomCollectLimitReached [llength $uniquePartObjs] $collectTarget]} {
                        break
                    }
                    incr pageCount
                    set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
                    if {$pageName eq ""} {
                        set pageName $schematicName
                    }
                    set pageName [::BoomFlowCapture::composeSchematicPageName $schematicName $pageName]

                    set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $uniquePartObjs] $collectTarget]
                    set partObjs [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status "schematic-page-parts" $remaining]
                    if {[::BoomFlowCapture::appendPartsWithPageLimited uniquePartObjs partPageMap $partObjs $pageName $collectTarget]} {
                        break
                    }
                }
                if {[llength $pageObjs] <= 1 && [llength $uniquePartObjs] == $partCountBeforePages && ![::BoomFlowCapture::isBomCollectLimitReached [llength $uniquePartObjs] $collectTarget]} {
                    set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $uniquePartObjs] $collectTarget]
                    set schematicPartObjs [::BoomFlowCapture::getPartObjectsFromContainer $schematicObj $status "schematic-parts-page-fallback" 0 1 $remaining]
                    set directSchematicPartCount [expr {$directSchematicPartCount + [llength $schematicPartObjs]}]
                    ::BoomFlowCapture::appendPartsWithPageLimited uniquePartObjs partPageMap $schematicPartObjs $schematicName $collectTarget
                }
            } else {
                # Get parts directly from the schematic when the schematic itself is the page.
                set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $uniquePartObjs] $collectTarget]
                set schematicPartObjs [::BoomFlowCapture::getPartObjectsFromContainer $schematicObj $status "schematic-parts" 0 0 $remaining]
                set directSchematicPartCount [expr {$directSchematicPartCount + [llength $schematicPartObjs]}]
                ::BoomFlowCapture::appendPartsWithPageLimited uniquePartObjs partPageMap $schematicPartObjs $schematicName $collectTarget
            }
        }

        # Phase 4: Use design-level parts if nothing found from schematics/pages
        set designPartObjs {}
        set expandedDesignPartObjs {}
        if {![::BoomFlowCapture::isBomCollectLimitReached [llength $uniquePartObjs] $collectTarget] && !($lightweight && $requestLimit > 0 && [llength $uniquePartObjs] > 0)} {
            set remaining [::BoomFlowCapture::remainingBomCollectCapacity [llength $uniquePartObjs] $collectTarget]
            set designPartObjs [::BoomFlowCapture::getPartObjectsFromContainer $designObj $status "design-parts" 1 1 $remaining]
            set directDesignPartCount [llength $designPartObjs]
            set expandedDesignPartObjs [::BoomFlowCapture::expandDefinitionPartsToInstances $designPartObjs $status "design-parts-expand"]
            set expandedDesignPartCount [llength $expandedDesignPartObjs]
        }

        if {$pageCount > 1 && [llength $uniquePartObjs] > 0 && $expandedDesignPartCount > 0 && [llength $uniquePartObjs] >= $expandedDesignPartCount} {
            set mappedPages {}
            dict for {_ mappedPageName} $partPageMap {
                if {$mappedPageName eq "" || $mappedPageName eq "Unknown Page"} {
                    continue
                }
                if {[lsearch -exact $mappedPages $mappedPageName] < 0} {
                    lappend mappedPages $mappedPageName
                }
            }
            if {[llength $mappedPages] == 1} {
                ::BoomFlowCapture::log "getBomData: single-page mapping covered the full design; resolving pages from part ownership instead"
                foreach partObj $uniquePartObjs {
                    dict set partPageMap $partObj "Unknown Page"
                }
            }
        }

        if {[llength $uniquePartObjs] == 0 && [llength $expandedDesignPartObjs] > 0} {
            set designLevelFallbackPage "Unknown Page"
            if {$pageCount <= 1 && [llength $schematicNameList] == 1} {
                set onlySchematicName [lindex $schematicNameList 0]
                if {$onlySchematicName ne "" && [::BoomFlowCapture::isLikelyPageName $onlySchematicName]} {
                    set designLevelFallbackPage $onlySchematicName
                }
            }
            ::BoomFlowCapture::log "getBomData: Using design-level parts (raw=$directDesignPartCount expanded=$expandedDesignPartCount), fallbackPage=$designLevelFallbackPage"
            ::BoomFlowCapture::appendPartsWithPageLimited uniquePartObjs partPageMap $expandedDesignPartObjs $designLevelFallbackPage $collectTarget
        }

        set bomDebugCount 0
        set totalCandidates [llength $uniquePartObjs]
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

        set sliceParts {}
        if {$sliceEnd > $sliceStart} {
            set sliceParts [lrange $uniquePartObjs $sliceStart [expr {$sliceEnd - 1}]]
        }
        foreach partObj $sliceParts {
            set fallbackPageName "Unknown Page"
            if {[dict exists $partPageMap $partObj]} {
                set fallbackPageName [dict get $partPageMap $partObj]
            }
            set pageName [::BoomFlowCapture::resolvePartPageName $partObj $fallbackPageName $lightweight]
            set pageRootName $pageName
            set slashIdx [string first "/" $pageRootName]
            if {$slashIdx >= 0} {
                set pageRootName [string range $pageRootName 0 [expr {$slashIdx - 1}]]
            }
            if {[::BoomFlowCapture::isBackupLikeSchematicName $pageRootName]} {
                continue
            }
            set itemJson [::BoomFlowCapture::buildBomItemJson $pageName $partObj $lightweight]
            if {$itemJson eq ""} {
                continue
            }
            lappend itemJsonList $itemJson

            # Debug log for first 3 parts
            if {$bomDebugCount < 3} {
                set partClass [::BoomFlowCapture::getDboClassName $partObj]
                if {$partClass eq ""} {
                    set partClass "UnknownClass"
                }
                ::BoomFlowCapture::debugLog "BOM sample #$bomDebugCount: class=$partClass page=$pageName fallback=$fallbackPageName json=$itemJson"
                incr bomDebugCount
            }
        }

        ::BoomFlowCapture::log [format "getBomData: schematics=%d pages=%d uniqueParts=%d directDesignParts=%d expandedDesignParts=%d directSchematicParts=%d" \
            $schematicCount $pageCount [llength $uniquePartObjs] $directDesignPartCount $expandedDesignPartCount $directSchematicPartCount]

        if {[llength $itemJsonList] > 0} {
            set message [format "BOM extracted from active design (%d parts)." [llength $itemJsonList]]
        } else {
            set message [format "No BOM parts detected in active design. schematics=%d pages=%d directDesignParts=%d directSchematicParts=%d" $schematicCount $pageCount $directDesignPartCount $directSchematicPartCount]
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
