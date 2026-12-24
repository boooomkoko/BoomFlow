# BoomFlow OrCAD Capture Tool Module: Off-Page Cross-Page Audit, Preview & Batch Apply
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::createOffpageSelectionKey {netName pageName} {
    return "[string trim "$pageName"]::[string trim "$netName"]"
}

proc ::BoomFlowCapture::parseSelectedOffpageItems {paramsJson} {
    set selectedKeyMap [dict create]

    set remaining $paramsJson
    while {[regexp {"netName"[ \t]*:[ \t]*"([^"]+)"} $remaining matchStr netName]} {
        set matchPos [string first $matchStr $remaining]
        set afterMatch [string range $remaining [expr {$matchPos + [string length $matchStr]}] end]
        set chunk [string range $afterMatch 0 300]
        if {[regexp {"pageName"[ \t]*:[ \t]*"([^"]+)"} $chunk _ pageName]} {
            dict set selectedKeyMap [::BoomFlowCapture::createOffpageSelectionKey $netName $pageName] 1
        }
        set remaining [string range $remaining [expr {$matchPos + 1}] end]
    }

    set remaining $paramsJson
    while {[regexp {"pageName"[ \t]*:[ \t]*"([^"]+)"} $remaining matchStr pageName]} {
        set matchPos [string first $matchStr $remaining]
        set afterMatch [string range $remaining [expr {$matchPos + [string length $matchStr]}] end]
        set chunk [string range $afterMatch 0 300]
        if {[regexp {"netName"[ \t]*:[ \t]*"([^"]+)"} $chunk _ netName]} {
            dict set selectedKeyMap [::BoomFlowCapture::createOffpageSelectionKey $netName $pageName] 1
        }
        set remaining [string range $remaining [expr {$matchPos + 1}] end]
    }

    return $selectedKeyMap
}

proc ::BoomFlowCapture::appendUniqueValue {varName value} {
    upvar 1 $varName values
    set normalized [string trim "$value"]
    if {$normalized eq ""} {
        return
    }
    if {[lsearch -exact $values $normalized] < 0} {
        lappend values $normalized
    }
}

proc ::BoomFlowCapture::collectPageGlobals {pageObj} {
    set globalObjs {}
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        return $globalObjs
    }
    set status [::BoomFlowCapture::newDboState]
    set nullObj NULL
    set globalsIter ""
    foreach args [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $pageObj NewGlobalsIter $args] rc iterObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $iterObj]} {
            set globalsIter $iterObj
            break
        }
    }
    if {[::BoomFlowCapture::isNullLike $globalsIter]} {
        return $globalObjs
    }
    set globalObj ""
    foreach nextArgs [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $globalsIter NextGlobal $nextArgs] nextRc candidate
        if {$nextRc == 0} {
            set globalObj $candidate
            break
        }
    }
    while {$globalObj != $nullObj && ![::BoomFlowCapture::isNullLike $globalObj]} {
        ::BoomFlowCapture::appendUniqueObject globalObjs $globalObj
        set globalObj ""
        foreach nextArgs [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $globalsIter NextGlobal $nextArgs] nextRc candidate
            if {$nextRc == 0} {
                set globalObj $candidate
                break
            }
        }
        if {$globalObj eq ""} {
            break
        }
    }
    catch {delete_DboPageGlobalsIter $globalsIter}
    catch {$globalsIter -delete}
    return $globalObjs
}

proc ::BoomFlowCapture::getGlobalNetName {globalObj} {
    set name [::BoomFlowCapture::normalizeNetName [::BoomFlowCapture::tryGetTextByMethod $globalObj GetName]]
    if {$name ne ""} {
        return $name
    }
    return [::BoomFlowCapture::getObjectNetName $globalObj]
}

proc ::BoomFlowCapture::collectDesignGlobalNetMap {designObj pageInfoMap status} {
    set globalNetMap [dict create]

    # Source 1: Every DboGlobal (Power / Ground symbol) placed on any page in the design
    dict for {pageKey pageInfo} $pageInfoMap {
        set pageObj [dict get $pageInfo object]
        foreach globalObj [::BoomFlowCapture::collectPageGlobals $pageObj] {
            set gName [::BoomFlowCapture::getGlobalNetName $globalObj]
            if {$gName ne ""} {
                dict set globalNetMap [string toupper $gName] 1
            }
        }
    }

    # Source 2: Design-level flat nets explicitly marked global (e.g. hidden global power/ground pins)
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set flatIter ""
        foreach args [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $designObj NewFlatNetsIter $args] rc iterObj
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $iterObj]} {
                set flatIter $iterObj
                break
            }
        }
        if {![::BoomFlowCapture::isNullLike $flatIter]} {
            set nullObj NULL
            set guard 0
            while {$guard < 50000} {
                incr guard
                set flatNet ""
                foreach nextArgs [list [list $status] [list]] {
                    lassign [::BoomFlowCapture::invokeMethod $flatIter NextFlatNet $nextArgs] nextRc candidate
                    if {$nextRc == 0} {
                        set flatNet $candidate
                        break
                    }
                }
                if {$flatNet eq "" || $flatNet == $nullObj || [::BoomFlowCapture::isNullLike $flatNet]} {
                    break
                }
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $flatNet GetIsGlobal $status] gRc isGlobal
                if {$gRc == 0 && [string is integer -strict $isGlobal] && $isGlobal == 1} {
                    set fName [::BoomFlowCapture::normalizeNetName [::BoomFlowCapture::tryGetTextByMethod $flatNet GetName]]
                    if {$fName ne ""} {
                        dict set globalNetMap [string toupper $fName] 1
                    }
                }
            }
            catch {delete_DboDesignFlatNetsIter $flatIter}
            catch {$flatIter -delete}
        }
    }

    return $globalNetMap
}

