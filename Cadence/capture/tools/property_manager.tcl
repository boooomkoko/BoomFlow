# BoomFlow OrCAD Capture Tool Module: Property Manager (Inspect, Locate & Edit)
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::isKnownReadOnlyPropertyName {propName} {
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
        "id"
    } $lowered] >= 0}]
}

proc ::BoomFlowCapture::getPartObjectIdSafe {partObj} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return ""
    }
    set status [::BoomFlowCapture::newDboState]
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetId $status] rc objId
    if {$rc == 0} {
        set cleaned [string trim "$objId"]
        if {$cleaned ne "" && ![::BoomFlowCapture::isNullLike $cleaned]} {
            return $cleaned
        }
    }
    return ""
}

proc ::BoomFlowCapture::getPartEffectivePropsDetailed {partObj} {
    set propDict [dict create]
    set readOnlyDict [dict create]
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return [dict create props $propDict readOnly $readOnlyDict]
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set usedEffectiveIter 0

    # Primary path: official 4-arg DboEffectivePropsIter (matches Capture's own Property Editor)
    if {[llength [info commands DboTclHelper_sMakeDboValueType]] > 0 && [llength [info commands DboTclHelper_sMakeInt]] > 0} {
        set iterObj ""
        foreach createArgs [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $partObj NewEffectivePropsIter $createArgs] rc candidate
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
                while {$guard < 300} {
                    incr guard
                    set nextRc [catch {set retState [$iterObj NextEffectiveProp $nameCStr $valCStr $propType $editablePtr]} nextErr]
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
                    set pName [::BoomFlowCapture::cstringToString $nameCStr]
                    set pVal [::BoomFlowCapture::cstringToString $valCStr]
                    set cleanName [string trim "$pName"]
                    if {$cleanName eq ""} {
                        continue
                    }
                    dict set propDict $cleanName $pVal

                    set isEditable 1
                    if {[llength [info commands DboTclHelper_sGetInt]] > 0} {
                        if {[catch {set edVal [DboTclHelper_sGetInt $editablePtr]}] == 0 && [string is integer -strict $edVal]} {
                            set isEditable [expr {$edVal != 0}]
                        }
                    } elseif {[::BoomFlowCapture::isKnownReadOnlyPropertyName $cleanName]} {
                        set isEditable 0
                    }
                    if {!$isEditable} {
                        dict set readOnlyDict $cleanName 1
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

    # Fallback path: iterate user/display/generic properties when 4-arg EffectivePropsIter is unavailable
    if {!$usedEffectiveIter} {
        foreach createMethod {NewUserPropsIter NewPropsIter NewDisplayPropsIter} {
            foreach createArgs [list [list $status] [list]] {
                lassign [::BoomFlowCapture::invokeMethod $partObj $createMethod $createArgs] createRc iterObj
                if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
                    continue
                }
                set guard 0
                while {$guard < 250} {
                    incr guard
                    set hasNext 0
                    set propObj ""
                    foreach nextMethod {NextUserProp NextProp NextDisplayProp Next} {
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
                    set pName ""
                    foreach nameMethod {GetName GetDisplayName} {
                        set nameVal [::BoomFlowCapture::tryGetTextByMethod $propObj $nameMethod]
                        if {$nameVal ne ""} {
                            set pName $nameVal
                            break
                        }
                    }
                    if {$pName eq ""} {
                        continue
                    }
                    set pVal ""
                    foreach valMethod {GetStringValue GetEffectiveStringValue GetValue GetDisplayValue} {
                        set candidateVal [::BoomFlowCapture::tryGetTextByMethod $propObj $valMethod]
                        if {$candidateVal ne ""} {
                            set pVal $candidateVal
                            break
                        }
                    }
                    if {![dict exists $propDict $pName] || [dict get $propDict $pName] eq ""} {
                        dict set propDict $pName $pVal
                    }
                    if {[::BoomFlowCapture::isKnownReadOnlyPropertyName $pName]} {
                        dict set readOnlyDict $pName 1
                    }
                }
                catch {delete_DboUserPropsIter $iterObj}
                catch {delete_DboDisplayPropsIter $iterObj}
                catch {$iterObj -delete}
                break
            }
        }
    }

    return [dict create props $propDict readOnly $readOnlyDict]
}

proc ::BoomFlowCapture::lookupPropDictCI {propDict candidates} {
    foreach cand $candidates {
        if {[dict exists $propDict $cand]} {
            set v [string trim "[dict get $propDict $cand]"]
            if {$v ne ""} {
                return $v
            }
        }
    }
    dict for {k v} $propDict {
        set cleanVal [string trim "$v"]
        if {$cleanVal eq ""} {
            continue
        }
        foreach cand $candidates {
            if {[string equal -nocase $k $cand]} {
                return $cleanVal
            }
        }
    }
    return ""
}

proc ::BoomFlowCapture::getPartCenterUserCoords {partObj pageObj} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return ""
    }
    set status [::BoomFlowCapture::newDboState]
    set gran 100.0
    if {![::BoomFlowCapture::isNullLike $pageObj]} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $pageObj GetPhysicalGranularity $status] gRc gVal
        if {$gRc == 0 && [string is double -strict $gVal] && $gVal > 0} {
            set gran [expr {double($gVal)}]
        }
    }

    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetBoundingBox $status] bRc bbox
    if {$bRc == 0 && ![::BoomFlowCapture::isNullLike $bbox]} {
        set left ""
        set top ""
        set right ""
        set bottom ""
        if {[llength [info commands DboTclHelper_sGetCRectTopLeft]] > 0 && [llength [info commands DboTclHelper_sGetCRectBottomRight]] > 0} {
            if {[catch {
                set tl [DboTclHelper_sGetCRectTopLeft $bbox]
                set br [DboTclHelper_sGetCRectBottomRight $bbox]
                set left [DboTclHelper_sGetCPointX $tl]
                set top [DboTclHelper_sGetCPointY $tl]
                set right [DboTclHelper_sGetCPointX $br]
                set bottom [DboTclHelper_sGetCPointY $br]
            }] == 0} {
                if {[string is double -strict $left] && [string is double -strict $right] && [string is double -strict $top] && [string is double -strict $bottom]} {
                    set cx [expr {(double($left) + double($right)) / (2.0 * $gran)}]
                    set cy [expr {(double($top) + double($bottom)) / (2.0 * $gran)}]
                    return [list $cx $cy]
                }
            }
        }
    }

    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetLocation $status] lRc pt
    if {$lRc == 0 && ![::BoomFlowCapture::isNullLike $pt]} {
        if {[llength [info commands DboTclHelper_sGetCPointX]] > 0 && [llength [info commands DboTclHelper_sGetCPointY]] > 0} {
            if {[catch {
                set lx [DboTclHelper_sGetCPointX $pt]
                set ly [DboTclHelper_sGetCPointY $pt]
            }] == 0} {
                if {[string is double -strict $lx] && [string is double -strict $ly]} {
                    return [list [expr {double($lx) / $gran}] [expr {double($ly) / $gran}]]
                }
            }
        }
    }
    return ""
}

