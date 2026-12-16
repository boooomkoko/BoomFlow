# BoomFlow OrCAD Capture Tool Module: Library Component Placement
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

# Track last synced disk mtime per (olbPath|partNumber) so repeated placements of an
# unchanged symbol reuse Capture's in-memory DboLib immediately with zero overhead.
if {![info exists ::BoomFlowCapture::syncedOlbPkgMtime]} {
    array set ::BoomFlowCapture::syncedOlbPkgMtime {}
}
if {![info exists ::BoomFlowCapture::syncSeq]} {
    set ::BoomFlowCapture::syncSeq 0
}

proc ::BoomFlowCapture::isAsciiOnly {text} {
    return [regexp {^[\x20-\x7e]*$} $text]
}

proc ::BoomFlowCapture::makeTempOlbCopyPath {olbPath} {
    incr ::BoomFlowCapture::syncSeq
    set stamp "[pid]_[clock seconds]_${::BoomFlowCapture::syncSeq}"
    set baseDir ""
    if {[info exists ::env(TEMP)] && $::env(TEMP) ne ""} {
        set cand [string map [list \\ /] $::env(TEMP)]
        if {[file isdirectory $cand] && [::BoomFlowCapture::isAsciiOnly $cand]} {
            set baseDir $cand
        }
    }
    if {$baseDir eq "" && [info exists ::env(TMP)] && $::env(TMP) ne ""} {
        set cand [string map [list \\ /] $::env(TMP)]
        if {[file isdirectory $cand] && [::BoomFlowCapture::isAsciiOnly $cand]} {
            set baseDir $cand
        }
    }
    if {$baseDir eq ""} {
        set baseDir [file dirname $olbPath]
    }
    set baseDir [string trimright $baseDir "/"]
    return "${baseDir}/_bf_sync_${stamp}.olb"
}

proc ::BoomFlowCapture::isPackageBrokenMultiPart {pkgObj status} {
    set broken 0
    catch {
        set iter [$pkgObj NewDevicesIter $status]
        if {![::BoomFlowCapture::isNullLike $iter]} {
            set dev [$iter NextDevice $status]
            set devCount 0
            set emptyCount 0
            while {![::BoomFlowCapture::isNullLike $dev]} {
                incr devCount
                set cs [DboTclHelper_sMakeCString]
                $dev GetDesignator $cs
                if {[string trim [DboTclHelper_sGetConstCharPtr $cs]] eq ""} {
                    incr emptyCount
                }
                set dev [$iter NextDevice $status]
            }
            catch {delete_DboPackageDevicesIter $iter}
            if {$devCount > 1 && $emptyCount > 0} {
                set broken 1
            }
        }
    }
    return $broken
}

# Safely sync the requested package (and any other missing packages) from the latest on-disk
# .olb into Capture's already-open DboLib via DboLib::CopyPackageAll — matching Cadence's own
# OrHandlerSymbolEditorConfig.tcl pattern. Never calls RemoveLib on $existingLib, preventing
# any Use-After-Free crash even if the .olb is open in Capture's GUI Library Editor.
proc ::BoomFlowCapture::syncOlbPackageIntoOpenLib {sessionObj existingLib olbPath partNumber} {
    set status [::BoomFlowCapture::newDboState]
    set wasModified 0
    catch {set wasModified [$existingLib IsModified $status]}

    set tempOlb [::BoomFlowCapture::makeTempOlbCopyPath $olbPath]
    set tempLck "[file rootname $tempOlb].OLBlck"
    set tempLib ""
    set copiedTarget 0

    set rc [catch {
        file copy -force $olbPath $tempOlb
        set cstrTemp [DboTclHelper_sMakeCString $tempOlb]
        set tempLib [$sessionObj GetLib $cstrTemp $status]
        if {[::BoomFlowCapture::isNullLike $tempLib]} {
            error "Failed to open staged temporary .olb copy: $tempOlb"
        }

        # Sync the target package (replacing any stale or broken copy)
        set cstrPart [DboTclHelper_sMakeCString $partNumber]
        set srcPkg [$tempLib GetPackage $cstrPart $status]
        if {[::BoomFlowCapture::isNullLike $srcPkg]} {
            error "Package \"$partNumber\" not found in on-disk library: $olbPath"
        }

        set dstPkg [$existingLib GetPackage $cstrPart $status]
        if {![::BoomFlowCapture::isNullLike $dstPkg]} {
            catch {$existingLib DeletePackageAll $dstPkg}
        }
        set copySt [::BoomFlowCapture::newDboState]
        $existingLib CopyPackageAll $srcPkg $cstrPart $copySt
        if {[$copySt Failed] == 1} {
            error "CopyPackageAll failed for \"$partNumber\""
        }
        set copiedTarget 1

        # Also copy any other newly appended packages missing from $existingLib so a subsequent
        # SaveLib never drops siblings added in the same batch export.
        catch {
            set pIter [$tempLib NewPackageNamesIter $status]
            if {![::BoomFlowCapture::isNullLike $pIter]} {
                set cstrName [DboTclHelper_sMakeCString]
                set nSt [$pIter NextName $cstrName]
                while {[$nSt Failed] != 1} {
                    set pkgName [DboTclHelper_sGetConstCharPtr $cstrName]
                    if {$pkgName ne "" && [string compare -nocase $pkgName $partNumber] != 0} {
                        set cstrOther [DboTclHelper_sMakeCString $pkgName]
                        set existingOther [$existingLib GetPackage $cstrOther $status]
                        if {[::BoomFlowCapture::isNullLike $existingOther]} {
                            set srcOther [$tempLib GetPackage $cstrOther $status]
                            if {![::BoomFlowCapture::isNullLike $srcOther]} {
                                set otherSt [::BoomFlowCapture::newDboState]
                                catch {$existingLib CopyPackageAll $srcOther $cstrOther $otherSt}
                            }
                        }
                    }
                    set nSt [$pIter NextName $cstrName]
                }
                catch {delete_DboLibPackageNamesIter $pIter}
            }
        }
    } syncErr]

    if {![::BoomFlowCapture::isNullLike $tempLib]} {
        catch {$sessionObj RemoveLib $tempLib}
    }
    catch {file delete -force $tempOlb}
    catch {file delete -force $tempLck}

    if {$rc != 0} {
        error $syncErr
    }

    # Persist back only when the open library had no unsaved manual user edits beforehand,
    # then clear the modified flag so Capture won't prompt to save a PlaceNew-opened library on exit.
    if {$copiedTarget && !$wasModified} {
        catch {$sessionObj SaveLib $existingLib}
        catch {$existingLib ClearModified}
    }
    return $copiedTarget
}

