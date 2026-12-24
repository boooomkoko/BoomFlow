# BoomFlow OrCAD Capture Tool Module: Schematic RefDes Reannotation
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::stripRefdesUnitSuffix {refdes} {
    set text [string trim "$refdes"]
    if {[regexp -nocase {^([A-Za-z_]+[0-9]+)[A-Za-z]$} $text _ base]} {
        return $base
    }
    return $text
}

proc ::BoomFlowCapture::refdesPrefix {refdes} {
    set text [string trim "$refdes"]
    if {[regexp -nocase {^([A-Za-z_]+)} $text _ prefix]} {
        return [string toupper $prefix]
    }
    return ""
}

proc ::BoomFlowCapture::isRefdesRenameCompatible {oldRefdes newRefdes} {
    set oldPrefix [::BoomFlowCapture::refdesPrefix [::BoomFlowCapture::stripRefdesUnitSuffix $oldRefdes]]
    set newPrefix [::BoomFlowCapture::refdesPrefix $newRefdes]
    return [expr {$oldPrefix ne "" && $newPrefix ne "" && $oldPrefix eq $newPrefix}]
}

proc ::BoomFlowCapture::reannotateRefdes {paramsJson} {
    # Parse items array from JSON - extract refdes/newRefdes pairs
    set changeMap [dict create]
    set changePageMap [dict create]
    set requestedPageMap [dict create]
    set changeObjectMap [dict create]

    # Parse each item object independently. Do not search for fields across a
    # character window in the full JSON string: batches often contain both
    # CON0->CON300 and R1->R300, and cross-object matching can pair CON0 with R300.
    foreach itemJson [regexp -all -inline {\{[^{}]*\}} $paramsJson] {
        set oldRef [::BoomFlowCapture::jsonGetString $itemJson refdes ""]
        set newRef [::BoomFlowCapture::jsonGetString $itemJson newRefdes ""]
        if {$oldRef eq "" || $newRef eq ""} {
            continue
        }
        if {![::BoomFlowCapture::isRefdesRenameCompatible $oldRef $newRef]} {
            ::BoomFlowCapture::log "reannotate: rejected incompatible request $oldRef -> $newRef"
            continue
        }

        set objectKey [::BoomFlowCapture::jsonGetString $itemJson objectKey ""]

        dict set changeMap $oldRef $newRef
        set oldBase [::BoomFlowCapture::stripRefdesUnitSuffix $oldRef]
        if {$oldBase ne $oldRef && ![dict exists $changeMap $oldBase]} {
            dict set changeMap $oldBase $newRef
        }

        set pageName [::BoomFlowCapture::jsonGetString $itemJson schematicPage ""]
        if {$pageName ne ""} {
            dict set changePageMap $oldRef $pageName
            if {$oldBase ne $oldRef && ![dict exists $changePageMap $oldBase]} {
                dict set changePageMap $oldBase $pageName
            }
            dict set requestedPageMap $pageName 1
        }
        if {$objectKey ne ""} {
            dict set changeObjectMap $objectKey [list $oldRef $newRef $pageName]
        }
    }

    set objectAware [expr {[dict size $changeObjectMap] > 0}]
    set totalItems [expr {$objectAware ? [dict size $changeObjectMap] : [dict size $changeMap]}]
    if {$totalItems == 0} {
        return [::BoomFlowCapture::jsonObject [list \
            "successCount" 0 \
            "failedCount" 0 \
            "failures" "\[\]" \
            "message" [::BoomFlowCapture::jsonString "No items to reannotate."] \
        ]]
    }

    ::BoomFlowCapture::log "reannotate: $totalItems items to process (objectAware=$objectAware)"

    set successCount 0
    set failedCount 0
    set failureJsonList {}
    set touchedPages [dict create]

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
        set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]

        if {$objectAware} {
            ::BoomFlowCapture::log "reannotate: objectAware apply [dict size $changeObjectMap] objects"
            dict for {objectKey changeInfo} $changeObjectMap {
                lassign $changeInfo oldRef newRef pageName
                set rawKey [string trim "$objectKey"]
                if {[::BoomFlowCapture::isNullLike $rawKey]} {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $oldRef] \
                        "error" [::BoomFlowCapture::jsonString "Object key is empty."] \
                    ]]
                    continue
                }

                set partObj ""
                set occObj ""
                if {[string first "occ:" $rawKey] == 0} {
                    set occId [string range $rawKey 4 end]
                    if {![::BoomFlowCapture::isNullLike $designObj]} {
                        set occObj [::BoomFlowCapture::getOccurrenceById $designObj $occId $status]
                    }
                    if {![::BoomFlowCapture::isNullLike $occObj]} {
                        set partObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]
                    }
                } else {
                    set keyClass [::BoomFlowCapture::getDboClassName $rawKey]
                    if {[regexp -nocase {^Dbo(Inst)?Occurrence$} $keyClass]} {
                        set occObj [::BoomFlowCapture::castToInstOccurrence $rawKey]
                        set partObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]
                    } else {
                        set partObj $rawKey
                        set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj "" $status]
                    }
                }

                if {[::BoomFlowCapture::isNullLike $partObj] && [::BoomFlowCapture::isNullLike $occObj]} {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $oldRef] \
                        "error" [::BoomFlowCapture::jsonString "Target object ($rawKey) not found in active design."] \
                    ]]
                    ::BoomFlowCapture::log "reannotate: missing object key=$rawKey expected=$oldRef"
                    continue
                }

                set currentRefdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
                set currentBase [::BoomFlowCapture::stripRefdesUnitSuffix $currentRefdes]
                set expectedBase [::BoomFlowCapture::stripRefdesUnitSuffix $oldRef]
                if {$currentRefdes eq "" || ![string equal -nocase $currentBase $expectedBase]} {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $oldRef] \
                        "error" [::BoomFlowCapture::jsonString "Object refdes mismatch: expected $oldRef, got $currentRefdes"] \
                    ]]
                    ::BoomFlowCapture::log "reannotate: object mismatch key=$rawKey expected=$oldRef got=$currentRefdes"
                    continue
                }

                if {![::BoomFlowCapture::isRefdesRenameCompatible $expectedBase $newRef]} {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $oldRef] \
                        "error" [::BoomFlowCapture::jsonString "Rejected incompatible refdes prefix change: $expectedBase -> $newRef"] \
                    ]]
                    ::BoomFlowCapture::log "reannotate: REJECT object key=$rawKey current=$currentRefdes new=$newRef"
                    continue
                }

                set setOk 0
                foreach propName {"Part Reference" "Reference Designator" "Ref Des" "REFDES" "RefDes"} {
                    set setOk [::BoomFlowCapture::setPartPropertySmart $partObj $occObj $propName $newRef $status]
                    if {$setOk} {
                        break
                    }
                }

                if {$setOk} {
                    incr successCount
                    if {![::BoomFlowCapture::isNullLike $partObj]} {
                        set ownerPage [::BoomFlowCapture::getOwnerObject $partObj]
                        if {![::BoomFlowCapture::isNullLike $ownerPage]} {
                            dict set touchedPages [string trim "$ownerPage"] $ownerPage
                        }
                    }
                    ::BoomFlowCapture::log "reannotate: APPLY object key=$rawKey current=$currentRefdes expected=$oldRef new=$newRef page=$pageName"
                } else {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $oldRef] \
                        "error" [::BoomFlowCapture::jsonString "Failed to set property on object key."] \
                    ]]
                    ::BoomFlowCapture::log "reannotate: FAILED object key=$rawKey current=$currentRefdes expected=$oldRef new=$newRef page=$pageName"
                }
            }
        } else {
            if {[::BoomFlowCapture::isNullLike $designObj]} {
                error "Unable to resolve active design object."
            }

            set pageAware [expr {[dict size $requestedPageMap] > 0}]
            set hierPages [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
            set candidateEntries {}

            foreach hPage $hierPages {
                set pageObj [dict get $hPage pageObj]
                set pageName [dict get $hPage pageName]
                set schOcc [dict get $hPage schOcc]
                set isSchContainer [dict get $hPage isSchematicContainer]

                if {$pageAware && ![dict exists $requestedPageMap $pageName]} {
                    continue
                }

                if {$isSchContainer} {
                    set rawParts [::BoomFlowCapture::getPartObjectsFromContainer $pageObj $status "reannotate-schematic-parts" 0]
                    set pageParts {}
                    foreach p $rawParts {
                        if {![::BoomFlowCapture::isHierarchicalBlockPart $p $status]} {
                            lappend pageParts $p
                        }
                    }
                } else {
                    set pageParts [::BoomFlowCapture::getPhysicalPartObjectsFromPage $pageObj $status "reannotate-hier-page-parts"]
                }

                foreach p $pageParts {
                    set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $p $schOcc $status]
                    lappend candidateEntries [dict create partObj $p occObj $occObj pageObj $pageObj pageName $pageName]
                }
            }

            ::BoomFlowCapture::log "reannotate: found [llength $candidateEntries] candidate part occurrences, matching against $totalItems change items pageAware=$pageAware"

            foreach entry $candidateEntries {
                set partObj [dict get $entry partObj]
                set occObj [dict get $entry occObj]
                set ownerPage [dict get $entry pageObj]
                set actualPage [dict get $entry pageName]

                set currentRefdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
                if {$currentRefdes eq ""} {
                    continue
                }

                set matchRefdes $currentRefdes
                if {![dict exists $changeMap $matchRefdes]} {
                    set baseRefdes [::BoomFlowCapture::stripRefdesUnitSuffix $currentRefdes]
                    if {[dict exists $changeMap $baseRefdes]} {
                        set matchRefdes $baseRefdes
                    }
                }
                if {![dict exists $changeMap $matchRefdes]} {
                    continue
                }

                if {$pageAware && [dict exists $changePageMap $matchRefdes]} {
                    set expectedPage [dict get $changePageMap $matchRefdes]
                    if {$actualPage ne "" && $actualPage ne $expectedPage} {
                        continue
                    }
                }

                set newRefdes [dict get $changeMap $matchRefdes]
                if {![::BoomFlowCapture::isRefdesRenameCompatible $matchRefdes $newRefdes]} {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $currentRefdes] \
                        "error" [::BoomFlowCapture::jsonString "Rejected incompatible refdes prefix change: $matchRefdes -> $newRefdes"] \
                    ]]
                    ::BoomFlowCapture::log "reannotate: REJECT $currentRefdes match=$matchRefdes new=$newRefdes"
                    continue
                }

                set setOk 0
                foreach propName {"Part Reference" "Reference Designator" "Ref Des" "REFDES" "RefDes"} {
                    set setOk [::BoomFlowCapture::setPartPropertySmart $partObj $occObj $propName $newRefdes $status]
                    if {$setOk} {
                        break
                    }
                }

                if {$setOk} {
                    incr successCount
                    if {![::BoomFlowCapture::isNullLike $ownerPage]} {
                        dict set touchedPages [string trim "$ownerPage"] $ownerPage
                    }
                    ::BoomFlowCapture::debugLog "reannotate: $currentRefdes -> $newRefdes OK"
                } else {
                    incr failedCount
                    lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
                        "refdes" [::BoomFlowCapture::jsonString $currentRefdes] \
                        "error" [::BoomFlowCapture::jsonString "Failed to set property on part object."] \
                    ]]
                    ::BoomFlowCapture::log "reannotate: FAILED $currentRefdes -> $newRefdes"
                }
            }
        }

        if {$successCount > 0} {
            dict for {_ pObj} $touchedPages {
                catch {$pObj MarkModified [::BoomFlowCapture::newDboState]}
                catch {$pObj MarkModified}
                catch {DboTclHelper_sEvalPage $pObj}
            }
            set activePage [::BoomFlowCapture::getActivePageObject]
            if {![::BoomFlowCapture::isNullLike $activePage]} {
                catch {DboTclHelper_sEvalPage $activePage}
            }
            if {[llength [info commands ZoomRedraw]] > 0} {
                catch {ZoomRedraw}
            } elseif {[llength [info commands Menu]] > 0} {
                catch {Menu "View::Zoom::Redraw"}
            }
        }
    } errorMessage]

    if {$rc != 0} {
        ::BoomFlowCapture::log "reannotate: error during traversal: $errorMessage"
        lappend failureJsonList [::BoomFlowCapture::jsonObject [list \
            "refdes" [::BoomFlowCapture::jsonString "TRAVERSAL_ERROR"] \
            "error" [::BoomFlowCapture::jsonString $errorMessage] \
        ]]
    }

    set message [format "Reannotation complete: %d succeeded, %d failed out of %d requested." $successCount $failedCount $totalItems]
    ::BoomFlowCapture::log "reannotate: $message"

    return [::BoomFlowCapture::jsonObject [list \
        "successCount" $successCount \
        "failedCount" $failedCount \
        "failures" [::BoomFlowCapture::jsonArray $failureJsonList] \
        "message" [::BoomFlowCapture::jsonString $message] \
    ]]
}