proc ::BoomFlowCapture::makeRefdesSortKey {refdes} {
    set clean [string toupper [string trim "$refdes"]]
    if {[regexp {^([A-Z_]+)([0-9]+)(.*)$} $clean _ prefix num suffix]} {
        set numVal 0
        catch {set numVal [expr {int($num)}]}
        return [format "%-8s%010d%s" $prefix $numVal $suffix]
    }
    return [format "%-8s9999999999%s" "ZZZZZZZZ" $clean]
}

proc ::BoomFlowCapture::comparePropertyManagerRows {first second} {
    set p1 [dict get $first pageOrder]
    set p2 [dict get $second pageOrder]
    if {$p1 != $p2} {
        return [expr {$p1 < $p2 ? -1 : 1}]
    }
    set k1 [dict get $first sortKey]
    set k2 [dict get $second sortKey]
    return [string compare $k1 $k2]
}

proc ::BoomFlowCapture::sortPropertyManagerColumns {allColsDict} {
    set priorityOrder {
        "Part Reference"
        "Reference"
        "Value"
        "PCB Footprint"
        "Tolerance"
        "Voltage"
        "Manufacturer"
        "MPN"
        "Manufacturer Part Number"
        "Description"
        "Source Package"
        "Source Part"
        "Source Library"
        "Primitive"
    }
    set ordered {}
    set usedLower [dict create]

    foreach prio $priorityOrder {
        dict for {colName _} $allColsDict {
            if {[string equal -nocase $colName $prio]} {
                set low [string tolower $colName]
                if {![dict exists $usedLower $low]} {
                    lappend ordered $colName
                    dict set usedLower $low 1
                }
            }
        }
    }

    set extras {}
    dict for {colName _} $allColsDict {
        set low [string tolower $colName]
        if {![dict exists $usedLower $low]} {
            lappend extras $colName
            dict set usedLower $low 1
        }
    }
    foreach colName [lsort -dictionary $extras] {
        lappend ordered $colName
    }
    return $ordered
}

proc ::BoomFlowCapture::buildPropertyManagerRow {partObj pageName schematicName rawPageName pageOrder} {
    set detail [::BoomFlowCapture::getPartEffectivePropsDetailed $partObj]
    set propDict [dict get $detail props]
    set readOnlyDict [dict get $detail readOnly]

    set objectId [::BoomFlowCapture::getPartObjectIdSafe $partObj]
    set refdes [::BoomFlowCapture::lookupPropDictCI $propDict {"Part Reference" Reference RefDes Ref}]
    if {$refdes eq "" || [::BoomFlowCapture::isClearlyInvalidRefdes $refdes]} {
        set refdes [::BoomFlowCapture::resolvePartRefdes $partObj]
    }
    if {$refdes ne "" && ![dict exists $propDict "Part Reference"]} {
        dict set propDict "Part Reference" $refdes
    }

    set value [::BoomFlowCapture::lookupPropDictCI $propDict {Value "Part Value" VAL}]
    if {$value eq ""} {
        set value [::BoomFlowCapture::tryGetPropertyValue $partObj {Value "Part Value" VAL}]
        if {$value ne "" && ![dict exists $propDict "Value"]} {
            dict set propDict "Value" $value
        }
    }

    set footprint [::BoomFlowCapture::lookupPropDictCI $propDict {"PCB Footprint" Footprint "PCB_Footprint" Package}]
    if {$footprint eq ""} {
        set footprint [::BoomFlowCapture::tryGetPropertyValue $partObj {"PCB Footprint" Footprint "PCB_Footprint" Package}]
        if {$footprint ne "" && ![dict exists $propDict "PCB Footprint"]} {
            dict set propDict "PCB Footprint" $footprint
        }
    }

    set partName [::BoomFlowCapture::lookupPropDictCI $propDict {"Source Part" "Source Package" "Part Name"}]
    if {$partName eq ""} {
        set partName [::BoomFlowCapture::tryGetObjectName $partObj]
    }
    regsub -nocase {\.normal$} $partName "" partName

    set readOnlyList {}
    dict for {roKey _} $readOnlyDict {
        lappend readOnlyList $roKey
    }

    return [dict create \
        objectId $objectId \
        objectKey [string trim "$partObj"] \
        refdes $refdes \
        value $value \
        footprint $footprint \
        partName $partName \
        pageName $pageName \
        schematicName $schematicName \
        rawPageName $rawPageName \
        pageOrder $pageOrder \
        sortKey [::BoomFlowCapture::makeRefdesSortKey $refdes] \
        properties $propDict \
        readOnlyKeys [lsort -dictionary $readOnlyList] \
    ]
}

proc ::BoomFlowCapture::serializePropertyManagerRowJson {row} {
    set propPairs {}
    set propDict [dict get $row properties]
    foreach key [lsort -dictionary [dict keys $propDict]] {
        lappend propPairs $key [::BoomFlowCapture::jsonString [dict get $propDict $key]]
    }
    set roItems {}
    foreach roKey [dict get $row readOnlyKeys] {
        lappend roItems [::BoomFlowCapture::jsonString $roKey]
    }
    return [::BoomFlowCapture::jsonObject [list \
        "objectId" [::BoomFlowCapture::jsonString [dict get $row objectId]] \
        "objectKey" [::BoomFlowCapture::jsonString [dict get $row objectKey]] \
        "refdes" [::BoomFlowCapture::jsonString [dict get $row refdes]] \
        "value" [::BoomFlowCapture::jsonString [dict get $row value]] \
        "footprint" [::BoomFlowCapture::jsonString [dict get $row footprint]] \
        "partName" [::BoomFlowCapture::jsonString [dict get $row partName]] \
        "pageName" [::BoomFlowCapture::jsonString [dict get $row pageName]] \
        "schematicName" [::BoomFlowCapture::jsonString [dict get $row schematicName]] \
        "rawPageName" [::BoomFlowCapture::jsonString [dict get $row rawPageName]] \
        "properties" [::BoomFlowCapture::jsonObject $propPairs] \
        "readOnlyKeys" [::BoomFlowCapture::jsonArray $roItems] \
    ]]
}

