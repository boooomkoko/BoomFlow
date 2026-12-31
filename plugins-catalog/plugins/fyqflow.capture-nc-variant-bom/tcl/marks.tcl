namespace eval ::BoomFlowPlugin::fyqflow_capture_nc_variant_bom {
    variable markSerial 0
    variable markPartProp FYQFLOW_NC_CROSS_V1
    variable markLineProp FYQFLOW_NC_LINE_V1

    proc markCheckState {state operation {owned 1}} {
        if {[::BoomFlowCapture::isNullLike $state]} {return}
        set rc [catch {$state Failed} failed]
        if {$owned} {catch {$state -delete}}
        if {$rc || ![string is integer -strict $failed] || $failed} {
            error "Capture did not confirm: $operation."
        }
    }

    proc markId {object status} {
        if {![catch {$object GetId} id] && [regexp {^[1-9][0-9]*$} $id]} {
            return $id
        }
        if {![catch {$object GetId $status} id] && [regexp {^[1-9][0-9]*$} $id]} {
            markCheckState $status "read object ID" 0
            return $id
        }
        error "Cannot read Capture object ID."
    }

    proc markWidthValue {width} {
        switch -- $width {
            THIN {set names {DboValue_THIN_WIDTH}}
            MID {set names {DboValue_MEDIUM_WIDTH}}
            THICK {set names {DboValue_THICK_WIDTH DboValue_WIDE_WIDTH DboValue_BOLD_WIDTH}}
        }
        foreach name $names {
            if {[info exists ::$name]} {return [set ::$name]}
        }
        if {$width eq "THICK" && [info exists ::DboValue_THIN_WIDTH] &&
            [info exists ::DboValue_MEDIUM_WIDTH]} {
            set delta [expr {$::DboValue_MEDIUM_WIDTH - $::DboValue_THIN_WIDTH}]
            if {$delta == 0} {set delta 1}
            return [expr {$::DboValue_MEDIUM_WIDTH + $delta}]
        }
        error "The requested line width is unavailable in Capture."
    }

    proc markRectCoords {rect} {
        if {[::BoomFlowCapture::isNullLike $rect]} {error "No Capture bounding box."}
        set rc [catch {
            set coords {}
            foreach point [list [DboTclHelper_sGetCRectTopLeft $rect] [DboTclHelper_sGetCRectBottomRight $rect]] {
                lappend coords [DboTclHelper_sGetCPointX $point] [DboTclHelper_sGetCPointY $point]
            }
        } issue]
        catch {DboTclHelper_sDeleteCRect $rect}
        if {$rc} {error "Cannot read Capture bounding box."}
        return $coords
    }

    proc markBox {part status} {
        foreach {x1 y1 x2 y2} [markRectCoords [$part GetOffsetBoundingBox $status]] break
        set box [list [expr {$x1 < $x2 ? $x1 : $x2}] [expr {$y1 < $y2 ? $y1 : $y2}] \
            [expr {$x1 > $x2 ? $x1 : $x2}] [expr {$y1 > $y2 ? $y1 : $y2}]]
        foreach {left top right bottom} $box break
        set span 150
        foreach size [list [expr {$right-$left}] [expr {$bottom-$top}]] {
            if {$size > $span} {set span $size}
        }
        set iter [$part NewPinsIter $status]
        if {![::BoomFlowCapture::isNullLike $iter]} {
            set rc [catch {
                while {1} {
                    if {[::BoomFlowPlugin::shouldCancel]} {break}
                    set pin [$iter NextPin $status]
                    if {[::BoomFlowCapture::isNullLike $pin]} {break}
                    # Prefer the absolute pin end, never the symbol-relative start.
                    set point ""
                    foreach method {GetOffsetHotSpot GetHotSpot} {
                        if {![catch {$pin $method $status} point] && ![::BoomFlowCapture::isNullLike $point]} {break}
                        set point ""
                    }
                    if {$point ne ""} {
                        set x [DboTclHelper_sGetCPointX $point]
                        set y [DboTclHelper_sGetCPointY $point]
                        set candidate [list $x $y $x $y]
                    } elseif {[catch {markRectCoords [$pin GetBoundingBox $status]} candidate] &&
                        [catch {markRectCoords [$pin GetBoundingBox]} candidate]} {
                        continue
                    }
                    foreach {px py qx qy} $candidate break
                    set a [expr {$px < $qx ? $px : $qx}]
                    set b [expr {$py < $qy ? $py : $qy}]
                    set c [expr {$px > $qx ? $px : $qx}]
                    set d [expr {$py > $qy ? $py : $qy}]
                    set dx [expr {$a > $right ? $a-$right : ($left > $c ? $left-$c : 0)}]
                    set dy [expr {$b > $bottom ? $b-$bottom : ($top > $d ? $top-$d : 0)}]
                    if {($c-$a > 3*($right-$left) && $d-$b > 3*($bottom-$top)) || $dx+$dy > $span} {continue}
                    foreach {x1 y1 x2 y2} $box break
                    set box [list [expr {$a < $x1 ? $a : $x1}] [expr {$b < $y1 ? $b : $y1}] \
                        [expr {$c > $x2 ? $c : $x2}] [expr {$d > $y2 ? $d : $y2}]]
                }
            } issue]
            if {[catch {delete_DboPartInstPinsIter $iter}]} {catch {$iter -delete}}
            if {$rc} {error "Cannot read Capture pin geometry."}
        }
        foreach {x1 y1 x2 y2} $box break
        if {$x2-$x1 < 8 || $y2-$y1 < 8} {error "The part is too small to draw a cross."}
        return $box
    }

    proc markReadOwner {obj key status} {
        set name [DboTclHelper_sMakeCString $key]
        # A missing user property can set the out-state; keep it local.
        set lookup [DboState]
        set rc [catch {
            set prop [$obj GetUserProp $name $lookup]
            if {![::BoomFlowCapture::isNullLike $prop]} {
                markCheckState $lookup "locate cross ownership property" 0
            }
        } issue]
        catch {$lookup -delete}
        if {$rc} {error $issue}
        if {[::BoomFlowCapture::isNullLike $prop]} {return ""}
        set value [DboTclHelper_sMakeCString ""]
        markCheckState [$obj GetUserPropStringValue $name $value] "read cross ownership property"
        return [DboTclHelper_sGetConstCharPtr $value]
    }

    proc markWriteOwner {obj key value status} {
        # Store graphic IDs and endpoints on the part, not on comment graphics.
        if {![::BoomFlowCapture::_trySetPropOnObjectExact $obj $key $value $status] ||
            [markReadOwner $obj $key $status] ne $value} {error "Cannot verify part cross record $key"}
    }

    proc markWriteNcc {part value status} {
        if {![::BoomFlowCapture::_trySetPropOnObjectExact $part NCC $value $status]} {
            error "Capture did not confirm the NCC write; its result may be incomplete."
        }
        set actual [::BoomFlowCapture::tryGetPropertyValue $part {NCC ncc}]
        if {$actual ne $value} {error "NCC readback does not match the requested value."}
    }

    proc markRecord {text partId} {
        if {$text eq ""} {return {}}
        if {[catch {llength $text} count] || $count != 3 ||
            [lindex $text 0] ne $partId || ![regexp {^(P-)?[0-9A-F]+-[0-9A-F]+-[0-9A-F]+$} [lindex $text 1]]} {
            error "Cross ownership is invalid or was copied from another part."
        }
        set rows [lindex $text 2]
        set ids {}
        set slots {}
        if {[catch {llength $rows} count] || $count < 1 || $count > 2} {error "Invalid cross ownership entries."}
        foreach row $rows {
            if {[catch {llength $row} count] || $count != 6} {error "Invalid cross ownership entry."}
            foreach {slot id x1 y1 x2 y2} $row break
            if {[lsearch -exact {0 1} $slot] < 0 || [lsearch -exact $slots $slot] >= 0 ||
                ![regexp {^[1-9][0-9]*$} $id] || [lsearch -exact $ids $id] >= 0} {
                error "Invalid cross ownership ID or slot."
            }
            foreach coord [list $x1 $y1 $x2 $y2] {
                if {![regexp {^-?(0|[1-9][0-9]*)$} $coord]} {error "Invalid cross ownership geometry."}
            }
            lappend ids $id
            lappend slots $slot
        }
        return $text
    }

    # The SDK only exposes part/property snapshots, not mutable page graphics.
    # Use the scoped Capture page iterator; never use geometry as a lookup key.
    proc markFindLines {page status ids {poll 1}} {
        set scan [DboState]
        set iter ""
        set result {}
        array set found {}
        set rc [catch {
            set iter [$page NewCommentGraphicsIter $scan]
            if {[::BoomFlowCapture::isNullLike $iter]} {error "Cannot enumerate Capture page graphics."}
            markCheckState $scan "open page graphic iterator" 0
            while {1} {
                if {$poll && [::BoomFlowPlugin::shouldCancel]} {error "Graphic scan cancelled"}
                set object [$iter NextCommentGraphic $scan]
                # Capture may set Failed on the NULL end sentinel.
                if {[::BoomFlowCapture::isNullLike $object]} {break}
                markCheckState $scan "read page graphic" 0
                set id [markId $object $scan]
                if {[lsearch -exact $ids $id] < 0} {continue}
                if {[info exists found($id)]} {error "Ambiguous graphic ID on the active page."}
                set found($id) 1
                lappend result $id $object
            }
        } issue]
        if {![::BoomFlowCapture::isNullLike $iter] && [catch {delete_DboPageCommentGraphicsIter $iter}]} {catch {$iter -delete}}
        catch {$scan -delete}
        if {$rc} {error $issue}
        return $result
    }

    proc markLineGeometry {line status} {
        set coords {}
        foreach getter {DboGraphicLineInst_sGetStartX DboGraphicLineInst_sGetStartY DboGraphicLineInst_sGetEndX DboGraphicLineInst_sGetEndY} {
            lappend coords [$getter $line $status]
            markCheckState $status "read cross endpoints" 0
        }
        return $coords
    }

    proc markVerifyLine {line status token row} {
        variable markLineProp
        set slot [lindex $row 0]
        if {[$line GetObjectType] != $::DboBaseObject_GRAPHIC_LINE_INST ||
            [markId $line $status] ne [lindex $row 1] ||
            (![string match P-* $token] && [markReadOwner $line $markLineProp $status] ne "$token-$slot") ||
            [markLineGeometry $line $status] ne [lrange $row 2 5]} {
            error "Cross ownership no longer matches the graphic. No unverified graphic was edited."
        }
    }

    proc markSetLineWidth {line status width} {
        set current [DboGraphicLineInst_sGetLineWidth $line $status]
        markCheckState $status "read cross width" 0
        if {$current == $width} {return 0}
        set typed [DboGraphicInstanceToDboGraphicLineInst $line]
        if {[::BoomFlowCapture::isNullLike $typed]} {error "Cannot access the verified cross line."}
        markCheckState [$typed SetLineWidth $width] "set cross width"
        set current [DboGraphicLineInst_sGetLineWidth $line $status]
        markCheckState $status "verify cross width" 0
        if {$current != $width} {error "Cross width did not change to the requested value."}
        return 1
    }

    proc markDeleteLine {page line id status} {
        # The caller has already verified ownership, or just created this object.
        catch {markCheckState [$page DeleteCommentGraphic $line] "delete cross line"}
        set live [markFindLines $page $status [list $id] 0]
        if {![llength $live]} {return}
        # Both handles must resolve to the same live graphic before retrying.
        set typed [DboGraphicInstanceToDboGraphicLineInst [lindex $live 1]]
        if {[lindex $live 1] ne $line && $typed ne $line} {
            error "Cross deletion could not be verified."
        }
        markCheckState [$page DeleteCommentGraphic [lindex $live 1] 1] "delete cross line"
        if {[llength [markFindLines $page $status [list $id] 0]]} {
            error "The cross line remains on the page after deletion."
        }
    }

    proc markCreateLine {page status box slot width token} {
        variable markLineProp
        foreach {x1 y1 x2 y2} $box break
        if {$slot} {
            set ends [list $x1 $y2 $x2 $y1]
        } else {
            set ends $box
        }
        foreach {sx sy ex ey} $ends break
        set start [DboTclHelper_sMakeCPoint $sx $sy]
        set end [DboTclHelper_sMakeCPoint $ex $ey]
        set origin [DboTclHelper_sMakeCPoint 0 0]
        set rect [DboTclHelper_sMakeCRect $x1 $y1 $x2 $y2]
        set line ""
        set id ""
        set rc [catch {
            set line [$page NewGraphicLineInst $status $start $end $origin $::DboValue_NOROTATION]
            if {[::BoomFlowCapture::isNullLike $line]} {error "Capture could not create the cross line."}
            markCheckState $status "create cross line" 0
            set id [markId $line $status]
            markCheckState [$line SetBoundingBox $rect] "set cross bounding box"
            markCheckState [$line SetColor 8] "set new cross color"
            markCheckState [$line SetLineStyle $::DboValue_SOLID_LINE] "set cross style"
            markSetLineWidth $line $status $width
            if {![string match P-* $token]} {
                markCheckState [$line SetUserPropStringValue [DboTclHelper_sMakeCString $markLineProp] [DboTclHelper_sMakeCString "$token-$slot"]] "restore legacy line tag"
            }
            set row [linsert [markLineGeometry $line $status] 0 $slot $id]
            if {[lrange $row 2 5] ne $ends} {error "Capture returned unexpected cross endpoints."}
            markVerifyLine $line $status $token $row
        } issue]
        catch {DboTclHelper_sDeleteCRect $rect}
        if {$rc} {
            if {![::BoomFlowCapture::isNullLike $line] &&
                ($id eq "" || [catch {markDeleteLine $page $line $id $status}])} {
                append issue " A newly created line may remain on the page."
            }
            error $issue
        }
        return [list $row $line]
    }

    proc markApplyCross {part partId page status selectedIds action width changedVar {ownerProp ""}} {
        variable markPartProp
        variable markSerial
        upvar 1 $changedVar changed
        if {$ownerProp eq ""} {set ownerProp $markPartProp}
        set record [markRecord [markReadOwner $part $ownerProp $status] $partId]
        set token [lindex $record 1]
        set rows [lindex $record 2]
        set remove [expr {$action eq "clear" || $width eq "OFF"}]
        if {$remove && ![llength $rows]} {return 1}
        set ids {}
        foreach row $rows {lappend ids [lindex $row 1]}
        array set lines {}
        if {[llength $ids]} {array set lines [markFindLines $page $status $ids]}
        if {[::BoomFlowPlugin::shouldCancel]} {return 0}
        set liveRows {}
        foreach row $rows {
            set id [lindex $row 1]
            if {[lsearch -exact $selectedIds $id] >= 0} {error "Deselect the cross graphics before editing the mark."}
            if {![info exists lines($id)]} {continue}
            markVerifyLine $lines($id) $status $token $row
            lappend liveRows $row
        }
        # Prune stale slots only after a complete scan and verification of surviving lines.
        if {[llength $liveRows] != [llength $rows]} {
            if {[::BoomFlowPlugin::shouldCancel]} {return 0}
            set rows $liveRows
            set record ""
            if {[llength $rows]} {
                set record [list $partId $token $rows]
            } else {
                set token ""
            }
            markWriteOwner $part $ownerProp $record $status
        }
        if {$remove} {
            foreach row $rows {
                if {[::BoomFlowPlugin::shouldCancel]} {return 0}
                set id [lindex $row 1]
                markDeleteLine $page $lines($id) $id $status
                set changed 1
                set rows [lreplace $rows 0 0]
                set next ""
                if {[llength $rows]} {set next [list $partId $token $rows]}
                markWriteOwner $part $ownerProp $next $status
            }
            return 1
        }
        set lineWidth [markWidthValue $width]
        set slots {}
        set box [markBox $part $status]
        if {[::BoomFlowPlugin::shouldCancel]} {return 0}
        if {$token eq ""} {
            set token [format P-%X-%X-%X [clock seconds] [clock clicks] [incr markSerial]]
        }
        # Page graphics do not follow a moved part. Only clear may remove them there.
        foreach row $rows {
            set slot [lindex $row 0]
            lappend slots $slot
            foreach {x1 y1 x2 y2} $box break
            set expected $box
            if {$slot} {set expected [list $x1 $y2 $x2 $y1]}
            if {[lrange $row 2 5] ne $expected} {error "The part moved since the cross was created; clear it before drawing a new one."}
        }
        foreach row $rows {
            if {[::BoomFlowPlugin::shouldCancel]} {return 0}
            if {[markSetLineWidth $lines([lindex $row 1]) $status $lineWidth]} {set changed 1}
        }
        foreach slot {0 1} {
            if {[::BoomFlowPlugin::shouldCancel]} {return 0}
            if {[lsearch -exact $slots $slot] >= 0} {continue}
            foreach {row line} [markCreateLine $page $status $box $slot $lineWidth $token] break
            set nextRows [linsert $rows end $row]
            if {[catch {markWriteOwner $part $ownerProp [list $partId $token $nextRows] $status} issue]} {
                # A failed acknowledgement can still leave a persisted record.
                if {[catch {markReadOwner $part $ownerProp $status} actual] || $actual ne $record} {
                    append issue " The ownership write is uncertain; the new tagged line was retained."
                } elseif {[catch {markDeleteLine $page $line [lindex $row 1] $status}]} {
                    append issue " A newly created line may remain on the page."
                }
                error $issue
            }
            set rows $nextRows
            set record [list $partId $token $rows]
            set changed 1
        }
        return 1
    }

    proc markApplyOne {part partId page status selectedIds action width effectiveVar nccVar crossVar} {
        upvar 1 $effectiveVar effective $nccVar nccChanged $crossVar crossChanged
        # A page graphic is physically shared by all occurrences of a part.
        set occCount [::BoomFlowCapture::getPartOccurrenceCount $part $status]
        if {$occCount > 1} {error "NC marking is not supported on shared schematic occurrences."}
        set old [::BoomFlowCapture::tryGetPropertyValue $part {NCC ncc}]
        if {$occCount == 1} {
            set occurrences [::BoomFlowCapture::getOccurrencesFromObject $part $status]
            if {[llength $occurrences] != 1} {error "Cannot verify the selected part's occurrence."}
            set occ [::BoomFlowCapture::castToInstOccurrence [lindex $occurrences 0]]
            set occNcc [::BoomFlowCapture::tryGetPropertyValue $occ {NCC ncc}]
            if {$occNcc ne "" && $occNcc ne $old} {error "Resolve the occurrence-level NCC override before marking this part."}
        }
        set isNc [string equal -nocase $old NC]
        if {$action eq "toggle"} {
            if {$isNc} {set effective clear} else {set effective mark}
        } else {
            set effective $action
        }
        if {[::BoomFlowPlugin::shouldCancel]} {return 0}
        if {$effective eq "mark" && $old ne "NC"} {
            markWriteNcc $part NC $status
            set nccChanged 1
        } elseif {$effective eq "clear" && $isNc} {
            markWriteNcc $part "" $status
            set nccChanged 1
        }
        if {$occCount == 1} {
            set occNcc [::BoomFlowCapture::tryGetPropertyValue $occ {NCC ncc}]
            if {$occNcc ne "" && [string equal -nocase $occNcc NC] != ($effective eq "mark")} {
                error "An occurrence-level NCC override shadows the part update."
            }
        }
        return [markApplyCross $part $partId $page $status $selectedIds $effective $width crossChanged]
    }

    proc markAnnotationConfig {values ctx} {
        variable markPartProp
        variable markLineProp
        array set defaults {valuePrefix NC/ greyPart 1 customPropEnabled 0 customPropName {} customPropValue {} customPropClearMode delete customPropClearValue {}}
        if {[catch {llength $values} count] || $count % 2 != 0} {error "Expected an annotation object."}
        array set context $ctx
        if {[info exists context(argsNode)]} {
            set node [::BoomFlowPlugin::_typedObjGetNode [lindex $context(argsNode) 1] annotation]
            if {[lindex $node 0] ne "object"} {error "Expected an annotation object."}
            foreach {key child} [lindex $node 1] {
                set type [expr {$key eq "greyPart" || $key eq "customPropEnabled" ? "bool" : "string"}]
                if {[lindex $child 0] ne $type} {error "Invalid annotation field type: $key."}
            }
        }
        array set seen {}
        foreach {key value} $values {
            if {![info exists defaults($key)] || [info exists seen($key)]} {error "Unknown or duplicate annotation field."}
            set seen($key) 1
            set defaults($key) $value
        }
        foreach key {greyPart customPropEnabled} {
            if {![string is boolean -strict $defaults($key)]} {error "Expected a boolean for $key."}
        }
        if {[lsearch -exact {delete empty restore} $defaults(customPropClearMode)] < 0} {
            error "Invalid custom property clear mode."
        }
        set name [string trim $defaults(customPropName)]
        set defaults(customPropName) $name
        if {$defaults(customPropEnabled)} {
            if {$name eq ""} {error "Custom NC property name is required when enabled."}
            foreach reserved [list NCC $markPartProp $markLineProp FYQFLOW_VARIANT_NC_CROSS_V1] {
                if {[string equal -nocase $name $reserved]} {error "Reserved NC property '$name' cannot be used as a custom property."}
            }
        } elseif {$defaults(valuePrefix) eq ""} {
            set defaults(valuePrefix) NC/
        }
        return [array get defaults]
    }

    proc markApplyAnnotated {part partId occ occCount page status selectedIds action width config effectiveVar nccVar crossVar itemVar warningVar} {
        upvar 1 $effectiveVar effective $nccVar nccChanged $crossVar crossChanged $itemVar item $warningVar warning
        set shared [expr {$occCount > 1}]
        if {$shared && [::BoomFlowCapture::isNullLike $occ]} {
            error "Cannot verify the selected channel of a shared schematic part."
        }
        if {!$shared} {
            set old [::BoomFlowCapture::tryGetPropertyValue $part {NCC ncc}]
            if {$occCount == 1} {
                if {[::BoomFlowCapture::isNullLike $occ]} {error "Cannot verify the selected part's occurrence."}
                set occNcc [::BoomFlowCapture::tryGetPropertyValue $occ {NCC ncc}]
                if {$occNcc ne "" && $occNcc ne $old} {error "Resolve the occurrence-level NCC override before marking this part."}
            }
        }
        if {$action eq "toggle"} {
            # Either legacy annotation or NCC can indicate an existing mark.
            if {(!$shared && [string equal -nocase $old NC]) || [::BoomFlowCapture::isPartEntryNc $part $occ $config]} {
                set effective clear
            } else {
                set effective mark
            }
        }
        if {[::BoomFlowPlugin::shouldCancel]} {return 0}
        # Clear may remove legacy NCC itself. Read it back before applying our NCC policy.
        set rc [catch {::BoomFlowCapture::annotatePartNc $part $config $effective $occ} result]
        if {!$shared} {
            set actual [::BoomFlowCapture::tryGetPropertyValue $part {NCC ncc}]
            set nccChanged [expr {$actual ne $old}]
        }
        if {$rc} {error $result}
        set item $result
        array set native $result
        if {!$native(ok)} {error $native(error)}
        if {$shared} {
            set warning "Shared occurrence: native annotation applied; plugin NCC and owned cross updates were skipped."
            return 1
        }
        if {[::BoomFlowPlugin::shouldCancel]} {return 0}
        if {$effective eq "mark" && $actual ne "NC"} {
            markWriteNcc $part NC $status
            set nccChanged 1
        } elseif {$effective eq "clear" && [string equal -nocase $actual NC]} {
            markWriteNcc $part "" $status
            set nccChanged 1
        }
        if {$occCount == 1} {
            set occNcc [::BoomFlowCapture::tryGetPropertyValue $occ {NCC ncc}]
            if {$occNcc ne "" && [string equal -nocase $occNcc NC] != ($effective eq "mark")} {
                error "An occurrence-level NCC override shadows the part update."
            }
        }
        return [markApplyCross $part $partId $page $status $selectedIds $effective $width crossChanged]
    }

    proc markAnnotationItem {nativeItem refdes effective occId name ok issue warning} {
        array set item [list refdes $refdes oldValue "" newValue "" customPropName $name oldCustomPropValue "" newCustomPropValue ""]
        array set item $nativeItem
        set fields {}
        foreach key {refdes oldValue newValue customPropName oldCustomPropValue newCustomPropValue} {
            lappend fields $key [::BoomFlowPlugin::jsonString $item($key)]
        }
        lappend fields action [::BoomFlowPlugin::jsonString $effective] occId [::BoomFlowPlugin::jsonString $occId] \
            ok [expr {$ok ? "true" : "false"}] error [::BoomFlowPlugin::jsonString $issue]
        if {$warning ne ""} {lappend fields warning [::BoomFlowPlugin::jsonString $warning]}
        return [::BoomFlowPlugin::jsonObject $fields]
    }

    proc markSelection {action width {config {}}} {
        if {[lsearch -exact {mark clear toggle} $action] < 0} {error "Invalid NC action."}
        if {[lsearch -exact {OFF THIN MID THICK} $width] < 0} {error "Invalid cross width."}
        set selected 0
        set success 0
        set marked 0
        set cleared 0
        set nccChanges 0
        set crossChanges 0
        set partial 0
        set failures {}
        set items {}
        set sharedCount 0
        set combined [expr {[llength $config] != 0}]
        if {$combined} {array set annotation $config}
        set cancelled [::BoomFlowPlugin::shouldCancel]
        if {!$cancelled} {
            if {$combined} {
                if {[llength [info commands ::BoomFlowCapture::ensureModuleLoaded]]} {
                    ::BoomFlowCapture::ensureModuleLoaded nc_annotation
                }
                if {![llength [info commands ::BoomFlowCapture::annotatePartNc]]} {
                    error "This Capture bridge does not provide native NC annotation."
                }
                if {$annotation(customPropEnabled) && [::BoomFlowCapture::isProtectedNcCustomPropName $annotation(customPropName)]} {
                    error "Protected system property '$annotation(customPropName)' cannot be used as a custom NC property."
                }
                set annotation(greyColor) [::BoomFlowCapture::getGreyObjectColor]
                set annotation(normalColor) [::BoomFlowCapture::getDefaultObjectColor]
                set config [array get annotation]
            }
            set page [::BoomFlowCapture::getActivePageObject]
            if {[::BoomFlowCapture::isNullLike $page]} {error "No active Capture schematic page."}
            set status [DboState]
            set rc [catch {
                set parts {}
                set selectedIds {}
                array set seen {}
                foreach object [GetSelectedObjects] {
                    if {[::BoomFlowPlugin::shouldCancel]} {set cancelled 1; break}
                    if {[::BoomFlowCapture::isPartInstanceLikeObject $object]} {
                        if {!$combined} {lappend parts [list partObj $object occObj "" occId "" occCount 0]}
                    } elseif {![catch {$object GetObjectType} type] &&
                        [info exists ::DboBaseObject_GRAPHIC_LINE_INST] && $type == $::DboBaseObject_GRAPHIC_LINE_INST} {
                        lappend selectedIds [markId $object $status]
                    }
                }
                if {$combined && !$cancelled} {set parts [::BoomFlowCapture::collectSelectedPartEntries]}
                foreach entry $parts {
                    if {$cancelled || [::BoomFlowPlugin::shouldCancel]} {set cancelled 1; break}
                    array set target $entry
                    set part $target(partObj)
                    set occ $target(occObj)
                    set refdes ""
                    if {$combined} {
                        catch {set refdes [::BoomFlowCapture::resolvePartRefdesEffective $part $occ 1]}
                    } else {
                        catch {set refdes [::BoomFlowCapture::resolvePartRefdesLightweight $part]}
                    }
                    set effective $action
                    set nccChanged 0
                    set crossChanged 0
                    set item {}
                    set warning ""
                    set failed [catch {
                        if {[::BoomFlowCapture::isNullLike $part] || [$part GetOwner] ne $page} {
                            error "The selected part is not on the active page."
                        }
                        set id [markId $part $status]
                    } issue]
                    if {!$failed} {
                        set key $id
                        if {$combined && $target(occCount) > 1} {set key [list $id $target(occId)]}
                        if {[info exists seen($key)]} {continue}
                        set seen($key) 1
                        set failed [catch {
                            if {$combined} {
                                if {$target(occCount) > 1 && $target(occId) eq ""} {
                                    error "Cannot verify the selected channel of a shared schematic part."
                                }
                                markApplyAnnotated $part $id $occ $target(occCount) $page $status $selectedIds $action $width $config \
                                    effective nccChanged crossChanged item warning
                            } else {
                                markApplyOne $part $id $page $status $selectedIds $action $width effective nccChanged crossChanged
                            }
                        } issue]
                    }
                    incr selected
                    incr nccChanges $nccChanged
                    incr crossChanges $crossChanged
                    set cancelled [::BoomFlowPlugin::shouldCancel]
                    set annotationChanged 0
                    if {[llength $item]} {
                        array set native $item
                        set annotationChanged [expr {$native(ok) || $native(oldValue) ne $native(newValue) ||
                            $native(oldCustomPropValue) ne $native(newCustomPropValue)}]
                    }
                    if {$failed} {
                        if {$nccChanged || $crossChanged || $annotationChanged} {incr partial}
                        lappend failures [::BoomFlowPlugin::jsonObject [list \
                            refdes [::BoomFlowPlugin::jsonString $refdes] action [::BoomFlowPlugin::jsonString $effective] \
                            nccChanged $nccChanged crossChanged $crossChanged error [::BoomFlowPlugin::jsonString $issue]]]
                    } elseif {$issue} {
                        incr success
                        if {$effective eq "mark"} {incr marked} else {incr cleared}
                        if {$warning ne ""} {incr sharedCount}
                    } else {
                        set cancelled 1
                        if {$nccChanged || $crossChanged || $annotationChanged} {incr partial}
                    }
                    if {$combined && ($failed || $issue || [llength $item])} {
                        set itemError ""
                        if {$failed} {set itemError $issue} elseif {!$issue} {set itemError "Cancelled after native annotation."}
                        lappend items [markAnnotationItem $item $refdes $effective $target(occId) $annotation(customPropName) \
                            [expr {!$failed && $issue}] $itemError $warning]
                    }
                }
            } issue]
            catch {$status -delete}
            if {$rc} {error $issue}
        }
        set failed [llength $failures]
        set message "NC mark operation completed."
        if {$cancelled} {
            set message "Cancelled. Changes already made were not rolled back."
        } elseif {$failed} {
            set message "Some parts could not be fully updated. Review the failures before retrying toggle."
        } elseif {!$selected} {
            set message "No selected Capture part instances found."
        }
        if {$sharedCount} {
            append message " Plugin NCC and owned cross updates were skipped for $sharedCount shared occurrence(s)."
        }
        set fields [list \
            action [::BoomFlowPlugin::jsonString $action] width [::BoomFlowPlugin::jsonString $width] \
            processedCount [expr {$success + $failed}] successCount $success failedCount $failed partialCount $partial \
            markedCount $marked clearedCount $cleared nccChangedCount $nccChanges crossChangedCount $crossChanges \
            cancelled [expr {$cancelled ? "true" : "false"}] failures [::BoomFlowPlugin::jsonArray $failures] \
            message [::BoomFlowPlugin::jsonString $message]]
        if {$combined} {lappend fields items [::BoomFlowPlugin::jsonArray $items]}
        return [::BoomFlowPlugin::jsonObject $fields]
    }

    proc inspectSelection {{argsKv {}} {ctx {}}} {
        if {[catch {
            if {[llength [info commands ::BoomFlowCapture::ensureModuleLoaded]]} {
                ::BoomFlowCapture::ensureModuleLoaded nc_annotation
            }
            set fields {}
            foreach {key value} $argsKv {
                switch -- $key {
                    ncPrefix - customPropName - customPropValue {
                        lappend fields $key [::BoomFlowPlugin::jsonString $value]
                    }
                    customPropEnabled {
                        if {![string is boolean -strict $value]} {error "Expected a boolean for $key."}
                        lappend fields $key [expr {$value ? "true" : "false"}]
                    }
                    default {error "Unknown selection inspection argument."}
                }
            }
            set result [::BoomFlowCapture::inspectSelectedPartsJson [::BoomFlowPlugin::jsonObject $fields]]
        } message]} {
            return [::BoomFlowPlugin::err NC_INSPECT_FAILED $message]
        }
        return [::BoomFlowPlugin::ok $result]
    }

    proc runMarks {{argsKv {}} {ctx {}}} {
        set action mark
        set width MID
        if {[catch {llength $argsKv} count] || $count % 2 != 0} {
            return [::BoomFlowPlugin::err INVALID_ARGS "Expected a key-value argument list."]
        }
        array set seen {}
        set formAnnotation {}
        foreach {key value} $argsKv {
            if {[info exists seen($key)]} {
                return [::BoomFlowPlugin::err INVALID_ARGS "Duplicate NC mark argument."]
            }
            set seen($key) 1
            switch -- $key {
                action - width - annotation {set $key $value}
                valuePrefix - greyPart - customPropEnabled - customPropName - customPropValue - customPropClearMode - customPropClearValue {
                    lappend formAnnotation $key $value
                }
                default {return [::BoomFlowPlugin::err INVALID_ARGS "Unknown NC mark argument."]}
            }
        }
        if {[lsearch -exact {mark clear toggle} $action] < 0 || [lsearch -exact {OFF THIN MID THICK} $width] < 0} {
            return [::BoomFlowPlugin::err INVALID_ARGS "Invalid NC action or cross width."]
        }
        set config {}
        if {[llength $formAnnotation]} {
            if {[info exists annotation]} {
                return [::BoomFlowPlugin::err INVALID_ARGS "Use either form fields or the annotation object, not both."]
            }
            if {[catch {markAnnotationConfig $formAnnotation {}} config]} {
                return [::BoomFlowPlugin::err INVALID_ARGS $config]
            }
        } elseif {[info exists annotation] && [catch {markAnnotationConfig $annotation $ctx} config]} {
            return [::BoomFlowPlugin::err INVALID_ARGS $config]
        }
        if {[catch {markSelection $action $width $config} result]} {
            return [::BoomFlowPlugin::err NC_MARK_FAILED $result]
        }
        return [::BoomFlowPlugin::ok $result]
    }
}