proc ::BoomFlowCapture::collectPageNetSources {pageObj} {
    set sourceMap [dict create]
    foreach wireObj [::BoomFlowCapture::collectPageWires $pageObj] {
        set netName [::BoomFlowCapture::getObjectNetName $wireObj]
        if {$netName eq ""} {
            continue
        }
        ::BoomFlowCapture::registerNetSource sourceMap $wireObj $netName "wire"
    }
    foreach portObj [::BoomFlowCapture::collectPagePorts $pageObj] {
        set netName [::BoomFlowCapture::getObjectNetName $portObj]
        if {$netName eq ""} {
            continue
        }
        ::BoomFlowCapture::registerNetSource sourceMap $portObj $netName "port"
    }
    return $sourceMap
}

proc ::BoomFlowCapture::collectSelectedNetSources {} {
    set sourceMap [dict create]
    foreach selectedObj [::BoomFlowCapture::getSelectedObjectsList] {
        set baseObj [::BoomFlowCapture::normalizeSelectionObject $selectedObj]
        set sourceKind [::BoomFlowCapture::getSourceKindForObject $baseObj]
        if {[lsearch -exact {wire port} $sourceKind] < 0} {
            continue
        }
        set netName [::BoomFlowCapture::getObjectNetName $baseObj]
        if {$netName eq ""} {
            continue
        }
        ::BoomFlowCapture::registerNetSource sourceMap $baseObj $netName $sourceKind
    }
    return $sourceMap
}

proc ::BoomFlowCapture::collectPageExistingOffpageCounts {pageObj} {
    set offpageCountMap [dict create]
    foreach offpageObj [::BoomFlowCapture::collectPageOffpages $pageObj] {
        set netName [::BoomFlowCapture::getObjectNetName $offpageObj]
        if {$netName eq ""} {
            continue
        }
        if {[dict exists $offpageCountMap $netName]} {
            dict set offpageCountMap $netName [expr {[dict get $offpageCountMap $netName] + 1}]
        } else {
            dict set offpageCountMap $netName 1
        }
    }
    return $offpageCountMap
}

proc ::BoomFlowCapture::collectPageReferenceNetNames {pageObj} {
    set netNames {}
    set sourceMap [::BoomFlowCapture::collectPageNetSources $pageObj]
    dict for {netName sourceInfo} $sourceMap {
        ::BoomFlowCapture::appendUniqueValue netNames $netName
    }
    foreach offpageObj [::BoomFlowCapture::collectPageOffpages $pageObj] {
        set netName [::BoomFlowCapture::getObjectNetName $offpageObj]
        if {$netName eq ""} {
            continue
        }
        ::BoomFlowCapture::appendUniqueValue netNames $netName
    }
    foreach globalObj [::BoomFlowCapture::collectPageGlobals $pageObj] {
        set netName [::BoomFlowCapture::getGlobalNetName $globalObj]
        if {$netName eq ""} {
            continue
        }
        ::BoomFlowCapture::appendUniqueValue netNames $netName
    }
    return $netNames
}

proc ::BoomFlowCapture::collectOffpageActivePageInfoMap {designObj status} {
    set pageInfoMap [dict create]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return $pageInfoMap
    }
    set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
    foreach hPage $hierPages {
        set pageObj [dict get $hPage pageObj]
        set schName [dict get $hPage schematicName]
        set rawName [dict get $hPage rawPageName]
        set displayName [::BoomFlowCapture::composeSchematicPageName $schName $rawName]
        ::BoomFlowCapture::registerPageInfo pageInfoMap $pageObj $displayName $schName $rawName
    }
    if {[dict size $pageInfoMap] == 0} {
        return [::BoomFlowCapture::collectDesignPageInfoMap $designObj $status]
    }
    return $pageInfoMap
}