proc ::BoomFlowCapture::getPropertyManagerDataJson {paramsJson} {
    set scope [string tolower [::BoomFlowCapture::jsonGetString $paramsJson "scope" "design"]]
    if {[lsearch -exact {design page selection} $scope] < 0} {
        set scope "design"
    }

    set status [::BoomFlowCapture::newDboState]
    set sessionObj ""
    catch {set sessionObj $::DboSession_s_pDboSession}
    set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    set activePageObj [::BoomFlowCapture::getActivePageObject]

    if {[::BoomFlowCapture::isNullLike $designObj] && [::BoomFlowCapture::isNullLike $activePageObj]} {
        return [::BoomFlowCapture::jsonObject [list \
            "scope" [::BoomFlowCapture::jsonString $scope] \
            "designName" [::BoomFlowCapture::jsonString ""] \
            "rootSchematicName" [::BoomFlowCapture::jsonString ""] \
            "activePageName" [::BoomFlowCapture::jsonString ""] \
            "pages" "[]" \
            "propertyColumns" "[]" \
            "readOnlyColumns" "[]" \
            "totalCount" 0 \
            "items" "[]" \
        ]]
    }

    set designName ""
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set designName [::BoomFlowCapture::tryGetObjectName $designObj]
    }
    set rootSchematicName ""
    set pageInfoMap [dict create]
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set rootSchObj [::BoomFlowCapture::getActiveRootSchematicObject $designObj $status]
        if {![::BoomFlowCapture::isNullLike $rootSchObj]} {
            set rootSchematicName [::BoomFlowCapture::tryGetObjectName $rootSchObj]
        }
        set pageInfoMap [::BoomFlowCapture::collectDesignPageInfoMap $designObj $status]
    }

    set activePageName ""
    set activeSchName $rootSchematicName
    set activeRawPageName ""
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set activePageKey [string trim "$activePageObj"]
        if {[dict exists $pageInfoMap $activePageKey]} {
            set pInfo [dict get $pageInfoMap $activePageKey]
            set activePageName [dict get $pInfo pageName]
            set activeSchName [dict get $pInfo schematicName]
            set activeRawPageName [dict get $pInfo rawPageName]
        } else {
            set activeRawPageName [::BoomFlowCapture::tryGetObjectName $activePageObj]
            set activePageName [::BoomFlowCapture::composeSchematicPageName $rootSchematicName $activeRawPageName]
        }
    }

    set rows {}
    set pageSummaries {}
    set allColsDict [dict create]
    set editableSeenDict [dict create]
    set seenPartKeys [dict create]

    if {$scope eq "selection"} {
        set selParts [::BoomFlowCapture::collectSelectedPartInstances]
        set countOnPage 0
        foreach partObj $selParts {
            set pKey [string trim "$partObj"]
            if {$pKey eq "" || [dict exists $seenPartKeys $pKey]} {
                continue
            }
            dict set seenPartKeys $pKey 1
            set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $activePageName $activeSchName $activeRawPageName 0]
            lappend rows $row
            incr countOnPage
        }
        if {$activePageName ne "" && $countOnPage > 0} {
            lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                "pageName" [::BoomFlowCapture::jsonString $activePageName] \
                "schematicName" [::BoomFlowCapture::jsonString $activeSchName] \
                "rawPageName" [::BoomFlowCapture::jsonString $activeRawPageName] \
                "partCount" $countOnPage \
            ]]
        }
    } elseif {$scope eq "page"} {
        if {![::BoomFlowCapture::isNullLike $activePageObj]} {
            set pageParts [::BoomFlowCapture::getPartObjectsFromPage $activePageObj $status "prop-mgr-page"]
            set countOnPage 0
            foreach partObj $pageParts {
                set pKey [string trim "$partObj"]
                if {$pKey eq "" || [dict exists $seenPartKeys $pKey]} {
                    continue
                }
                dict set seenPartKeys $pKey 1
                set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $activePageName $activeSchName $activeRawPageName 0]
                lappend rows $row
                incr countOnPage
            }
            if {$activePageName ne ""} {
                lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                    "pageName" [::BoomFlowCapture::jsonString $activePageName] \
                    "schematicName" [::BoomFlowCapture::jsonString $activeSchName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $activeRawPageName] \
                    "partCount" $countOnPage \
                ]]
            }
        }
    } else {
        # scope == "design": scan all pages of the active Make Root schematic
        set pageIdx 0
        dict for {pageKey pageInfo} $pageInfoMap {
            set pageObj [dict get $pageInfo object]
            set pName [dict get $pageInfo pageName]
            set sName [dict get $pageInfo schematicName]
            set rName [dict get $pageInfo rawPageName]
            set pageParts [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status "prop-mgr-design-$pageIdx"]
            set countOnPage 0
            foreach partObj $pageParts {
                set pKey [string trim "$partObj"]
                if {$pKey eq "" || [dict exists $seenPartKeys $pKey]} {
                    continue
                }
                dict set seenPartKeys $pKey 1
                set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $pName $sName $rName $pageIdx]
                lappend rows $row
                incr countOnPage
            }
            lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                "pageName" [::BoomFlowCapture::jsonString $pName] \
                "schematicName" [::BoomFlowCapture::jsonString $sName] \
                "rawPageName" [::BoomFlowCapture::jsonString $rName] \
                "partCount" $countOnPage \
            ]]
            incr pageIdx
        }
        # Fallback to active page if root schematic page map was empty
        if {$pageIdx == 0 && ![::BoomFlowCapture::isNullLike $activePageObj]} {
            set pageParts [::BoomFlowCapture::getPartObjectsFromPage $activePageObj $status "prop-mgr-fallback"]
            set countOnPage 0
            foreach partObj $pageParts {
                set pKey [string trim "$partObj"]
                if {$pKey eq "" || [dict exists $seenPartKeys $pKey]} {
                    continue
                }
                dict set seenPartKeys $pKey 1
                set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $activePageName $activeSchName $activeRawPageName 0]
                lappend rows $row
                incr countOnPage
            }
            if {$activePageName ne ""} {
                lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                    "pageName" [::BoomFlowCapture::jsonString $activePageName] \
                    "schematicName" [::BoomFlowCapture::jsonString $activeSchName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $activeRawPageName] \
                    "partCount" $countOnPage \
                ]]
            }
        }
    }

    # Collect discovered columns and track which columns are ever editable
    foreach row $rows {
        set pDict [dict get $row properties]
        set roList [dict get $row readOnlyKeys]
        dict for {colName _} $pDict {
            dict set allColsDict $colName 1
            if {[lsearch -exact $roList $colName] < 0} {
                dict set editableSeenDict $colName 1
            }
        }
    }

    set orderedCols [::BoomFlowCapture::sortPropertyManagerColumns $allColsDict]
    set colJsonItems {}
    set roColJsonItems {}
    foreach colName $orderedCols {
        lappend colJsonItems [::BoomFlowCapture::jsonString $colName]
        if {![dict exists $editableSeenDict $colName]} {
            lappend roColJsonItems [::BoomFlowCapture::jsonString $colName]
        }
    }

    set sortedRows [lsort -command ::BoomFlowCapture::comparePropertyManagerRows $rows]
    set itemJsonList {}
    foreach row $sortedRows {
        lappend itemJsonList [::BoomFlowCapture::serializePropertyManagerRowJson $row]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "scope" [::BoomFlowCapture::jsonString $scope] \
        "designName" [::BoomFlowCapture::jsonString $designName] \
        "rootSchematicName" [::BoomFlowCapture::jsonString $rootSchematicName] \
        "activePageName" [::BoomFlowCapture::jsonString $activePageName] \
        "pages" [::BoomFlowCapture::jsonArray $pageSummaries] \
        "propertyColumns" [::BoomFlowCapture::jsonArray $colJsonItems] \
        "readOnlyColumns" [::BoomFlowCapture::jsonArray $roColJsonItems] \
        "totalCount" [llength $sortedRows] \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
    ]]
}

