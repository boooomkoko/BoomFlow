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

proc ::BoomFlowCapture::_collectSingleObjectEffectivePropsDetailed {obj} {
    set propDict [dict create]
    set readOnlyDict [dict create]
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return [dict create props $propDict readOnly $readOnlyDict]
    }

    set status [::BoomFlowCapture::getSharedDboState]
    set usedEffectiveIter 0

    # Primary path: official 4-arg DboEffectivePropsIter (matches Capture's own Property Editor)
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
            catch {delete_DboInstOccurrenceEffectivePropsIter $iterObj}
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
                lassign [::BoomFlowCapture::invokeMethod $obj $createMethod $createArgs] createRc iterObj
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

proc ::BoomFlowCapture::getPartEffectivePropsDetailed {partObj {occObj ""} {preferOccurrence 0}} {
    set detail [::BoomFlowCapture::_collectSingleObjectEffectivePropsDetailed $partObj]
    set propDict [dict get $detail props]
    set readOnlyDict [dict get $detail readOnly]

    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    if {$preferOccurrence && ![::BoomFlowCapture::isNullLike $instOcc]} {
        set occDetail [::BoomFlowCapture::_collectSingleObjectEffectivePropsDetailed $instOcc]
        set occProps [dict get $occDetail props]
        set occRo [dict get $occDetail readOnly]
        # Overlay Occurrence effective properties (yellow column) over Instance metadata
        # so yellow-column overrides always win while Source Library/Part/Package remain intact.
        dict for {ok ov} $occProps {
            if {$ok eq "ID"} {
                continue
            }
            if {$ov ne "" || ![dict exists $propDict $ok]} {
                dict set propDict $ok $ov
            }
        }
        dict for {rk rv} $occRo {
            if {$rv} {
                dict set readOnlyDict $rk 1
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

proc ::BoomFlowCapture::buildPropertyManagerRow {partObj pageName schematicName rawPageName pageOrder {occObj ""} {hierPath ""} {schOccId ""} {occCount 0} {preferOccurrence 0}} {
    set status [::BoomFlowCapture::getSharedDboState]
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    set useOcc [expr {$preferOccurrence || $occCount > 1}]
    set detail [::BoomFlowCapture::getPartEffectivePropsDetailed $partObj $instOcc $useOcc]
    set propDict [dict get $detail props]
    set readOnlyDict [dict get $detail readOnly]

    set objectId [::BoomFlowCapture::getPartObjectIdSafe $partObj]
    set occId [::BoomFlowCapture::getOccurrenceIdSafe $instOcc $status]
    set fallbackObjId [expr {$objectId ne "" ? $objectId : [string trim "$partObj"]}]
    if {$occId ne ""} {
        set objectKey "occ:$occId"
    } elseif {$schOccId ne ""} {
        set objectKey "schocc:${schOccId}::${fallbackObjId}"
    } elseif {$hierPath ne ""} {
        set objectKey "hier:${hierPath}::${pageOrder}::${fallbackObjId}"
    } else {
        set objectKey "${pageOrder}::${fallbackObjId}"
    }

    set refdes [::BoomFlowCapture::lookupPropDictCI $propDict {"Part Reference" Reference RefDes Ref}]
    if {$refdes eq "" || [::BoomFlowCapture::isClearlyInvalidRefdes $refdes]} {
        set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $instOcc 1]
    }
    if {$refdes ne "" && ![dict exists $propDict "Part Reference"]} {
        dict set propDict "Part Reference" $refdes
    }

    set value [::BoomFlowCapture::lookupPropDictCI $propDict {Value "Part Value" VAL}]
    if {$value eq ""} {
        set value [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {Value "Part Value" VAL} $useOcc]
        if {$value ne "" && ![dict exists $propDict "Value"]} {
            dict set propDict "Value" $value
        }
    }

    set footprint [::BoomFlowCapture::lookupPropDictCI $propDict {"PCB Footprint" Footprint "PCB_Footprint" Package}]
    if {$footprint eq ""} {
        set footprint [::BoomFlowCapture::tryGetPartEffectiveProp $partObj $instOcc {"PCB Footprint" Footprint "PCB_Footprint" Package} $useOcc]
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
        occId $occId \
        schOccId $schOccId \
        hierPath $hierPath \
        occurrenceCount $occCount \
        objectKey $objectKey \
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
        "occId" [::BoomFlowCapture::jsonString [dict get $row occId]] \
        "schOccId" [::BoomFlowCapture::jsonString [dict get $row schOccId]] \
        "hierPath" [::BoomFlowCapture::jsonString [dict get $row hierPath]] \
        "occurrenceCount" [dict get $row occurrenceCount] \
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

proc ::BoomFlowCapture::_findActiveHierPageEntry {hierPages activePageObj activeSchOcc status} {
    if {[::BoomFlowCapture::isNullLike $activePageObj]} {
        return ""
    }
    set activePageKey [string trim "$activePageObj"]
    set activeSchOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]
    set pageOnlyMatch ""
    foreach entry $hierPages {
        set ePageKey [string trim "[dict get $entry pageObj]"]
        if {$ePageKey ne $activePageKey} {
            continue
        }
        if {$pageOnlyMatch eq ""} {
            set pageOnlyMatch $entry
        }
        set eSchOccId [dict get $entry schOccId]
        if {$activeSchOccId ne "" && $eSchOccId eq $activeSchOccId} {
            return $entry
        }
    }
    return $pageOnlyMatch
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
            "isHierarchical" "false" \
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
    set hierInfo [::BoomFlowCapture::getDesignHierarchyInfo $designObj $status]
    set hierPages {}
    set isHierarchical 0
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set rootSchObj [dict get $hierInfo rootSch]
        if {![::BoomFlowCapture::isNullLike $rootSchObj]} {
            set rootSchematicName [::BoomFlowCapture::tryGetObjectName $rootSchObj]
        }
        set readAll [expr {$scope eq "design" ? 1 : 0}]
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status $readAll]
        foreach hp $hierPages {
            if {[dict get $hp depth] > 0} {
                set isHierarchical 1
                break
            }
        }
    }
    set preferOccurrence [expr {[dict get $hierInfo preferOccurrence] || $isHierarchical}]

    set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]
    set activeSchOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]
    set activePageName ""
    set activeSchName $rootSchematicName
    set activeRawPageName ""
    set activeHierPath ""

    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set matchedEntry [::BoomFlowCapture::_findActiveHierPageEntry $hierPages $activePageObj $activeSchOcc $status]
        if {$matchedEntry ne ""} {
            set activePageName [dict get $matchedEntry pageName]
            set activeSchName [dict get $matchedEntry schematicName]
            set activeRawPageName [dict get $matchedEntry rawPageName]
            set activeHierPath [dict get $matchedEntry hierPath]
            if {$activeSchOccId eq ""} {
                set activeSchOccId [dict get $matchedEntry schOccId]
            }
            if {[::BoomFlowCapture::isNullLike $activeSchOcc]} {
                set activeSchOcc [dict get $matchedEntry schOcc]
            }
        } else {
            set activeRawPageName [::BoomFlowCapture::tryGetObjectName $activePageObj]
            set ownerSch [::BoomFlowCapture::getOwnerObject $activePageObj]
            if {![::BoomFlowCapture::isNullLike $ownerSch]} {
                set ownerSchName [::BoomFlowCapture::tryGetObjectName $ownerSch]
                if {$ownerSchName ne ""} {
                    set activeSchName $ownerSchName
                }
            }
            set activePageName [::BoomFlowCapture::composeSchematicPageName $activeSchName $activeRawPageName]
        }
    }

    set rows {}
    set pageSummaries {}
    set allColsDict [dict create]
    set editableSeenDict [dict create]
    set seenPartKeys [dict create]

    if {$scope eq "selection"} {
        set selEntries [::BoomFlowCapture::collectSelectedPartEntries]
        set countOnPage 0
        foreach entry $selEntries {
            set partObj [dict get $entry partObj]
            set occObj [dict get $entry occObj]
            set occId [dict get $entry occId]
            set occCount [dict get $entry occCount]
            set rowHierPath [expr {[dict get $entry hierPath] ne "" ? [dict get $entry hierPath] : $activeHierPath}]
            set dedupKey [expr {$occId ne "" ? "occ:$occId" : [string trim "$partObj"]}]
            if {$dedupKey eq "" || [dict exists $seenPartKeys $dedupKey]} {
                continue
            }
            dict set seenPartKeys $dedupKey 1
            set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $activePageName $activeSchName $activeRawPageName 0 $occObj $rowHierPath $activeSchOccId $occCount $preferOccurrence]
            lappend rows $row
            incr countOnPage
        }
        if {$activePageName ne "" && $countOnPage > 0} {
            lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                "pageName" [::BoomFlowCapture::jsonString $activePageName] \
                "schematicName" [::BoomFlowCapture::jsonString $activeSchName] \
                "rawPageName" [::BoomFlowCapture::jsonString $activeRawPageName] \
                "hierPath" [::BoomFlowCapture::jsonString $activeHierPath] \
                "schOccId" [::BoomFlowCapture::jsonString $activeSchOccId] \
                "partCount" $countOnPage \
            ]]
        }
    } elseif {$scope eq "page"} {
        if {![::BoomFlowCapture::isNullLike $activePageObj]} {
            set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $activePageObj $status "prop-mgr-page"]
            set countOnPage 0
            foreach partObj $pageParts {
                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $activeSchOcc $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set dedupKey [expr {$occId ne "" ? "occ:$occId" : [string trim "$partObj"]}]
                if {$dedupKey eq "" || [dict exists $seenPartKeys $dedupKey]} {
                    continue
                }
                dict set seenPartKeys $dedupKey 1
                set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $activePageName $activeSchName $activeRawPageName 0 $occObj $activeHierPath $activeSchOccId $occCount $preferOccurrence]
                lappend rows $row
                incr countOnPage
            }
            if {$activePageName ne ""} {
                lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                    "pageName" [::BoomFlowCapture::jsonString $activePageName] \
                    "schematicName" [::BoomFlowCapture::jsonString $activeSchName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $activeRawPageName] \
                    "hierPath" [::BoomFlowCapture::jsonString $activeHierPath] \
                    "schOccId" [::BoomFlowCapture::jsonString $activeSchOccId] \
                    "partCount" $countOnPage \
                ]]
            }
        }
    } else {
        # scope == "design": scan Root schematic + all reachable hierarchical sub-schematics & reused channels
        set pageIdx 0
        foreach hPage $hierPages {
            set pageObj [dict get $hPage pageObj]
            set pName [dict get $hPage pageName]
            set sName [dict get $hPage schematicName]
            set rName [dict get $hPage rawPageName]
            set schOcc [dict get $hPage schOcc]
            set schOccId [dict get $hPage schOccId]
            set hierPath [dict get $hPage hierPath]
            set isSchContainer [dict get $hPage isSchematicContainer]

            if {$isSchContainer} {
                set rawParts [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "prop-mgr-design-sch-$pageIdx" 0 0]
                set pageParts {}
                foreach p $rawParts {
                    if {![::BoomFlowCapture::isHierarchicalBlockPart $p $status]} {
                        lappend pageParts $p
                    }
                }
            } else {
                set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pageObj $status "prop-mgr-design-$pageIdx"]
            }

            set countOnPage 0
            foreach partObj $pageParts {
                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $schOcc $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set dedupKey [expr {$occId ne "" ? "occ:$occId" : "${pageIdx}::[string trim $partObj]"}]
                if {$dedupKey eq "" || [dict exists $seenPartKeys $dedupKey]} {
                    continue
                }
                dict set seenPartKeys $dedupKey 1
                set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $pName $sName $rName $pageIdx $occObj $hierPath $schOccId $occCount $preferOccurrence]
                lappend rows $row
                incr countOnPage
            }
            lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                "pageName" [::BoomFlowCapture::jsonString $pName] \
                "schematicName" [::BoomFlowCapture::jsonString $sName] \
                "rawPageName" [::BoomFlowCapture::jsonString $rName] \
                "hierPath" [::BoomFlowCapture::jsonString $hierPath] \
                "schOccId" [::BoomFlowCapture::jsonString $schOccId] \
                "partCount" $countOnPage \
            ]]
            incr pageIdx
        }
        # Fallback to active page if hierarchical page walk was empty
        if {$pageIdx == 0 && ![::BoomFlowCapture::isNullLike $activePageObj]} {
            set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $activePageObj $status "prop-mgr-fallback"]
            set countOnPage 0
            foreach partObj $pageParts {
                set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $activeSchOcc $status]
                set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
                set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
                set dedupKey [expr {$occId ne "" ? "occ:$occId" : [string trim "$partObj"]}]
                if {$dedupKey eq "" || [dict exists $seenPartKeys $dedupKey]} {
                    continue
                }
                dict set seenPartKeys $dedupKey 1
                set row [::BoomFlowCapture::buildPropertyManagerRow $partObj $activePageName $activeSchName $activeRawPageName 0 $occObj $activeHierPath $activeSchOccId $occCount $preferOccurrence]
                lappend rows $row
                incr countOnPage
            }
            if {$activePageName ne ""} {
                lappend pageSummaries [::BoomFlowCapture::jsonObject [list \
                    "pageName" [::BoomFlowCapture::jsonString $activePageName] \
                    "schematicName" [::BoomFlowCapture::jsonString $activeSchName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $activeRawPageName] \
                    "hierPath" [::BoomFlowCapture::jsonString $activeHierPath] \
                    "schOccId" [::BoomFlowCapture::jsonString $activeSchOccId] \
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
        "isHierarchical" [expr {$isHierarchical ? "true" : "false"}] \
        "pages" [::BoomFlowCapture::jsonArray $pageSummaries] \
        "propertyColumns" [::BoomFlowCapture::jsonArray $colJsonItems] \
        "readOnlyColumns" [::BoomFlowCapture::jsonArray $roColJsonItems] \
        "totalCount" [llength $sortedRows] \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
    ]]
}

