# BoomFlow SDK v1. No host actions on source. No raw handles leave Capture.
namespace eval ::BoomFlowPlugin::zanford_schematic_quick_tools {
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
    proc drcRevision {raw} {
        return [format "%08x" [zlib crc32 [encoding convertto utf-8 $raw]]]
    }

    proc drcMatrixKeys {} {
        return {IN_PIN IO_PIN OUT_PIN OC_PIN PAS_PIN HIZ_PIN OE_PIN IN_PORT IO_PORT OUT_PORT OC_PORT PAS_PORT HIZ_PORT OE_PORT DBGLOBAL UNCONNECTED}
    }

    proc drcMatrixJson {matrix} {
        set keys [drcMatrixKeys]
        if {[dict size $matrix] != 16} {error "Expected a 16 x 16 ERC matrix"}
        set index 0
        set result {}
        foreach key $keys {
            set values [dict get $matrix $key]
            if {[llength $values] != 16} {error "Invalid ERC row $key"}
            set row {}
            foreach value $values column $keys {
                if {$value ni {- W E} || $value ne [lindex [dict get $matrix $column] $index]} {
                    error "Invalid or asymmetric ERC cell $key / $column"
                }
                lappend row [str $value]
            }
            lappend result $key [arr $row]
            incr index
        }
        return [obj $result]
    }

    proc drcEncodeConfig {config run} {
        set fields {}
        dict for {key value} $config {
            switch -- $key {
                DefaultERCMatrix - DoModal {continue}
                ERCMatrix {lappend fields $key [drcMatrixJson $value]}
                default {lappend fields $key [str $value]}
            }
        }
        lappend fields DoModal [str [expr {$run ? 1 : 3}]]
        return [obj $fields]
    }