proc ::BoomFlowCapture::findPartOnPageByIdOrRefdes {pageObj targetObjectId targetRefdes status} {
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        return ""
    }
    set parts [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status "prop-mgr-find"]
    set refdesMatch ""
    foreach partObj $parts {
        if {$targetObjectId ne ""} {
            set pid [::BoomFlowCapture::getPartObjectIdSafe $partObj]
            if {$pid eq $targetObjectId} {
                return $partObj
            }
        }
        if {$targetRefdes ne "" && $refdesMatch eq ""} {
            set pRef [::BoomFlowCapture::resolvePartRefdes $partObj]
            if {[string equal -nocase $pRef $targetRefdes]} {
                set refdesMatch $partObj
            }
        }
    }
    return $refdesMatch
}

proc ::BoomFlowCapture::zoomToSelectedPartSafe {{zoomOutSteps 1}} {
    set zoomed 0
    if {[llength [info commands Menu]] > 0} {
        if {[catch {Menu "View::Zoom::Selection"}] == 0} {
            set zoomed 1
        }
    }
    if {!$zoomed && [llength [info commands ZoomSelection]] > 0} {
        if {[catch {ZoomSelection}] == 0} {
            set zoomed 1
        }
    }
    if {$zoomed && $zoomOutSteps > 0} {
        for {set i 0} {$i < $zoomOutSteps} {incr i} {
            set outOk 0
            if {[llength [info commands Menu]] > 0} {
                if {[catch {Menu "View::Zoom::Out"}] == 0} {
                    set outOk 1
                }
            }
            if {!$outOk && [llength [info commands ZoomOut]] > 0} {
                catch {ZoomOut}
            }
        }
    }
    if {[llength [info commands ZoomRedraw]] > 0} {
        catch {ZoomRedraw}
    } elseif {[llength [info commands Menu]] > 0} {
        catch {Menu "View::Zoom::Redraw"}
    }
    return $zoomed
}