proc ::BoomFlowCapture::findPartOnPageByIdOrRefdes {pageObj targetObjectId targetRefdes status {schOcc ""} {targetOccId ""}} {
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        return ""
    }
    set parts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pageObj $status "prop-mgr-find"]
    set refdesMatch ""
    foreach partObj $parts {
        set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $schOcc $status]
        set oid ""
        if {![::BoomFlowCapture::isNullLike $occObj]} {
            set oid [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
        }
        if {$targetOccId ne ""} {
            if {$oid eq $targetOccId} {
                return $partObj
            }
            if {$oid ne ""} {
                continue
            }
        }
        if {$targetObjectId ne ""} {
            set pid [::BoomFlowCapture::getPartObjectIdSafe $partObj]
            if {$pid eq $targetObjectId} {
                return $partObj
            }
        }
        if {$targetRefdes ne "" && $refdesMatch eq ""} {
            set pRef [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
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
    set targetOccId [::BoomFlowCapture::jsonGetString $paramsJson "occId" ""]
    set targetSchOccId [::BoomFlowCapture::jsonGetString $paramsJson "schOccId" ""]
    set targetHierPath [::BoomFlowCapture::jsonGetString $paramsJson "hierPath" ""]
    set targetRefdes [::BoomFlowCapture::jsonGetString $paramsJson "refdes" ""]
    set targetPageName [::BoomFlowCapture::jsonGetString $paramsJson "pageName" ""]
    set targetSchName [::BoomFlowCapture::jsonGetString $paramsJson "schematicName" ""]
    set targetRawPageName [::BoomFlowCapture::jsonGetString $paramsJson "rawPageName" ""]
    set shouldZoom [::BoomFlowCapture::jsonGetBoolean $paramsJson "zoom" 1]
    set zoomOutSteps [::BoomFlowCapture::jsonGetInt $paramsJson "zoomOutSteps" 1]
    if {$zoomOutSteps < 0} { set zoomOutSteps 0 }
    if {$zoomOutSteps > 4} { set zoomOutSteps 4 }

    if {$targetOccId eq "" && $targetObjectId eq "" && $targetRefdes eq ""} {
        return -code error "Missing occId, objectId or refdes for locateCapturePart."
    }

    if {($targetSchName eq "" || $targetRawPageName eq "") && $targetPageName ne ""} {
        set lastSlashIdx [string last "/" $targetPageName]
        if {$lastSlashIdx > 0} {
            if {$targetRawPageName eq ""} { set targetRawPageName [string range $targetPageName [expr {$lastSlashIdx + 1}] end] }
            if {$targetSchName eq ""} {
                set firstSlashIdx [string first "/" $targetPageName]
                set targetSchName [string range $targetPageName 0 [expr {$firstSlashIdx - 1}]]
            }
        }
    }

    set status [::BoomFlowCapture::newDboState]
    set sessionObj ""
    catch {set sessionObj $::DboSession_s_pDboSession}
    set designObj ""
    set designName ""
    if {![::BoomFlowCapture::isNullLike $sessionObj]} {
        set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
        if {![::BoomFlowCapture::isNullLike $designObj]} {
            set designName [::BoomFlowCapture::tryGetObjectName $designObj]
        }
    }
    set initialPageObj [::BoomFlowCapture::getActivePageObject]
    set activePageObj $initialPageObj
    set activeRawName ""
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set activeRawName [::BoomFlowCapture::tryGetObjectName $activePageObj]
    }
    set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]
    set initialSchOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]
    set activeSchOccId $initialSchOccId

    set pageSwitched 0
    set resolvedPageName [expr {$targetPageName ne "" ? $targetPageName : [::BoomFlowCapture::composeSchematicPageName $targetSchName $activeRawName]}]
    set resolvedSchName $targetSchName
    set resolvedRawPageName [expr {$targetRawPageName ne "" ? $targetRawPageName : $activeRawName}]

    # O(1) Fast Path A: official Capture API SelectObjectByOccId(designName, occId).
    # Automatically switches to the exact hierarchical occurrence page (even across reused channels)
    # and selects that specific occurrence.
    if {$targetOccId ne "" && [string is integer -strict $targetOccId] && $designName ne "" && [llength [info commands SelectObjectByOccId]] > 0} {
        catch {UnSelectAll}
        set selOccRc [catch {SelectObjectByOccId $designName $targetOccId} selOccRet]
        if {$selOccRc == 0} {
            set activePageObj [::BoomFlowCapture::getActivePageObject]
            if {![::BoomFlowCapture::isNullLike $activePageObj]} {
                set activeRawName [::BoomFlowCapture::tryGetObjectName $activePageObj]
                if {$resolvedRawPageName eq ""} {
                    set resolvedRawPageName $activeRawName
                }
            }
            set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]
            set activeSchOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]
            if {([string trim "$activePageObj"] ne [string trim "$initialPageObj"]) || ($activeSchOccId ne $initialSchOccId)} {
                set pageSwitched 1
            }

            set schOccMatches 1
            if {$targetSchOccId ne "" && $activeSchOccId ne "" && $targetSchOccId ne $activeSchOccId} {
                set schOccMatches 0
            }

            set verifiedOcc 0
            if {$schOccMatches} {
                foreach selObj [::BoomFlowCapture::getSelectedObjectsList] {
                    set selOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $selObj $activeSchOcc $status]
                    set selOccId [::BoomFlowCapture::getOccurrenceIdSafe $selOcc $status]
                    if {$selOccId eq $targetOccId} {
                        set verifiedOcc 1
                        break
                    }
                    if {$selOccId eq "" && $targetObjectId ne "" && [::BoomFlowCapture::getPartObjectIdSafe $selObj] eq $targetObjectId} {
                        set verifiedOcc 1
                        break
                    }
                }
            }

            if {$verifiedOcc} {
                set zoomed 0
                if {$shouldZoom} {
                    set zoomed [::BoomFlowCapture::zoomToSelectedPartSafe $zoomOutSteps]
                }
                return [::BoomFlowCapture::jsonObject [list \
                    "located" "true" \
                    "objectId" [::BoomFlowCapture::jsonString $targetObjectId] \
                    "occId" [::BoomFlowCapture::jsonString $targetOccId] \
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

    # Fast page switch without scanning the whole design when schematicName + rawPageName are known
    if {$targetSchName ne "" && $targetRawPageName ne ""} {
        set onTargetPage 0
        if {![::BoomFlowCapture::isNullLike $activePageObj] && $activeRawName ne ""} {
            if {[string equal -nocase $activeRawName $targetRawPageName]} {
                set onTargetPage 1
            } elseif {$targetPageName ne "" && [string equal -nocase $activeRawName $targetPageName]} {
                set onTargetPage 1
            }
            if {$onTargetPage && $targetSchOccId ne "" && $activeSchOccId ne "" && $targetSchOccId ne $activeSchOccId} {
                set onTargetPage 0
            }
        }
        if {!$onTargetPage} {
            if {[::BoomFlowCapture::openHierarchicalPageSafe $targetSchName $targetRawPageName $targetHierPath]} {
                set pageSwitched 1
                set activePageObj [::BoomFlowCapture::getActivePageObject]
                if {![::BoomFlowCapture::isNullLike $activePageObj]} {
                    set activeRawName [::BoomFlowCapture::tryGetObjectName $activePageObj]
                }
                set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]
                set activeSchOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]
            }
        }
    }

    set resolvedPageName [expr {$targetPageName ne "" ? $targetPageName : [::BoomFlowCapture::composeSchematicPageName $targetSchName $activeRawName]}]
    set resolvedSchName $targetSchName
    set resolvedRawPageName [expr {$targetRawPageName ne "" ? $targetRawPageName : $activeRawName}]

    set onMatchingSchOcc 1
    if {$targetSchOccId ne "" && $activeSchOccId ne "" && $targetSchOccId ne $activeSchOccId} {
        set onMatchingSchOcc 0
    }

    # O(1) Fast Path B: select directly by instance objectId on the open page (only if schOcc matches)
    if {$onMatchingSchOcc && $targetObjectId ne "" && ![::BoomFlowCapture::isNullLike $activePageObj] && [llength [info commands SelectObjectById]] > 0} {
        catch {UnSelectAll}
        if {[catch {SelectObjectById $targetObjectId}] == 0} {
            set verifiedFast 0
            foreach selObj [::BoomFlowCapture::getSelectedObjectsList] {
                set selId [::BoomFlowCapture::getPartObjectIdSafe $selObj]
                if {$selId eq $targetObjectId} {
                    if {$targetOccId ne ""} {
                        set selOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $selObj $activeSchOcc $status]
                        set selOccId [::BoomFlowCapture::getOccurrenceIdSafe $selOcc $status]
                        if {$selOccId ne "" && $selOccId ne $targetOccId} {
                            continue
                        }
                    }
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
                    "occId" [::BoomFlowCapture::jsonString $targetOccId] \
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

    # Secondary Path: scan only the active page (only when schOcc matches)
    set matchedPart ""
    set matchedOcc ""
    if {$onMatchingSchOcc && ![::BoomFlowCapture::isNullLike $activePageObj]} {
        set matchedPart [::BoomFlowCapture::findPartOnPageByIdOrRefdes $activePageObj $targetObjectId $targetRefdes $status $activeSchOcc $targetOccId]
        if {![::BoomFlowCapture::isNullLike $matchedPart]} {
            set matchedOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $matchedPart $activeSchOcc $status]
        }
    }

    # Slow Fallback: scan full hierarchy (Root + sub-schematics + reused channels)
    if {[::BoomFlowCapture::isNullLike $matchedPart] && ![::BoomFlowCapture::isNullLike $designObj]} {
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
        foreach hPage $hierPages {
            set pObj [dict get $hPage pageObj]
            set sOcc [dict get $hPage schOcc]
            set candidate [::BoomFlowCapture::findPartOnPageByIdOrRefdes $pObj $targetObjectId $targetRefdes $status $sOcc $targetOccId]
            if {![::BoomFlowCapture::isNullLike $candidate]} {
                set pName [dict get $hPage pageName]
                set sName [dict get $hPage schematicName]
                set rName [dict get $hPage rawPageName]
                set hPath [dict get $hPage hierPath]
                if {[::BoomFlowCapture::openHierarchicalPageSafe $sName $rName $hPath]} {
                    set pageSwitched 1
                    set activePageObj [::BoomFlowCapture::getActivePageObject]
                }
                set matchedPart $candidate
                set matchedOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $candidate $sOcc $status]
                set resolvedPageName $pName
                set resolvedSchName $sName
                set resolvedRawPageName $rName
                break
            }
        }
    }

    if {[::BoomFlowCapture::isNullLike $matchedPart]} {
        return [::BoomFlowCapture::jsonObject [list \
            "located" "false" \
            "objectId" [::BoomFlowCapture::jsonString $targetObjectId] \
            "occId" [::BoomFlowCapture::jsonString $targetOccId] \
            "refdes" [::BoomFlowCapture::jsonString $targetRefdes] \
            "pageName" [::BoomFlowCapture::jsonString $targetPageName] \
            "schematicName" [::BoomFlowCapture::jsonString $targetSchName] \
            "rawPageName" [::BoomFlowCapture::jsonString $targetRawPageName] \
            "pageSwitched" [expr {$pageSwitched ? "true" : "false"}] \
            "zoomed" "false" \
            "selectedCount" 0 \
            "message" [::BoomFlowCapture::jsonString "Target part not found in active schematic hierarchy."] \
        ]]
    }

    set matchedId [::BoomFlowCapture::getPartObjectIdSafe $matchedPart]
    set matchedOccId [::BoomFlowCapture::getOccurrenceIdSafe $matchedOcc $status]
    if {$matchedOccId eq ""} {
        set matchedOccId $targetOccId
    }
    set matchedRefdes [::BoomFlowCapture::resolvePartRefdesEffective $matchedPart $matchedOcc 1]
    if {$matchedRefdes eq ""} {
        set matchedRefdes $targetRefdes
    }

    set selectedCount 0
    if {$matchedOccId ne "" && [string is integer -strict $matchedOccId] && $designName ne "" && [llength [info commands SelectObjectByOccId]] > 0} {
        catch {UnSelectAll}
        if {[catch {SelectObjectByOccId $designName $matchedOccId}] == 0 && [llength [::BoomFlowCapture::getSelectedObjectsList]] > 0} {
            set selectedCount 1
        }
    }
    if {$selectedCount == 0} {
        set selectedCount [::BoomFlowCapture::selectObjectsByIds [list $matchedPart]]
    }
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
        "occId" [::BoomFlowCapture::jsonString $matchedOccId] \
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
                set occId [::BoomFlowCapture::jsonGetString $objJson "occId" ""]
                set refdes [::BoomFlowCapture::jsonGetString $objJson "refdes" ""]
                set pageName [::BoomFlowCapture::jsonGetString $objJson "pageName" ""]
                if {$occId ne "" || $objId ne "" || $refdes ne ""} {
                    lappend targets [dict create objectId $objId occId $occId refdes $refdes pageName $pageName]
                }
                set objStart -1
            }
        }
    }
    return $targets
}

