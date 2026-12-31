namespace eval ::BoomFlowPlugin::fyqflow_capture_nc_variant_bom {
    variable variantScriptDir [file dirname [info script]]

    proc _variantCheckpoint {} {
        if {[::BoomFlowPlugin::shouldCancel]} {
            return -code error -errorcode CANCELLED "Variant/BOM sync cancelled"
        }
    }

    proc _variantRequireObject {object description} {
        if {$object eq "" || $object eq "NULL" || $object eq "0"} {
            error "$description is unavailable"
        }
        return $object
    }

    proc _variantActiveDesign {} {
        if {![catch {set design [GetActivePMDesign]}] && $design ne "" && $design ne "NULL" && $design ne "0"} {
            return $design
        }
        if {![info exists ::DboSession_s_pDboSession]} { error "Active Capture design is unavailable" }
        set session [_variantRequireObject $::DboSession_s_pDboSession "Capture session"]
        if {[llength [info commands DboSession]]} { catch {DboSession -this $session} }
        if {![catch {set design [$session GetActiveDesign]}] && ![::BoomFlowCapture::isNullLike $design]} {
            return $design
        }
        set state [::BoomFlowCapture::getSharedDboState]
        if {![catch {set design [$session GetActiveDesign $state]}] && ![::BoomFlowCapture::isNullLike $design]} {
            return $design
        }
        # Never infer the target from the first of several open designs.
        foreach {rc iter} [::BoomFlowCapture::invokeMethodWithOptionalStatus $session NewDesignsIter $state] break
        if {$rc || [::BoomFlowCapture::isNullLike $iter]} { error "Active Capture design is unavailable" }
        set failed [catch {
            foreach {rc design} [::BoomFlowCapture::invokeMethodWithOptionalStatus $iter NextDesign $state] break
            if {$rc || [::BoomFlowCapture::isNullLike $design]} { error "Active Capture design is unavailable" }
            foreach {rc other} [::BoomFlowCapture::invokeMethodWithOptionalStatus $iter NextDesign $state] break
            if {$rc || ![::BoomFlowCapture::isNullLike $other]} { error "Ambiguous Capture design" }
        } message]
        if {[catch {delete_DboSessionDesignsIter $iter}]} { catch {$iter -delete} }
        if {$failed} { error $message }
        return $design
    }

    proc _variantCheckStatus {result description} {
        # Some CIS mutators return void; verify their effect separately.
        if {$result eq ""} { return }
        set ok [$result OK]
        $result -delete
        if {!$ok} { error "$description failed" }
    }

    proc _variantCheckCisWrite {result description} {
        # CIS writes can return a scalar success flag instead of a DboState handle.
        if {$result eq "0"} { error "$description failed" }
        if {$result eq "1"} { return }
        _variantCheckStatus $result $description
    }

    proc _variantDesignPath {design} {
        set buffer [DboTclHelper_sMakeCString]
        _variantCheckStatus [$design GetName $buffer] "Reading the active design path"
        set designPath [DboTclHelper_sGetConstCharPtr $buffer]
        if {[file pathtype $designPath] ne "absolute" ||
            ![string equal -nocase [file extension $designPath] .dsn] || ![file isfile $designPath]} {
            error "The active design must be saved to a DSN file first"
        }
        return [file normalize $designPath]
    }

    proc _variantPath {design outputPath} {
        set designDir [file dirname [_variantDesignPath $design]]
        if {[file pathtype $outputPath] ne "absolute" ||
            [regexp {[[:cntrl:]]} $outputPath] || [regexp {(^|[/\\])\.\.?($|[/\\])} $outputPath] ||
            [regexp {^[/\\]{2}[?.][/\\]} $outputPath] || [regexp {[/\\]$} $outputPath]} {
            error "Select an absolute CSV output path in the active design directory"
        }
        set tail [file tail $outputPath]
        if {![regexp -nocase {^[a-z0-9][a-z0-9._ -]{0,119}\.csv$} $tail] ||
            [regexp -nocase {^(con|prn|aux|nul|com[0-9]|lpt[0-9])([. ]|$)} $tail] ||
            [string index [file rootname $tail] end] eq " "} {
            error "Invalid CSV filename"
        }
        set outputDir [file normalize [file dirname $outputPath]]
        set same [string equal $designDir $outputDir]
        if {$::tcl_platform(platform) eq "windows"} {
            set same [string equal -nocase $designDir $outputDir]
        }
        if {!$same} { error "CSV output must be directly in the active design directory" }
        set path [file join $designDir $tail]
        if {[file exists $path] || ![catch {file type $path}]} {
            error "CSV output already exists; choose a new filename"
        }
        return $path
    }

    proc _variantIds {native {interruptible 1}} {
        set result {}
        set n [CISTclHelper_sGetCUIntArraySize $native]
        for {set i 0} {$i < $n} {incr i} {
            if {$interruptible && $i % 64 == 0} { _variantCheckpoint }
            set id [CISTclHelper_sGetUInt $native $i]
            if {$id eq "0"} { continue }
            if {![regexp {^[1-9][0-9]*$} $id]} {
                error "Invalid CIS occurrence ID '$id' at index $i of $n in [lindex [info level -1] 0]"
            }
            lappend result $id
        }
        return [lsort -unique -integer $result]
    }

    proc _variantNativeIds {ids} {
        set native [CISTclHelper_sMakeCUIntArray]
        foreach id $ids { CISTclHelper_sAddToCUIntArray $native $id }
        return $native
    }

    proc _variantBomMembers {bom name} {
        set native [CISTclHelper_sMakeCStringArray]
        $bom GetBomGroups $name $native
        set items {}
        set n [CISTclHelper_sGetCStringArraySize $native]
        for {set i 0} {$i < $n} {incr i} {
            lappend items [DboTclHelper_sGetConstCharPtr [CISTclHelper_sGetCString $native $i]]
        }
        return $items
    }

    proc _variantOwner {cis key} {
        set owner [$cis GetCoreDesignProp $key]
        if {$owner eq "" || $owner eq "NULL" || $owner eq "0"} { return "" }
        return [DboTclHelper_sGetConstCharPtr $owner]
    }

    proc _variantGroupParts {groups group {interruptible 1}} {
        set native [CISTclHelper_sMakeCUIntArray]
        $groups GetPartsFromGroup $group $native
        return [_variantIds $native $interruptible]
    }

    proc _variantReadProps {occ state extraKeys} {
        # The vendor's effective-property iterator distinguishes missing from an empty value.
        set name [DboTclHelper_sMakeCString]
        set value [DboTclHelper_sMakeCString]
        set propType [DboTclHelper_sMakeDboValueType]
        set editable [DboTclHelper_sMakeInt]
        array set props {}
        set iter [_variantRequireObject [$occ NewEffectivePropsIter $state] "Occurrence property iterator"]
        set rc [catch {
            while {1} {
                _variantCheckpoint
                set step [$iter NextEffectiveProp $name $value $propType $editable]
                set ok [$step OK]
                $step -delete
                if {!$ok} { break }
                set key [string tolower [DboTclHelper_sGetConstCharPtr $name]]
                if {[lsearch -exact {ncc value {pcb footprint} {part number} designator} $key] >= 0 ||
                    [lsearch -exact $extraKeys $key] >= 0} {
                    set text [DboTclHelper_sGetConstCharPtr $value]
                    if {[info exists props($key)] && $props($key) ne $text} {
                        error "Ambiguous effective schematic property: $key"
                    }
                    set props($key) $text
                }
            }
        } message]
        delete_DboEffectivePropsIter $iter
        if {$rc} { error $message }
        return [array get props]
    }

    proc _variantPartIdentity {part cis state refBuffer refPattern {filter {}}} {
        set occ [_variantRequireObject [DboOccurrenceToDboInstOccurrence $part] "Part occurrence"]
        if {[$occ IsPrimitive $state] != 1} {
            error "Hierarchical or non-primitive instance detected; only flat designs are supported"
        }
        set id [$occ GetId $state]
        if {![regexp {^[1-9][0-9]*$} $id]} { error "Invalid schematic occurrence ID" }
        _variantCheckStatus [$occ GetReference $refBuffer] "Reading the occurrence reference"
        set ref [string trim [DboTclHelper_sGetConstCharPtr $refBuffer]]
        if {[llength $filter] && [lsearch -exact $filter [string toupper $ref]] < 0} { return {} }
        if {![regexp -- $refPattern $ref]} {
            error "Unannotated or unsupported occurrence reference: $ref"
        }
        set cisOcc [_variantRequireObject [$cis GetPartOccForID [CISTclHelper_sGetUINTFromInt $id]] "CIS occurrence for $ref ($id)"]
        set rc [catch {
            set cisRef [_variantRequireObject [$cisOcc GetPartRefDes] "CIS reference for $ref"]
            set cisId [$cisOcc GetCaptureObjectId]
            set cisRefBuffer [DboTclHelper_sMakeCString [$cisRef GetRefDes]]
            set cisRefText [string trim [DboTclHelper_sGetConstCharPtr $cisRefBuffer]]
            set section ""
            if {![string equal -nocase $cisRefText $ref]} {
                set section [string toupper [string range $cisRefText [string length $ref] end]]
                set inst [_variantRequireObject [DboPartInstToDboPlacedInst [$occ GetPartInst $state]] "Placed part for $ref"]
                set pack [_variantRequireObject [$inst GetPackage $state] "Package for $ref"]
                set size [$pack GetSize $state]
                if {$size < 2 || ![string equal -nocase $cisRefText "$ref$section"] ||
                    ![regexp {^[A-Z]+$} $section]} {
                    set section ""
                } else {
                    set index 0
                    foreach letter [split $section ""] {
                        scan $letter %c code
                        set index [expr {$index * 26 + $code - 64}]
                        if {$index > $size} { set section ""; break }
                    }
                }
            }
            if {$cisId != $id || ($section eq "" && ![string equal -nocase $cisRefText $ref])} {
                if {![info exists size]} { set size unknown }
                error "CIS mapping mismatch (V1.0.0, package size=$size): schematic reference=<$ref>, occurrence ID=<$id>; CIS reference=<$cisRefText>, Capture object ID=<$cisId>"
            }
        } message]
        delete_CISInstOccurrence $cisOcc
        if {$rc} { error $message }
        return [list $occ $id $ref $section]
    }

    proc _variantReadPart {part cis state refBuffer extraKeys} {
        foreach {occ id ref section} [_variantPartIdentity $part $cis $state $refBuffer {^[A-Za-z_][A-Za-z0-9_]*[0-9][A-Za-z0-9_]*$}] break
        set inst [_variantRequireObject [$occ GetPartInst $state] "Part instance for $ref"]
        set placed [_variantRequireObject [DboPartInstToDboPlacedInst $inst] "Placed part for $ref"]
        set pack [_variantRequireObject [$placed GetPackage $state] "Package for $ref"]
        set packageSize [$pack GetSize $state]
        if {$packageSize < 1} { error "Invalid package size for $ref" }
        set actual [_variantReadProps $occ $state $extraKeys]
        array set props [list ncc "" value "" {pcb footprint} "" {part number} "" designator ""]
        array set props $actual
        set nc [string equal -nocase [string trim $props(ncc)] NC]
        set fields [list ${props(part number)} $props(value) ${props(pcb footprint)}]
        if {$section eq ""} { set section $props(designator) }
        return [list $id [string toupper $ref] $nc $fields $packageSize $section $actual]
    }

    proc _variantCollect {design cis {extraKeys {}} {forMarks 0} {filter {}}} {
        # capGenerateBOM.tcl traverses root INSTS; reject non-primitive children
        # rather than falling back to page scans that can miss repeated occurrences.
        set state [DboState]
        set iter ""
        set rc [catch {
            set root [_variantRequireObject [$design GetRootOccurrence $state] "Root schematic occurrence"]
            set iter [_variantRequireObject [$root NewChildrenIter $state $::IterDefs_INSTS] "Root occurrence iterator"]
            set refBuffer [DboTclHelper_sMakeCString]
            set parts {}
            while {1} {
                _variantCheckpoint
                set child [$iter NextOccurrence $state]
                if {$child eq "NULL"} { break }
                if {!$forMarks} {
                    lappend parts [_variantReadPart $child $cis $state $refBuffer $extraKeys]
                    continue
                }
                set identity [_variantPartIdentity $child $cis $state $refBuffer {^[A-Za-z0-9_.-]{1,48}$} $filter]
                if {![llength $identity]} { continue }
                foreach {occ id ref section} $identity break
                set ref [string toupper $ref]
                set part [_variantRequireObject [DboPartInstToDboPlacedInst [$occ GetPartInst $state]] "Placed part for $ref"]
                set page [_variantRequireObject [$part GetOwner] "Page for $ref"]
                set schematic [$page GetOwner]
                if {[DboLibToDboDesign [$schematic GetOwner]] ne $design || [info exists seen($id)] || [::BoomFlowCapture::getPartOccurrenceCount $part $state] != 1} {
                    error "Ambiguous or shared occurrence: $ref ($id)"
                }
                if {[llength $filter]} {
                    set pack [_variantRequireObject [$part GetPackage $state] "Package for $ref"]
                    set size [$pack GetSize $state]
                    if {$section eq ""} { set section [string toupper [::BoomFlowCapture::tryGetPropertyValue $occ {Designator}]] }
                    if {![info exists counts($ref)]} { set counts($ref) 0 }
                    incr counts($ref)
                    if {$size < 2 || $counts($ref) > $size ||
                        ([info exists sizes($ref)] && ($sizes($ref) != $size || $section eq "" ||
                        [info exists units($ref,)] || [info exists units($ref,$section)]))} {
                        error "Ambiguous package sections for $ref"
                    }
                    set sizes($ref) $size
                    set units($ref,$section) 1
                }
                set seen($id) 1
                lappend parts [list $id $ref $part $occ]
            }
            if {[llength $parts] == 0} { error "No supported mapped parts in the active design" }
        } message]
        if {$iter ne ""} { delete_DboOccurrenceChildrenIter $iter }
        $state -delete
        if {$rc} { error $message }
        return $parts
    }

    proc _variantCsvCell {value} {
        # Quoting alone does not prevent formulas in spreadsheet readers.
        if {[regexp {^([\t\r\n]|[[:space:]]*[-=+@])} $value]} { set value "'$value" }
        return "\"[string map [list \" \"\"] $value]\""
    }

    proc _variantCsvRows {parts {custom 0} {propertyNames {}}} {
        array set devices {}
        array set sections {}
        array set batches {}
        array set found {}
        set header {Status FittedQty DesignQty References}
        if {$custom} {
            set keys {}
            foreach name $propertyNames {
                lappend keys [string tolower $name]
                lappend header [_variantCsvCell $name]
            }
        } else {
            lappend header PartNumber Value Footprint
        }
        foreach part $parts {
            _variantCheckpoint
            foreach {id ref nc fields size section actual} $part break
            set columns $fields
            if {$custom} {
                array unset props
                array set props $actual
                set columns {}
                foreach key $keys {
                    if {[info exists props($key)]} {
                        set found($key) 1
                        lappend columns $props($key)
                    } else {
                        lappend columns ""
                    }
                }
            }
            set device [list $nc $fields $size $columns]
            if {[info exists devices($ref)]} {
                if {$size < 2 || $section eq "" || $device ne $devices($ref) ||
                    [lsearch -exact $sections($ref) ""] >= 0 ||
                    [lsearch -exact $sections($ref) $section] >= 0 || [llength $sections($ref)] >= $size} {
                    error "Duplicate reference or inconsistent package sections: $ref"
                }
            }
            set devices($ref) $device
            lappend sections($ref) $section
        }
        if {$custom} {
            foreach name $propertyNames {
                if {![info exists found([string tolower $name])]} {
                    error "Property not found in the active design: $name"
                }
            }
        }
        foreach ref [lsort -dictionary [array names devices]] {
            _variantCheckpoint
            foreach {nc fields size columns} $devices($ref) break
            lappend batches([linsert [concat $fields [list $columns]] 0 $nc]) $ref
        }
        set lines [list [join $header ,]]
        set mounted 0
        set notMounted 0
        foreach batch [lsort -ascii [array names batches]] {
            _variantCheckpoint
            set refs $batches($batch)
            set count [llength $refs]
            foreach {nc pn value fp columns} $batch break
            if {$nc} {
                incr notMounted $count
                continue
            }
            incr mounted $count
            set cells [list MOUNTED $count $count]
            foreach cell [linsert $columns 0 [join $refs { }]] {
                lappend cells [_variantCsvCell $cell]
            }
            lappend lines [join $cells ,]
        }
        return [list [join $lines \n] $mounted $notMounted]
    }

    proc _variantPreflight {cis groups bom variantName groupName ownerKey parts} {
        array set desired {}
        foreach part $parts {
            set id [lindex $part 0]
            if {[info exists desired($id)]} { error "Duplicate schematic occurrence ID: $id" }
            set desired($id) 1
        }
        set otherUsesCommon 0
        set nameBuffer [DboTclHelper_sMakeCString]
        set n [$bom GetBomCount]
        for {set i 0} {$i < $n} {incr i} {
            _variantCheckpoint
            $bom GetBomName $i $nameBuffer
            set name [DboTclHelper_sGetConstCharPtr $nameBuffer]
            set members [_variantBomMembers $bom $nameBuffer]
            if {[string equal -nocase $name $variantName]} {
                error "CIS variant already exists; choose a new name"
            } else {
                foreach member $members {
                    if {[string equal -nocase $member $groupName] ||
                        [string first [string tolower ${groupName}_] [string tolower $member]] == 0} {
                        error "Dedicated group is referenced by another variant: $name"
                    }
                    if {[string equal -nocase $member Common]} { set otherUsesCommon 1 }
                }
            }
        }
        set owner [_variantOwner $cis $ownerKey]
        set expectedOwner "fyqflow.capture-nc-variant-bom/v1:$variantName:$groupName"
        set groupFound 0
        set current {}
        set native [CISTclHelper_sMakeCUIntArray]
        $cis GetCommonParts $native
        set common [_variantIds $native]
        set inventory $common
        set n [$groups GetGroupCount]
        for {set i 0} {$i < $n} {incr i} {
            _variantCheckpoint
            set group [$groups GetGroupByIndex $i]
            set name [DboTclHelper_sGetConstCharPtr $group]
            set nsub [$groups GetSubGroupCount $group]
            if {[string equal -nocase $name $groupName]} {
                if {$groupFound || $name ne $groupName || $nsub != 0} {
                    error "Existing group is not the expected dedicated group: $name"
                }
                set groupFound 1
                set current [_variantGroupParts $groups $group]
                set inventory [concat $inventory $current]
            } elseif {$nsub == 0} {
                if {![string equal -nocase $name Common]} {
                    set inventory [concat $inventory [_variantGroupParts $groups $group]]
                }
            } else {
                for {set j 0} {$j < $nsub} {incr j} {
                    _variantCheckpoint
                    set subgroup [$groups GetSubGroupByIndex $group $j]
                    set native [CISTclHelper_sMakeCUIntArray]
                    $groups GetPartsFromSubGroup $group $subgroup $native
                    set inventory [concat $inventory [_variantIds $native]]
                }
            }
        }
        if {$owner ne "" && $owner ne $expectedOwner} {
            error "Conflicting CIS ownership marker: $variantName"
        }
        if {$groupFound} {
            if {$owner ne $expectedOwner} { error "Unverified existing CIS group: $groupName" }
            set updatedIds [CISTclHelper_sMakeCUIntArray]
            set updatedData [CISTclHelper_sMakeCStringArray]
            $groups GetUpdatedPartGroup [DboTclHelper_sMakeCString $groupName] $updatedIds $updatedData
            if {[CISTclHelper_sGetCUIntArraySize $updatedIds] || [CISTclHelper_sGetCStringArraySize $updatedData]} {
                error "Dedicated group contains manual CIS link overrides"
            }
        }
        set want [lsort -integer [array names desired]]
        set inventory [lsort -unique -integer $inventory]
        if {$inventory ne $want} {
            set missing {}
            set extra {}
            foreach id $inventory {
                set present($id) 1
                if {![info exists desired($id)]} { lappend extra $id }
            }
            # CIS may list only a subset of the sections of a physical package.
            foreach part $parts {
                _variantCheckpoint
                foreach {id ref nc fields size section} $part break
                if {[info exists present($id)]} { set represented($ref) 1 }
                set section [string toupper [string trim $section]]
                set signature [list $size $nc [lindex $fields 0] [lindex $fields 2]]
                if {![info exists package($ref)]} {
                    set package($ref) $signature
                    set count($ref) 0
                }
                incr count($ref)
                if {$size < 2 || $count($ref) > $size || $signature ne $package($ref) ||
                    ![regexp {^[A-Z]+$} $section] || [info exists unit($ref,$section)]} {
                    set ambiguous($ref) 1
                }
                if {![info exists ambiguous($ref)]} {
                    set position 0
                    foreach letter [split $section ""] {
                        scan $letter %c code
                        set position [expr {$position * 26 + $code - 64}]
                        if {$position > $size} { set ambiguous($ref) 1; break }
                    }
                }
                set unit($ref,$section) 1
            }
            set members {}
            foreach part $parts {
                foreach {id ref nc fields size section} $part break
                if {[info exists present($id)]} { lappend members $part; continue }
                if {[info exists represented($ref)] && ![info exists ambiguous($ref)]} { continue }
                if {$size > 1 && [regexp {^[A-Za-z]+$} $section]} { append ref $section }
                lappend missing "$ref#$id"
            }
            if {[llength $missing] || [llength $extra]} {
                error "Schematic and CIS occurrence coverage differ; sync is unsafe: counts=[llength $want],[llength $inventory]; missing=[llength $missing]:[join [lrange $missing 0 9] ,]; extra=[llength $extra]:[join [lrange $extra 0 9] ,];"
            }
            set want $inventory
            set parts $members
        }
        array set already {}
        foreach id $current { set already($id) 1 }
        set add {}
        foreach id $want { if {![info exists already($id)]} { lappend add $id } }
        if {$otherUsesCommon && [llength $add]} {
            foreach id $common {
                if {![info exists already($id)]} {
                    error "Adding parts would change the Common folder used by another CIS variant"
                }
            }
        }
        return [list $groupFound $add $want $expectedOwner $parts]
    }

    proc _variantApply {cis groups bom variant group ownerKey plan} {
        foreach {groupFound add want owner parts} $plan break
        set mounted {}
        set notMounted {}
        foreach part $parts {
            if {[lindex $part 2]} { lappend notMounted [lindex $part 0] } else { lappend mounted [lindex $part 0] }
        }
        set mountIds [_variantNativeIds $mounted]
        set ncIds [_variantNativeIds $notMounted]
        set addIds [_variantNativeIds $add]
        set ownerValue [DboTclHelper_sMakeCString $owner]
        _variantCheckpoint
        # Do not interrupt the native write/readback sequence partway through.
        if {!$groupFound} {
            $groups AddGroup $group
            if {[$groups IsGroupPressent $group] != 1} { error "Dedicated CIS group was not created" }
        }
        if {[llength $add]} { $groups AddPartsToGroup $group $addIds }
        if {[_variantGroupParts $groups $group 0] ne $want} { error "CIS group membership readback failed" }
        if {[llength $mounted]} { $groups SetGroupPartsAsStuffed $group $mountIds 1 }
        if {[llength $notMounted]} { $groups SetGroupPartsAsStuffed $group $ncIds 0 }
        $bom AddGroup $variant
        $bom AddGroupToBomVariant $variant $group
        set actualName [DboTclHelper_sMakeCString]
        set expectedName [DboTclHelper_sGetConstCharPtr $variant]
        set n [$bom GetBomCount]
        set matches 0
        for {set i 0} {$i < $n} {incr i} {
            $bom GetBomName $i $actualName
            if {[DboTclHelper_sGetConstCharPtr $actualName] eq $expectedName} { incr matches }
        }
        if {$matches != 1 || [_variantBomMembers $bom $variant] ne [list [DboTclHelper_sGetConstCharPtr $group]]} {
            error "CIS variant name or group readback failed"
        }
        foreach part $parts {
            set id [lindex $part 0]
            set stuffed [$groups IsPartStuffedGroup $group [CISTclHelper_sGetUINTFromInt $id]]
            if {$stuffed ne [expr {1 - [lindex $part 2]}]} { error "CIS fitted state readback failed for ID $id" }
        }
        if {!$groupFound && [_variantOwner $cis $ownerKey] eq ""} {
            _variantCheckCisWrite [$cis SetProp $ownerKey $ownerValue] "Writing CIS ownership marker"
        }
        if {[_variantOwner $cis $ownerKey] ne $owner} { error "CIS ownership marker readback failed" }
        # This is a persistent native save. Use only disposable design copies in live tests.
        _variantCheckCisWrite [$cis Save] "Saving CIS design"
    }

    proc _variantValidateName {name} {
        # CIS uses underscores to separate group and subgroup names.
        if {![regexp {^[A-Za-z][A-Za-z0-9-]{0,23}$} $name] || [string equal -nocase $name Common]} {
            error "Use a shared variant/group name starting with a letter, with up to 24 letters, digits or hyphens. Common is reserved."
        }
    }

    proc syncVariant {name design cis} {
        set variantName $name
        set groupName $name
        _variantCheckpoint
        set groups [_variantRequireObject [$cis GetGroupsContainer] "CIS groups"]
        set bom [_variantRequireObject [$cis GetBOMVariantContainer] "CIS BOM variants"]
        if {[_variantActive $cis] ne ""} { error "Capture did not confirm the core design; creation stopped" }
        set ownerKey [DboTclHelper_sMakeCString ${variantName}-OWNER]
        set parts [_variantCollect $design $cis]
        set plan [_variantPreflight $cis $groups $bom $variantName $groupName $ownerKey $parts]
        set variant [DboTclHelper_sMakeCString $variantName]
        set group [DboTclHelper_sMakeCString $groupName]
        _variantCheckpoint
        if {[_variantActiveDesign] ne $design} { error "Active design changed; refresh the variant list" }
        if {[_variantActive $cis] ne ""} { error "Active variant changed before creation" }
        if {[catch {
            _variantApply $cis $groups $bom $variant $group $ownerKey $plan
        } message]} {
            error "$message; inspect the dedicated CIS variant/group for partial changes"
        }
        return [::BoomFlowPlugin::jsonObject [list \
            variantName [::BoomFlowPlugin::jsonString $variantName] \
            groupName [::BoomFlowPlugin::jsonString $groupName]]]
    }

    proc _variantNames {bom} {
        set buffer [DboTclHelper_sMakeCString]
        set names {}
        set count [$bom GetBomCount]
        if {![string is integer -strict $count] || $count < 0} { error "Could not read the CIS variant count" }
        for {set i 0} {$i < $count} {incr i} {
            _variantCheckpoint
            $bom GetBomName $i $buffer
            set name [DboTclHelper_sGetConstCharPtr $buffer]
            if {$name eq "" || [lsearch -exact $names $name] >= 0} { error "Invalid CIS variant name" }
            lappend names $name
        }
        return $names
    }

    proc _variantActive {cis} {
        set active [DboTclHelper_sMakeCString]
        $cis GetActiveVariant $active
        return [DboTclHelper_sGetConstCharPtr $active]
    }

    proc readDesignPath {{argsKv {}} {ctx {}}} {
        if {[catch {
            set path [_variantDesignPath [_variantActiveDesign]]
        } message]} {
            return [::BoomFlowPlugin::err DESIGN_PATH_FAILED $message]
        }
        return [::BoomFlowPlugin::ok [::BoomFlowPlugin::jsonObject [list designPath [::BoomFlowPlugin::jsonString $path]]]]
    }

    proc listVariants {{argsKv {}} {ctx {}}} {
        if {[catch {
            set design [_variantActiveDesign]
            set path [_variantDesignPath $design]
            set cis [_variantRequireObject [CPartMgmt_GetCisDesign $design] "Active CIS design (open Part Manager)"]
            set bom [_variantRequireObject [$cis GetBOMVariantContainer] "CIS BOM variants"]
            set names {}
            set rows {}
            foreach name [_variantNames $bom] {
                set text [::BoomFlowPlugin::jsonString $name]
                lappend names $text
                lappend rows [::BoomFlowPlugin::jsonObject [list variantName $text]]
            }
            set data [::BoomFlowPlugin::jsonObject [list designPath [::BoomFlowPlugin::jsonString $path] \
                activeVariant [::BoomFlowPlugin::jsonString [_variantActive $cis]] \
                variantCount [llength $names] variants [::BoomFlowPlugin::jsonArray $names] rows [::BoomFlowPlugin::jsonArray $rows]]]
        } message]} {
            return [::BoomFlowPlugin::err VARIANT_LIST_FAILED $message]
        }
        return [::BoomFlowPlugin::ok $data]
    }

    proc _variantReadFitted {groups group subgroup fittedVar} {
        upvar 1 $fittedVar fitted
        if {$subgroup eq ""} {
            set ids [_variantGroupParts $groups $group]
        } else {
            set native [CISTclHelper_sMakeCUIntArray]
            $groups GetPartsFromSubGroup $group $subgroup $native
            set ids [_variantIds $native]
        }
        foreach id $ids {
            _variantCheckpoint
            set uint [CISTclHelper_sGetUINTFromInt $id]
            if {$subgroup eq ""} {
                set value [$groups IsPartStuffedGroup $group $uint]
            } else {
                set value [$groups IsPartStuffedSubGroup $group $subgroup $uint]
            }
            if {$value ne "0" && $value ne "1"} { error "Invalid CIS fitted state for ID $id" }
            if {[info exists fitted($id)] && $fitted($id) ne $value} { error "Conflicting CIS fitted state for ID $id" }
            set fitted($id) $value
        }
    }

    proc _variantGroupIndex {groups} {
        array set available {}
        set count [$groups GetGroupCount]
        for {set i 0} {$i < $count} {incr i} {
            _variantCheckpoint
            set group [$groups GetGroupByIndex $i]
            set name [DboTclHelper_sGetConstCharPtr $group]
            set subCount [$groups GetSubGroupCount $group]
            set subs {}
            for {set j 0} {$j < $subCount} {incr j} {
                set sub [$groups GetSubGroupByIndex $group $j]
                lappend subs [list $group $sub]
                lappend available(${name}_[DboTclHelper_sGetConstCharPtr $sub]) [list $group $sub]
            }
            if {$subCount == 0} { set subs [list [list $group ""]] }
            foreach entry $subs { lappend available($name) $entry }
        }
        return [array get available]
    }

    proc _variantFittedMap {cis groups members fittedVar parts} {
        upvar 1 $fittedVar fitted
        array set fitted {}
        array set available [_variantGroupIndex $groups]
        foreach member $members {
            if {[string equal -nocase $member Common]} { continue }
            if {![info exists available($member)]} { error "CIS variant group not found: $member" }
            foreach entry $available($member) {
                foreach {group sub} $entry break
                _variantReadFitted $groups $group $sub fitted
            }
        }
        set native [CISTclHelper_sMakeCUIntArray]
        $cis GetCommonParts $native
        foreach part $parts {
            foreach {id ref} $part break
            if {![info exists fitted($id)]} { continue }
            if {[info exists packageState($ref)] && $packageState($ref) ne $fitted($id)} {
                error "Conflicting explicit CIS states for sections of $ref"
            }
            set packageState($ref) $fitted($id)
        }
        foreach id [_variantIds $native] {
            if {![info exists fitted($id)]} { set fitted($id) 1 }
        }
        foreach part $parts {
            foreach {id ref} $part break
            if {[info exists packageState($ref)]} { set fitted($id) $packageState($ref) }
        }
    }

    proc _variantExistingParts {design cis groups members extraKeys} {
        set parts [_variantCollect $design $cis $extraKeys]
        _variantFittedMap $cis $groups $members fitted $parts
        set result {}
        foreach part $parts {
            set id [lindex $part 0]
            lappend result [lreplace $part 2 2 [expr {![info exists fitted($id)] || !$fitted($id)}]]
            unset -nocomplain fitted($id)
        }
        if {[array size fitted]} { error "CIS variant members do not match the active schematic" }
        return $result
    }

    proc _variantExportProperties {text} {
        if {[string length $text] > 16384} { error "Export properties configuration is too long" }
        foreach {type items} [::BoomFlowPlugin::jsonParseTyped $text] break
        if {$type ne "array"} { error "Export properties must be a JSON array" }
        set names {}
        set keys {}
        foreach item $items {
            foreach {type name} $item break
            if {$type ne "string" || [string trim $name] eq ""} {
                error "Export property names must be non-empty strings"
            }
            set key [string tolower $name]
            if {[lsearch -exact $keys $key] >= 0 || [lsearch -exact {status fittedqty designqty references} $key] >= 0} {
                error "Duplicate or reserved export column: $name"
            }
            lappend names $name
            lappend keys $key
        }
        return [list $names $keys]
    }

    proc exportVariant {{argsKv {}} {ctx {}}} {
        if {[catch {
            _variantCommandArgs $argsKv $ctx {variant designPath} {exportProperties}
            array set params $argsKv
            set custom [expr {[info exists params(exportProperties)] && [string trim $params(exportProperties)] ne ""}]
            set names {}
            set keys {}
            if {$custom} {
                foreach {names keys} [_variantExportProperties $params(exportProperties)] break
            }
            set design [_variantActiveDesign]
            set designPath [_variantDesignPath $design]
            if {$designPath ne $params(designPath)} { error "Active design changed; refresh the variant list" }
            set cis [_variantRequireObject [CPartMgmt_GetCisDesign $design] "Active CIS design (open Part Manager)"]
            set groups [_variantRequireObject [$cis GetGroupsContainer] "CIS groups"]
            set bom [_variantRequireObject [$cis GetBOMVariantContainer] "CIS BOM variants"]
            set name $params(variant)
            if {[lsearch -exact [_variantNames $bom] $name] < 0} { error "CIS variant no longer exists; refresh the variant list" }
            set members [_variantBomMembers $bom [DboTclHelper_sMakeCString $name]]
            set parts [_variantExistingParts $design $cis $groups $members $keys]
            foreach {csv mounted nc} [_variantCsvRows $parts $custom $names] break
            set stem [string trim [regsub -all {[^A-Za-z0-9-]+} $name -] -]
            set stem "variant-[string range $stem 0 47]-bom"
            set dir [file dirname $designPath]
            set path [file join $dir ${stem}.csv]
            for {set serial 2} {[file exists $path] || ![catch {file type $path}]} {incr serial} {
                _variantCheckpoint
                set path [file join $dir ${stem}-${serial}.csv]
            }
            set path [_variantPath $design $path]
            _variantCheckpoint
            set channel [open $path {WRONLY CREAT EXCL}]
            if {[catch {
                fconfigure $channel -encoding utf-8 -translation crlf
                puts $channel $csv
                close $channel
            } message]} {
                catch {close $channel}
                if {[catch {file delete -- $path} cleanup]} { append message "; could not remove CSV: $cleanup" }
                error $message
            }
            set data [::BoomFlowPlugin::jsonObject [list variantName [::BoomFlowPlugin::jsonString $name] \
                outputPath [::BoomFlowPlugin::jsonString $path] mountedCount $mounted ncCount $nc partCount [expr {$mounted + $nc}]]]
        } message]} {
            return [::BoomFlowPlugin::err VARIANT_EXPORT_FAILED $message]
        }
        return [::BoomFlowPlugin::ok $data]
    }

    proc _variantCommandArgs {argsKv ctx keys {optional {}}} {
        array set context $ctx
        if {[llength $argsKv] % 2 != 0 ||
            ([info exists context(argsNode)] && [lindex $context(argsNode) 0] ne "object")} {
            error "Expected an argument object"
        }
        array set seen {}
        foreach {key value} $argsKv {
            if {([lsearch -exact $keys $key] < 0 && [lsearch -exact $optional $key] < 0) || [info exists seen($key)]} {
                error "Unexpected or duplicate variant command argument"
            }
            set seen($key) 1
        }
        foreach key $keys {
            if {![info exists seen($key)]} { error "Missing argument: $key" }
        }
        foreach key [array names seen] {
            if {[info exists context(argsNode)] && [lindex [::BoomFlowPlugin::_typedObjGetNode [lindex $context(argsNode) 1] $key] 0] ne "string"} {
                error "Expected a string for $key"
            }
        }
    }

    proc _variantOpen {expectedPath} {
        set design [_variantActiveDesign]
        if {[_variantDesignPath $design] ne $expectedPath} { error "Active design changed; refresh the variant list" }
        set cis [_variantRequireObject [CPartMgmt_GetCisDesign $design] "Active CIS design (open Part Manager)"]
        return [list $design $cis]
    }

    proc activateVariant {{argsKv {}} {ctx {}}} {
        if {[catch {
            _variantCommandArgs $argsKv $ctx {designPath} {variant}
            array set params {variant ""}
            array set params $argsKv
            foreach {design cis} [_variantOpen $params(designPath)] break
            set name $params(variant)
            if {$name ne ""} {
                set bom [_variantRequireObject [$cis GetBOMVariantContainer] "CIS BOM variants"]
                if {[lsearch -exact [_variantNames $bom] $name] < 0} {
                    error "CIS variant no longer exists; refresh the variant list"
                }
            }
            _variantCheckpoint
            if {[_variantActive $cis] ne $name} {
                # capCIS.tcl uses an empty CString for the core CIS context.
                $cis SetActiveVariant [DboTclHelper_sMakeCString $name]
                if {[_variantActive $cis] ne $name} { error "Capture did not confirm the active CIS variant" }
            }
            set data [::BoomFlowPlugin::jsonObject [list designPath [::BoomFlowPlugin::jsonString $params(designPath)] \
                activeVariant [::BoomFlowPlugin::jsonString $name]]]
        } message]} {
            return [::BoomFlowPlugin::err VARIANT_ACTIVATE_FAILED $message]
        }
        return [::BoomFlowPlugin::ok $data]
    }

    proc _variantNcRefs {csv} {
        if {[string length $csv] > 512} { error "Variant NC reference list exceeds 512 characters" }
        set refs {}
        foreach ref [split $csv ,] {
            if {![regexp {^[A-Za-z0-9_.-]{1,48}$} $ref]} { error "Invalid variant NC reference list" }
            set ref [string toupper $ref]
            if {[lsearch -exact $refs $ref] >= 0} { error "Duplicate variant NC reference: $ref" }
            lappend refs $ref
        }
        if {![llength $refs]} { error "Select at least one part in Capture" }
        return [lsort -ascii $refs]
    }

    proc _variantNcSelection {design cis refs} {
        set page [_variantRequireObject [GetActivePage] "Active Capture schematic page"]
        set schematic [_variantRequireObject [$page GetOwner] "Active Capture schematic"]
        if {[DboLibToDboDesign [$schematic GetOwner]] ne $design} {
            error "The current schematic selection belongs to another design"
        }
        set schOcc [_variantRequireObject [GetInstanceOccurrence] "Active schematic occurrence"]
        set state [DboState]
        set rc [catch {
            set buffer [DboTclHelper_sMakeCString]
            array set selected {}
            array set multi {}
            array set requested {}
            foreach obj [GetSelectedObjects] {
                _variantCheckpoint
                if {[$obj GetObjectType] != $::DboBaseObject_PLACED_INSTANCE} { continue }
                if {[$obj GetOwner] ne $page} { error "Selected part is not on the active page" }
                foreach {occ id ref section} [_variantPartIdentity [$obj GetObjectOccurrence $schOcc] $cis $state $buffer {^[A-Za-z0-9_.-]{1,48}$}] break
                set ref [string toupper $ref]
                set placed [_variantRequireObject [DboPartInstToDboPlacedInst [$occ GetPartInst $state]] "Selected placed part"]
                set package [_variantRequireObject [$placed GetPackage $state] "Selected part package"]
                set size [$package GetSize $state]
                if {$size < 1 || ([info exists sizes($ref)] && ($size == 1 || $size != $sizes($ref)))} {
                    error "Ambiguous selected reference: $ref"
                }
                set sizes($ref) $size
                if {$size > 1} { set multi($ref) 1 }
                if {[lsearch -exact $refs $ref] >= 0} { set requested($ref) 1 } else { set requested($ref$section) 1 }
                set selected($id) [list $id $ref $obj $occ]
            }
            if {[lsort -ascii [array names requested]] ne $refs} {
                error "Capture selection changed; refresh the selection before changing variant NC"
            }
            set targets {}
            foreach id [lsort -ascii [array names selected]] { lappend targets $selected($id) }
            if {[array size multi]} {
                set siblings {}
                foreach target [_variantCollect $design $cis {} 1 [array names multi]] {
                    foreach {id ref} $target break
                    if {[info exists selected($id)]} {
                        if {[lindex $selected($id) 1] ne $ref} { error "Package reference changed: $ref" }
                        set found($id) 1
                    } else { lappend siblings $target }
                }
                foreach id [array names selected] {
                    set ref [lindex $selected($id) 1]
                    if {[info exists multi($ref)] && ![info exists found($id)]} { error "Missing selected section: $ref ($id)" }
                }
                set targets [concat $targets [lsort -ascii -index 0 $siblings]]
            }
        } message]
        $state -delete
        if {$rc} { error $message }
        return $targets
    }

    proc _variantNcMembers {bom name indexVar} {
        upvar 1 $indexVar available
        set entries {}
        foreach member [_variantBomMembers $bom [DboTclHelper_sMakeCString $name]] {
            _variantCheckpoint
            if {[string equal -nocase $member Common]} { continue }
            if {![info exists available($member)]} { error "Unrecognized CIS group in variant $name: $member" }
            if {[llength $available($member)] != 1} { error "Ambiguous CIS group in variant $name: $member" }
            set entry [lindex $available($member) 0]
            foreach {group sub} $entry break
            if {$sub ne "" && $member ne "[DboTclHelper_sGetConstCharPtr $group]_[DboTclHelper_sGetConstCharPtr $sub]"} {
                error "CIS variant $name does not name a specific subgroup for $member"
            }
            lappend entries $entry
        }
        return [lsort -ascii -unique $entries]
    }

    proc _variantNcFitted {groups group sub id} {
        set uint [CISTclHelper_sGetUINTFromInt $id]
        if {$sub eq ""} {
            set fitted [$groups IsPartStuffedGroup $group $uint]
        } else {
            set fitted [$groups IsPartStuffedSubGroup $group $sub $uint]
        }
        if {$fitted ne "0" && $fitted ne "1"} { error "Invalid CIS fitted state for occurrence $id" }
        return $fitted
    }

    proc _variantNcPlan {cis groups bom name mode targets} {
        array set available [_variantGroupIndex $groups]
        array set shared {}
        set sharedCommon 0
        if {$mode ne "sync"} {
            foreach other [_variantNames $bom] {
                if {$other eq $name} { continue }
                foreach member [_variantBomMembers $bom [DboTclHelper_sMakeCString $other]] {
                    if {[string equal -nocase $member Common]} { set sharedCommon 1 }
                }
                foreach entry [_variantNcMembers $bom $other available] { set shared($entry) $other }
            }
        }
        array set locations {}
        set entries [_variantNcMembers $bom $name available]
        foreach entry $entries {
            foreach {group sub} $entry break
            if {$sub eq ""} {
                set ids [_variantGroupParts $groups $group]
            } else {
                set native [CISTclHelper_sMakeCUIntArray]
                $groups GetPartsFromSubGroup $group $sub $native
                set ids [_variantIds $native]
            }
            foreach id $ids {
                _variantCheckpoint
                lappend locations($id) $entry
            }
        }
        foreach target $targets {
            foreach {id ref} $target break
            if {[info exists locations($id)]} { set represented($ref) 1 }
        }
        set plan {}
        foreach target $targets {
            _variantCheckpoint
            foreach {id ref} $target break
            if {![info exists represented($ref)]} {
                if {$mode eq "sync" || [llength $entries] != 1 || [lindex [lindex $entries 0] 1] ne "" ||
                    [info exists shared([lindex $entries 0])] || [DboTclHelper_sGetConstCharPtr [lindex [lindex $entries 0] 0]] ne $name ||
                    [_variantOwner $cis [DboTclHelper_sMakeCString ${name}-OWNER]] ne "fyqflow.capture-nc-variant-bom/v1:$name:$name"} {
                    error "No dedicated CIS group for $ref in $name. Assign the package to a private group in Part Manager."
                }
                if {![info exists commonIds]} {
                    set native [CISTclHelper_sMakeCUIntArray]
                    $cis GetCommonParts $native
                    set commonIds [_variantIds $native]
                }
                if {$sharedCommon || [lsearch -exact $commonIds $id] < 0} {
                    error "Cannot safely move $ref ($id) from Common. Check group membership in Part Manager."
                }
                set fitted [expr {$mode eq "clear"}]
                lappend plan [list [lindex [lindex $entries 0] 0] "" $id $ref common $fitted]
                continue
            }
            if {![info exists locations($id)]} { continue }
            if {[llength $locations($id)] != 1} {
                error "Multiple CIS groups for $ref (occurrence $id) in variant $name"
            }
            set entry [lindex $locations($id) 0]
            if {[info exists shared($entry)]} {
                error "Editing $ref would also change CIS variant $shared($entry); use an unshared group or subgroup"
            }
            foreach {group sub} $entry break
            set old [_variantNcFitted $groups $group $sub $id]
            switch -- $mode {
                mark { set fitted 0 }
                clear { set fitted 1 }
                toggle {
                    if {![info exists toggled($ref)]} { set toggled($ref) [expr {1 - $old}] }
                    set fitted $toggled($ref)
                }
                sync { set fitted $old }
            }
            lappend plan [list $group $sub $id $ref $old $fitted]
        }
        return $plan
    }

    proc _variantPrepareCrossSelection {targets page status} {
        set selected [GetSelectedObjects]
        set lines {}
        foreach obj $selected {
            if {[info exists ::DboBaseObject_GRAPHIC_LINE_INST] &&
                [$obj GetObjectType] == $::DboBaseObject_GRAPHIC_LINE_INST} {
                lappend lines [markId $obj $status]
            }
        }
        if {![llength $lines]} { return {} }
        set release {}
        foreach target $targets {
            set part [lindex $target 2]
            if {[$part GetOwner] ne $page} { error "Selection changed before cross cleanup" }
            set partId [markId $part $status]
            foreach key {FYQFLOW_VARIANT_NC_CROSS_V1 FYQFLOW_NC_CROSS_V1} {
                set record [markRecord [markReadOwner $part $key $status] $partId]
                foreach row [lindex $record 2] {
                    set id [lindex $row 1]
                    if {[lsearch -exact $lines $id] >= 0} { lappend release $id }
                }
            }
        }
        if {![llength $release]} { return $lines }
        # Capture must not hold a selection handle to a deleted graphic.
        set keep {}
        foreach obj $selected {
            set id [markId $obj $status]
            if {[$obj GetObjectType] != $::DboBaseObject_GRAPHIC_LINE_INST || [lsearch -exact $release $id] < 0} {
                lappend keep $id
            }
        }
        UnSelectAll
        foreach id $keep { SelectObjectById $id }
        if {[GetActivePage] ne $page} { error "Active page changed during cross cleanup" }
        set lines {}
        foreach obj [GetSelectedObjects] {
            if {[$obj GetObjectType] == $::DboBaseObject_GRAPHIC_LINE_INST} {
                lappend lines [markId $obj $status]
            }
        }
        return $lines
    }

    proc _variantPartNumber {part occ status prefix} {
        set key FYQFLOW_NC_PN_V1
        set record [markReadOwner $part $key $status]
        if {$record eq "" && $prefix eq ""} { return }
        set name {Part Number}
        set current [markReadOwner $part $name $status]
        if {$record ne ""} {
            foreach {old original} $record break
            if {[llength $record] != 2 || $old eq "" || $original eq ""} { error "Invalid prefix record" }
            if {$current ne "$old$original" && $current ne $original} { error "Part Number edited externally; left unchanged" }
            if {$current eq "$old$original" && $old eq $prefix} { return }
        } else {
            if {[string trim $current] eq "" || [string first $prefix $current] == 0} { return }
            set original $current
        }
        set effective [::BoomFlowCapture::tryGetPropertyValue $occ [list $name]]
        if {$effective ne "" && $effective ne $current} { error "Occurrence overrides Part Number" }
        if {$record ne ""} {
            if {$current ne $original} { markWriteOwner $part $name $original $status }
            markWriteOwner $part $key "" $status
        }
        if {$prefix ne "" && [string first $prefix $original] != 0} {
            markWriteOwner $part $key [list $prefix $original] $status
            markWriteOwner $part $name "$prefix$original" $status
        }
    }

    proc _variantNcCrosses {targets plan width config {whole 0} {pnPrefix ""}} {
        set activePage ""
        if {[catch {GetActivePage} current] == 0 && $current ne "NULL"} { set activePage $current }
        if {!$whole} { _variantRequireObject $activePage "Active Capture schematic page" }
        set status [DboState]
        set rc [catch {
            set activeTargets {}
            foreach target $targets {
                if {[[lindex $target 2] GetOwner] eq $activePage} { lappend activeTargets $target }
            }
            set activeIds {}
            if {[llength $activeTargets]} { set activeIds [_variantPrepareCrossSelection $activeTargets $activePage $status] }
            set count 0
            set issues {}
            foreach target $targets row $plan {
                foreach {id ref part occ} $target break
                set action [expr {[lindex $row 5] ? "clear" : "mark"}]
                set changed 0
                if {[catch {
                    set page [$part GetOwner]
                    set selectedIds {}
                    if {$page eq $activePage} {
                        set selectedIds $activeIds
                    }
                    if {$whole && $action eq "clear" &&
                        ![string equal -nocase [::BoomFlowCapture::tryGetPropertyValue $part {NCC ncc}] NC] &&
                        ![::BoomFlowCapture::isPartEntryNc $part $occ $config] &&
                        [markReadOwner $part FYQFLOW_NC_PN_V1 $status] eq "" &&
                        [markReadOwner $part FYQFLOW_VARIANT_NC_CROSS_V1 $status] eq "" &&
                        [markReadOwner $part FYQFLOW_NC_CROSS_V1 $status] eq ""} {
                        _variantCheckpoint
                        continue
                    }
                    set partId [markId $part $status]
                    if {$config ne ""} {
                        if {[catch {
                            set effective $action
                            set warning ""
                            set occCount [::BoomFlowCapture::getPartOccurrenceCount $part $status]
                            if {![markApplyAnnotated $part $partId $occ $occCount $page $status $selectedIds $action OFF $config effective nccChanged legacyChanged item warning]} {
                                error "Annotation cancelled"
                            }
                            if {$warning ne ""} { error $warning }
                        } annotationError]} {
                            lappend issues "$ref (Value/color): $annotationError"
                        } elseif {$occCount == 1} {
                            set prefix ""
                            if {$action eq "mark"} { set prefix $pnPrefix }
                            if {[catch {_variantPartNumber $part $occ $status $prefix} pnError]} {
                                lappend issues "$ref (Part Number): $pnError"
                            }
                        }
                    }
                    if {![markApplyCross $part $partId $page $status $selectedIds $action $width changed FYQFLOW_VARIANT_NC_CROSS_V1]} {
                        error "Cross update cancelled"
                    }
                } issue]} {
                    lappend issues "$ref: $issue"
                }
                incr count $changed
                if {[::BoomFlowPlugin::shouldCancel]} {
                    lappend issues "Cross update interrupted"
                    break
                }
            }
        } message]
        $status -delete
        if {$rc} { error $message }
        return [list $count [join $issues {; }]]
    }

    proc setVariantNc {{argsKv {}} {ctx {}}} {
        variable variantScriptDir
        set writing 0
        if {[catch {
            _variantCommandArgs $argsKv $ctx {designPath variant mode} {refs width valuePrefix greyPart partNumberPrefix}
            array set params {width MID greyPart 1 partNumberPrefix 0}
            array set params $argsKv
            if {[lsearch -exact {0 1} $params(partNumberPrefix)] < 0 || ($params(partNumberPrefix) && (![info exists params(valuePrefix)] || $params(valuePrefix) eq ""))} {
                error "Invalid Part Number prefix settings"
            }
            set width $params(width)
            if {[lsearch -exact {THIN MID THICK OFF} $width] < 0} { error "Invalid variant NC cross width" }
            source [file join $variantScriptDir marks.tcl]
            set config {}
            if {[info exists params(valuePrefix)]} {
                if {[llength [info commands ::BoomFlowCapture::ensureModuleLoaded]]} {
                    ::BoomFlowCapture::ensureModuleLoaded nc_annotation
                }
                if {![llength [info commands ::BoomFlowCapture::annotatePartNc]]} {
                    error "Native NC annotation is unavailable"
                }
                array set annotation [markAnnotationConfig [list valuePrefix $params(valuePrefix) greyPart $params(greyPart)] {}]
                set annotation(greyColor) [::BoomFlowCapture::getGreyObjectColor]
                set annotation(normalColor) [::BoomFlowCapture::getDefaultObjectColor]
                set config [array get annotation]
            }
            set name $params(variant)
            set mode $params(mode)
            set whole [expr {$mode eq "syncAll"}]
            if {$whole} {
                if {[info exists params(refs)] || $config eq ""} { error "Expected full-design annotation settings without selection" }
                set mode sync
            } else {
                set refs [_variantNcRefs $params(refs)]
            }
            if {[lsearch -exact {mark clear toggle sync} $mode] < 0} { error "Invalid variant NC mode" }
            if {$name eq ""} { error "Variant NC cannot edit the core design" }
            foreach {design cis} [_variantOpen $params(designPath)] break
            set bom [_variantRequireObject [$cis GetBOMVariantContainer] "CIS BOM variants"]
            if {[_variantActive $cis] ne $name || [lsearch -exact [_variantNames $bom] $name] < 0} {
                error "The requested CIS variant is not active; refresh the variant list"
            }
            set groups [_variantRequireObject [$cis GetGroupsContainer] "CIS groups"]
            if {$whole} {
                set targets [_variantCollect $design $cis {} 1]
            } else {
                set targets [_variantNcSelection $design $cis $refs]
            }
            if {$mode eq "sync"} {
                set members [_variantBomMembers $bom [DboTclHelper_sMakeCString $name]]
                _variantFittedMap $cis $groups $members states $targets
                if {$whole && ![array size states]} { error "No CIS states found; refusing to mark the entire design" }
                set plan {}
                foreach target $targets {
                    foreach {id ref} $target break
                    set state [expr {[info exists states($id)] && $states($id)}]
                    unset -nocomplain states($id)
                    lappend plan [list "" "" $id $ref $state $state]
                }
                if {$whole && [array size states]} { error "CIS variant members do not match the active schematic" }
            } else {
                set plan [_variantNcPlan $cis $groups $bom $name $mode $targets]
            }
            _variantCheckpoint
            if {[_variantActiveDesign] ne $design || [_variantActive $cis] ne $name} {
                error "Active design or variant changed before the write"
            }
            if {!$whole} {
                set liveTargets [_variantNcSelection $design $cis $refs]
                foreach previous $targets current $liveTargets {
                    if {[lrange $previous 0 1] ne [lrange $current 0 1]} {
                        error "Capture selection changed before the write"
                    }
                }
            }
            _variantCheckpoint
            set changed 0
            set marked 0
            set ncRefs {}
            set cleared 0
            # Do not interrupt the native write/readback/save sequence partway through.
            foreach row $plan {
                foreach {group sub id ref old fitted} $row break
                if {$fitted} { incr cleared } else { incr marked; lappend ncRefs $ref }
                if {$old eq $fitted} { continue }
                set native [_variantNativeIds [list $id]]
                set writing 1
                if {$old eq "common"} {
                    $groups AddPartsToGroup $group $native
                    if {[lsearch -exact [_variantGroupParts $groups $group 0] $id] < 0} {
                        error "CIS group membership readback failed for $ref ($id)"
                    }
                }
                if {$sub eq ""} {
                    $groups SetGroupPartsAsStuffed $group $native $fitted
                } else {
                    $groups SetSubGroupPartsAsStuffed $group $sub $native $fitted
                }
                incr changed
            }
            foreach row $plan {
                foreach {group sub id ref old fitted} $row break
                if {$mode eq "sync" && $group eq ""} { continue }
                if {[_variantNcFitted $groups $group $sub $id] ne $fitted} {
                    error "CIS fitted state readback failed for $ref"
                }
            }
            if {$mode ne "sync"} {
                if {[_variantActive $cis] ne $name} { error "Active variant changed before save" }
                $cis SetActiveVariant [DboTclHelper_sMakeCString $name]
                if {$changed} { _variantCheckCisWrite [$cis Save] "Saving CIS fitted state" }
                foreach {design cis} [_variantOpen $params(designPath)] break
                if {[_variantActive $cis] ne $name} { error "Active variant changed after save" }
                set groups [_variantRequireObject [$cis GetGroupsContainer] "Saved CIS groups"]
                set bom [_variantRequireObject [$cis GetBOMVariantContainer] "Saved CIS variants"]
                set verified [_variantNcPlan $cis $groups $bom $name sync $liveTargets]
                foreach expected $plan actual $verified {
                    foreach {group sub id ref old fitted} $expected break
                    if {[lrange $actual 2 3] ne [list $id $ref] || [lindex $actual 5] ne $fitted} {
                        error "CIS verification after save failed for $name / $ref (occurrence $id)"
                    }
                    set packageState($ref) $fitted
                }
                set plan {}
                foreach target $targets {
                    foreach {id ref} $target break
                    set state $packageState($ref)
                    lappend plan [list "" "" $id $ref $state $state]
                }
            }
            set crossChanged 0
            set crossWarning ""
            if {[catch {
                if {[_variantActiveDesign] ne $design || [_variantActive $cis] ne $name} {
                    error "Active design or variant changed before updating crosses"
                }
                if {$whole} {
                    set liveTargets $targets
                } else {
                    set liveTargets [_variantNcSelection $design $cis $refs]
                }
                foreach target $liveTargets row $plan {
                    if {[lrange $target 0 1] ne [lrange $row 2 3]} { error "Selected occurrence changed after CIS update" }
                }
                set pnPrefix ""
                if {$params(partNumberPrefix)} { set pnPrefix $params(valuePrefix) }
                foreach {crossChanged crossWarning} [_variantNcCrosses $liveTargets $plan $width $config $whole $pnPrefix] break
                if {[catch {ZoomRedraw}]} { catch {Menu "View::Zoom::Redraw"} }
            } issue]} {
                set crossWarning $issue
            }
            if {$crossWarning ne ""} {
                set crossWarning "CIS state verified; schematic marks incomplete. Review the page, then sync marks (do not repeat Toggle). $crossWarning"
            }
            set data [::BoomFlowPlugin::jsonObject [list designPath [::BoomFlowPlugin::jsonString $params(designPath)] \
                variantName [::BoomFlowPlugin::jsonString $name] activeVariant [::BoomFlowPlugin::jsonString $name] \
                mode [::BoomFlowPlugin::jsonString $params(mode)] changedCount $changed markedCount $marked clearedCount $cleared \
                ncRefs [::BoomFlowPlugin::jsonString [join [lsort -unique $ncRefs] ,]] crossChangedCount $crossChanged crossWarning [::BoomFlowPlugin::jsonString $crossWarning]]]
        } message]} {
            if {$writing} { append message "; inspect the active CIS variant for partial fitted-state changes before retrying" }
            return [::BoomFlowPlugin::err VARIANT_NC_FAILED $message]
        }
        return [::BoomFlowPlugin::ok $data]
    }

    proc runVariant {{argsKv {}} {ctx {}}} {
        if {[catch {
            array set params $argsKv
            set name NC-BOM
            if {[info exists params(variant)]} { set name $params(variant) }
            _variantValidateName $name
            _variantCheckpoint
            set design [_variantActiveDesign]
            set designPath [_variantDesignPath $design]
            if {[info exists params(designPath)] && $designPath ne $params(designPath)} {
                error "Active design changed; refresh the variant list"
            }
            set cis [_variantRequireObject [CPartMgmt_GetCisDesign $design] "Active CIS design (open Part Manager)"]
            set bom [_variantRequireObject [$cis GetBOMVariantContainer] "CIS BOM variants"]
            foreach existing [_variantNames $bom] {
                if {[string equal -nocase $existing $name]} { error "CIS variant already exists; choose a new name" }
            }
            _variantCheckpoint
            if {[_variantActiveDesign] ne $design} { error "Active design changed before creation" }
            set previous [_variantActive $cis]
            set failed [catch {
                if {$previous ne ""} {
                    $cis SetActiveVariant [DboTclHelper_sMakeCString ""]
                }
                set data [syncVariant $name $design $cis]
            } reason]
            if {$previous ne "" && [catch {
                if {[_variantActiveDesign] ne $design} { error "Active design changed" }
                set current [_variantActive $cis]
                if {$current eq ""} {
                    $cis SetActiveVariant [DboTclHelper_sMakeCString $previous]
                }
                if {[_variantActive $cis] ne $previous} { error "Capture did not confirm the previous variant" }
            } restoreError]} {
                if {!$failed} { set reason "Variant $name was created; do not create it again" }
                error "$reason; could not restore $previous: $restoreError. Check Part Manager."
            }
            if {$failed} { error $reason }
        } message]} {
            return [::BoomFlowPlugin::err VARIANT_SYNC_FAILED $message]
        }
        return [::BoomFlowPlugin::ok $data]
    }
}