proc ::BoomFlowCapture::locateCapturePartJson {paramsJson} {
    set targetObjectId [::BoomFlowCapture::jsonGetString $paramsJson "objectId" ""]
    set targetRefdes [::BoomFlowCapture::jsonGetString $paramsJson "refdes" ""]
    set targetPageName [::BoomFlowCapture::jsonGetString $paramsJson "pageName" ""]
    set targetSchName [::BoomFlowCapture::jsonGetString $paramsJson "schematicName" ""]
    set targetRawPageName [::BoomFlowCapture::jsonGetString $paramsJson "rawPageName" ""]
    set shouldZoom [::BoomFlowCapture::jsonGetBoolean $paramsJson "zoom" 1]
    set zoomOutSteps [::BoomFlowCapture::jsonGetInt $paramsJson "zoomOutSteps" 1]
    if {$zoomOutSteps < 0} { set zoomOutSteps 0 }
    if {$zoomOutSteps > 4} { set zoomOutSteps 4 }

    if {$targetObjectId eq "" && $targetRefdes eq ""} {
        return -code error "Missing objectId or refdes for locateCapturePart."
    }

    if {($targetSchName eq "" || $targetRawPageName eq "") && $targetPageName ne ""} {
        set slashIdx [string first "/" $targetPageName]
        if {$slashIdx > 0} {
            if {$targetSchName eq ""} { set targetSchName [string range $targetPageName 0 [expr {$slashIdx - 1}]] }
            if {$targetRawPageName eq ""} { set targetRawPageName [string range $targetPageName [expr {$slashIdx + 1}] end] }
        }
    }

    set status [::BoomFlowCapture::newDboState]
    set activePageObj [::BoomFlowCapture::getActivePageObject]
    set activeRawName ""
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set activeRawName [::BoomFlowCapture::tryGetObjectName $activePageObj]
    }

    set pageSwitched 0
    # Fast page switch without scanning the whole design when schematicName + rawPageName are known
    if {$targetSchName ne "" && $targetRawPageName ne ""} {
        set onTargetPage 0
        if {![::BoomFlowCapture::isNullLike $activePageObj] && $activeRawName ne ""} {
            if {[string equal -nocase $activeRawName $targetRawPageName]} {
                set onTargetPage 1
            } elseif {$targetPageName ne "" && [string equal -nocase $activeRawName $targetPageName]} {
                set onTargetPage 1
            }
        }
        if {!$onTargetPage && [llength [info commands OPage]] > 0} {
            if {[catch {OPage $targetSchName $targetRawPageName}] == 0} {
                set pageSwitched 1
                set activePageObj [::BoomFlowCapture::getActivePageObject]
                if {![::BoomFlowCapture::isNullLike $activePageObj]} {
                    set activeRawName [::BoomFlowCapture::tryGetObjectName $activePageObj]
                }
            }
        }
    }

    set resolvedPageName [expr {$targetPageName ne "" ? $targetPageName : [::BoomFlowCapture::composeSchematicPageName $targetSchName $activeRawName]}]
    set resolvedSchName $targetSchName
    set resolvedRawPageName [expr {$targetRawPageName ne "" ? $targetRawPageName : $activeRawName}]

    # O(1) Fast Path: select directly by objectId on the open page without scanning any pages or parts
    if {$targetObjectId ne "" && ![::BoomFlowCapture::isNullLike $activePageObj] && [llength [info commands SelectObjectById]] > 0} {
        catch {UnSelectAll}
        if {[catch {SelectObjectById $targetObjectId}] == 0} {
            set verifiedFast 0
            foreach selObj [::BoomFlowCapture::getSelectedObjectsList] {
                set selId [::BoomFlowCapture::getPartObjectIdSafe $selObj]
                if {$selId eq $targetObjectId} {
                    set verifiedFast 1
                    break
                }
            }
            if {$verifiedFast} {
                set zoomed 0
                if {$shouldZoom} {
                    set zoomed [::BoomFlowCapture::zoomToSelectedPartSafe $zoomOutSteps]
                }
                return [::BoomFlowCapture::jsonObject [list \
                    "located" "true" \
                    "objectId" [::BoomFlowCapture::jsonString $targetObjectId] \
                    "refdes" [::BoomFlowCapture::jsonString $targetRefdes] \
                    "pageName" [::BoomFlowCapture::jsonString $resolvedPageName] \
                    "schematicName" [::BoomFlowCapture::jsonString $resolvedSchName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $resolvedRawPageName] \
                    "pageSwitched" [expr {$pageSwitched ? "true" : "false"}] \
                    "zoomed" [expr {$zoomed ? "true" : "false"}] \
                    "selectedCount" 1 \
                    "message" [::BoomFlowCapture::jsonString ""] \
                ]]
            }
        }
    }

    # Secondary Path: scan only the active page (still avoids whole-design ReadAllPages)
    set matchedPart ""
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set matchedPart [::BoomFlowCapture::findPartOnPageByIdOrRefdes $activePageObj $targetObjectId $targetRefdes $status]
    }

    # Slow Fallback: only scan Make Root design pages if part was not found on active page
    if {[::BoomFlowCapture::isNullLike $matchedPart]} {
        set sessionObj ""
        catch {set sessionObj $::DboSession_s_pDboSession}
        set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
        set pageInfoMap [dict create]
        if {![::BoomFlowCapture::isNullLike $designObj]} {
            set pageInfoMap [::BoomFlowCapture::collectDesignPageInfoMap $designObj $status]
        }

        if {$targetPageName ne "" && [dict size $pageInfoMap] > 0} {
            if {[::BoomFlowCapture::openSchematicPageSafe $pageInfoMap $targetPageName $targetSchName $targetRawPageName]} {
                set pageSwitched 1
                set activePageObj [::BoomFlowCapture::getActivePageObject]
                if {![::BoomFlowCapture::isNullLike $activePageObj]} {
                    set matchedPart [::BoomFlowCapture::findPartOnPageByIdOrRefdes $activePageObj $targetObjectId $targetRefdes $status]
                }
            }
        }

        if {[::BoomFlowCapture::isNullLike $matchedPart] && [dict size $pageInfoMap] > 0} {
            dict for {pageKey pageInfo} $pageInfoMap {
                set pObj [dict get $pageInfo object]
                set candidate [::BoomFlowCapture::findPartOnPageByIdOrRefdes $pObj $targetObjectId $targetRefdes $status]
                if {![::BoomFlowCapture::isNullLike $candidate]} {
                    set pName [dict get $pageInfo pageName]
                    set sName [dict get $pageInfo schematicName]
                    set rName [dict get $pageInfo rawPageName]
                    if {[::BoomFlowCapture::openSchematicPageSafe $pageInfoMap $pName $sName $rName]} {
                        set pageSwitched 1
                        set activePageObj [::BoomFlowCapture::getActivePageObject]
                    }
                    set matchedPart $candidate
                    set resolvedPageName $pName
                    set resolvedSchName $sName
                    set resolvedRawPageName $rName
                    break
                }
            }
        }
    }

    if {[::BoomFlowCapture::isNullLike $matchedPart]} {
        return [::BoomFlowCapture::jsonObject [list \
            "located" "false" \
            "objectId" [::BoomFlowCapture::jsonString $targetObjectId] \
            "refdes" [::BoomFlowCapture::jsonString $targetRefdes] \
            "pageName" [::BoomFlowCapture::jsonString $targetPageName] \
            "schematicName" [::BoomFlowCapture::jsonString $targetSchName] \
            "rawPageName" [::BoomFlowCapture::jsonString $targetRawPageName] \
            "pageSwitched" [expr {$pageSwitched ? "true" : "false"}] \
            "zoomed" "false" \
            "selectedCount" 0 \
            "message" [::BoomFlowCapture::jsonString "Target part not found in active root schematic."] \
        ]]
    }

    set matchedId [::BoomFlowCapture::getPartObjectIdSafe $matchedPart]
    set matchedRefdes [::BoomFlowCapture::resolvePartRefdes $matchedPart]
    if {$matchedRefdes eq ""} {
        set matchedRefdes $targetRefdes
    }

    set selectedCount [::BoomFlowCapture::selectObjectsByIds [list $matchedPart]]
    if {$selectedCount == 0 && [llength [info commands SelectObject]] > 0} {
        set centerCoords [::BoomFlowCapture::getPartCenterUserCoords $matchedPart $activePageObj]
        if {[llength $centerCoords] == 2} {
            lassign $centerCoords cxUser cyUser
            if {[catch {SelectObject $cxUser $cyUser FALSE}] == 0} {
                set selectedCount 1
            }
        }
    }

    set zoomed 0
    if {$shouldZoom && $selectedCount > 0} {
        set zoomed [::BoomFlowCapture::zoomToSelectedPartSafe $zoomOutSteps]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "located" "true" \
        "objectId" [::BoomFlowCapture::jsonString $matchedId] \
        "refdes" [::BoomFlowCapture::jsonString $matchedRefdes] \
        "pageName" [::BoomFlowCapture::jsonString $resolvedPageName] \
        "schematicName" [::BoomFlowCapture::jsonString $resolvedSchName] \
        "rawPageName" [::BoomFlowCapture::jsonString $resolvedRawPageName] \
        "pageSwitched" [expr {$pageSwitched ? "true" : "false"}] \
        "zoomed" [expr {$zoomed ? "true" : "false"}] \
        "selectedCount" $selectedCount \
        "message" [::BoomFlowCapture::jsonString ""] \
    ]]
}

