# BoomFlow OrCAD Capture Tool Module: Open Design & Session Management
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::tryGetObjectPath {obj} {
    foreach method {GetPathName GetPath GetFilePath GetFileName} {
        set pathText [::BoomFlowCapture::tryGetTextByMethod $obj $method]
        if {$pathText ne ""} {
            return $pathText
        }
    }
    return ""
}

proc ::BoomFlowCapture::setActiveDesignJson {paramsJson} {
    set targetPath [::BoomFlowCapture::jsonGetString $paramsJson path ""]
    if {$targetPath eq ""} {
        error "Missing required field: path"
    }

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

    set activated false
    set activatedName ""

    # Method 1: Try SetActiveDesign on session with path string
    foreach method {SetActiveDesign ActivateDesign} {
        set pathCString [::BoomFlowCapture::makeCString $targetPath]
        set status [::BoomFlowCapture::newDboState]
        foreach args [list [list $pathCString $status] [list $pathCString]] {
            lassign [::BoomFlowCapture::invokeMethod $sessionObj $method $args] callRc rc
            if {$callRc == 0} {
                set activated true
                break
            }
        }
        if {$activated} {
            break
        }
    }

    # Method 2: Try ActivateDesign on the Capture application COM object
    if {!$activated} {
        foreach appCmd {cpGetApplication GetApplication} {
            if {[llength [info commands $appCmd]] > 0} {
                if {[catch {set appObj [$appCmd]}] == 0 && ![::BoomFlowCapture::isNullLike $appObj]} {
                    set pathCString [::BoomFlowCapture::makeCString $targetPath]
                    foreach method {ActivateDesign OpenDesign} {
                        if {[catch {$appObj $method $pathCString}] == 0} {
                            set activated true
                            break
                        }
                    }
                    if {$activated} {
                        break
                    }
                }
            }
        }
    }

    # Method 3: Try global ActivateDesign command
    if {!$activated} {
        if {[llength [info commands ActivateDesign]] > 0} {
            set pathCString [::BoomFlowCapture::makeCString $targetPath]
            if {[catch {ActivateDesign $pathCString}] == 0} {
                set activated true
            }
        }
    }

    # Verify: check if the active design now matches
    set status [::BoomFlowCapture::newDboState]
    set activeDesignObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    if {![::BoomFlowCapture::isNullLike $activeDesignObj]} {
        set activePath [::BoomFlowCapture::tryGetObjectPath $activeDesignObj]
        set activeName [::BoomFlowCapture::tryGetObjectName $activeDesignObj]
        if {$activeName ne ""} {
            set activatedName $activeName
        }
        # Even if our activation methods didn't report success,
        # if the active design matches the target, consider it done
        if {[string equal -nocase $activePath $targetPath]} {
            set activated true
        }
    }

    if {$activated && [llength [info procs ::BoomFlowCapture::emitEvent]] > 0} {
        set eventName $activatedName
        if {$eventName eq ""} {
            set eventName [file tail $targetPath]
        }
        set ::BoomFlowCapture::lastActiveDesignPath $targetPath
        if {[llength [info procs ::BoomFlowCapture::syncNativeContextBaseline]] > 0} {
            catch {::BoomFlowCapture::syncNativeContextBaseline 0}
        }
        set eventPayload "{\"name\":[::BoomFlowCapture::jsonString $eventName],\"path\":[::BoomFlowCapture::jsonString $targetPath],\"reason\":\"set_active_design\"}"
        catch {::BoomFlowCapture::emitEvent "capture.design.changed" $eventPayload}
    }

    return "{\"activated\":$activated,\"path\":[::BoomFlowCapture::jsonString $targetPath],\"activeName\":[::BoomFlowCapture::jsonString $activatedName]}"
}