proc ::BoomFlowCapture::buildScopedOffpageNetPageMap {pageInfoMap} {
    # Off-page connectors connect pages within the SAME schematic folder only
    # (hierarchical sub-schematics connect across folders via Hierarchical Ports).
    set scopedNetPages [dict create]
    dict for {pageKey pageInfo} $pageInfoMap {
        set pageObj [dict get $pageInfo object]
        set pageName [dict get $pageInfo pageName]
        set schKey ""
        if {[dict exists $pageInfo schematicName]} {
            set schKey [string toupper [string trim "[dict get $pageInfo schematicName]"]]
        }
        foreach netName [::BoomFlowCapture::collectPageReferenceNetNames $pageObj] {
            set scopedKey "${schKey}::[string toupper $netName]"
            if {![dict exists $scopedNetPages $scopedKey]} {
                dict set scopedNetPages $scopedKey {}
            }
            set pageNames [dict get $scopedNetPages $scopedKey]
            if {[lsearch -exact $pageNames $pageName] < 0} {
                lappend pageNames $pageName
                dict set scopedNetPages $scopedKey $pageNames
            }
        }
    }
    return $scopedNetPages
}

proc ::BoomFlowCapture::buildDesignNetPageMap {pageInfoMap} {
    set netPageMap [dict create]
    dict for {pageKey pageInfo} $pageInfoMap {
        set pageObj [dict get $pageInfo object]
        set pageName [dict get $pageInfo pageName]
        foreach netName [::BoomFlowCapture::collectPageReferenceNetNames $pageObj] {
            if {![dict exists $netPageMap $netName]} {
                dict set netPageMap $netName {}
            }
            set pageNames [dict get $netPageMap $netName]
            if {[lsearch -exact $pageNames $pageName] < 0} {
                lappend pageNames $pageName
                dict set netPageMap $netName $pageNames
            }
        }
    }
    return $netPageMap
}

proc ::BoomFlowCapture::filterReferencePages {pageNames activePageName} {
    set filteredPages {}
    foreach pageName $pageNames {
        if {[string equal -nocase $pageName $activePageName]} {
            continue
        }
        ::BoomFlowCapture::appendUniqueValue filteredPages $pageName
    }
    return $filteredPages
}