proc ::BoomFlowCapture::parsePartTargetsJson {paramsJson} {
    set targets {}
    set keyPos [string first "\"targets\"" $paramsJson]
    if {$keyPos < 0} {
        return $targets
    }
    set bracketPos [string first "\[" $paramsJson $keyPos]
    if {$bracketPos < 0} {
        return $targets
    }

    set len [string length $paramsJson]
    set inString 0
    set escaped 0
    set arrDepth 0
    set objDepth 0
    set objStart -1

    for {set i $bracketPos} {$i < $len} {incr i} {
        set ch [string index $paramsJson $i]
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
        scan $ch %c code
        if {$code == 91} {
            incr arrDepth
        } elseif {$code == 93} {
            incr arrDepth -1
            if {$arrDepth == 0} {
                break
            }
        } elseif {$code == 123} {
            if {$objDepth == 0} {
                set objStart $i
            }
            incr objDepth
        } elseif {$code == 125} {
            incr objDepth -1
            if {$objDepth == 0 && $objStart >= 0} {
                set objJson [string range $paramsJson $objStart $i]
                set objId [::BoomFlowCapture::jsonGetString $objJson "objectId" ""]
                set refdes [::BoomFlowCapture::jsonGetString $objJson "refdes" ""]
                set pageName [::BoomFlowCapture::jsonGetString $objJson "pageName" ""]
                if {$objId ne "" || $refdes ne ""} {
                    lappend targets [dict create objectId $objId refdes $refdes pageName $pageName]
                }
                set objStart -1
            }
        }
    }
    return $targets
}

proc ::BoomFlowCapture::resolveTargetPartsMap {targets designObj activePageObj status} {
    set pageInfoMap [dict create]
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set pageInfoMap [::BoomFlowCapture::collectDesignPageInfoMap $designObj $status]
    }
    if {[dict size $pageInfoMap] == 0 && ![::BoomFlowCapture::isNullLike $activePageObj]} {
        set pName [::BoomFlowCapture::tryGetObjectName $activePageObj]
        ::BoomFlowCapture::registerPageInfo pageInfoMap $activePageObj $pName "" $pName
    }

    # Build fast lookup maps across all Root schematic pages once
    set byId [dict create]
    set byPageRef [dict create]
    set byRef [dict create]

    dict for {pageKey pageInfo} $pageInfoMap {
        set pageObj [dict get $pageInfo object]
        set pName [dict get $pageInfo pageName]
        foreach partObj [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status "prop-mgr-resolve"] {
            set pid [::BoomFlowCapture::getPartObjectIdSafe $partObj]
            set pRef [::BoomFlowCapture::resolvePartRefdes $partObj]
            set entry [dict create partObj $partObj pageObj $pageObj pageName $pName objectId $pid refdes $pRef]
            if {$pid ne ""} {
                dict set byId $pid $entry
            }
            if {$pRef ne ""} {
                set refKey [string toupper $pRef]
                set pageRefKey "[string toupper $pName]::${refKey}"
                if {![dict exists $byPageRef $pageRefKey]} {
                    dict set byPageRef $pageRefKey $entry
                }
                if {![dict exists $byRef $refKey]} {
                    dict set byRef $refKey $entry
                }
            }
        }
    }

    set resolved {}
    foreach t $targets {
        set tid [dict get $t objectId]
        set tref [dict get $t refdes]
        set tpage [dict get $t pageName]
        set found ""
        if {$tid ne "" && [dict exists $byId $tid]} {
            set found [dict get $byId $tid]
        } elseif {$tref ne "" && $tpage ne ""} {
            set prk "[string toupper $tpage]::[string toupper $tref]"
            if {[dict exists $byPageRef $prk]} {
                set found [dict get $byPageRef $prk]
            }
        }
        if {$found eq "" && $tref ne ""} {
            set rk [string toupper $tref]
            if {[dict exists $byRef $rk]} {
                set found [dict get $byRef $rk]
            }
        }
        lappend resolved [dict create target $t match $found]
    }
    return $resolved
}