    proc drcReportPath {value} {
        if {[file pathtype $value] ne "absolute" || ![string equal -nocase [file extension $value] .drc] ||
            [regexp {[\x00-\x1f"<>\?\*\|]} $value] || [string first : [string range $value 2 end]]>=0 ||
            [string length $value]>512} {
            error "Choose an absolute .DRC report path in an existing folder."
        }
        return [file nativename [file normalize $value]]
    }

    proc drcCheckField {key value previous} {
        set booleanFields {
            RunOnlineRules Scope Action Mode DRCMarkerForWarnings PreserveWaivedDRC ShowDRCOutput
            RunElectricalRules RunPhysicalRules RunSimulationRules RunCustomRules
            RunElectricalReports RunPhysicalReports RunElectricReportNetNames RunElectricReportOffGrid
            RunElectricReportPorts RunElectricReportMisleadingTapConnection
            RunPhysicalReportVisibleUnconnectedPowerPins RunPhysicalReportUnusedPartPkgs
            RunPhysicalReportInvalidRefdes RunPhysicalReportIdenticalPartRef
            RunElectricRuleSingleNodeNets RunElectricRuleNoDrivingSource RunElectricRuleDuplicateNetNames
            RunElectricRuleOffpage RunElectricRulePorts RunElectricRuleWires RunElectricRuleFloatingPins
            RunElectricRuleSingleNodeNetsOnline RunElectricRuleNoDrivingSourceOnline RunElectricRuleDuplicateNetNamesOnline
            RunElectricRuleOffpageOnline RunElectricRulePortsOnline RunElectricRuleWiresOnline RunElectricRuleFloatingPinsOnline
            RunPhysicalRulePwrPinVisibility RunPhysicalRulePCBFootprintProp RunPhysicalRuleNormalConvertSync
            RunPhysicalRulePinGroup RunPhysicalRuleHighSpeedProps RunPhysicalRuleMissingPinNumber
            RunPhysicalRuleDeviceZeroPins RunPhysicalRulePwrGndShort RunPhysicalRuleNamePropHierBlocks
            RunPhysicalRulePwrPinVisibilityOnline RunPhysicalRulePCBFootprintPropOnline RunPhysicalRuleNormalConvertSyncOnline
            RunPhysicalRulePinGroupOnline RunPhysicalRuleMissingPinNumberOnline RunPhysicalRuleDeviceZeroPinsOnline
            RunPhysicalRulePwrGndShortOnline RunPhysicalRuleNamePropHierBlocksOnline RunSimulationRuleModelLibPathOnline
        }
        if {$key in $booleanFields} {
            if {$value ni {0 1}} {error "Invalid DRC flag $key"}
        } else {
            switch -- $key {
                ShowDRCOutputType {
                    if {$value ni {1 2 3}} {error "Invalid output selection"}
                }
                ReportFileName {return [drcReportPath $value]}
                ERCMatrix {drcMatrixJson $value}
                IgnoreWarnings {
                    set allow {1589 1590 1594 1595 1600 1602 1603 1608 1609 1610 1611 1612 1613 1626 1629 1632 1638 1829 1830 1831}
                    foreach code [split $value ";"] {
                        if {![regexp {^ORCAP-([0-9]+)$} $code _ n] || ($n ni $allow && $code ni [split $previous ";"])} {
                            error "Unsupported DRC exception"
                        }
                    }
                }
                CustomElectricalDRC - CustomPhysicalDRC {
                    set names {capInvalidPinNumber_capRunDrc capPhysicalShortedPackShort_capRunDrc}
                    if {$key eq "CustomElectricalDRC"} {
                        set names {capDevicePinMismatch_capRunDrc capHangingWires_capRunDrc capOverlapWires_capRunDrc
                                   capPartReferencePrefixMismatch_capRunDrc capPortPinMismatch_capRunDrc capShortedDiscretePart_capRunDrc}
                    }
                    foreach name [split $value ,] {
                        if {$name ni $names && $name ni [split $previous ,]} {error "Unknown custom DRC rule"}
                    }
                }
                default {error "Unsupported DRC setting $key"}
            }
        }
        return $value
    }

    proc drcPrepare {params raw} {
        package require json
        set request [::json::json2dict $params]
        if {![dict exists $request expectedPath] || [dict get $request expectedPath] ne [name [design]] ||
            ![dict exists $request revision] || [dict get $request revision] ne [drcRevision $raw]} {
            error "Capture DRC settings changed. Reload and review the settings."
        }
        set current [::json::json2dict $raw]
        if {[dict exists $current DesignPath] && ![string equal -nocase [file normalize [dict get $current DesignPath]] [file normalize [name [design]]]]} {error "Settings belong to another design"}
        set patch [dict get $request settings]
        dict for {key value} $patch {
            if {![dict exists $current $key]} {error "Capture does not support $key"}
            dict set current $key [drcCheckField $key $value [dict get $current $key]]
        }
        return [list $current [dict keys $patch]]
    }

    proc drcSave {params raw} {
        lassign [drcPrepare $params $raw] cfg edited
        if {![llength $edited]} {return $raw}
        set oldOnline [capIsOnlineDrcEnabled]
        try {
            capSaveDRCConfigData [drcEncodeConfig $cfg 0]
            if {"RunOnlineRules" in $edited} {capUpdateOnlineDrcState [dict get $cfg RunOnlineRules]}
            set updated [capGetDRCConfigData]
            set actual [::json::json2dict $updated]
            foreach key $edited {
                set value [dict get $cfg $key]
                set check [dict get $actual $key]
                if {$key eq "ERCMatrix"} {
                    set value [drcMatrixJson $value]
                    set check [drcMatrixJson $check]
                } elseif {$key eq "ReportFileName"} {
                    set value [string tolower [file normalize $value]]
                    set check [string tolower [file normalize $check]]
                } elseif {$key in {CustomElectricalDRC CustomPhysicalDRC}} {
                    set check [string trim $check ,]
                }
                if {$value ne $check} {error "Capture rejected $key"}
            }
            if {"RunOnlineRules" in $edited && [capIsOnlineDrcEnabled] != [dict get $cfg RunOnlineRules]} {
                error "Capture did not apply the online DRC state."
            }
            return $updated
        } on error {message} {
            if {[catch {capSaveDRCConfigData $raw; capUpdateOnlineDrcState $oldOnline}]} {
                error "$message. Check DRC settings in Capture, rollback failed."
            }
            error "$message. Previous settings restored."
        }
    }


    proc paletteKeys {} {
        return {
            Background Grid Wire Bus Junction {Part Body} {Part Body Rectangle}
            Pin {Pin Name} {Pin Number} {Part Reference} {Part Value} Power
            {Power Text} {Comment Graphics} {Comment Text} Alias {Display Property}
            {Off-Page Connector} {Off-Page Connector Text} {Hierarchical Port}
            {Hierarchical Port Text} {Hierarchical Block} {Hierarchical Block Name}
            {Hierarchical Block Port} {Title Block} {Title Text} {No Connect}
            Selection {Connection Square} {DRC Marker}
        }
    }

    proc paletteRgb {value} {
        if {![regexp -nocase {^RGB\(\s*(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\)} $value _ r g b]} {return ""}
        if {$r>255 || $g>255 || $b>255} {return ""}
        return [format "#%02x%02x%02x" $r $g $b]
    }

    proc paletteRead {slot} {
        if {$slot ni {Light Dark Legacy}} {error "Unsupported Capture canvas theme"}
        set colors {}
        foreach key [paletteKeys] {
            set raw [getProfileString "$slot Colors" $key ""]
            if {[paletteRgb $raw] ne ""} {dict set colors $key $raw}
        }
        return $colors
    }

    proc paletteActual {} {
        package require json
        set all [dict get [::json::json2dict [capGetPreferenceJson]] Color]
        set colors {}
        foreach key [paletteKeys] {
            if {![dict exists $all $key]} continue
            set value [paletteRgb [dict get $all $key]]
            if {$value ne ""} {dict set colors $key $value}
        }
        return $colors
    }

    proc paletteToken {slot colors} {
        return [format "%08x" [zlib crc32 [encoding convertto utf-8 [list [string tolower [file normalize [GetIniPath]]] $slot $colors]]]]
    }

    proc paletteWrite {slot values} {
        if {$slot ni {Light Dark Legacy}} {error "Invalid canvas theme"}
        foreach key [paletteKeys] {
            if {![dict exists $values $key]} continue
            set raw [dict get $values $key]
            if {![regexp -nocase {^RGB\([0-9, ]+\),\s*(TRUE|FALSE|1|0)\s*$} $raw] || [paletteRgb $raw] eq ""} {
                error "Invalid colour or print flag for $key"
            }
            writeProfileString "$slot Colors" $key $raw
            if {[getProfileString "$slot Colors" $key ""] ne $raw} {error "Could not save $key"}
        }
    }

    proc paletteReplace {old hex} {
        if {![regexp {^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$} $hex _ rs gs bs]} {
            error "Invalid colour"
        }
        set rgb [format "RGB(%d, %d, %d)" [::scan $rs %x] [::scan $gs %x] [::scan $bs %x]]
        return [regsub -nocase {^RGB\([^)]*\)} $old $rgb]
    }

    proc paletteReload {slot settings pref} {
        # Leave the target slot before loading its new RGB values. 17.4 otherwise
        # reuses stale colours even though getProfileString reports the new ones.
        set standby [expr {$slot eq "Legacy" ? "Light" : "Legacy"}]
        orSetCanvasTheme $standby
        dict for {theme colors} $settings {paletteWrite $theme $colors}
        if {![COrCapIniLoader_loadINI [GetIniPath]]} {error "Capture could not reload its profile"}
        orSetCanvasTheme $slot
        if {[getProfileString Preferences CanvasTheme ""] ne $pref} {writeProfileString Preferences CanvasTheme $pref}
        catch {ZoomRedraw}
        set actual [paletteActual]
        if {[orGetCanvasTheme] ne $slot} {error "Capture did not activate the requested theme"}
        if {[dict exists $settings $slot]} {
            dict for {key value} [dict get $settings $slot] {
                if {![dict exists $actual $key] || [dict get $actual $key] ne [paletteRgb $value]} {
                    error "Capture did not refresh $key"
                }
            }
        }
    }



    proc paletteInfo {} {
        set slot [orGetCanvasTheme]
        if {$slot ni {Light Dark Legacy}} {error "Unsupported canvas"}
        set actual [paletteActual]
        set colors {}
        dict for {key value} $actual {lappend colors $key [str $value]}
        set banks {}
        foreach theme {Light Dark Legacy} {
            set values {}
            dict for {key raw} [paletteRead $theme] {lappend values $key [str [paletteRgb $raw]]}
            lappend banks $theme [obj $values]
        }
        set pref [getProfileString Preferences CanvasTheme ""]
        set writable 1
        foreach cmd {writeProfileString COrCapIniLoader_loadINI orSetCanvasTheme} {
            if {![llength [info commands ::$cmd]]} {set writable 0}
        }
        return [obj [list colors [obj $colors] banks [obj $banks] slot [str $slot] preference [str $pref] \
            writable $writable profile [str [paletteToken profile {}]] revision [str [paletteToken $slot $actual]]]]
    }

    proc paletteApply {request} {
        package require json
        set options [::json::json2dict $request]
        set slot [dict get $options slot]
        set pref [dict get $options preference]
        set current [orGetCanvasTheme]
        set oldPref [getProfileString Preferences CanvasTheme ""]
        if {$slot ni {Light Dark Legacy} || $pref ni {Light Dark Legacy ""}} {error "Invalid theme"}
        if {[dict get $options revision] ne [paletteToken $current [paletteActual]]} {error "Palette changed; reload first"}
        set pending {}
        set rollback {}
        dict for {theme changes} [dict get $options banks] {
            if {$theme ni {Light Dark}} {error "Unexpected canvas slot"}
            set old [paletteRead $theme]
            foreach key [paletteKeys] {
                if {![dict exists $old $key] || ![dict exists $changes $key]} continue
                set before [dict get $old $key]
                set color [dict get $changes $key]
                dict set pending $theme $key [paletteReplace $before $color]
                dict set rollback $theme $key $before
            }
        }
        check
        if {[catch {paletteReload $slot $pending $pref} msg]} {
            if {[catch {paletteReload $current $rollback $oldPref}]} {error "$msg; rollback failed"}
            error "$msg; prior colors restored"
        }
        return [::BoomFlowPlugin::ok [paletteInfo]]
    }

    proc blocks {pg st} {
        set result {}
        foreach item [::BoomFlowCapture::getPartObjectsFromContainer $pg $st quicktools 0 0] {
            check
            if {![::BoomFlowCapture::isHierarchicalBlockPart $item $st]} continue
            set ref [::BoomFlowCapture::tryGetTextByMethod $item GetReferenceDesignator]
            if {$ref eq ""} {set ref [name $item]}
            set child [::BoomFlowCapture::tryGetTextByMethod $item GetImplementationName]
            set pins {}
            set it [$item NewPinsIter $st]
            if {![null $it]} {
                try {
                    while {![null [set pin [$it NextPin $st]]]} {
                        check
                        set pn [::BoomFlowCapture::tryGetTextByMethod $pin GetPinName]
                        if {$pn eq ""} {set pn [name $pin]}
                        lappend pins [obj [list name [str $pn] pos [point [$pin GetOffsetHotSpot $st]]]]
                    }
                } finally {catch {delete_DboPartInstPinsIter $it}}
            }
            lappend result [obj [list label [str $ref] schematic [str $child] pins [arr $pins]]]
        }
        return [arr $result]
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
        set material {}
        set failed [catch {
            if {$a(occId) eq ""} {error "No occurrence"}
            set occ [::BoomFlowCapture::getOccurrenceById $active $a(occId) $st]
            if {[null $occ]} {error "Invalid occurrence"}
            set item [::BoomFlowCapture::getPartInstFromOccurrence $occ $st]
            if {[null $item] || [$item GetId $st] ne $a(objectId)} {error "Stale occurrence"}
            set origin [point [$item GetLocation $st]]
            set pkg [::BoomFlowCapture::tryGetPartEffectiveProp $item $occ {"Source Package" "Part Name"}]
            foreach {key aliases} {
                code {"Part Number" EPN} maker {Manufacturer} mpn {MPN "Manufacturer PN" "Manufacturer Part Number"}
                tolerance {Tolerance} rating {"Rated Voltage" Rated_Voltage} variant {Variant}
                dnp {DNP} nc {NC}
            } {
                set v [::BoomFlowCapture::tryGetPartEffectiveProp $item $occ $aliases]
                if {$v ne ""} {lappend material $key [str $v]}
            }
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
                    set pinLabel [::BoomFlowCapture::tryGetTextByMethod $p GetPinName]
                    lappend pins [obj [list name [str $pinLabel] number [str $number] pos [point [$p GetOffsetHotSpot $st]] state [str $kind] net [str $label]]]
                }
                if {[$item GetPinCount $st] != [llength $pins]} {error "Partial pin scan"}
            } why]
            catch {delete_DboPartInstPinsIter $it}
            if {$interrupted} {error $why}
        } why]
        if {$failed} {set pins {}}
        set fields [list material [obj $material] pins [arr $pins] origin $origin partName [str $pkg] incomplete $failed]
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
                    if {[catch {blocks $p $state} groups]} {set groups {[]}}
                    lappend sheets [obj [list blocks $groups schematicName [str [name $s]] rawPageName [str [name $p]] wires $lines]]
                }
            }
            ::BoomFlowPlugin::withParts ::BoomFlowPlugin::zanford_schematic_quick_tools::part
            check
            set settings ""
            catch {set settings [capGetDRCConfigData]}
            set online -1
            catch {set online [capIsOnlineDrcEnabled]}
            set config null
            if {$settings ne "" && ![catch {package require json; ::json::json2dict $settings}]} {
                set config [string map [list "\r" "" "\n" ""] $settings]
            }
            if {[catch {paletteInfo} colors]} {set colors null}
            set result [obj [list config $config revision [str [drcRevision $settings]] palette $colors path [str [name $active]] parts [arr $rows] sheets [arr $sheets] online $online \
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
        if {$a(action) eq "palette"} {return [paletteApply $a(options)]}
        set pm [GetActivePMDesign]
        if {[null $pm] || ![string equal -nocase [file normalize [name $pm]] [file normalize $a(path)]]} {
            error "Activate the matching project before editing DRC options"
        }
        if {$a(action) in {settings run}} {
            check
            set saved [drcSave $a(options) [capGetDRCConfigData]]
            if {$a(action) eq "run"} {
                if {[readFlag $saved Action] != 0} {error "Marker removal must be initiated in Capture"}
                after 160 [list ::BoomFlowPlugin::zanford_schematic_quick_tools::launch $a(path)]
            }
            return [::BoomFlowPlugin::ok [obj [list config [string map [list "\r" "" "\n" ""] $saved] revision [str [drcRevision $saved]]]]]
        }
        if {$a(action) ne "flags"} {error "Unknown option"}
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
