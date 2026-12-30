# BoomFlow SDK v1. No host actions on source. No raw handles leave Capture.
namespace eval ::BoomFlowPlugin::zanford_capture_quick_drc {
    variable rows
    variable names
    variable active
    variable state
    proc str {s} {return [::BoomFlowPlugin::jsonString $s]}
    proc obj {pairs} {return [::BoomFlowPlugin::jsonObject $pairs]}
    proc arr {l} {return [::BoomFlowPlugin::jsonArray $l]}
    proc null {v} {return [::BoomFlowCapture::isNullLike $v]}
    proc name {o} {return [::BoomFlowCapture::tryGetObjectName $o]}
    proc check {} {if {[::BoomFlowPlugin::shouldCancel]} {error "Cancelled"}}
    proc point {pt} {
        if {[null $pt]} {error "Invalid point"}
        return [arr [list [DboTclHelper_sGetCPointX $pt] [DboTclHelper_sGetCPointY $pt]]]
    }
    proc design {} {
        set d ""
        if {[info exists ::DboSession_s_pDboSession] && [llength [info procs ::BoomFlowCapture::getActiveDesignObject]] > 0} {
            set st [::BoomFlowCapture::getSharedDboState]
            catch {set d [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $st]}
        }
        if {[null $d] && [llength [info commands GetActivePMDesign]] > 0} {
            catch {set d [GetActivePMDesign]}
        }
        if {[null $d] || [name $d] eq ""} {error "Select an active DSN"}
        return $d
    }
    proc readFlag {json key} {
        if {[regexp [format {"%s"\s*:\s*"?([01])} $key] $json ignore value]} {return $value}
        return -1
    }
    proc netIndex {sch st} {
        variable names
        set group [name $sch]
        set it [$sch NewNetsIter $st]
        if {[null $it]} {return}
        set rc [catch {
            while {![null [set n [$it NextNet $st]]]} {
                check
                set ports [$n NewPortInstsIter $st]
                if {[null $ports]} continue
                set label [name $n]
                set failed [catch {
                    while {![null [set pin [$ports NextPortInst $st]]]} {
                        set names([list $group [$pin GetId $st]]) $label
                    }
                } why]
                catch {delete_DboSchematicNetPortInstsIter $ports}
                if {$failed} {error $why}
            }
        } why]
        catch {delete_DboSchematicNetsIter $it}
        if {$rc} {error $why}
    }
    proc wires {page st} {
        set it [$page NewWiresIter $st]
        if {[null $it]} {return null}
        set lines {}
        set rc [catch {
            while {![null [set w [$it NextWire $st]]]} {
                check
                set line [list [point [$w GetStartPoint $st]]]
                set count [$w GetPointCount $st]
                for {set i 0} {$i<$count} {incr i} {
                    lappend line [point [$w GetPoint $i $st]]
                }
                lappend line [point [$w GetEndPoint $st]]
                lappend lines [arr $line]
            }
        } why]
        catch {delete_DboPageWiresIter $it}
        if {$rc} {error $why}
        return [arr $lines]
    }
    proc part {kv} {
        variable active
        variable state
        variable names
        variable rows
        array set a $kv
        check
        set st $state
        set pins {}
        set origin null
        set pkg ""
        set failed [catch {
            if {$a(occId) eq ""} {error "No occurrence"}
            set occ [::BoomFlowCapture::getOccurrenceById $active $a(occId) $st]
            if {[null $occ]} {error "Invalid occurrence"}
            set item [::BoomFlowCapture::getPartInstFromOccurrence $occ $st]
            if {[null $item] || [$item GetId $st] ne $a(objectId)} {error "Stale occurrence"}
            set origin [point [$item GetLocation $st]]
            set pkg [::BoomFlowCapture::tryGetPartEffectiveProp $item $occ {"Source Package" "Part Name"}]
            set it [$item NewPinsIter $st]
            if {[null $it]} {error "No pin iterator"}
            set interrupted [catch {
                while {![null [set p [$it NextPin $st]]]} {
                    check
                    set nc [$p GetIsNoConnect $st]
                    if {![$st OK] || ![string is boolean -strict $nc]} {error "No pin state"}
                    set conn [$p GetNet $st]
                    set kind connected
                    if {$conn eq "NULL" && [$p GetWire $st] eq "NULL"} {
                        set kind open
                        if {$nc} {
                            set kind nc
                        } elseif {[$p GetPinType $st] == $::DboValue_POWER && ![$p GetIsVisible $st]} {
                            set kind implicit
                        }
                    } elseif {[null $conn] && $conn ne "NULL"} {error "Invalid net"}
                    set number [::BoomFlowCapture::tryGetTextByMethod $p GetPinNumber]
                    set key [list $a(schematicName) [$p GetId $st]]
                    set label ""
                    if {[info exists names($key)]} {set label $names($key)}
                    lappend pins [obj [list number [str $number] pos [point [$p GetOffsetHotSpot $st]] state [str $kind] net [str $label]]]
                }
                if {[$item GetPinCount $st] != [llength $pins]} {error "Partial pin scan"}
            } why]
            catch {delete_DboPartInstPinsIter $it}
            if {$interrupted} {error $why}
        } why]
        if {$failed} {set pins {}}
        set fields [list pins [arr $pins] origin $origin partName [str $pkg] incomplete $failed]
        foreach key {occId objectId schOccId rawPageName pageName schematicName hierPath refdes value footprint} {
            lappend fields $key [str $a($key)]
        }
        lappend rows [obj $fields]
        return ""
    }
    proc scan {params} {
        variable active
        variable state
        variable names
        variable rows
        set active [design]
        set state [::BoomFlowCapture::getSharedDboState]
        set rows {}
        catch {unset names}
        set sheets {}
        set code [catch {
            foreach s [::BoomFlowCapture::collectDesignSchematicObjects $active $state] {
                check
                netIndex $s $state
                foreach p [::BoomFlowCapture::collectSchematicPageObjects $s $state] {
                    set lines null
                    if {[catch {wires $p $state} lines]} {set lines null}
                    lappend sheets [obj [list schematicName [str [name $s]] rawPageName [str [name $p]] wires $lines]]
                }
            }
            ::BoomFlowPlugin::withParts ::BoomFlowPlugin::zanford_capture_quick_drc::part
            check
            set settings ""
            catch {set settings [capGetDRCConfigData]}
            set online -1
            catch {set online [capIsOnlineDrcEnabled]}
            set result [obj [list path [str [name $active]] parts [arr $rows] sheets [arr $sheets] online $online \
                batchPins [readFlag $settings RunElectricRuleFloatingPins] onlinePins [readFlag $settings RunElectricRuleFloatingPinsOnline] \
                electrical [readFlag $settings RunElectricalRules]]]
        } why]
        set active ""
        set state ""
        set rows {}
        catch {unset names}
        if {$code} {return [::BoomFlowPlugin::err "SCAN_FAILED" $why]}
        return [::BoomFlowPlugin::ok $result]
    }
    proc launch {path} {
        if {[name [design]] eq $path} {Menu "PCB::Design Rules Check"}
    }
    proc config {params} {
        array set a $params
        if {[name [design]] ne $a(path)} {error "Design changed"}
        if {$a(action) eq "dialog"} {
            after 160 [list ::BoomFlowPlugin::zanford_capture_quick_drc::launch $a(path)]
            return [::BoomFlowPlugin::ok]
        }
        set before [capGetDRCConfigData]
        set edited $before
        set online [capIsOnlineDrcEnabled]
        foreach {k field} {batchPins RunElectricRuleFloatingPins onlinePins RunElectricRuleFloatingPinsOnline online RunOnlineRules} {
            if {![info exists a($k)]} continue
            if {$a($k) ne "0" && $a($k) ne "1"} {error "Invalid DRC flag"}
            if {![regsub [format {("%s"\s*:\s*")[01]"} $field] $edited [format {\1%s"} $a($k)] edited]} {
                error "DRC setting unavailable"
            }
        }
        if {[catch {
            capSaveDRCConfigData $edited
            if {[info exists a(online)]} {capUpdateOnlineDrcState $a(online)}
            set saved [capGetDRCConfigData]
            foreach k {RunElectricRuleFloatingPins RunElectricRuleFloatingPinsOnline RunOnlineRules} {
                if {[readFlag $saved $k] != [readFlag $edited $k]} {error "DRC setting did not persist"}
            }
        } msg]} {
            catch {capSaveDRCConfigData $before}
            catch {capUpdateOnlineDrcState $online}
            error $msg
        }
        return [::BoomFlowPlugin::ok]
    }
    proc pageName {sch page value} {
        if {[llength [info procs ::BoomFlowCapture::makeUntrackedCString]] > 0} {
            set csPair [::BoomFlowCapture::makeUntrackedCString $value]
            set cs [lindex $csPair 0]
            set csOwned [lindex $csPair 1]
            set rc [catch {$sch Rename $page $cs} err]
            if {[llength [info procs ::BoomFlowCapture::deleteUntrackedCString]] > 0} {
                ::BoomFlowCapture::deleteUntrackedCString $cs $csOwned
            }
            if {$rc} {error $err}
        } else {
            set cs [DboTclHelper_sMakeCString $value]
            $sch Rename $page $cs
        }
        if {[name $page] ne $value} {error "Page rename readback mismatch"}
    }
    proc rename {params} {
        array set a $params
        set d [design]
        if {[name $d] ne $a(path)} {error "Design changed"}
        set st [::BoomFlowCapture::getSharedDboState]
        set todo {}
        foreach sch [::BoomFlowCapture::collectDesignSchematicObjects $d $st] {
            foreach page [::BoomFlowCapture::collectSchematicPageObjects $sch $st] {
                set key [list [name $sch] [name $page]]
                set pages($key) [list $sch $page]
                set occupied([string toupper $key]) 1
            }
        }
        foreach row [::BoomFlowPlugin::jsonParse $a(changes)] {
            check
            unset -nocomplain r
            array set r $row
            set key [list $r(folder) $r(old)]
            set dst [string toupper [list $r(folder) $r(next)]]
            if {![info exists pages($key)] || [info exists seen($key)] || [info exists targets($dst)] ||
                ![regexp {^[[:alnum:]_ -]{1,63}$} $r(next)] || [string trim $r(next)] ne $r(next)} {error "Invalid page target"}
            set seen($key) 1
            set targets($dst) 1
            unset occupied([string toupper $key])
            lappend todo [list $key $r(next)]
        }
        foreach dst [array names targets] {if {[info exists occupied($dst)]} {error "Page already exists"}}
        set undo {}
        set i 0
        if {[catch {
            foreach pass {1 2} {
                foreach row $todo {
                    check
                    set key [lindex $row 0]
                    set sch [lindex $pages($key) 0]
                    set page [lindex $pages($key) 1]
                    set next [lindex $row 1]
                    if {$pass==1} {
                        set next "ZANFORD_TEMP_[incr i]"
                        while {[info exists pages([list [name $sch] $next])] || [info exists targets([string toupper [list [name $sch] $next]])]} {
                            set next "ZANFORD_TEMP_[incr i]"
                        }
                    }
                    set prior [name $page]
                    pageName $sch $page $next
                    set undo [linsert $undo 0 [list $sch $page $prior]]
                }
            }
        } why]} {
            set failed 0
            foreach row $undo {
                if {[catch {pageName [lindex $row 0] [lindex $row 1] [lindex $row 2]}]} {incr failed}
            }
            error "$why. Undo failures: $failed"
        }
        return [::BoomFlowPlugin::ok [obj [list count [llength $todo]]]]
    }
}