proc ::BoomFlowCapture::prepareOffpagePreviewData {paramsJson} {
    set mode [string tolower [::BoomFlowCapture::jsonGetString $paramsJson mode "batch"]]
    set scope [string tolower [::BoomFlowCapture::jsonGetString $paramsJson scope "selection"]]
    set connectorSide [string tolower [::BoomFlowCapture::jsonGetString $paramsJson connectorSide "right"]]
    set direction [string tolower [::BoomFlowCapture::jsonGetString $paramsJson direction ""]]

    if {$mode ne "smart"} {
        set mode "batch"
    }
    if {$mode eq "batch"} {
        set scope "selection"
    } elseif {[lsearch -exact {page design} $scope] < 0} {
        set scope "selection"
    }
    if {$connectorSide ne "left"} {
        set connectorSide "right"
    }

    if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        error "DboSession_s_pDboSession is unavailable."
    }

    set sessionObj $::DboSession_s_pDboSession
    if {[llength [info commands DboSession]] > 0} {
        catch {DboSession -this $sessionObj}
    }

    set status [::BoomFlowCapture::newDboState]
    set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        error "Unable to resolve active design object."
    }

    set activePageObj [::BoomFlowCapture::getActivePageObject]
    if {$scope ne "design" && [::BoomFlowCapture::isNullLike $activePageObj]} {
        error "Unable to resolve the active schematic page."
    }

    set designName [::BoomFlowCapture::tryGetObjectName $designObj]
    if {$designName eq ""} {
        set designName "Capture"
    }

    set pageInfoMap [::BoomFlowCapture::collectOffpageActivePageInfoMap $designObj $status]
    set activePageName ""
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set activePageName [::BoomFlowCapture::getPageNameFromInfoMap $pageInfoMap $activePageObj "Active Page"]
    }
    set upperNetPages [::BoomFlowCapture::buildScopedOffpageNetPageMap $pageInfoMap]
    set designGlobalNetMap [::BoomFlowCapture::collectDesignGlobalNetMap $designObj $pageInfoMap $status]
    set libraryPath [::BoomFlowCapture::resolveOffpageLibrary]

    # Build list of target pages to evaluate
    set targetPageEntries {}
    if {$mode eq "smart" && $scope eq "design"} {
        dict for {pageKey pageInfo} $pageInfoMap {
            lappend targetPageEntries $pageInfo
        }
    } else {
        set activeKey [string trim "$activePageObj"]
        if {$activeKey ne "" && [dict exists $pageInfoMap $activeKey]} {
            lappend targetPageEntries [dict get $pageInfoMap $activeKey]
        } else {
            lappend targetPageEntries [dict create \
                object $activePageObj \
                pageName $activePageName \
                schematicName "" \
                rawPageName $activePageName \
            ]
        }
    }

    set totalCandidates 0
    set skippedCount 0
    set candidateItems {}
    set requiresReferenceMatch [expr {$mode eq "smart"}]

    foreach targetEntry $targetPageEntries {
        set pageObj [dict get $targetEntry object]
        set pageName [dict get $targetEntry pageName]
        set schName ""
        if {[dict exists $targetEntry schematicName]} {
            set schName [dict get $targetEntry schematicName]
        }
        set rawName ""
        if {[dict exists $targetEntry rawPageName]} {
            set rawName [dict get $targetEntry rawPageName]
        }

        set pageOffpageMap [dict create]
        foreach offObj [::BoomFlowCapture::collectPageOffpages $pageObj] {
            set oNet [::BoomFlowCapture::getObjectNetName $offObj]
            if {$oNet ne ""} {
                dict set pageOffpageMap [string toupper $oNet] 1
            }
        }

        if {$mode eq "smart" && ($scope eq "page" || $scope eq "design")} {
            set sourceMap [::BoomFlowCapture::collectPageNetSources $pageObj]
        } else {
            set sourceMap [::BoomFlowCapture::collectSelectedNetSources]
        }
        incr totalCandidates [dict size $sourceMap]

        set schUpper [string toupper [string trim "$schName"]]
        dict for {netName sourceInfo} $sourceMap {
            set upperNet [string toupper $netName]
            if {$requiresReferenceMatch && [dict exists $designGlobalNetMap $upperNet]} {
                incr skippedCount
                continue
            }

            if {[dict exists $pageOffpageMap $upperNet]} {
                incr skippedCount
                continue
            }

            set scopedNetKey "${schUpper}::${upperNet}"
            set referencePages {}
            if {[dict exists $upperNetPages $scopedNetKey]} {
                set referencePages [::BoomFlowCapture::filterReferencePages [dict get $upperNetPages $scopedNetKey] $pageName]
            }

            if {$requiresReferenceMatch && [llength $referencePages] == 0} {
                incr skippedCount
                continue
            }

            set sourceObject [dict get $sourceInfo object]
            set targetPointDoc [::BoomFlowCapture::getObjectPlacementPointDoc $sourceObject $connectorSide $pageObj]
            if {$targetPointDoc ne ""} {
                lassign $targetPointDoc targetXDoc targetYDoc
                set targetX [format "%.4f" [::BoomFlowCapture::docToUser $pageObj $targetXDoc]]
                set targetY [format "%.4f" [::BoomFlowCapture::docToUser $pageObj $targetYDoc]]
                set hasTargetDoc 1
            } else {
                set placement [::BoomFlowCapture::computeOffpagePlacement $pageObj $sourceObject $connectorSide]
                lassign $placement targetX targetY
                set targetXDoc 0.0
                set targetYDoc 0.0
                set hasTargetDoc 0
            }
            set physicalDirection [::BoomFlowCapture::getSourcePlacementDirectionDoc $pageObj $sourceObject $connectorSide]
            set physicalSide [::BoomFlowCapture::connectorSideFromDirectionName $physicalDirection $connectorSide]
            lassign [::BoomFlowCapture::chooseOffpageSymbolWithRotation $physicalSide $physicalDirection $direction] symbolName rotation
            lappend candidateItems [dict create \
                pageObj $pageObj \
                netName $netName \
                pageName $pageName \
                schematicName $schName \
                rawPageName $rawName \
                sourceObject $sourceObject \
                sourceKind [dict get $sourceInfo sourceKind] \
                objectCount [dict get $sourceInfo objectCount] \
                existingOffpageCount 0 \
                matchingPageCount [llength $referencePages] \
                referencePages $referencePages \
                targetX $targetX \
                targetY $targetY \
                hasTargetDoc $hasTargetDoc \
                targetXDoc $targetXDoc \
                targetYDoc $targetYDoc \
                connectorSide $connectorSide \
                physicalSide $physicalSide \
                physicalDirection $physicalDirection \
                rotation $rotation \
                symbolName $symbolName \
            ]
        }
    }

    if {$totalCandidates == 0} {
        if {$mode eq "batch"} {
            set message "No supported objects selected. Select named wires or ports first."
        } elseif {$scope eq "design"} {
            set message "No named wires or ports were found in the root schematic."
        } elseif {$scope eq "page"} {
            set message "No named wires or ports were found on the active page."
        } else {
            set message "No supported objects selected. Select named wires or ports first."
        }
    } elseif {[llength $candidateItems] > 0} {
        set message [format "Preview ready: %d off-page connector(s) can be placed." [llength $candidateItems]]
    } else {
        set message "No off-page connectors need to be created for the current scope."
    }

    return [dict create \
        designName $designName \
        activePageName $activePageName \
        pageInfoMap $pageInfoMap \
        mode $mode \
        scope $scope \
        totalCandidates $totalCandidates \
        totalPlacements [llength $candidateItems] \
        skippedCount $skippedCount \
        items $candidateItems \
        message $message \
        libraryPath $libraryPath \
    ]
}