proc ::BoomFlowCapture::buildHierarchicalPartLookupIndex {designObj activePageObj status} {
    set byOccId [dict create]
    set byId [dict create]
    set byPageRef [dict create]
    set byRef [dict create]

    set hierPages {}
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
    }
    if {[llength $hierPages] == 0 && ![::BoomFlowCapture::isNullLike $activePageObj]} {
        set pName [::BoomFlowCapture::tryGetObjectName $activePageObj]
        set actSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]
        lappend hierPages [dict create pageObj $activePageObj pageName $pName schOcc $actSchOcc isSchematicContainer 0]
    }

    foreach hPage $hierPages {
        set pageObj [dict get $hPage pageObj]
        set pName [dict get $hPage pageName]
        set schOcc [dict get $hPage schOcc]
        set isSchContainer [dict get $hPage isSchematicContainer]

        if {$isSchContainer} {
            set rawParts [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "prop-mgr-idx" 0 0]
            set pageParts {}
            foreach p $rawParts {
                if {![::BoomFlowCapture::isHierarchicalBlockPart $p $status]} {
                    lappend pageParts $p
                }
            }
        } else {
            set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pageObj $status "prop-mgr-resolve"]
        }

        foreach partObj $pageParts {
            set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $schOcc $status]
            set oid [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
            set pid [::BoomFlowCapture::getPartObjectIdSafe $partObj]
            set pRef [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
            set entry [dict create partObj $partObj occObj $occObj pageObj $pageObj pageName $pName objectId $pid occId $oid refdes $pRef]
            if {$oid ne ""} {
                dict set byOccId $oid $entry
            }
            if {$pid ne "" && ![dict exists $byId $pid]} {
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

    return [dict create byOccId $byOccId byId $byId byPageRef $byPageRef byRef $byRef]
}

proc ::BoomFlowCapture::resolveSinglePartEntryFromTarget {target designObj indexDictVar activePageObj status} {
    upvar 1 $indexDictVar indexDict

    set toccId ""
    if {[dict exists $target occId]} {
        set toccId [dict get $target occId]
    }
    set tid [dict get $target objectId]
    set tref [dict get $target refdes]
    set tpage [dict get $target pageName]

    # O(1) direct lookup by occId without scanning the whole schematic hierarchy
    if {$toccId ne "" && ![::BoomFlowCapture::isNullLike $designObj]} {
        set occObj [::BoomFlowCapture::getOccurrenceById $designObj $toccId $status]
        if {![::BoomFlowCapture::isNullLike $occObj]} {
            set partObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]
            set pageObj [expr {![::BoomFlowCapture::isNullLike $partObj] ? [::BoomFlowCapture::getOwnerObject $partObj] : ""}]
            set pid [expr {![::BoomFlowCapture::isNullLike $partObj] ? [::BoomFlowCapture::getPartObjectIdSafe $partObj] : $tid}]
            set pRef [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
            return [dict create partObj $partObj occObj $occObj pageObj $pageObj pageName $tpage objectId $pid occId $toccId refdes $pRef]
        }
    }

    # Build hierarchical lookup index lazily on first non-occId target
    if {$indexDict eq ""} {
        set indexDict [::BoomFlowCapture::buildHierarchicalPartLookupIndex $designObj $activePageObj $status]
    }
    set byOccId [dict get $indexDict byOccId]
    set byId [dict get $indexDict byId]
    set byPageRef [dict get $indexDict byPageRef]
    set byRef [dict get $indexDict byRef]

    if {$toccId ne "" && [dict exists $byOccId $toccId]} {
        return [dict get $byOccId $toccId]
    }
    if {$tref ne "" && $tpage ne ""} {
        set prk "[string toupper $tpage]::[string toupper $tref]"
        if {[dict exists $byPageRef $prk]} {
            return [dict get $byPageRef $prk]
        }
    }
    if {$tid ne "" && [dict exists $byId $tid]} {
        return [dict get $byId $tid]
    }
    if {$tref ne ""} {
        set rk [string toupper $tref]
        if {[dict exists $byRef $rk]} {
            return [dict get $byRef $rk]
        }
    }
    return ""
}

proc ::BoomFlowCapture::resolveTargetPartsMap {targets designObj activePageObj status} {
    set indexDict ""
    set resolved {}
    foreach t $targets {
        set found [::BoomFlowCapture::resolveSinglePartEntryFromTarget $t $designObj indexDict $activePageObj $status]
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
                "occId" [::BoomFlowCapture::jsonString [dict get $target occId]] \
                "refdes" [::BoomFlowCapture::jsonString [dict get $target refdes]] \
                "message" [::BoomFlowCapture::jsonString "Part not found in active schematic hierarchy."] \
            ]]
            continue
        }
        set partObj [dict get $match partObj]
        set occObj [dict get $match occObj]
        set pageObj [dict get $match pageObj]
        set pid [dict get $match objectId]
        set oid [dict get $match occId]
        set pRef [dict get $match refdes]

        if {[::BoomFlowCapture::setPartPropertySmart $partObj $occObj $propName $propValue $status]} {
            incr updatedCount
            lappend updatedIds [::BoomFlowCapture::jsonString [expr {$oid ne "" ? $oid : $pid}]]
            if {![::BoomFlowCapture::isNullLike $pageObj]} {
                dict set touchedPages [string trim "$pageObj"] $pageObj
            }
        } else {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $pid] \
                "occId" [::BoomFlowCapture::jsonString $oid] \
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
                "occId" [::BoomFlowCapture::jsonString [dict get $target occId]] \
                "refdes" [::BoomFlowCapture::jsonString [dict get $target refdes]] \
                "message" [::BoomFlowCapture::jsonString "Part not found in active schematic hierarchy."] \
            ]]
            continue
        }
        set partObj [dict get $match partObj]
        set occObj [dict get $match occObj]
        set pageObj [dict get $match pageObj]
        set pid [dict get $match objectId]
        set oid [dict get $match occId]
        set pRef [dict get $match refdes]

        if {[::BoomFlowCapture::deletePartPropertySmart $partObj $occObj $propName $status]} {
            incr deletedCount
            lappend deletedIds [::BoomFlowCapture::jsonString [expr {$oid ne "" ? $oid : $pid}]]
            if {![::BoomFlowCapture::isNullLike $pageObj]} {
                dict set touchedPages [string trim "$pageObj"] $pageObj
            }
        } else {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $pid] \
                "occId" [::BoomFlowCapture::jsonString $oid] \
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
                set occId [::BoomFlowCapture::jsonGetString $objJson "occId" ""]
                set refdes [::BoomFlowCapture::jsonGetString $objJson "refdes" ""]
                set pageName [::BoomFlowCapture::jsonGetString $objJson "pageName" ""]
                set propName [::BoomFlowCapture::jsonGetString $objJson "propName" ""]
                set propValue [::BoomFlowCapture::jsonGetRawString $objJson "propValue" ""]
                if {$propName ne "" && ($occId ne "" || $objId ne "" || $refdes ne "")} {
                    lappend edits [dict create \
                        objectId $objId \
                        occId $occId \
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

    set indexDict ""
    set appliedCount 0
    set failedCount 0
    set appliedJsonItems {}
    set failures {}
    set touchedPages [dict create]

    foreach edit $edits {
        set tid [dict get $edit objectId]
        set toccId [dict get $edit occId]
        set tref [dict get $edit refdes]
        set propName [dict get $edit propName]
        set propValue [dict get $edit propValue]

        if {[::BoomFlowCapture::isKnownReadOnlyPropertyName $propName]} {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $tid] \
                "occId" [::BoomFlowCapture::jsonString $toccId] \
                "refdes" [::BoomFlowCapture::jsonString $tref] \
                "propName" [::BoomFlowCapture::jsonString $propName] \
                "message" [::BoomFlowCapture::jsonString "Property '$propName' is read-only."] \
            ]]
            continue
        }

        set match [::BoomFlowCapture::resolveSinglePartEntryFromTarget $edit $designObj indexDict $activePageObj $status]
        if {$match eq ""} {
            incr failedCount
            lappend failures [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString $tid] \
                "occId" [::BoomFlowCapture::jsonString $toccId] \
                "refdes" [::BoomFlowCapture::jsonString $tref] \
                "propName" [::BoomFlowCapture::jsonString $propName] \
                "message" [::BoomFlowCapture::jsonString "Part not found in active schematic hierarchy."] \
            ]]
            continue
        }

        set partObj [dict get $match partObj]
        set occObj [dict get $match occObj]
        set pageObj [dict get $match pageObj]
        set matchedId [dict get $match objectId]
        set matchedOccId [dict get $match occId]
        set matchedRef [dict get $match refdes]

        if {[::BoomFlowCapture::setPartPropertySmart $partObj $occObj $propName $propValue $status]} {
            incr appliedCount
            lappend appliedJsonItems [::BoomFlowCapture::jsonObject [list \
                "objectId" [::BoomFlowCapture::jsonString [expr {$tid ne "" ? $tid : $matchedId}]] \
                "occId" [::BoomFlowCapture::jsonString [expr {$toccId ne "" ? $toccId : $matchedOccId}]] \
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
                "occId" [::BoomFlowCapture::jsonString $matchedOccId] \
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