proc ::BoomFlowCapture::updatePartPropertiesJson {paramsJson} {
    set propName [::BoomFlowCapture::jsonGetString $paramsJson "propName" ""]
    set propValue [::BoomFlowCapture::jsonGetRawString $paramsJson "propValue" ""]
    set targets [::BoomFlowCapture::parsePartTargetsJson $paramsJson]

    if {$propName eq ""} {
        return -code error "Property name is required."
    }
    if {[::BoomFlowCapture::isKnownReadOnlyPropertyName $propName]} {
        return -code error "Property '$propName' is read-only and cannot be modified."
    }
    if {[llength $targets] == 0} {
        return -code error "No target parts specified."
    }

    set status [::BoomFlowCapture::newDboState]
    set sessionObj ""
    catch {set sessionObj $::DboSession_s_pDboSession}
    set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    set activePageObj [::BoomFlowCapture::getActivePageObject]

    set resolvedList [::BoomFlowCapture::resolveTargetPartsMap $targets $designObj $activePageObj $status]
    set updatedCount 0
    set failedCount 0
    set updatedIds {}
    set failures {}
    set touchedPages [dict create]

    foreach item $resolvedList {
        set target [dict get $item target]
        set match [dict get $item match]
        if {$match eq ""} {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString [dict get $target objectId]] \
                "refdes" [::BoomFlowCapture::jsonString [dict get $target refdes]] \
                "message" [::BoomFlowCapture::jsonString "Part not found in active root schematic."] \
            ]]
            continue
        }
        set partObj [dict get $match partObj]
        set pageObj [dict get $match pageObj]
        set pid [dict get $match objectId]
        set pRef [dict get $match refdes]

        if {[::BoomFlowCapture::trySetPropertyValue $partObj $propName $propValue]} {
            incr updatedCount
            lappend updatedIds [::BoomFlowCapture::jsonString $pid]
            if {![::BoomFlowCapture::isNullLike $pageObj]} {
                dict set touchedPages [string trim "$pageObj"] $pageObj
            }
        } else {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $pid] \
                "refdes" [::BoomFlowCapture::jsonString $pRef] \
                "message" [::BoomFlowCapture::jsonString "Failed to write property '$propName'."] \
            ]]
        }
    }

    dict for {_ pObj} $touchedPages {
        catch {DboTclHelper_sEvalPage $pObj}
    }
    if {$updatedCount > 0} {
        if {[llength [info commands ZoomRedraw]] > 0} {
            catch {ZoomRedraw}
        } elseif {[llength [info commands Menu]] > 0} {
            catch {Menu "View::Zoom::Redraw"}
        }
    }

    return [::BoomFlowCapture::jsonObject [list \
        "propName" [::BoomFlowCapture::jsonString $propName] \
        "propValue" [::BoomFlowCapture::jsonString $propValue] \
        "updatedCount" $updatedCount \
        "failedCount" $failedCount \
        "updatedIds" [::BoomFlowCapture::jsonArray $updatedIds] \
        "failures" [::BoomFlowCapture::jsonArray $failures] \
    ]]
}

proc ::BoomFlowCapture::deletePartPropertyJson {paramsJson} {
    set propName [::BoomFlowCapture::jsonGetString $paramsJson "propName" ""]
    set targets [::BoomFlowCapture::parsePartTargetsJson $paramsJson]

    if {$propName eq ""} {
        return -code error "Property name is required."
    }
    set lowerProp [string tolower [string trim "$propName"]]
    if {[::BoomFlowCapture::isKnownReadOnlyPropertyName $propName] || [lsearch -exact {"part reference" "reference" "value" "pcb footprint"} $lowerProp] >= 0} {
        return -code error "Core system property '$propName' cannot be deleted."
    }
    if {[llength $targets] == 0} {
        return -code error "No target parts specified."
    }

    set status [::BoomFlowCapture::newDboState]
    set sessionObj ""
    catch {set sessionObj $::DboSession_s_pDboSession}
    set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    set activePageObj [::BoomFlowCapture::getActivePageObject]

    set resolvedList [::BoomFlowCapture::resolveTargetPartsMap $targets $designObj $activePageObj $status]
    set deletedCount 0
    set failedCount 0
    set deletedIds {}
    set failures {}
    set touchedPages [dict create]

    foreach item $resolvedList {
        set target [dict get $item target]
        set match [dict get $item match]
        if {$match eq ""} {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString [dict get $target objectId]] \
                "refdes" [::BoomFlowCapture::jsonString [dict get $target refdes]] \
                "message" [::BoomFlowCapture::jsonString "Part not found in active root schematic."] \
            ]]
            continue
        }
        set partObj [dict get $match partObj]
        set pageObj [dict get $match pageObj]
        set pid [dict get $match objectId]
        set pRef [dict get $match refdes]

        if {[::BoomFlowCapture::tryDeleteProperty $partObj $propName]} {
            incr deletedCount
            lappend deletedIds [::BoomFlowCapture::jsonString $pid]
            if {![::BoomFlowCapture::isNullLike $pageObj]} {
                dict set touchedPages [string trim "$pageObj"] $pageObj
            }
        } else {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $pid] \
                "refdes" [::BoomFlowCapture::jsonString $pRef] \
                "message" [::BoomFlowCapture::jsonString "Failed to delete property '$propName'."] \
            ]]
        }
    }

    dict for {_ pObj} $touchedPages {
        catch {DboTclHelper_sEvalPage $pObj}
    }
    if {$deletedCount > 0} {
        if {[llength [info commands ZoomRedraw]] > 0} {
            catch {ZoomRedraw}
        } elseif {[llength [info commands Menu]] > 0} {
            catch {Menu "View::Zoom::Redraw"}
        }
    }

    return [::BoomFlowCapture::jsonObject [list \
        "propName" [::BoomFlowCapture::jsonString $propName] \
        "deletedCount" $deletedCount \
        "failedCount" $failedCount \
        "deletedIds" [::BoomFlowCapture::jsonArray $deletedIds] \
        "failures" [::BoomFlowCapture::jsonArray $failures] \
    ]]
}

proc ::BoomFlowCapture::parsePropertyEditsJson {paramsJson} {
    set edits {}
    set keyPos [string first "\"edits\"" $paramsJson]
    if {$keyPos < 0} {
        return $edits
    }
    set bracketPos [string first "\[" $paramsJson $keyPos]
    if {$bracketPos < 0} {
        return $edits
    }

    set len [string length $paramsJson]
    set inString 0
    set escaped 0
    set arrDepth 0
    set objDepth 0
    set objStart -1

    for {set i $bracketPos} {$i < $len} {incr i} {
        set ch [string index $paramsJson $i]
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
        scan $ch %c code
        if {$code == 91} {
            incr arrDepth
        } elseif {$code == 93} {
            incr arrDepth -1
            if {$arrDepth == 0} {
                break
            }
        } elseif {$code == 123} {
            if {$objDepth == 0} {
                set objStart $i
            }
            incr objDepth
        } elseif {$code == 125} {
            incr objDepth -1
            if {$objDepth == 0 && $objStart >= 0} {
                set objJson [string range $paramsJson $objStart $i]
                set objId [::BoomFlowCapture::jsonGetString $objJson "objectId" ""]
                set refdes [::BoomFlowCapture::jsonGetString $objJson "refdes" ""]
                set pageName [::BoomFlowCapture::jsonGetString $objJson "pageName" ""]
                set propName [::BoomFlowCapture::jsonGetString $objJson "propName" ""]
                set propValue [::BoomFlowCapture::jsonGetRawString $objJson "propValue" ""]
                if {$propName ne "" && ($objId ne "" || $refdes ne "")} {
                    lappend edits [dict create \
                        objectId $objId \
                        refdes $refdes \
                        pageName $pageName \
                        propName $propName \
                        propValue $propValue \
                    ]
                }
                set objStart -1
            }
        }
    }
    return $edits
}