proc ::BoomFlowCapture::buildOffpageItemJson {itemData} {
    set referencePageJsonList {}
    foreach pageName [dict get $itemData referencePages] {
        lappend referencePageJsonList [::BoomFlowCapture::jsonString $pageName]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "netName" [::BoomFlowCapture::jsonString [dict get $itemData netName]] \
        "pageName" [::BoomFlowCapture::jsonString [dict get $itemData pageName]] \
        "sourceKind" [::BoomFlowCapture::jsonString [dict get $itemData sourceKind]] \
        "objectCount" [dict get $itemData objectCount] \
        "existingOffpageCount" [dict get $itemData existingOffpageCount] \
        "matchingPageCount" [dict get $itemData matchingPageCount] \
        "referencePages" [::BoomFlowCapture::jsonArray $referencePageJsonList] \
        "targetX" [dict get $itemData targetX] \
        "targetY" [dict get $itemData targetY] \
        "connectorSide" [::BoomFlowCapture::jsonString [dict get $itemData connectorSide]] \
        "symbolName" [::BoomFlowCapture::jsonString [dict get $itemData symbolName]] \
    ]]
}

proc ::BoomFlowCapture::buildOffpagePreviewJson {previewData} {
    set itemJsonList {}
    foreach itemData [dict get $previewData items] {
        lappend itemJsonList [::BoomFlowCapture::buildOffpageItemJson $itemData]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "designName" [::BoomFlowCapture::jsonString [dict get $previewData designName]] \
        "activePageName" [::BoomFlowCapture::jsonString [dict get $previewData activePageName]] \
        "mode" [::BoomFlowCapture::jsonString [dict get $previewData mode]] \
        "scope" [::BoomFlowCapture::jsonString [dict get $previewData scope]] \
        "totalCandidates" [dict get $previewData totalCandidates] \
        "totalPlacements" [dict get $previewData totalPlacements] \
        "skippedCount" [dict get $previewData skippedCount] \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
        "message" [::BoomFlowCapture::jsonString [dict get $previewData message]] \
        "libraryPath" [::BoomFlowCapture::jsonString [dict get $previewData libraryPath]] \
    ]]
}