# -- Place component from library --
# Receives olbPath and partNumber via JSON params.
# Safely syncs new/updated packages into Capture's already-open DboLib via CopyPackageAll
# (never calling RemoveLib on $existingLib, preventing Use-After-Free crashes even when the
# .olb is open in Capture's GUI) and starts Capture's native interactive PlaceNew cursor.
proc ::BoomFlowCapture::placeFromLibrary {paramsJson} {
    set olbPath [::BoomFlowCapture::jsonGetString $paramsJson "olbPath" ""]
    set partNumber [::BoomFlowCapture::jsonGetString $paramsJson "partNumber" ""]

    if {$olbPath eq ""} {
        error "olbPath is required"
    }
    if {$partNumber eq ""} {
        error "partNumber is required"
    }

    # Unescape JSON backslashes and normalize separators for Tcl (preserving leading UNC //)
    set olbPath [string map [list {\\} / \\ /] $olbPath]
    if {[string match "//*" $olbPath]} {
        set rest [string range $olbPath 2 end]
        regsub -all {//+} $rest "/" rest
        set olbPath "//$rest"
    } else {
        regsub -all {//+} $olbPath "/" olbPath
    }

    # Verify the .olb file exists
    if {![file exists $olbPath]} {
        error "OLB file not found: $olbPath"
    }

    # Bring the most recent schematic window to focus if the user currently has an .olb
    # library window focused, then verify an active schematic page exists.
    set schFrameId ""
    if {[llength [info commands capGetMostRecentSchFrameID]] > 0} {
        catch {set schFrameId [DboTclHelper_sGetConstCharPtr [capGetMostRecentSchFrameID]]}
    }
    set activePageObj ""
    catch {set activePageObj [::BoomFlowCapture::getActivePageObject]}
    if {[::BoomFlowCapture::isNullLike $activePageObj] && $schFrameId ne "" && [llength [info commands ::ui::SchematicActivate]] > 0} {
        catch {::ui::SchematicActivate $schFrameId}
        catch {set activePageObj [::BoomFlowCapture::getActivePageObject]}
    }
    if {[::BoomFlowCapture::isNullLike $activePageObj]} {
        error "NO_ACTIVE_PAGE: No active schematic page is open in OrCAD Capture. Please open a schematic page first."
    }

    # If this .olb is already loaded in DboSession (either from a previous PlaceNew call or
    # because the user has it open in Capture's GUI), sync new/updated packages into the live
    # DboLib via CopyPackageAll instead of calling RemoveLib (which would crash Capture GUI).
    set nativeOlbPath [file nativename $olbPath]
    set diskMtime 0
    catch {set diskMtime [file mtime $olbPath]}
    set syncKey "[string tolower $olbPath]|[string toupper $partNumber]"

    if {[info exists ::DboSession_s_pDboSession] && ![::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        set sessionObj $::DboSession_s_pDboSession
        set status [::BoomFlowCapture::newDboState]
        if {[llength [info commands DboSession_GetOpenLib]] > 0} {
            set pathCandidates [list $olbPath]
            if {$nativeOlbPath ne $olbPath} {
                lappend pathCandidates $nativeOlbPath
            }
            set existingLib ""
            foreach candPath $pathCandidates {
                set cstrPath [DboTclHelper_sMakeCString $candPath]
                catch {set existingLib [$sessionObj GetOpenLib $cstrPath $status]}
                if {![::BoomFlowCapture::isNullLike $existingLib]} {
                    break
                }
            }
            if {![::BoomFlowCapture::isNullLike $existingLib]} {
                set existingPkg ""
                catch {
                    set cstrPart [DboTclHelper_sMakeCString $partNumber]
                    set existingPkg [$existingLib GetPackage $cstrPart $status]
                }
                set needSync 0
                if {[::BoomFlowCapture::isNullLike $existingPkg]} {
                    set needSync 1
                } elseif {[::BoomFlowCapture::isPackageBrokenMultiPart $existingPkg $status]} {
                    set needSync 1
                } elseif {[info exists ::BoomFlowCapture::syncedOlbPkgMtime($syncKey)] && $::BoomFlowCapture::syncedOlbPkgMtime($syncKey) < $diskMtime} {
                    set needSync 1
                }

                if {$needSync} {
                    ::BoomFlowCapture::debugLog "placeFromLibrary: syncing $partNumber into already-open DboLib via CopyPackageAll"
                    ::BoomFlowCapture::syncOlbPackageIntoOpenLib $sessionObj $existingLib $olbPath $partNumber
                    catch {set diskMtime [file mtime $olbPath]}
                    set ::BoomFlowCapture::syncedOlbPkgMtime($syncKey) $diskMtime
                } else {
                    if {![info exists ::BoomFlowCapture::syncedOlbPkgMtime($syncKey)]} {
                        set ::BoomFlowCapture::syncedOlbPkgMtime($syncKey) $diskMtime
                    }
                    ::BoomFlowCapture::debugLog "placeFromLibrary: reusing already-open DboLib for $olbPath (part=$partNumber)"
                }
            }
        }
    }

    ::BoomFlowCapture::debugLog "placeFromLibrary: olb=$olbPath part=$partNumber"

    set placed 0
    set resultMsg ""

    set rc [catch {
        # Use Capture's native PlaceNew interactive tool so the symbol hovers on the cursor.
        # Activate the schematic frame FIRST (matching Cadence's PSpiceModelBrowser.tcl) before
        # running EndPlace / UnSelectAll / PlaceNew so commands never target an open .olb tab.
        set usedInteractive 0
        if {[llength [info commands PlaceNew]] > 0} {
            if {$schFrameId ne "" && [llength [info commands ::ui::SchematicActivate]] > 0} {
                catch {::ui::SchematicActivate $schFrameId}
            }
            if {[llength [info commands EndPlace]] > 0} {
                catch {EndPlace}
            }
            if {[llength [info commands UnSelectAll]] > 0} {
                catch {UnSelectAll}
            }

            ::BoomFlowCapture::debugLog "placeFromLibrary: PlaceNew interactive - $olbPath $partNumber 0"
            set pnRc [catch {PlaceNew $olbPath $partNumber 0} placeResult]
            if {$pnRc != 0 && [regexp -nocase {(wrong|argument|args|overload)} $placeResult]} {
                set pnRc [catch {PlaceNew $olbPath $partNumber} placeResult]
            }
            if {$pnRc == 0} {
                set usedInteractive 1
                if {[string is boolean -strict $placeResult] && !$placeResult} {
                    set placed 0
                    set resultMsg "Placement cancelled by user."
                } else {
                    set placed 1
                    set resultMsg "Interactive placement started (auto-advances multi-part units on click; press Esc to stop)."
                }
            } elseif {[llength [info commands PlacePart]] == 0} {
                error $placeResult
            } else {
                ::BoomFlowCapture::debugLog "placeFromLibrary: PlaceNew failed ($placeResult), falling back to PlacePart"
            }
        }
        if {!$usedInteractive} {
            if {[llength [info commands PlacePart]] > 0} {
                # Fallback: non-interactive placement at page center
                ::BoomFlowCapture::debugLog "placeFromLibrary: falling back to PlacePart"
                set placeX 4
                set placeY 3
                set ppRc [catch {PlacePart $placeX $placeY $olbPath $partNumber "" 0} ppErr]
                if {$ppRc != 0} {
                    set ppRc [catch {PlacePart $placeX $placeY $olbPath $partNumber "" "FALSE"} ppErr]
                }
                if {$ppRc != 0} {
                    error $ppErr
                }
                set placed 1
                set resultMsg "Part placed at ($placeX, $placeY) (non-interactive fallback)."
            } else {
                error "Neither PlaceNew nor PlacePart commands are available."
            }
        }
    } errMsg]

    if {$rc != 0} {
        error "placeFromLibrary failed: $errMsg"
    }

    set placedJson [expr {$placed ? "true" : "false"}]
    set escapedMsg [::BoomFlowCapture::jsonEscape $resultMsg]
    set escapedPart [::BoomFlowCapture::jsonEscape $partNumber]
    set escapedPath [::BoomFlowCapture::jsonEscape $olbPath]
    return "{\"placed\":$placedJson,\"partNumber\":\"$escapedPart\",\"olbPath\":\"$escapedPath\",\"message\":\"$escapedMsg\"}"
}