proc ::BoomFlowCapture::getOpenDesignsJson {paramsJson} {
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
    set activeDesignObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    set activeDesignPath ""
    if {![::BoomFlowCapture::isNullLike $activeDesignObj]} {
        set activeDesignPath [::BoomFlowCapture::tryGetObjectPath $activeDesignObj]
    }

    set designItems {}
    set seenPaths {}

    # Approach 1: Try NewDesignsIter on session object
    set iterMethods {NewDesignsIter NewDesignIter}
    set nextMethods {NextDesign Next}
    set foundViaIter 0

    foreach createMethod $iterMethods {
        set iterObj ""
        foreach args [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $sessionObj $createMethod $args] callRc candidateIter
            if {$callRc == 0 && ![::BoomFlowCapture::isNullLike $candidateIter]} {
                set iterObj $candidateIter
                break
            }
            set iterObj ""
        }
        if {[::BoomFlowCapture::isNullLike $iterObj]} {
            continue
        }

        foreach nextMethod $nextMethods {
            set designObj ""
            foreach args [list [list $status] [list]] {
                lassign [::BoomFlowCapture::invokeMethod $iterObj $nextMethod $args] callRc candidateDesign
                if {$callRc == 0 && ![::BoomFlowCapture::isNullLike $candidateDesign]} {
                    set designObj $candidateDesign
                    break
                }
                set designObj ""
            }
            if {[::BoomFlowCapture::isNullLike $designObj]} {
                continue
            }

            while {![::BoomFlowCapture::isNullLike $designObj]} {
                set name [::BoomFlowCapture::tryGetObjectName $designObj]
                set path [::BoomFlowCapture::tryGetObjectPath $designObj]

                if {$path eq ""} {
                    set path $name
                }
                if {$name eq "" && $path ne ""} {
                    set name [file tail $path]
                }

                if {$name ne "" && $path ne "" && ![dict exists $seenPaths $path]} {
                    dict set seenPaths $path 1
                    set isActive [string equal -nocase $path $activeDesignPath]
                    lappend designItems [dict create name $name path $path isActive $isActive]
                }

                set designObj ""
                foreach args [list [list $status] [list]] {
                    lassign [::BoomFlowCapture::invokeMethod $iterObj $nextMethod $args] callRc candidateDesign
                    if {$callRc == 0 && ![::BoomFlowCapture::isNullLike $candidateDesign]} {
                        set designObj $candidateDesign
                        break
                    }
                    set designObj ""
                }
            }
            set foundViaIter 1
            break
        }

        # Clean up iterator
        catch {
            set iterClassName [::BoomFlowCapture::getDboClassName $iterObj]
            if {$iterClassName ne ""} {
                set deleteCmd "delete_$iterClassName"
                if {[llength [info commands $deleteCmd]] > 0} {
                    $deleteCmd $iterObj
                }
            }
        }

        if {$foundViaIter} {
            break
        }
    }

    # Approach 2: If iterator failed, fall back to active design only
    if {[llength $designItems] == 0 && ![::BoomFlowCapture::isNullLike $activeDesignObj]} {
        set name [::BoomFlowCapture::tryGetObjectName $activeDesignObj]
        set path [::BoomFlowCapture::tryGetObjectPath $activeDesignObj]
        if {$path eq ""} {
            set path $name
        }
        if {$name eq "" && $path ne ""} {
            set name [file tail $path]
        }
        if {$name ne ""} {
            lappend designItems [dict create name $name path $path isActive true]
        }
    }

    set designJsonItems {}
    foreach item $designItems {
        set escapedName [::BoomFlowCapture::jsonString [dict get $item name]]
        set escapedPath [::BoomFlowCapture::jsonString [dict get $item path]]
        set isActive [dict get $item isActive]
        lappend designJsonItems "{\"name\":$escapedName,\"path\":$escapedPath,\"isActive\":$isActive}"
    }

    set designsArray [::BoomFlowCapture::jsonArray $designJsonItems]
    return "{\"designs\":$designsArray}"
}