proc ::BoomFlowCapture::auditOffpageJson {paramsJson} {
    set scope [string tolower [::BoomFlowCapture::jsonGetString $paramsJson scope "page"]]
    if {$scope ne "design"} {
        set scope "page"
    }

    if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        error "DboSession_s_pDboSession is unavailable."
    }
    set sessionObj $::DboSession_s_pDboSession
    if {[llength [info commands DboSession]] > 0} {
        catch {DboSession -this $sessionObj}
    }
    set status [::BoomFlowCapture::newDboState]
    set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        error "Unable to resolve active design object."
    }
    set activePageObj [::BoomFlowCapture::getActivePageObject]
    if {$scope eq "page" && [::BoomFlowCapture::isNullLike $activePageObj]} {
        error "Unable to resolve the active schematic page."
    }

    set designName [::BoomFlowCapture::tryGetObjectName $designObj]
    if {$designName eq ""} { set designName "Capture" }

    set rootSchematicObj [::BoomFlowCapture::getActiveRootSchematicObject $designObj $status]
    set rootSchematicName ""
    if {![::BoomFlowCapture::isNullLike $rootSchematicObj]} {
        set rootSchematicName [::BoomFlowCapture::tryGetObjectName $rootSchematicObj]
    }

    set pageInfoMap [::BoomFlowCapture::collectOffpageActivePageInfoMap $designObj $status]
    if {$rootSchematicName eq "" && [dict size $pageInfoMap] > 0} {
        dict for {pageKey pageInfo} $pageInfoMap {
            if {[dict exists $pageInfo schematicName] && [dict get $pageInfo schematicName] ne ""} {
                set rootSchematicName [dict get $pageInfo schematicName]
                break
            }
        }
    }

    set activePageName ""
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set activePageName [::BoomFlowCapture::getPageNameFromInfoMap $pageInfoMap $activePageObj "Active Page"]
    }

    set upperNetPages [::BoomFlowCapture::buildScopedOffpageNetPageMap $pageInfoMap]
    set designGlobalNetMap [::BoomFlowCapture::collectDesignGlobalNetMap $designObj $pageInfoMap $status]

    # Determine pages to audit
    set targetPageEntries {}
    if {$scope eq "design"} {
        dict for {pageKey pageInfo} $pageInfoMap {
            lappend targetPageEntries $pageInfo
        }
    } else {
        set activeKey [string trim "$activePageObj"]
        if {$activeKey ne "" && [dict exists $pageInfoMap $activeKey]} {
            lappend targetPageEntries [dict get $pageInfoMap $activeKey]
        } else {
            lappend targetPageEntries [dict create \
                object $activePageObj \
                pageName $activePageName \
                schematicName $rootSchematicName \
                rawPageName $activePageName \
            ]
        }
    }

    set totalOffpages 0
    set connectedNetSet [dict create]
    set orphanJsonList {}
    set missingJsonList {}

    foreach targetEntry $targetPageEntries {
        set pageObj [dict get $targetEntry object]
        set pageName [dict get $targetEntry pageName]
        set schName ""
        if {[dict exists $targetEntry schematicName]} {
            set schName [dict get $targetEntry schematicName]
        }
        set rawName $pageName
        if {[dict exists $targetEntry rawPageName] && [dict get $targetEntry rawPageName] ne ""} {
            set rawName [dict get $targetEntry rawPageName]
        }

        # Collect existing off-pages on this page
        set offpageByNet [dict create]
        foreach offObj [::BoomFlowCapture::collectPageOffpages $pageObj] {
            set netName [::BoomFlowCapture::getObjectNetName $offObj]
            if {$netName eq ""} {
                continue
            }
            incr totalOffpages
            set key [string toupper $netName]
            if {![dict exists $offpageByNet $key]} {
                dict set offpageByNet $key [dict create \
                    netName $netName \
                    direction [::BoomFlowCapture::inferOffpageLogicalDirection $offObj] \
                    symbolName [::BoomFlowCapture::getOffpageSymbolName $offObj] \
                    count 1 \
                ]
            } else {
                set cur [dict get $offpageByNet $key]
                dict set cur count [expr {[dict get $cur count] + 1}]
                dict set offpageByNet $key $cur
            }
        }

        set schUpper [string toupper [string trim "$schName"]]
        dict for {key info} $offpageByNet {
            set netName [dict get $info netName]
            set scopedKey "${schUpper}::${key}"
            set allPages {}
            if {[dict exists $upperNetPages $scopedKey]} {
                set allPages [dict get $upperNetPages $scopedKey]
            }
            set refPages [::BoomFlowCapture::filterReferencePages $allPages $pageName]
            if {[llength $refPages] > 0} {
                dict set connectedNetSet $scopedKey 1
            } else {
                lappend orphanJsonList [::BoomFlowCapture::jsonObject [list \
                    "netName" [::BoomFlowCapture::jsonString $netName] \
                    "pageName" [::BoomFlowCapture::jsonString $pageName] \
                    "schematicName" [::BoomFlowCapture::jsonString $schName] \
                    "rawPageName" [::BoomFlowCapture::jsonString $rawName] \
                    "direction" [::BoomFlowCapture::jsonString [dict get $info direction]] \
                    "symbolName" [::BoomFlowCapture::jsonString [dict get $info symbolName]] \
                    "count" [dict get $info count] \
                ]]
            }
        }

        # Find missing off-pages on this page (excluding global Power/Ground symbol nets)
        set pageSourceMap [::BoomFlowCapture::collectPageNetSources $pageObj]
        dict for {netName sourceInfo} $pageSourceMap {
            set key [string toupper $netName]
            if {[dict exists $offpageByNet $key]} {
                continue
            }
            if {[dict exists $designGlobalNetMap $key]} {
                continue
            }
            set scopedKey "${schUpper}::${key}"
            set allPages {}
            if {[dict exists $upperNetPages $scopedKey]} {
                set allPages [dict get $upperNetPages $scopedKey]
            }
            set refPages [::BoomFlowCapture::filterReferencePages $allPages $pageName]
            if {[llength $refPages] == 0} {
                continue
            }
            set refPageJson {}
            foreach rp $refPages {
                lappend refPageJson [::BoomFlowCapture::jsonString $rp]
            }
            lappend missingJsonList [::BoomFlowCapture::jsonObject [list \
                "netName" [::BoomFlowCapture::jsonString $netName] \
                "pageName" [::BoomFlowCapture::jsonString $pageName] \
                "schematicName" [::BoomFlowCapture::jsonString $schName] \
                "rawPageName" [::BoomFlowCapture::jsonString $rawName] \
                "sourceKind" [::BoomFlowCapture::jsonString [dict get $sourceInfo sourceKind]] \
                "matchingPageCount" [llength $refPages] \
                "referencePages" [::BoomFlowCapture::jsonArray $refPageJson] \
            ]]
        }
    }

    set scannedPageCount [llength $targetPageEntries]
    set connectedCount [dict size $connectedNetSet]
    set scopeLabel [expr {$scope eq "design" ? [format "%s (%d pages)" $rootSchematicName $scannedPageCount] : $activePageName}]
    set message [format "Audit on %s: %d connected, %d missing, %d orphan." \
        $scopeLabel $connectedCount [llength $missingJsonList] [llength $orphanJsonList]]

    return [::BoomFlowCapture::jsonObject [list \
        "scope" [::BoomFlowCapture::jsonString $scope] \
        "designName" [::BoomFlowCapture::jsonString $designName] \
        "rootSchematicName" [::BoomFlowCapture::jsonString $rootSchematicName] \
        "activePageName" [::BoomFlowCapture::jsonString $activePageName] \
        "scannedPageCount" $scannedPageCount \
        "totalOffpages" $totalOffpages \
        "connectedCount" $connectedCount \
        "missingItems" [::BoomFlowCapture::jsonArray $missingJsonList] \
        "orphanItems" [::BoomFlowCapture::jsonArray $orphanJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
    ]]
}