proc ::BoomFlowCapture::batchApplyPropertyEditsJson {paramsJson} {
    set edits [::BoomFlowCapture::parsePropertyEditsJson $paramsJson]
    if {[llength $edits] == 0} {
        return -code error "No property edits specified."
    }

    set status [::BoomFlowCapture::newDboState]
    set sessionObj ""
    catch {set sessionObj $::DboSession_s_pDboSession}
    set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    set activePageObj [::BoomFlowCapture::getActivePageObject]

    set pageInfoMap [dict create]
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set pageInfoMap [::BoomFlowCapture::collectDesignPageInfoMap $designObj $status]
    }
    if {[dict size $pageInfoMap] == 0 && ![::BoomFlowCapture::isNullLike $activePageObj]} {
        set pName [::BoomFlowCapture::tryGetObjectName $activePageObj]
        ::BoomFlowCapture::registerPageInfo pageInfoMap $activePageObj $pName "" $pName
    }

    # Build lookup index once across all pages in active Make Root schematic
    set byId [dict create]
    set byPageRef [dict create]
    set byRef [dict create]
    dict for {pageKey pageInfo} $pageInfoMap {
        set pageObj [dict get $pageInfo object]
        set pName [dict get $pageInfo pageName]
        foreach partObj [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status "prop-mgr-batch"] {
            set pid [::BoomFlowCapture::getPartObjectIdSafe $partObj]
            set pRef [::BoomFlowCapture::resolvePartRefdes $partObj]
            set entry [dict create partObj $partObj pageObj $pageObj pageName $pName objectId $pid refdes $pRef]
            if {$pid ne ""} {
                dict set byId $pid $entry
            }
            if {$pRef ne ""} {
                set refKey [string toupper $pRef]
                set pageRefKey "[string toupper $pName]::${refKey}"
                if {![dict exists $byPageRef $pageRefKey]} {
                    dict set byPageRef $pageRefKey $entry
                }
                if {![dict exists $byRef $refKey]} {
                    dict set byRef $refKey $entry
                }
            }
        }
    }

    set appliedCount 0
    set failedCount 0
    set appliedJsonItems {}
    set failures {}
    set touchedPages [dict create]

    foreach edit $edits {
        set tid [dict get $edit objectId]
        set tref [dict get $edit refdes]
        set tpage [dict get $edit pageName]
        set propName [dict get $edit propName]
        set propValue [dict get $edit propValue]

        if {[::BoomFlowCapture::isKnownReadOnlyPropertyName $propName]} {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $tid] \
                "refdes" [::BoomFlowCapture::jsonString $tref] \
                "propName" [::BoomFlowCapture::jsonString $propName] \
                "message" [::BoomFlowCapture::jsonString "Property '$propName' is read-only."] \
            ]]
            continue
        }

        set match ""
        if {$tid ne "" && [dict exists $byId $tid]} {
            set match [dict get $byId $tid]
        } elseif {$tref ne "" && $tpage ne ""} {
            set prk "[string toupper $tpage]::[string toupper $tref]"
            if {[dict exists $byPageRef $prk]} {
                set match [dict get $byPageRef $prk]
            }
        }
        if {$match eq "" && $tref ne ""} {
            set rk [string toupper $tref]
            if {[dict exists $byRef $rk]} {
                set match [dict get $byRef $rk]
            }
        }

        if {$match eq ""} {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $tid] \
                "refdes" [::BoomFlowCapture::jsonString $tref] \
                "propName" [::BoomFlowCapture::jsonString $propName] \
                "message" [::BoomFlowCapture::jsonString "Part not found in active root schematic."] \
            ]]
            continue
        }

        set partObj [dict get $match partObj]
        set pageObj [dict get $match pageObj]
        set matchedId [dict get $match objectId]
        set matchedRef [dict get $match refdes]

        if {[::BoomFlowCapture::trySetPropertyValue $partObj $propName $propValue]} {
            incr appliedCount
            lappend appliedJsonItems [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString [expr {$tid ne "" ? $tid : $matchedId}]] \
                "refdes" [::BoomFlowCapture::jsonString [expr {$tref ne "" ? $tref : $matchedRef}]] \
                "propName" [::BoomFlowCapture::jsonString $propName] \
            ]]
            if {![::BoomFlowCapture::isNullLike $pageObj]} {
                dict set touchedPages [string trim "$pageObj"] $pageObj
            }
        } else {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $matchedId] \
                "refdes" [::BoomFlowCapture::jsonString $matchedRef] \
                "propName" [::BoomFlowCapture::jsonString $propName] \
                "message" [::BoomFlowCapture::jsonString "Failed to write property '$propName'."] \
            ]]
        }
    }

    dict for {_ pObj} $touchedPages {
        catch {DboTclHelper_sEvalPage $pObj}
    }
    if {$appliedCount > 0} {
        if {[llength [info commands ZoomRedraw]] > 0} {
            catch {ZoomRedraw}
        } elseif {[llength [info commands Menu]] > 0} {
            catch {Menu "View::Zoom::Redraw"}
        }
    }

    return [::BoomFlowCapture::jsonObject [list \
        "appliedCount" $appliedCount \
        "failedCount" $failedCount \
        "appliedEdits" [::BoomFlowCapture::jsonArray $appliedJsonItems] \
        "failures" [::BoomFlowCapture::jsonArray $failures] \
    ]]
}
