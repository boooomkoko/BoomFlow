# BoomFlow OrCAD Capture Tool Module: Library Component Placement
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

# Check whether an .olb file is currently opened in OrCAD Capture's GUI by testing
# whether its companion `<stem>.OLBlck` lock file exists and is exclusively locked by Capture.
# Stale leftover .OLBlck files from previous crashes remain writable and return 0.
proc ::BoomFlowCapture::isOlbLockedByCapture {olbPath} {
    set lckPath "[file rootname $olbPath].OLBlck"
    if {![file exists $lckPath]} {
        return 0
    }
    set openRc [catch {
        set fh [open $lckPath r+]
        close $fh
    }]
    return [expr {$openRc != 0 ? 1 : 0}]
}

# -- Place component from library --
# Receives olbPath and partNumber via JSON params.
# Safely reuses an already-open Capture library handle (never calling RemoveLib on a
# GUI-opened .olb, which would free DboLib* under COrLibDoc and crash Capture).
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

    # Check if this .olb is already loaded in DboSession.
    # CRITICAL: Never call DboSession::RemoveLib on a library opened in Capture's GUI
    # (.OLBlck locked or modified), because deleting the C++ DboLib* while Capture's
    # Library Editor / Project Manager holds a pointer causes an immediate crash.
    set isGuiLocked [::BoomFlowCapture::isOlbLockedByCapture $olbPath]
    set nativeOlbPath [file nativename $olbPath]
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
                set hasPkg 0
                catch {
                    set cstrPart [DboTclHelper_sMakeCString $partNumber]
                    set pkgObj [$existingLib GetPackage $cstrPart $status]
                    if {![::BoomFlowCapture::isNullLike $pkgObj]} {
                        set hasPkg 1
                    }
                }
                if {!$hasPkg} {
                    set isModified 0
                    catch {set isModified [$existingLib IsModified $status]}
                    if {$isGuiLocked || $isModified} {
                        error "OLB_OPEN_IN_CAPTURE: The library \"$olbPath\" is currently open in OrCAD Capture and does not contain \"$partNumber\". Please close the .olb window in Capture and retry."
                    }
                    # Safe narrow case: stale read-only DboLib cache (not open in GUI and not modified)
                    # missing a newly appended symbol; release only this stale handle so PlaceNew reloads it.
                    ::BoomFlowCapture::debugLog "placeFromLibrary: releasing stale non-GUI DboLib cache for $olbPath"
                    catch {$sessionObj RemoveLib $existingLib}
                } else {
                    ::BoomFlowCapture::debugLog "placeFromLibrary: reusing already-open DboLib for $olbPath (part=$partNumber)"
                }
            }
        }
    }

    ::BoomFlowCapture::debugLog "placeFromLibrary: olb=$olbPath part=$partNumber guiLocked=$isGuiLocked"

    set placed 0
    set resultMsg ""

    set rc [catch {
        # Use Capture's native PlaceNew interactive tool so the symbol hovers on the cursor.
        # Activate the schematic frame FIRST (matching Cadence's PSpiceModelBrowser.tcl) before
        # running UnSelectAll / EndPlace / PlaceNew so commands never target an open .olb tab.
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