proc ::BoomFlowCapture::selectOffpageByNetJson {paramsJson} {
    set netName [::BoomFlowCapture::jsonGetString $paramsJson netName ""]
    set targetPageName [::BoomFlowCapture::jsonGetString $paramsJson pageName ""]
    set schematicName [::BoomFlowCapture::jsonGetString $paramsJson schematicName ""]
    set rawPageName [::BoomFlowCapture::jsonGetString $paramsJson rawPageName ""]

    if {$netName eq ""} {
        return [::BoomFlowCapture::jsonObject [list \
            "selectedCount" 0 \
            "netName" "\"\"" \
            "message" [::BoomFlowCapture::jsonString "No matching off-page connector found."] \
        ]]
    }

    # If target page differs from active page (e.g., from whole-design audit), open it via OPage first
    if {$targetPageName ne "" || ($schematicName ne "" && $rawPageName ne "")} {
        set needOpen 1
        set curPage [::BoomFlowCapture::getActivePageObject]
        if {![::BoomFlowCapture::isNullLike $curPage]} {
            set curRaw [::BoomFlowCapture::tryGetObjectName $curPage]
            if {$rawPageName ne "" && [string equal -nocase $curRaw $rawPageName]} {
                set needOpen 0
            } elseif {$targetPageName ne "" && [string equal -nocase $curRaw $targetPageName]} {
                set needOpen 0
            }
        }
        if {$needOpen} {
            set pageInfoMap [dict create]
            if {[info exists ::DboSession_s_pDboSession] && ![::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
                set status [::BoomFlowCapture::newDboState]
                set designObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
                if {![::BoomFlowCapture::isNullLike $designObj]} {
                    set pageInfoMap [::BoomFlowCapture::collectOffpageActivePageInfoMap $designObj $status]
                }
            }
            ::BoomFlowCapture::openSchematicPageSafe $pageInfoMap $targetPageName $schematicName $rawPageName
        }
    }

    set activePageObj [::BoomFlowCapture::getActivePageObject]
    if {[::BoomFlowCapture::isNullLike $activePageObj]} {
        return [::BoomFlowCapture::jsonObject [list \
            "selectedCount" 0 \
            "netName" [::BoomFlowCapture::jsonString $netName] \
            "message" [::BoomFlowCapture::jsonString "No active page found."] \
        ]]
    }

    set matches {}
    foreach offObj [::BoomFlowCapture::collectPageOffpages $activePageObj] {
        if {[string equal -nocase [::BoomFlowCapture::getObjectNetName $offObj] $netName]} {
            lappend matches $offObj
        }
    }
    set selectedCount [::BoomFlowCapture::selectObjectsByIds $matches]
    if {$selectedCount > 0} {
        catch {Menu "View::Zoom::Redraw"}
    }
    set message [format "Selected %d off-page connector(s) for %s." $selectedCount $netName]
    return [::BoomFlowCapture::jsonObject [list \
        "selectedCount" $selectedCount \
        "netName" [::BoomFlowCapture::jsonString $netName] \
        "message" [::BoomFlowCapture::jsonString $message] \
    ]]
}

proc ::BoomFlowCapture::previewOffpageConnectors {paramsJson} {
    return [::BoomFlowCapture::buildOffpagePreviewJson [::BoomFlowCapture::prepareOffpagePreviewData $paramsJson]]
}

proc ::BoomFlowCapture::applyOffpageConnectors {paramsJson} {
    variable offpageLibPath
    if {$offpageLibPath eq ""} {
        ::BoomFlowCapture::resolveOffpageLibrary
    }
    set direction [::BoomFlowCapture::jsonGetString $paramsJson direction [::BoomFlowCapture::jsonGetString $paramsJson connectorSide "right"]]
    set previewData [::BoomFlowCapture::prepareOffpagePreviewData $paramsJson]
    set candidateItems [dict get $previewData items]
    set selectionProvided [::BoomFlowCapture::jsonHasKey $paramsJson selectedItems]
    set selectedKeyMap [::BoomFlowCapture::parseSelectedOffpageItems $paramsJson]
    if {$selectionProvided} {
        set filteredItems {}
        foreach itemData $candidateItems {
            set itemKey [::BoomFlowCapture::createOffpageSelectionKey [dict get $itemData netName] [dict get $itemData pageName]]
            if {[dict exists $selectedKeyMap $itemKey]} {
                lappend filteredItems $itemData
            }
        }
        set candidateItems $filteredItems
    }
    set placedCount 0
    set failedCount 0
    set failureJsonList {}

    if {[llength $candidateItems] == 0} {
        set message "No selected off-page items are ready to apply."
        if {!$selectionProvided} {
            set message [dict get $previewData message]
        }
        return [::BoomFlowCapture::jsonObject [list \
            "designName" [::BoomFlowCapture::jsonString [dict get $previewData designName]] \
            "activePageName" [::BoomFlowCapture::jsonString [dict get $previewData activePageName]] \
            "mode" [::BoomFlowCapture::jsonString [dict get $previewData mode]] \
            "scope" [::BoomFlowCapture::jsonString [dict get $previewData scope]] \
            "placedCount" 0 \
            "skippedCount" [dict get $previewData skippedCount] \
            "failedCount" 0 \
            "failures" "\[\]" \
            "items" "\[\]" \
            "message" [::BoomFlowCapture::jsonString $message] \
            "libraryPath" [::BoomFlowCapture::jsonString [dict get $previewData libraryPath]] \
        ]]
    }

    set pageInfoMap [dict create]
    if {[dict exists $previewData pageInfoMap]} {
        set pageInfoMap [dict get $previewData pageInfoMap]
    }
    set lastOpenedPageKey ""
    set touchedPages {}

    foreach itemData $candidateItems {
        set pageObj [dict get $itemData pageObj]
        set netName [dict get $itemData netName]
        set pageName [dict get $itemData pageName]
        set schName ""
        if {[dict exists $itemData schematicName]} {
            set schName [dict get $itemData schematicName]
        }
        set rawName ""
        if {[dict exists $itemData rawPageName]} {
            set rawName [dict get $itemData rawPageName]
        }

        # Switch active GUI page when applying items on non-active pages (whole-design audit)
        set itemPageKey [string trim "$pageObj"]
        if {$itemPageKey ne $lastOpenedPageKey} {
            set curActive [::BoomFlowCapture::getActivePageObject]
            if {[string trim "$curActive"] ne $itemPageKey} {
                ::BoomFlowCapture::openSchematicPageSafe $pageInfoMap $pageName $schName $rawName
            }
            set lastOpenedPageKey $itemPageKey
        }

        set targetX [dict get $itemData targetX]
        set targetY [dict get $itemData targetY]
        set hasTargetDoc [dict get $itemData hasTargetDoc]
        set targetXDoc [dict get $itemData targetXDoc]
        set targetYDoc [dict get $itemData targetYDoc]
        set connectorSide [dict get $itemData connectorSide]
        set physicalSide $connectorSide
        if {[dict exists $itemData physicalSide]} {
            set physicalSide [dict get $itemData physicalSide]
        }
        set pinDirection $physicalSide
        if {[dict exists $itemData physicalDirection]} {
            set pinDirection [dict get $itemData physicalDirection]
        }
        set symbolName [dict get $itemData symbolName]
        set rotation 0
        if {[dict exists $itemData rotation]} {
            set rotation [dict get $itemData rotation]
        } else {
            lassign [::BoomFlowCapture::chooseOffpageSymbolWithRotation $physicalSide $pinDirection $direction] symbolName rotation
        }

        if {[catch {
            ::BoomFlowCapture::placeOffpageConnector \
                $pageObj \
                $targetX \
                $targetY \
                $offpageLibPath \
                $symbolName \
                $netName \
                $physicalSide \
                $hasTargetDoc \
                $targetXDoc \
                $targetYDoc \
                $rotation \
                $pinDirection \
                $direction
        } errorMessage] == 0} {
            incr placedCount
            ::BoomFlowCapture::appendUniqueObject touchedPages $pageObj
        } else {
            incr failedCount
            lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                "netName" [::BoomFlowCapture::jsonString $netName] \
                "pageName" [::BoomFlowCapture::jsonString $pageName] \
                "error" [::BoomFlowCapture::jsonString $errorMessage] \
            ]]
            ::BoomFlowCapture::log "applyOffpage: FAILED $netName on $pageName"
        }
    }

    if {$placedCount > 0} {
        foreach pObj $touchedPages {
            catch {DboTclHelper_sEvalPage $pObj}
        }
        catch {Menu "View::Zoom::Redraw"}
    }

    if {$placedCount > 0} {
        set message [format "Placed %d off-page connector(s)%s." \
            $placedCount \
            [expr {$failedCount > 0 ? [format ", %d failed" $failedCount] : ""}] \
        ]
    } else {
        set message [dict get $previewData message]
        if {$failedCount > 0} {
            set message [format "No off-page connectors were placed. %d placement(s) failed." $failedCount]
        }
    }

    set itemJsonList {}
    foreach itemData $candidateItems {
        lappend itemJsonList [::BoomFlowCapture::buildOffpageItemJson $itemData]
    }

    return [::BoomFlowCapture::jsonObject [list \
        "designName" [::BoomFlowCapture::jsonString [dict get $previewData designName]] \
        "activePageName" [::BoomFlowCapture::jsonString [dict get $previewData activePageName]] \
        "mode" [::BoomFlowCapture::jsonString [dict get $previewData mode]] \
        "scope" [::BoomFlowCapture::jsonString [dict get $previewData scope]] \
        "placedCount" $placedCount \
        "skippedCount" [dict get $previewData skippedCount] \
        "failedCount" $failedCount \
        "failures" [::BoomFlowCapture::jsonArray $failureJsonList] \
        "items" [::BoomFlowCapture::jsonArray $itemJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
        "libraryPath" [::BoomFlowCapture::jsonString [dict get $previewData libraryPath]] \
    ]]
}
