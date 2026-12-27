# BoomFlow OrCAD Capture Canonical Schematic IR v1 Exporter, Compensating
# MutationOps Applier, and Draft Exporter (Pure ASCII, Strict Tcl 8.4+)
#
# Fixed internal dispatcher procs (callable ONLY via bf_sdk.tcl fixed dispatch table):
#   - ::BoomFlowIrApplier::export_schematic_ir_v1
#   - ::BoomFlowIrApplier::apply_mutations_v1
#   - ::BoomFlowIrApplier::export_draft_v1
#
# Mandatory safety invariants:
#   - 100% pure 7-bit ASCII (SPB 16.6 safe)
#   - Strict Tcl 8.4 syntax (no expansion operator, no sub-second clock API,
#     no expr membership operators, no associative-map command, no list-assign)
#   - ZERO eval on incoming payloads
#   - Strictly scoped DBO iterators ONLY (NEVER calls global ptr-table release)
#   - Explicit targetScope ("instance" vs "occurrence") with ZERO silent fallback

namespace eval ::BoomFlowIrApplier {
    variable irVersion 1
    variable defaultMaxParts 20000
}

# ==============================================================================
# Gate & Shared Helpers (Pure Tcl 8.4)
# ==============================================================================

proc ::BoomFlowIrApplier::_requireHostDispatch {} {
    if {![info exists ::BoomFlowPlugin::hostDispatchActive] || !$::BoomFlowPlugin::hostDispatchActive} {
        return -code error -errorcode "HOST_DISPATCH_REQUIRED" \
            "BoomFlowIrApplier procs may only be invoked via bf_sdk.tcl fixed dispatch table"
    }
    return 1
}

proc ::BoomFlowIrApplier::_getTypedField {pairs key} {
    foreach {k v} $pairs {
        if {$k eq $key} {
            return $v
        }
    }
    return [list "missing" ""]
}

proc ::BoomFlowIrApplier::_getTypedStr {pairs key {defaultVal ""}} {
    set node [::BoomFlowIrApplier::_getTypedField $pairs $key]
    if {[lindex $node 0] eq "string"} {
        return [lindex $node 1]
    }
    return $defaultVal
}

proc ::BoomFlowIrApplier::_getTypedInt {pairs key {defaultVal 0}} {
    set node [::BoomFlowIrApplier::_getTypedField $pairs $key]
    if {[lindex $node 0] eq "number"} {
        set raw [lindex $node 1]
        if {[catch {set n [expr {int($raw)}]}] == 0} {
            return $n
        }
    }
    return $defaultVal
}

proc ::BoomFlowIrApplier::_getTypedBool {pairs key {defaultVal 0}} {
    set node [::BoomFlowIrApplier::_getTypedField $pairs $key]
    if {[lindex $node 0] eq "bool"} {
        return [expr {[lindex $node 1] ? 1 : 0}]
    }
    return $defaultVal
}

proc ::BoomFlowIrApplier::_getArgsPairs {ctx} {
    set argsNode [::BoomFlowPlugin::_kvGet $ctx argsNode [list "object" {}]]
    if {[lindex $argsNode 0] eq "object"} {
        return [lindex $argsNode 1]
    }
    return {}
}

proc ::BoomFlowIrApplier::_getReqPairs {ctx} {
    return [::BoomFlowPlugin::_kvGet $ctx reqPairs {}]
}

proc ::BoomFlowIrApplier::_jsonBool {val} {
    if {$val} {
        return "true"
    }
    return "false"
}

proc ::BoomFlowIrApplier::_jsonKvStringObject {kvList} {
    set pairs {}
    array set seen {}
    set order {}
    foreach {k v} $kvList {
        set seen($k) $v
        if {[lsearch -exact $order $k] < 0} {
            lappend order $k
        }
    }
    foreach k $order {
        lappend pairs $k [::BoomFlowPlugin::jsonString $seen($k)]
    }
    return [::BoomFlowPlugin::jsonObject $pairs]
}

proc ::BoomFlowIrApplier::_jsonStrArray {items} {
    set out {}
    foreach item $items {
        lappend out [::BoomFlowPlugin::jsonString $item]
    }
    return [::BoomFlowPlugin::jsonArray $out]
}

proc ::BoomFlowIrApplier::_getActiveDesignInfo {} {
    if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        return [list 0 "DBO_NO_SESSION" "Active Capture DBO session is unavailable"]
    }
    set status [::BoomFlowCapture::getSharedDboState]
    set designObj [::BoomFlowCapture::getActiveDesignObject $::DboSession_s_pDboSession $status]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return [list 0 "NO_ACTIVE_DESIGN" "No active OrCAD Capture design is open"]
    }
    set dsnPath ""
    if {[llength [info procs ::BoomFlowCapture::tryGetObjectPath]] > 0} {
        catch {set dsnPath [::BoomFlowCapture::tryGetObjectPath $designObj]}
    }
    set dsnName ""
    if {[llength [info procs ::BoomFlowCapture::tryGetObjectName]] > 0} {
        catch {set dsnName [::BoomFlowCapture::tryGetObjectName $designObj]}
    }
    if {$dsnPath eq ""} {
        set dsnPath $dsnName
    }
    if {$dsnPath ne ""} {
        set tailName [file tail [string map {\\ /} $dsnPath]]
        if {$tailName ne ""} {
            set dsnName $tailName
        }
    }
    set rootSch ""
    set rootRes [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj GetRootSchematic $status]
    if {[lindex $rootRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $rootRes 1]]} {
        catch {set rootSch [::BoomFlowCapture::tryGetObjectName [lindex $rootRes 1]]}
    }
    return [list 1 $designObj $status $dsnPath $dsnName $rootSch]
}

proc ::BoomFlowIrApplier::_sessionId {ctx} {
    set sid [::BoomFlowPlugin::_kvGet $ctx sessionId ""]
    if {$sid ne ""} {
        return $sid
    }
    if {[llength [info procs ::BoomFlowCapture::getBridgeInstanceId]] > 0} {
        set bsid ""
        catch {set bsid [::BoomFlowCapture::getBridgeInstanceId]}
        if {$bsid ne ""} {
            return $bsid
        }
    }
    return "capture-local"
}

proc ::BoomFlowIrApplier::_documentEpoch {ctx} {
    if {[llength [info procs ::BoomFlowCapture::getDocumentEpoch]] > 0} {
        set ep 0
        catch {set ep [::BoomFlowCapture::getDocumentEpoch]}
        if {[string is integer -strict $ep] && $ep > 0} {
            return $ep
        }
    }
    set ctxEp [::BoomFlowPlugin::_kvGet $ctx documentEpoch 1]
    if {[string is integer -strict $ctxEp] && $ctxEp > 0} {
        return $ctxEp
    }
    return 1
}

proc ::BoomFlowIrApplier::_designRevision {} {
    if {[llength [info procs ::BoomFlowCapture::getDesignRevision]] > 0} {
        set rev 0
        catch {set rev [::BoomFlowCapture::getDesignRevision]}
        if {[string is integer -strict $rev] && $rev > 0} {
            return $rev
        }
    }
    return 1
}

proc ::BoomFlowIrApplier::_bumpRevision {} {
    if {[llength [info procs ::BoomFlowCapture::bumpDesignRevision]] > 0} {
        return [::BoomFlowCapture::bumpDesignRevision]
    }
    return 1
}

proc ::BoomFlowIrApplier::_sanitizeKeySeg {raw} {
    set s [string trim $raw]
    set s [string map {\\ /} $s]
    regsub -all {[^A-Za-z0-9_.\-:]+} $s "_" s
    while {[string first ".." $s] >= 0} {
        set s [string map {".." "_"} $s]
    }
    set s [string trim $s "/"]
    if {$s eq "" || $s eq "."} {
        return "_"
    }
    return $s
}

proc ::BoomFlowIrApplier::_sanitizeKeyPath {raw} {
    set norm [string map {\\ /} [string trim $raw]]
    set outSegs {}
    foreach seg [split $norm "/"] {
        set seg [string trim $seg]
        if {$seg eq ""} {
            continue
        }
        lappend outSegs [::BoomFlowIrApplier::_sanitizeKeySeg $seg]
    }
    if {[llength $outSegs] == 0} {
        return "root"
    }
    return [join $outSegs "/"]
}

proc ::BoomFlowIrApplier::_makePartObjectKey {occId schOccId hierPath pageName objectId} {
    if {$occId ne ""} {
        return "part/occ/[::BoomFlowIrApplier::_sanitizeKeySeg $occId]"
    }
    if {$schOccId ne "" && $objectId ne ""} {
        return "part/schocc/[::BoomFlowIrApplier::_sanitizeKeySeg $schOccId]/[::BoomFlowIrApplier::_sanitizeKeySeg $objectId]"
    }
    set hClean [::BoomFlowIrApplier::_sanitizeKeyPath $hierPath]
    set pClean [::BoomFlowIrApplier::_sanitizeKeySeg $pageName]
    set oClean [::BoomFlowIrApplier::_sanitizeKeySeg $objectId]
    return "part/inst/${hClean}/${pClean}/${oClean}"
}

proc ::BoomFlowIrApplier::_extractMpnFromEffectiveKv {effKv} {
    set candidates [list \
        "MPN" \
        "Manufacturer Part Number" \
        "Mfr_Part_Number" \
        "Manufacturer_Part_Number" \
        "MFR_PN" \
        "Part Number" \
    ]
    foreach cand $candidates {
        foreach {k v} $effKv {
            if {[string equal -nocase $k $cand] && [string trim $v] ne ""} {
                return [string trim $v]
            }
        }
    }
    return ""
}

proc ::BoomFlowIrApplier::_lookupPropCI {kvList candidates} {
    foreach cand $candidates {
        foreach {k v} $kvList {
            if {[string equal -nocase $k $cand] && [string trim $v] ne ""} {
                return [string trim $v]
            }
        }
    }
    return ""
}

proc ::BoomFlowIrApplier::_isReadOnlyPropName {propName} {
    set low [string tolower [string trim $propName]]
    set roNames [list \
        "source library" \
        "source package" \
        "source part" \
        "primitive" \
        "graphic" \
        "occurrence" \
        "split part" \
        "implementation path" \
        "id" \
    ]
    return [expr {[lsearch -exact $roNames $low] >= 0 ? 1 : 0}]
}

proc ::BoomFlowIrApplier::_splitLayeredProps {instPropsKv occPropsKv combinedRoKv} {
    array set instMap {}
    array set occMap {}
    array set roMap {}
    set keyOrder {}
    array set seenKey {}

    foreach {k v} $instPropsKv {
        set instMap($k) $v
        if {![info exists seenKey($k)]} {
            set seenKey($k) 1
            lappend keyOrder $k
        }
    }
    foreach {k v} $occPropsKv {
        if {$k eq "ID"} {
            continue
        }
        set occMap($k) $v
        if {![info exists seenKey($k)]} {
            set seenKey($k) 1
            lappend keyOrder $k
        }
    }
    foreach {k v} $combinedRoKv {
        if {$v} {
            set roMap($k) 1
        }
    }

    set instOut {}
    set occOverrideOut {}
    set effOut {}
    set sourceOut {}
    set roList {}

    foreach k $keyOrder {
        set hasInst [info exists instMap($k)]
        set hasOcc [info exists occMap($k)]
        set instVal ""
        if {$hasInst} {
            set instVal $instMap($k)
            lappend instOut $k $instVal
        }
        set occVal ""
        if {$hasOcc} {
            set occVal $occMap($k)
        }
        set effVal $instVal
        set src "instance"
        if {$hasOcc} {
            if {!$hasInst || ($occVal ne "" && $occVal ne $instVal)} {
                set effVal $occVal
                set src "occurrence"
                lappend occOverrideOut $k $occVal
            }
        }
        lappend effOut $k $effVal
        lappend sourceOut $k $src
        if {[info exists roMap($k)] || [::BoomFlowIrApplier::_isReadOnlyPropName $k]} {
            lappend roList $k
        }
    }

    return [list $instOut $occOverrideOut $effOut $sourceOut $roList]
}

# ==============================================================================
# 1. Canonical Schematic IR v1 Exporter
# ==============================================================================

proc ::BoomFlowIrApplier::_exportPartsCallback {snap} {
    variable _exportPartItems
    variable _exportIncludeProps
    variable _exportCancelled

    if {[bf_should_cancel]} {
        set _exportCancelled 1
        return "break"
    }

    set objectId [::BoomFlowPlugin::_kvGet $snap objectId ""]
    set occId [::BoomFlowPlugin::_kvGet $snap occId ""]
    set schOccId [::BoomFlowPlugin::_kvGet $snap schOccId ""]
    set occCount [::BoomFlowPlugin::_kvGet $snap occCount 0]
    set hierPath [::BoomFlowPlugin::_kvGet $snap hierPath ""]
    set pageName [::BoomFlowPlugin::_kvGet $snap pageName ""]
    set schName [::BoomFlowPlugin::_kvGet $snap schematicName ""]
    set rawPage [::BoomFlowPlugin::_kvGet $snap rawPageName ""]
    set isReused [::BoomFlowPlugin::_kvGet $snap isReusedSchematic 0]
    set refdes [::BoomFlowPlugin::_kvGet $snap refdes ""]
    set valText [::BoomFlowPlugin::_kvGet $snap value ""]
    set fpText [::BoomFlowPlugin::_kvGet $snap footprint ""]
    set srcPart [::BoomFlowPlugin::_kvGet $snap sourcePart ""]

    set objKey [::BoomFlowIrApplier::_makePartObjectKey $occId $schOccId $hierPath $pageName $objectId]

    set instKv {}
    set occOverrideKv {}
    set effKv {}
    set srcKv {}
    set roList {}

    if {$_exportIncludeProps} {
        set ::BoomFlowIrApplier::_tmpPropSnaps {}
        set propsRc [catch {
            ::BoomFlowSdk::with_props $snap ::BoomFlowIrApplier::_collectPropSnapCb
        }]
        if {$propsRc == 0} {
            foreach ps $::BoomFlowIrApplier::_tmpPropSnaps {
                set pName [::BoomFlowPlugin::_kvGet $ps name ""]
                if {$pName eq ""} {
                    continue
                }
                set pVal [::BoomFlowPlugin::_kvGet $ps value ""]
                set pSrc [::BoomFlowPlugin::_kvGet $ps source "instance"]
                set pInstVal [::BoomFlowPlugin::_kvGet $ps instanceValue ""]
                set pOccVal [::BoomFlowPlugin::_kvGet $ps occurrenceValue ""]
                set pRo [::BoomFlowPlugin::_kvGet $ps readOnly 0]

                if {$pInstVal ne "" || $pSrc eq "instance"} {
                    lappend instKv $pName $pInstVal
                }
                if {$pSrc eq "occurrence"} {
                    lappend occOverrideKv $pName $pOccVal
                }
                lappend effKv $pName $pVal
                lappend srcKv $pName $pSrc
                if {$pRo || [::BoomFlowIrApplier::_isReadOnlyPropName $pName]} {
                    lappend roList $pName
                }
            }
        }
        set ::BoomFlowIrApplier::_tmpPropSnaps {}
    }

    if {$valText eq ""} {
        set valText [::BoomFlowIrApplier::_lookupPropCI $effKv [list "Value" "Part Value" "VAL"]]
    }
    if {$fpText eq ""} {
        set fpText [::BoomFlowIrApplier::_lookupPropCI $effKv [list "PCB Footprint" "Footprint" "PCB_Footprint"]]
    }
    set mpnText [::BoomFlowIrApplier::_extractMpnFromEffectiveKv $effKv]

    lappend _exportPartItems [::BoomFlowPlugin::jsonObject [list \
        "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
        "objectId" [::BoomFlowPlugin::jsonString $objectId] \
        "occId" [::BoomFlowPlugin::jsonString $occId] \
        "schOccId" [::BoomFlowPlugin::jsonString $schOccId] \
        "occCount" [expr {[string is integer -strict $occCount] ? $occCount : 0}] \
        "hierPath" [::BoomFlowPlugin::jsonString $hierPath] \
        "pageName" [::BoomFlowPlugin::jsonString $pageName] \
        "schematicName" [::BoomFlowPlugin::jsonString $schName] \
        "rawPageName" [::BoomFlowPlugin::jsonString $rawPage] \
        "isReusedSchematic" [::BoomFlowIrApplier::_jsonBool $isReused] \
        "refdes" [::BoomFlowPlugin::jsonString $refdes] \
        "value" [::BoomFlowPlugin::jsonString $valText] \
        "footprint" [::BoomFlowPlugin::jsonString $fpText] \
        "mpn" [::BoomFlowPlugin::jsonString $mpnText] \
        "sourcePart" [::BoomFlowPlugin::jsonString $srcPart] \
        "instanceProps" [::BoomFlowIrApplier::_jsonKvStringObject $instKv] \
        "occOverrides" [::BoomFlowIrApplier::_jsonKvStringObject $occOverrideKv] \
        "effectiveProps" [::BoomFlowIrApplier::_jsonKvStringObject $effKv] \
        "propSources" [::BoomFlowIrApplier::_jsonKvStringObject $srcKv] \
        "readOnlyProps" [::BoomFlowIrApplier::_jsonStrArray $roList] \
    ]]
    return ""
}

proc ::BoomFlowIrApplier::_collectPropSnapCb {propSnap} {
    variable _tmpPropSnaps
    lappend _tmpPropSnaps $propSnap
    return ""
}

proc ::BoomFlowIrApplier::_collectSelectionJson {designObj status} {
    set items {}
    if {[llength [info commands GetSelectedObjects]] == 0} {
        return {[]}
    }
    set rawSel {}
    catch {set rawSel [GetSelectedObjects]}
    if {[llength $rawSel] == 0} {
        return {[]}
    }
    set activePage ""
    set activeSchOcc ""
    set activePageName ""
    set activeHier ""
    if {[llength [info procs ::BoomFlowCapture::getActivePageObject]] > 0} {
        catch {set activePage [::BoomFlowCapture::getActivePageObject]}
    }
    if {![::BoomFlowCapture::isNullLike $activePage]} {
        catch {set activePageName [::BoomFlowCapture::tryGetObjectName $activePage]}
        if {[llength [info procs ::BoomFlowCapture::getActiveSchematicOccurrence]] > 0} {
            catch {set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePage $status]}
        }
        if {![::BoomFlowCapture::isNullLike $activeSchOcc]} {
            foreach m {GetHierPathName GetRefPathName GetPathName} {
                set cand [::BoomFlowCapture::tryGetTextByMethod $activeSchOcc $m]
                if {$cand ne ""} {
                    set activeHier $cand
                    break
                }
            }
        }
    }
    set schOccId ""
    if {![::BoomFlowCapture::isNullLike $activeSchOcc]} {
        catch {set schOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]}
    }
    foreach selObj $rawSel {
        set partObj [::BoomFlowCapture::normalizeBomCandidateObject $selObj $status]
        if {[::BoomFlowCapture::isNullLike $partObj]} {
            set partObj $selObj
        }
        set cls [::BoomFlowCapture::getDboClassName $partObj]
        if {[::BoomFlowCapture::isDefinitionObjectClass $cls] || ![::BoomFlowCapture::isLikelyBomObjectClass $cls]} {
            continue
        }
        set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $activeSchOcc $status]
        set objId [::BoomFlowPlugin::_getPartObjectIdSafe $partObj $status]
        set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
        set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
        set objKey [::BoomFlowIrApplier::_makePartObjectKey $occId $schOccId $activeHier $activePageName $objId]
        lappend items [::BoomFlowPlugin::jsonObject [list \
            "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
            "objectId" [::BoomFlowPlugin::jsonString $objId] \
            "occId" [::BoomFlowPlugin::jsonString $occId] \
            "refdes" [::BoomFlowPlugin::jsonString $refdes] \
            "pageName" [::BoomFlowPlugin::jsonString $activePageName] \
        ]]
    }
    return [::BoomFlowPlugin::jsonArray $items]
}

proc ::BoomFlowIrApplier::export_schematic_ir_v1 {argsVal ctx} {
    variable irVersion
    variable defaultMaxParts
    variable _exportPartItems
    variable _exportIncludeProps
    variable _exportCancelled

    ::BoomFlowIrApplier::_requireHostDispatch

    if {[bf_should_cancel]} {
        return [::BoomFlowPlugin::err "CANCELLED" "Schematic IR export cancelled before start"]
    }

    set dInfo [::BoomFlowIrApplier::_getActiveDesignInfo]
    if {![lindex $dInfo 0]} {
        return [::BoomFlowPlugin::err [lindex $dInfo 1] [lindex $dInfo 2]]
    }
    set designObj [lindex $dInfo 1]
    set status [lindex $dInfo 2]
    set dsnPath [lindex $dInfo 3]
    set dsnName [lindex $dInfo 4]
    set rootSch [lindex $dInfo 5]

    set argsPairs [::BoomFlowIrApplier::_getArgsPairs $ctx]
    set reqId [::BoomFlowPlugin::_kvGet $ctx requestId "schematic_ir"]
    set dropboxDir [::BoomFlowPlugin::_kvGet $ctx dropboxDir ""]

    set pageFilter [::BoomFlowIrApplier::_getTypedStr $argsPairs "pageFilter" ""]
    set maxParts [::BoomFlowIrApplier::_getTypedInt $argsPairs "maxParts" $defaultMaxParts]
    if {$maxParts <= 0} {
        set maxParts $defaultMaxParts
    }
    set includeProps 1
    set incNode [::BoomFlowIrApplier::_getTypedField $argsPairs "includeProps"]
    if {[lindex $incNode 0] eq "bool"} {
        set includeProps [expr {[lindex $incNode 1] ? 1 : 0}]
    }

    # Optional projections filter
    set wantPages 1
    set wantParts 1
    set wantSelection 1
    set projNode [::BoomFlowIrApplier::_getTypedField $argsPairs "projections"]
    if {[lindex $projNode 0] eq "array" && [llength [lindex $projNode 1]] > 0} {
        set projList {}
        foreach pe [lindex $projNode 1] {
            if {[lindex $pe 0] eq "string"} {
                lappend projList [lindex $pe 1]
            }
        }
        if {[lsearch -exact $projList "all"] < 0 && [lsearch -exact $projList "*"] < 0} {
            set wantPages [expr {[lsearch -exact $projList "pages"] >= 0 ? 1 : 0}]
            set wantParts [expr {[lsearch -exact $projList "parts"] >= 0 ? 1 : 0}]
            set wantSelection [expr {[lsearch -exact $projList "selection"] >= 0 ? 1 : 0}]
        }
    }

    set hierInfo [::BoomFlowCapture::getDesignHierarchyInfo $designObj $status]
    set preferOcc [::BoomFlowPlugin::_kvGet $hierInfo preferOccurrence 1]
    set pageEntries [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]

    if {$rootSch eq "" && [llength $pageEntries] > 0} {
        set rootSch [::BoomFlowPlugin::_kvGet [lindex $pageEntries 0] schematicName ""]
    }

    set supportedFields [list "projectMeta" "dsn" "rootSchematic"]
    set pageItems {}
    if {$wantPages} {
        lappend supportedFields "pages"
        foreach pe $pageEntries {
            if {[bf_should_cancel]} {
                return [::BoomFlowPlugin::err "CANCELLED" "Schematic IR export cancelled during page enumeration"]
            }
            set pObj [::BoomFlowPlugin::_kvGet $pe pageObj ""]
            set pName [::BoomFlowPlugin::_kvGet $pe pageName ""]
            set sName [::BoomFlowPlugin::_kvGet $pe schematicName ""]
            set rName [::BoomFlowPlugin::_kvGet $pe rawPageName ""]
            set hPath [::BoomFlowPlugin::_kvGet $pe hierPath ""]
            set sOccId [::BoomFlowPlugin::_kvGet $pe schOccId ""]
            set isReused [::BoomFlowPlugin::_kvGet $pe isReusedSchematic 0]
            set gInfo [::BoomFlowPlugin::getPageGridInfo $pObj]
            set gUnit [::BoomFlowPlugin::_kvGet $gInfo unit "inch"]
            set gMetric [::BoomFlowPlugin::_kvGet $gInfo isMetric 0]
            set gGran [::BoomFlowPlugin::_kvGet $gInfo granularity 100.0]

            set hClean [::BoomFlowIrApplier::_sanitizeKeyPath $hPath]
            set pClean [::BoomFlowIrApplier::_sanitizeKeySeg $pName]
            set pKey "page/${hClean}/${pClean}"
            lappend pageItems [::BoomFlowPlugin::jsonObject [list \
                "objectKey" [::BoomFlowPlugin::jsonString $pKey] \
                "pageName" [::BoomFlowPlugin::jsonString $pName] \
                "schematicName" [::BoomFlowPlugin::jsonString $sName] \
                "rawPageName" [::BoomFlowPlugin::jsonString $rName] \
                "hierPath" [::BoomFlowPlugin::jsonString $hPath] \
                "schOccId" [::BoomFlowPlugin::jsonString $sOccId] \
                "isReusedSchematic" [::BoomFlowIrApplier::_jsonBool $isReused] \
                "grid" [::BoomFlowPlugin::jsonObject [list \
                    "unit" [::BoomFlowPlugin::jsonString $gUnit] \
                    "isMetric" [::BoomFlowIrApplier::_jsonBool $gMetric] \
                    "granularity" $gGran \
                ]] \
            ]]
        }
    }

    set _exportPartItems {}
    set _exportIncludeProps $includeProps
    set _exportCancelled 0
    set complete 1

    if {$wantParts} {
        lappend supportedFields "parts"
        set withOpts [list pageFilter $pageFilter maxParts [expr {$maxParts + 1}]]
        set visitedCount [::BoomFlowSdk::with_parts ::BoomFlowIrApplier::_exportPartsCallback $withOpts]
        if {$_exportCancelled} {
            set _exportPartItems {}
            return [::BoomFlowPlugin::err "CANCELLED" "Schematic IR export cancelled during part enumeration"]
        }
        if {[llength $_exportPartItems] > $maxParts} {
            set _exportPartItems [lrange $_exportPartItems 0 [expr {$maxParts - 1}]]
            set complete 0
        }
    }

    set selJson {[]}
    if {$wantSelection} {
        lappend supportedFields "selection"
        set selJson [::BoomFlowIrApplier::_collectSelectionJson $designObj $status]
    }

    set sessionId [::BoomFlowIrApplier::_sessionId $ctx]
    set docEpoch [::BoomFlowIrApplier::_documentEpoch $ctx]
    set designRev [::BoomFlowIrApplier::_designRevision]
    set designId [string tolower [::BoomFlowPlugin::_normPath $dsnPath]]
    if {$designId eq ""} {
        set designId "unsaved:[string tolower $dsnName]"
    }

    set irJson [::BoomFlowPlugin::jsonObject [list \
        "irVersion" $irVersion \
        "host" [::BoomFlowPlugin::jsonString "capture"] \
        "sessionId" [::BoomFlowPlugin::jsonString $sessionId] \
        "designIdentity" [::BoomFlowPlugin::jsonString $designId] \
        "documentEpoch" $docEpoch \
        "designRevision" $designRev \
        "revisionSource" [::BoomFlowPlugin::jsonString "observed"] \
        "projectMeta" [::BoomFlowPlugin::jsonObject [list \
            "dsnPath" [::BoomFlowPlugin::jsonString $dsnPath] \
            "dsnName" [::BoomFlowPlugin::jsonString $dsnName] \
            "rootSchematic" [::BoomFlowPlugin::jsonString $rootSch] \
            "preferOccurrence" [::BoomFlowIrApplier::_jsonBool $preferOcc] \
        ]] \
        "dsn" [::BoomFlowPlugin::jsonObject [list \
            "path" [::BoomFlowPlugin::jsonString $dsnPath] \
            "name" [::BoomFlowPlugin::jsonString $dsnName] \
            "rootSchematic" [::BoomFlowPlugin::jsonString $rootSch] \
        ]] \
        "rootSchematic" [::BoomFlowPlugin::jsonString $rootSch] \
        "pages" [::BoomFlowPlugin::jsonArray $pageItems] \
        "parts" [::BoomFlowPlugin::jsonArray $_exportPartItems] \
        "selection" $selJson \
        "supportedFields" [::BoomFlowIrApplier::_jsonStrArray $supportedFields] \
        "complete" [::BoomFlowIrApplier::_jsonBool $complete] \
    ]]
    set _exportPartItems {}

    return [::BoomFlowPlugin::maybeSpillResponse $reqId $irJson $dropboxDir]
}

# ==============================================================================
# 2. Compensating MutationOps Applier: apply_mutations_v1
# ==============================================================================

proc ::BoomFlowIrApplier::_parseTargetFromOpPairs {opPairs} {
    set objKey [::BoomFlowIrApplier::_getTypedStr $opPairs "objectKey" ""]
    set occId [::BoomFlowIrApplier::_getTypedStr $opPairs "occId" ""]
    set objectId [::BoomFlowIrApplier::_getTypedStr $opPairs "objectId" ""]
    set schOccId [::BoomFlowIrApplier::_getTypedStr $opPairs "schOccId" ""]
    set hierPath [::BoomFlowIrApplier::_getTypedStr $opPairs "hierPath" ""]
    set pageName [::BoomFlowIrApplier::_getTypedStr $opPairs "pageName" ""]
    set refdes [::BoomFlowIrApplier::_getTypedStr $opPairs "refdes" ""]

    set targetNode [::BoomFlowIrApplier::_getTypedField $opPairs "target"]
    if {[lindex $targetNode 0] eq "object"} {
        set tPairs [lindex $targetNode 1]
        if {$objKey eq ""} { set objKey [::BoomFlowIrApplier::_getTypedStr $tPairs "objectKey" ""] }
        if {$occId eq ""} { set occId [::BoomFlowIrApplier::_getTypedStr $tPairs "occId" ""] }
        if {$objectId eq ""} { set objectId [::BoomFlowIrApplier::_getTypedStr $tPairs "objectId" ""] }
        if {$schOccId eq ""} { set schOccId [::BoomFlowIrApplier::_getTypedStr $tPairs "schOccId" ""] }
        if {$hierPath eq ""} { set hierPath [::BoomFlowIrApplier::_getTypedStr $tPairs "hierPath" ""] }
        if {$pageName eq ""} { set pageName [::BoomFlowIrApplier::_getTypedStr $tPairs "pageName" ""] }
        if {$refdes eq ""} { set refdes [::BoomFlowIrApplier::_getTypedStr $tPairs "refdes" ""] }
    }

    if {$objKey ne ""} {
        if {[regexp {\Apart/occ/(.+)\Z} $objKey _ kOcc]} {
            if {$occId eq ""} { set occId $kOcc }
        } elseif {[regexp {\Aocc:(.+)\Z} $objKey _ kOcc]} {
            if {$occId eq ""} { set occId $kOcc }
        } elseif {[regexp {\Apart/schocc/([^/]+)/(.+)\Z} $objKey _ kSch kObj]} {
            if {$schOccId eq ""} { set schOccId $kSch }
            if {$objectId eq ""} { set objectId $kObj }
        } elseif {[regexp {\Aschocc:([^:]+)::(.+)\Z} $objKey _ kSch kObj]} {
            if {$schOccId eq ""} { set schOccId $kSch }
            if {$objectId eq ""} { set objectId $kObj }
        } elseif {[regexp {\Apart/inst/(.+)\Z} $objKey _ rest]} {
            set segs [split $rest "/"]
            if {[llength $segs] >= 1 && $objectId eq ""} {
                set objectId [lindex $segs end]
            }
        }
    }

    return [list \
        objectKey $objKey \
        occId $occId \
        objectId $objectId \
        schOccId $schOccId \
        hierPath $hierPath \
        pageName $pageName \
        refdes $refdes \
    ]
}

# Resolves exact (partObj, occObj, pageObj, objectId, occId, hierPath, pageName)
# using ONLY scoped iterators (zero global ptr release).
proc ::BoomFlowIrApplier::_resolvePartAndOccurrence {designObj targetSpec status} {
    set targetOccId [string trim [::BoomFlowPlugin::_kvGet $targetSpec occId ""]]
    set targetObjId [string trim [::BoomFlowPlugin::_kvGet $targetSpec objectId ""]]
    set targetSchOccId [string trim [::BoomFlowPlugin::_kvGet $targetSpec schOccId ""]]
    set targetHier [::BoomFlowPlugin::_kvGet $targetSpec hierPath ""]
    set targetPage [::BoomFlowPlugin::_kvGet $targetSpec pageName ""]
    set targetRefdes [string trim [::BoomFlowPlugin::_kvGet $targetSpec refdes ""]]

    set partObj ""
    set occObj ""
    set pageObj ""
    set resObjId ""
    set resOccId ""
    set resHier $targetHier
    set resPage $targetPage

    # Fast exact lookup by occId when available
    if {$targetOccId ne "" && [llength [info procs ::BoomFlowCapture::getOccurrenceById]] > 0} {
        set candOcc ""
        catch {set candOcc [::BoomFlowCapture::getOccurrenceById $designObj $targetOccId $status]}
        if {![::BoomFlowCapture::isNullLike $candOcc]} {
            set occObj $candOcc
            set resOccId $targetOccId
            if {[llength [info procs ::BoomFlowCapture::getPartInstFromOccurrence]] > 0} {
                catch {set partObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]}
            }
            if {![::BoomFlowCapture::isNullLike $partObj]} {
                set resObjId [::BoomFlowPlugin::_getPartObjectIdSafe $partObj $status]
                if {[llength [info procs ::BoomFlowCapture::getOwnerObject]] > 0} {
                    catch {set pageObj [::BoomFlowCapture::getOwnerObject $partObj]}
                }
            }
            return [list \
                found 1 \
                ambiguous 0 \
                partObj $partObj \
                occObj $occObj \
                pageObj $pageObj \
                objectId $resObjId \
                occId $resOccId \
                hierPath $resHier \
                pageName $resPage \
            ]
        }
    }

    # Scoped page walk for objectId / occId / refdes
    set matches {}
    set pageEntries [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 1]
    foreach entry $pageEntries {
        set pObj [::BoomFlowPlugin::_kvGet $entry pageObj ""]
        set pName [::BoomFlowPlugin::_kvGet $entry pageName ""]
        set sOcc [::BoomFlowPlugin::_kvGet $entry schOcc ""]
        set sOccId [::BoomFlowPlugin::_kvGet $entry schOccId ""]
        set hPath [::BoomFlowPlugin::_kvGet $entry hierPath ""]

        if {$targetPage ne "" && ![string equal -nocase $pName $targetPage]} {
            continue
        }
        if {$targetHier ne "" && $hPath ne $targetHier} {
            continue
        }
        if {$targetSchOccId ne "" && $sOccId ne "" && $sOccId ne $targetSchOccId} {
            continue
        }
        if {[::BoomFlowCapture::isNullLike $pObj]} {
            continue
        }

        set iterObj ""
        foreach createArgs [list [list $status] [list]] {
            set cRes [::BoomFlowCapture::invokeMethod $pObj NewPartInstsIter $createArgs]
            if {[lindex $cRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $cRes 1]]} {
                set iterObj [lindex $cRes 1]
                break
            }
        }
        if {[::BoomFlowCapture::isNullLike $iterObj]} {
            continue
        }

        catch {
            while {1} {
                set nextObj ""
                foreach nextArgs [list [list $status] [list]] {
                    set nRes [::BoomFlowCapture::invokeMethod $iterObj NextPartInst $nextArgs]
                    if {[lindex $nRes 0] == 0 && ![::BoomFlowCapture::isNullLike [lindex $nRes 1]]} {
                        set nextObj [lindex $nRes 1]
                        break
                    }
                }
                if {[::BoomFlowCapture::isNullLike $nextObj]} {
                    break
                }
                set candPart [::BoomFlowCapture::normalizeBomCandidateObject $nextObj $status]
                if {[::BoomFlowCapture::isNullLike $candPart]} {
                    set candPart $nextObj
                }
                set cls [::BoomFlowCapture::getDboClassName $candPart]
                if {[::BoomFlowCapture::isDefinitionObjectClass $cls] || ![::BoomFlowCapture::isLikelyBomObjectClass $cls]} {
                    continue
                }
                if {[::BoomFlowCapture::isHierarchicalBlockPart $candPart $status]} {
                    continue
                }
                set candOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $candPart $sOcc $status]
                set candObjId [::BoomFlowPlugin::_getPartObjectIdSafe $candPart $status]
                set candOccId [::BoomFlowCapture::getOccurrenceIdSafe $candOcc $status]

                set matched 0
                if {$targetOccId ne ""} {
                    if {$candOccId eq $targetOccId} {
                        set matched 1
                    }
                } elseif {$targetObjId ne ""} {
                    if {$candObjId eq $targetObjId} {
                        set matched 1
                    }
                } elseif {$targetRefdes ne ""} {
                    set candRef [::BoomFlowCapture::resolvePartRefdesEffective $candPart $candOcc 1]
                    if {[string equal -nocase $candRef $targetRefdes]} {
                        set matched 1
                    }
                }

                if {$matched} {
                    lappend matches [list \
                        partObj $candPart \
                        occObj $candOcc \
                        pageObj $pObj \
                        objectId $candObjId \
                        occId $candOccId \
                        hierPath $hPath \
                        pageName $pName \
                    ]
                }
            }
        }
        catch {delete_DboPagePartInstsIter $iterObj}
        catch {$iterObj -delete}
    }

    set mCount [llength $matches]
    if {$mCount == 0} {
        return [list found 0 ambiguous 0]
    }
    if {$mCount > 1} {
        return [list found 0 ambiguous 1]
    }
    set m [lindex $matches 0]
    return [concat [list found 1 ambiguous 0] $m]
}

# Reads exact property presence, value, and readOnly state strictly from targetObj.
# Returns [list exists value readOnly matchedKey]
proc ::BoomFlowIrApplier::_readExactPropOnScope {targetObj propName status} {
    set pair [::BoomFlowPlugin::_collectScopedObjectProps $targetObj $status]
    set propsKv [lindex $pair 0]
    set roKv [lindex $pair 1]

    array set roMap {}
    foreach {rk rv} $roKv {
        if {$rv} {
            set roMap([string tolower $rk]) 1
        }
    }

    set isRo [::BoomFlowIrApplier::_isReadOnlyPropName $propName]
    if {[info exists roMap([string tolower $propName])]} {
        set isRo 1
    }

    # Exact case match first
    foreach {k v} $propsKv {
        if {$k eq $propName} {
            return [list 1 $v $isRo $k]
        }
    }
    # Case-insensitive fallback match
    foreach {k v} $propsKv {
        if {[string equal -nocase $k $propName]} {
            return [list 1 $v $isRo $k]
        }
    }
    return [list 0 "" $isRo $propName]
}

# Writes property strictly onto targetObj (NEVER switches instance <-> occurrence!).
proc ::BoomFlowIrApplier::_writePropExactScope {targetObj propName newValue status} {
    if {[::BoomFlowCapture::isNullLike $targetObj] || $propName eq ""} {
        return 0
    }
    set ok [::BoomFlowCapture::_trySetPropOnObjectExact $targetObj $propName $newValue $status]
    if {$ok} {
        catch {$targetObj MarkModified $status}
        catch {$targetObj MarkModified}
    }
    return $ok
}

# Deletes property strictly from targetObj (NEVER switches instance <-> occurrence!).
proc ::BoomFlowIrApplier::_deletePropExactScope {targetObj propName status} {
    if {[::BoomFlowCapture::isNullLike $targetObj] || $propName eq ""} {
        return 0
    }
    set ok [::BoomFlowCapture::_tryDeletePropOnObjectExact $targetObj $propName $status]
    if {$ok} {
        catch {$targetObj MarkModified $status}
        catch {$targetObj MarkModified}
    }
    return $ok
}

proc ::BoomFlowIrApplier::_buildMutationEnvelope {isOk code statusStr planId opId designRev errCode errMsg receiptsJsonList countsKv} {
    set dataPairs [list \
        "status" [::BoomFlowPlugin::jsonString $statusStr] \
        "planId" [::BoomFlowPlugin::jsonString $planId] \
        "operationId" [::BoomFlowPlugin::jsonString $opId] \
        "designRevision" $designRev \
    ]
    foreach {ck cv} $countsKv {
        lappend dataPairs $ck $cv
    }
    lappend dataPairs "receipts" [::BoomFlowPlugin::jsonArray $receiptsJsonList]
    set dataJson [::BoomFlowPlugin::jsonObject $dataPairs]

    if {$isOk} {
        return [::BoomFlowPlugin::jsonObject [list \
            "ok" "true" \
            "code" [::BoomFlowPlugin::jsonString "OK"] \
            "data" $dataJson \
            "error" "null" \
        ]]
    }
    set errJson [::BoomFlowPlugin::jsonObject [list \
        "code" [::BoomFlowPlugin::jsonString $errCode] \
        "message" [::BoomFlowPlugin::jsonString $errMsg] \
    ]]
    return [::BoomFlowPlugin::jsonObject [list \
        "ok" "false" \
        "code" [::BoomFlowPlugin::jsonString $code] \
        "data" $dataJson \
        "error" $errJson \
    ]]
}

proc ::BoomFlowIrApplier::_applyHighlightOp {designObj opPairs opIdx status} {
    set clearPrev [::BoomFlowIrApplier::_getTypedBool $opPairs "clearPrevious" 1]
    if {$clearPrev && [llength [info commands UnSelectAll]] > 0} {
        catch {UnSelectAll}
    }

    set targets {}
    set itemsNode [::BoomFlowIrApplier::_getTypedField $opPairs "items"]
    if {[lindex $itemsNode 0] eq "missing"} {
        set itemsNode [::BoomFlowIrApplier::_getTypedField $opPairs "objectKeys"]
    }
    if {[lindex $itemsNode 0] eq "array"} {
        foreach elem [lindex $itemsNode 1] {
            set etype [lindex $elem 0]
            if {$etype eq "string"} {
                lappend targets [::BoomFlowIrApplier::_parseTargetFromOpPairs [list "objectKey" $elem]]
            } elseif {$etype eq "object"} {
                lappend targets [::BoomFlowIrApplier::_parseTargetFromOpPairs [lindex $elem 1]]
            }
        }
    } elseif {[::BoomFlowPlugin::_typedObjHas $opPairs "objectKey"]} {
        lappend targets [::BoomFlowIrApplier::_parseTargetFromOpPairs $opPairs]
    }

    set dsnName ""
    catch {set dsnName [::BoomFlowCapture::tryGetObjectName $designObj]}
    set highlightedCount 0
    foreach tSpec $targets {
        set occId [::BoomFlowPlugin::_kvGet $tSpec occId ""]
        set objId [::BoomFlowPlugin::_kvGet $tSpec objectId ""]
        set done 0
        if {$occId ne "" && $dsnName ne "" && [llength [info commands SelectObjectByOccId]] > 0} {
            if {[catch {SelectObjectByOccId $dsnName $occId}] == 0} {
                incr highlightedCount
                set done 1
            }
        }
        if {!$done && $objId ne "" && [llength [info commands SelectObjectById]] > 0} {
            if {[catch {SelectObjectById $objId}] == 0} {
                incr highlightedCount
                set done 1
            }
        }
        if {!$done} {
            set resolved [::BoomFlowIrApplier::_resolvePartAndOccurrence $designObj $tSpec $status]
            if {[::BoomFlowPlugin::_kvGet $resolved found 0]} {
                set rOccId [::BoomFlowPlugin::_kvGet $resolved occId ""]
                set rObjId [::BoomFlowPlugin::_kvGet $resolved objectId ""]
                if {$rOccId ne "" && $dsnName ne "" && [llength [info commands SelectObjectByOccId]] > 0} {
                    if {[catch {SelectObjectByOccId $dsnName $rOccId}] == 0} {
                        incr highlightedCount
                        set done 1
                    }
                }
                if {!$done && $rObjId ne "" && [llength [info commands SelectObjectById]] > 0} {
                    if {[catch {SelectObjectById $rObjId}] == 0} {
                        incr highlightedCount
                    }
                }
            }
        }
    }

    return [::BoomFlowPlugin::jsonObject [list \
        "index" $opIdx \
        "op" [::BoomFlowPlugin::jsonString "highlightItems.v1"] \
        "status" [::BoomFlowPlugin::jsonString "APPLIED"] \
        "highlightedCount" $highlightedCount \
    ]]
}

proc ::BoomFlowIrApplier::apply_mutations_v1 {argsVal ctx} {
    ::BoomFlowIrApplier::_requireHostDispatch

    set dInfo [::BoomFlowIrApplier::_getActiveDesignInfo]
    if {![lindex $dInfo 0]} {
        return [::BoomFlowPlugin::err [lindex $dInfo 1] [lindex $dInfo 2]]
    }
    set designObj [lindex $dInfo 1]
    set status [lindex $dInfo 2]

    set argsPairs [::BoomFlowIrApplier::_getArgsPairs $ctx]
    set reqPairs [::BoomFlowIrApplier::_getReqPairs $ctx]

    set planId [::BoomFlowIrApplier::_getTypedStr $argsPairs "planId" ""]
    if {$planId eq ""} {
        set planId [::BoomFlowIrApplier::_getTypedStr $reqPairs "planId" ""]
    }
    set opId [::BoomFlowIrApplier::_getTypedStr $argsPairs "operationId" ""]
    if {$opId eq ""} {
        set opId [::BoomFlowPlugin::_kvGet $ctx operationId ""]
    }

    set opsNode [::BoomFlowIrApplier::_getTypedField $argsPairs "operations"]
    if {[lindex $opsNode 0] eq "missing"} {
        set opsNode [::BoomFlowIrApplier::_getTypedField $reqPairs "operations"]
    }
    if {[lindex $opsNode 0] ne "array"} {
        return [::BoomFlowIrApplier::_buildMutationEnvelope 0 "INVALID_OPERATIONS" "ROLLED_BACK" \
            $planId $opId [::BoomFlowIrApplier::_designRevision] \
            "INVALID_OPERATIONS" "operations must be a JSON array" {} \
            [list preflightFailed "true" zeroWrites "true" appliedCount 0 compensatedCount 0 uncompensatedCount 0 failedCount 0 skippedCount 0]]
    }
    set rawOps [lindex $opsNode 1]

    # Phase 0: Separate mutating ops and view ops, reject unknown op types upfront
    set propOps {}
    set viewOps {}
    set opIdx 0
    foreach opElem $rawOps {
        if {[lindex $opElem 0] ne "object"} {
            return [::BoomFlowIrApplier::_buildMutationEnvelope 0 "INVALID_OPERATION" "ROLLED_BACK" \
                $planId $opId [::BoomFlowIrApplier::_designRevision] \
                "INVALID_OPERATION" "Operation at index $opIdx must be a JSON object" {} \
                [list preflightFailed "true" zeroWrites "true" appliedCount 0 compensatedCount 0 uncompensatedCount 0 failedCount 1 skippedCount 0]]
        }
        set opPairs [lindex $opElem 1]
        set opType [::BoomFlowIrApplier::_getTypedStr $opPairs "op" ""]
        if {$opType eq "setPartProp.v1"} {
            lappend propOps [list $opIdx $opPairs]
        } elseif {$opType eq "highlightItems.v1"} {
            lappend viewOps [list $opIdx $opPairs]
        } else {
            return [::BoomFlowIrApplier::_buildMutationEnvelope 0 "UNSUPPORTED_OPERATION" "ROLLED_BACK" \
                $planId $opId [::BoomFlowIrApplier::_designRevision] \
                "UNSUPPORTED_OPERATION" "Unsupported Capture mutation op: $opType" {} \
                [list preflightFailed "true" zeroWrites "true" appliedCount 0 compensatedCount 0 uncompensatedCount 0 failedCount 1 skippedCount 0]]
        }
        incr opIdx
    }

    # Phase 1: Full pre-flight of ALL setPartProp.v1 ops (ZERO writes until every target passes!)
    set plannedItems {}
    set preflightReceipts {}
    set preflightFailed 0
    set firstPfCode ""
    set firstPfMsg ""
    array set seenTargetProp {}

    foreach entry $propOps {
        set idx [lindex $entry 0]
        set opPairs [lindex $entry 1]

        if {[bf_should_cancel]} {
            set preflightFailed 1
            if {$firstPfCode eq ""} {
                set firstPfCode "CANCELLED"
                set firstPfMsg "Mutation batch cancelled during pre-flight"
            }
            lappend preflightReceipts [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "status" [::BoomFlowPlugin::jsonString "CANCELLED"] \
                "errorCode" [::BoomFlowPlugin::jsonString "CANCELLED"] \
                "message" [::BoomFlowPlugin::jsonString "Cancelled during pre-flight"] \
            ]]
            continue
        }

        set targetSpec [::BoomFlowIrApplier::_parseTargetFromOpPairs $opPairs]
        set objKey [::BoomFlowPlugin::_kvGet $targetSpec objectKey ""]
        set targetScope [::BoomFlowIrApplier::_getTypedStr $opPairs "targetScope" ""]
        set propName [::BoomFlowIrApplier::_getTypedStr $opPairs "propName" ""]
        if {$propName eq ""} {
            set propName [::BoomFlowIrApplier::_getTypedStr $opPairs "property" ""]
        }

        set setNode [::BoomFlowIrApplier::_getTypedField $opPairs "set"]
        set hasNewVal 0
        set isDeleteOp 0
        set newValue ""
        if {[lindex $setNode 0] eq "object"} {
            set setPairs [lindex $setNode 1]
            if {$propName eq ""} {
                set propName [::BoomFlowIrApplier::_getTypedStr $setPairs "propName" ""]
            }
            set vNode [::BoomFlowIrApplier::_getTypedField $setPairs "value"]
            if {[lindex $vNode 0] eq "string"} {
                set hasNewVal 1
                set newValue [lindex $vNode 1]
            } elseif {[lindex $vNode 0] eq "null"} {
                set hasNewVal 1
                set isDeleteOp 1
                set newValue ""
            }
        }
        if {!$hasNewVal} {
            set vNode [::BoomFlowIrApplier::_getTypedField $opPairs "newValue"]
            if {[lindex $vNode 0] eq "string"} {
                set hasNewVal 1
                set newValue [lindex $vNode 1]
            } elseif {[lindex $vNode 0] eq "null"} {
                set hasNewVal 1
                set isDeleteOp 1
                set newValue ""
            } else {
                set vNode [::BoomFlowIrApplier::_getTypedField $opPairs "propValue"]
                if {[lindex $vNode 0] eq "string"} {
                    set hasNewVal 1
                    set newValue [lindex $vNode 1]
                }
            }
        }

        set pfErrCode ""
        set pfErrMsg ""

        if {$targetScope ne "instance" && $targetScope ne "occurrence"} {
            set pfErrCode "INVALID_TARGET_SCOPE"
            set pfErrMsg "targetScope must explicitly be 'instance' or 'occurrence'"
        } elseif {$propName eq ""} {
            set pfErrCode "INVALID_PROPERTY"
            set pfErrMsg "setPartProp.v1 requires a non-empty propName"
        } elseif {[::BoomFlowIrApplier::_isReadOnlyPropName $propName]} {
            set pfErrCode "READ_ONLY_PROPERTY"
            set pfErrMsg "Property '$propName' is read-only"
        } elseif {!$hasNewVal} {
            set pfErrCode "INVALID_VALUE"
            set pfErrMsg "setPartProp.v1 requires a string newValue or set.value"
        }

        set targetObj ""
        set pageObj ""
        set resolvedObjId ""
        set resolvedOccId ""
        set origExists 0
        set origValue ""
        set isRo 0

        if {$pfErrCode eq ""} {
            set res [::BoomFlowIrApplier::_resolvePartAndOccurrence $designObj $targetSpec $status]
            if {[::BoomFlowPlugin::_kvGet $res ambiguous 0]} {
                set pfErrCode "TARGET_AMBIGUOUS"
                set pfErrMsg "Target part selector matched multiple parts"
            } elseif {![::BoomFlowPlugin::_kvGet $res found 0]} {
                set pfErrCode "TARGET_NOT_FOUND"
                set pfErrMsg "Target part could not be resolved"
            } else {
                set partObj [::BoomFlowPlugin::_kvGet $res partObj ""]
                set occObj [::BoomFlowPlugin::_kvGet $res occObj ""]
                set pageObj [::BoomFlowPlugin::_kvGet $res pageObj ""]
                set resolvedObjId [::BoomFlowPlugin::_kvGet $res objectId ""]
                set resolvedOccId [::BoomFlowPlugin::_kvGet $res occId ""]

                # STRICT scope enforcement: NEVER silently switch instance <-> occurrence!
                if {$targetScope eq "occurrence"} {
                    set castOcc $occObj
                    if {![::BoomFlowCapture::isNullLike $occObj] && [llength [info procs ::BoomFlowCapture::castToInstOccurrence]] > 0} {
                        set castOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
                    }
                    if {[::BoomFlowCapture::isNullLike $castOcc]} {
                        set pfErrCode "OCCURRENCE_TARGET_NOT_FOUND"
                        set pfErrMsg "Occurrence object not found; refusing to fall back to instance scope"
                    } else {
                        set targetObj $castOcc
                    }
                } else {
                    if {[::BoomFlowCapture::isNullLike $partObj]} {
                        set pfErrCode "INSTANCE_TARGET_NOT_FOUND"
                        set pfErrMsg "Instance object not found; refusing to fall back to occurrence scope"
                    } else {
                        set targetObj $partObj
                    }
                }
            }
        }

        if {$pfErrCode eq ""} {
            set scopeKey "${targetScope}|${targetObj}|[string tolower $propName]"
            if {[info exists seenTargetProp($scopeKey)]} {
                set pfErrCode "CONFLICTING_MUTATION"
                set pfErrMsg "Duplicate mutation targeting same object, scope, and property '$propName'"
            } else {
                set seenTargetProp($scopeKey) 1
            }
        }

        if {$pfErrCode eq ""} {
            set curRead [::BoomFlowIrApplier::_readExactPropOnScope $targetObj $propName $status]
            set origExists [lindex $curRead 0]
            set origValue [lindex $curRead 1]
            set isRo [lindex $curRead 2]
            if {$isRo} {
                set pfErrCode "READ_ONLY_PROPERTY"
                set pfErrMsg "Property '$propName' is marked read-only on target object"
            }
        }

        # Validate expect preconditions (distinguishing absent vs empty string "")
        if {$pfErrCode eq ""} {
            set expNode [::BoomFlowIrApplier::_getTypedField $opPairs "expect"]
            set expExistsNode [list "missing" ""]
            set expValNode [list "missing" ""]
            if {[lindex $expNode 0] eq "object"} {
                set expPairs [lindex $expNode 1]
                set expExistsNode [::BoomFlowIrApplier::_getTypedField $expPairs "exists"]
                set expValNode [::BoomFlowIrApplier::_getTypedField $expPairs "oldValue"]
                if {[lindex $expValNode 0] eq "missing"} {
                    set expValNode [::BoomFlowIrApplier::_getTypedField $expPairs "value"]
                }
            } else {
                set expExistsNode [::BoomFlowIrApplier::_getTypedField $opPairs "expectExists"]
                set expValNode [::BoomFlowIrApplier::_getTypedField $opPairs "expectValue"]
            }
            if {[lindex $expExistsNode 0] eq "bool"} {
                set expExists [expr {[lindex $expExistsNode 1] ? 1 : 0}]
                if {$expExists != $origExists} {
                    set pfErrCode "PRECONDITION_FAILED"
                    set pfErrMsg "Property '$propName' existence mismatch (expected $expExists actual $origExists)"
                }
            }
            if {$pfErrCode eq ""} {
                set evType [lindex $expValNode 0]
                if {$evType eq "null"} {
                    if {$origExists} {
                        set pfErrCode "PRECONDITION_FAILED"
                        set pfErrMsg "Expected property '$propName' to be absent, but it exists"
                    }
                } elseif {$evType eq "string"} {
                    set expVal [lindex $expValNode 1]
                    if {!$origExists || $origValue ne $expVal} {
                        set pfErrCode "PRECONDITION_FAILED"
                        set pfErrMsg "Property '$propName' value mismatch (expected '$expVal' actual '$origValue' exists=$origExists)"
                    }
                }
            }
        }

        if {$pfErrCode ne ""} {
            set preflightFailed 1
            if {$firstPfCode eq ""} {
                set firstPfCode $pfErrCode
                set firstPfMsg $pfErrMsg
            }
            lappend preflightReceipts [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                "propName" [::BoomFlowPlugin::jsonString $propName] \
                "status" [::BoomFlowPlugin::jsonString "PREFLIGHT_FAILED"] \
                "errorCode" [::BoomFlowPlugin::jsonString $pfErrCode] \
                "message" [::BoomFlowPlugin::jsonString $pfErrMsg] \
            ]]
        } else {
            lappend plannedItems [list \
                index $idx \
                objectKey $objKey \
                targetScope $targetScope \
                propName $propName \
                isDelete $isDeleteOp \
                newValue $newValue \
                targetObj $targetObj \
                pageObj $pageObj \
                objectId $resolvedObjId \
                occId $resolvedOccId \
                origExists $origExists \
                origValue $origValue \
            ]
            lappend preflightReceipts [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                "propName" [::BoomFlowPlugin::jsonString $propName] \
                "status" [::BoomFlowPlugin::jsonString "SKIPPED"] \
            ]]
        }
    }

    if {$preflightFailed} {
        return [::BoomFlowIrApplier::_buildMutationEnvelope 0 $firstPfCode "ROLLED_BACK" \
            $planId $opId [::BoomFlowIrApplier::_designRevision] \
            $firstPfCode $firstPfMsg $preflightReceipts \
            [list \
                preflightFailed "true" \
                zeroWrites "true" \
                appliedCount 0 \
                compensatedCount 0 \
                uncompensatedCount 0 \
                failedCount 1 \
                skippedCount [llength $plannedItems] \
            ]]
    }

    # Phase 2: Sequential apply with bf_should_cancel polling & immediate read-back
    set appliedItems {}
    array set itemReceipt {}
    array set touchedPages {}
    set batchFailed 0
    set failCode ""
    set failMsg ""
    set anyPartiallyMutated 0
    set skippedCount 0
    set failedCount 0

    foreach item $plannedItems {
        set idx [::BoomFlowPlugin::_kvGet $item index 0]
        set objKey [::BoomFlowPlugin::_kvGet $item objectKey ""]
        set targetScope [::BoomFlowPlugin::_kvGet $item targetScope ""]
        set propName [::BoomFlowPlugin::_kvGet $item propName ""]
        set isDelete [::BoomFlowPlugin::_kvGet $item isDelete 0]
        set newValue [::BoomFlowPlugin::_kvGet $item newValue ""]
        set targetObj [::BoomFlowPlugin::_kvGet $item targetObj ""]
        set pageObj [::BoomFlowPlugin::_kvGet $item pageObj ""]
        set origExists [::BoomFlowPlugin::_kvGet $item origExists 0]
        set origValue [::BoomFlowPlugin::_kvGet $item origValue ""]

        if {$batchFailed} {
            incr skippedCount
            set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                "propName" [::BoomFlowPlugin::jsonString $propName] \
                "status" [::BoomFlowPlugin::jsonString "SKIPPED"] \
            ]]
            continue
        }

        if {[bf_should_cancel]} {
            set batchFailed 1
            set failCode "CANCELLED"
            set failMsg "Mutation batch cancelled by host"
            incr failedCount
            set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                "propName" [::BoomFlowPlugin::jsonString $propName] \
                "status" [::BoomFlowPlugin::jsonString "CANCELLED"] \
                "errorCode" [::BoomFlowPlugin::jsonString "CANCELLED"] \
                "message" [::BoomFlowPlugin::jsonString $failMsg] \
            ]]
            continue
        }

        set writeOk 0
        set writeErr ""
        if {$isDelete} {
            if {!$origExists} {
                set writeOk 1
            } elseif {[catch {set writeOk [::BoomFlowIrApplier::_deletePropExactScope $targetObj $propName $status]} writeErr] != 0} {
                set writeOk 0
            }
        } else {
            if {[catch {set writeOk [::BoomFlowIrApplier::_writePropExactScope $targetObj $propName $newValue $status]} writeErr] != 0} {
                set writeOk 0
            }
        }

        if {!$writeOk} {
            set batchFailed 1
            set failCode "WRITE_FAILED"
            set failMsg [expr {$writeErr ne "" ? "Failed to write '$propName': $writeErr" : "Failed to write property '$propName' on $targetScope"}]
            incr failedCount
            # Check whether the failed write left an unintended side-effect
            set checkRead [::BoomFlowIrApplier::_readExactPropOnScope $targetObj $propName $status]
            set cEx [lindex $checkRead 0]
            set cVal [lindex $checkRead 1]
            if {$cEx != $origExists || $cVal ne $origValue} {
                set anyPartiallyMutated 1
            }
            set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                "propName" [::BoomFlowPlugin::jsonString $propName] \
                "origExists" [::BoomFlowIrApplier::_jsonBool $origExists] \
                "oldValue" [expr {$origExists ? [::BoomFlowPlugin::jsonString $origValue] : "null"}] \
                "newValue" [::BoomFlowPlugin::jsonString $newValue] \
                "status" [::BoomFlowPlugin::jsonString "FAILED"] \
                "errorCode" [::BoomFlowPlugin::jsonString $failCode] \
                "message" [::BoomFlowPlugin::jsonString $failMsg] \
            ]]
            continue
        }

        # Immediate read-back verification on the exact target scope
        set rb [::BoomFlowIrApplier::_readExactPropOnScope $targetObj $propName $status]
        set rbExists [lindex $rb 0]
        set rbVal [lindex $rb 1]
        set rbMismatch 0
        if {$isDelete} {
            if {$rbExists} {
                set rbMismatch 1
            }
        } else {
            if {!$rbExists || $rbVal ne $newValue} {
                set rbMismatch 1
            }
        }
        if {$rbMismatch} {
            set batchFailed 1
            set failCode "READBACK_MISMATCH"
            set failMsg "Read-back mismatch for '$propName': expected '$newValue' actual '$rbVal' (exists=$rbExists)"
            incr failedCount
            if {$rbExists != $origExists || $rbVal ne $origValue} {
                set anyPartiallyMutated 1
            }
            set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                "index" $idx \
                "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                "propName" [::BoomFlowPlugin::jsonString $propName] \
                "origExists" [::BoomFlowIrApplier::_jsonBool $origExists] \
                "oldValue" [expr {$origExists ? [::BoomFlowPlugin::jsonString $origValue] : "null"}] \
                "newValue" [::BoomFlowPlugin::jsonString $newValue] \
                "actualValue" [expr {$rbExists ? [::BoomFlowPlugin::jsonString $rbVal] : "null"}] \
                "status" [::BoomFlowPlugin::jsonString "FAILED"] \
                "errorCode" [::BoomFlowPlugin::jsonString $failCode] \
                "message" [::BoomFlowPlugin::jsonString $failMsg] \
            ]]
            continue
        }

        if {![::BoomFlowCapture::isNullLike $pageObj]} {
            set touchedPages([string trim "$pageObj"]) $pageObj
        }
        lappend appliedItems $item
        set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
            "index" $idx \
            "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
            "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
            "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
            "propName" [::BoomFlowPlugin::jsonString $propName] \
            "origExists" [::BoomFlowIrApplier::_jsonBool $origExists] \
            "oldValue" [expr {$origExists ? [::BoomFlowPlugin::jsonString $origValue] : "null"}] \
            "newValue" [expr {$isDelete ? "null" : [::BoomFlowPlugin::jsonString $newValue]}] \
            "status" [::BoomFlowPlugin::jsonString "APPLIED"] \
        ]]
    }

    # Phase 3: Reverse compensation if an error or cancel occurred mid-batch
    if {$batchFailed} {
        set compensatedCount 0
        set uncompensatedCount 0
        set nApplied [llength $appliedItems]
        for {set i [expr {$nApplied - 1}]} {$i >= 0} {incr i -1} {
            set item [lindex $appliedItems $i]
            set idx [::BoomFlowPlugin::_kvGet $item index 0]
            set objKey [::BoomFlowPlugin::_kvGet $item objectKey ""]
            set targetScope [::BoomFlowPlugin::_kvGet $item targetScope ""]
            set propName [::BoomFlowPlugin::_kvGet $item propName ""]
            set newValue [::BoomFlowPlugin::_kvGet $item newValue ""]
            set targetObj [::BoomFlowPlugin::_kvGet $item targetObj ""]
            set origExists [::BoomFlowPlugin::_kvGet $item origExists 0]
            set origValue [::BoomFlowPlugin::_kvGet $item origValue ""]

            # Re-read BEFORE compensating: compensate ONLY if current value STILL matches newValue!
            set curCheck [::BoomFlowIrApplier::_readExactPropOnScope $targetObj $propName $status]
            set curExists [lindex $curCheck 0]
            set curVal [lindex $curCheck 1]

            if {!$curExists || $curVal ne $newValue} {
                incr uncompensatedCount
                set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                    "index" $idx \
                    "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                    "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                    "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                    "propName" [::BoomFlowPlugin::jsonString $propName] \
                    "origExists" [::BoomFlowIrApplier::_jsonBool $origExists] \
                    "oldValue" [expr {$origExists ? [::BoomFlowPlugin::jsonString $origValue] : "null"}] \
                    "newValue" [::BoomFlowPlugin::jsonString $newValue] \
                    "actualValue" [expr {$curExists ? [::BoomFlowPlugin::jsonString $curVal] : "null"}] \
                    "status" [::BoomFlowPlugin::jsonString "STILL_APPLIED"] \
                    "compensationStatus" [::BoomFlowPlugin::jsonString "SKIPPED_VALUE_DRIFT"] \
                ]]
                continue
            }

            set compWriteOk 0
            if {$origExists} {
                catch {set compWriteOk [::BoomFlowIrApplier::_writePropExactScope $targetObj $propName $origValue $status]}
            } else {
                catch {set compWriteOk [::BoomFlowIrApplier::_deletePropExactScope $targetObj $propName $status]}
            }

            # Re-read AFTER compensation to verify restoration!
            set postCheck [::BoomFlowIrApplier::_readExactPropOnScope $targetObj $propName $status]
            set postExists [lindex $postCheck 0]
            set postVal [lindex $postCheck 1]

            set verifiedRestored 0
            if {$compWriteOk} {
                if {$origExists} {
                    if {$postExists && $postVal eq $origValue} {
                        set verifiedRestored 1
                    }
                } else {
                    if {!$postExists} {
                        set verifiedRestored 1
                    }
                }
            }

            if {$verifiedRestored} {
                incr compensatedCount
                set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                    "index" $idx \
                    "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                    "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                    "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                    "propName" [::BoomFlowPlugin::jsonString $propName] \
                    "origExists" [::BoomFlowIrApplier::_jsonBool $origExists] \
                    "oldValue" [expr {$origExists ? [::BoomFlowPlugin::jsonString $origValue] : "null"}] \
                    "newValue" [::BoomFlowPlugin::jsonString $newValue] \
                    "status" [::BoomFlowPlugin::jsonString "ROLLED_BACK"] \
                    "compensationStatus" [::BoomFlowPlugin::jsonString "COMPENSATED"] \
                ]]
            } else {
                incr uncompensatedCount
                set itemReceipt($idx) [::BoomFlowPlugin::jsonObject [list \
                    "index" $idx \
                    "op" [::BoomFlowPlugin::jsonString "setPartProp.v1"] \
                    "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                    "targetScope" [::BoomFlowPlugin::jsonString $targetScope] \
                    "propName" [::BoomFlowPlugin::jsonString $propName] \
                    "origExists" [::BoomFlowIrApplier::_jsonBool $origExists] \
                    "oldValue" [expr {$origExists ? [::BoomFlowPlugin::jsonString $origValue] : "null"}] \
                    "newValue" [::BoomFlowPlugin::jsonString $newValue] \
                    "actualExists" [::BoomFlowIrApplier::_jsonBool $postExists] \
                    "actualValue" [expr {$postExists ? [::BoomFlowPlugin::jsonString $postVal] : "null"}] \
                    "status" [::BoomFlowPlugin::jsonString "PARTIAL"] \
                    "compensationStatus" [::BoomFlowPlugin::jsonString "COMPENSATION_FAILED"] \
                ]]
            }
        }

        foreach pKey [array names touchedPages] {
            if {[llength [info commands DboTclHelper_sEvalPage]] > 0} {
                catch {DboTclHelper_sEvalPage $touchedPages($pKey)}
            }
        }

        set finalStatus "ROLLED_BACK"
        if {$uncompensatedCount > 0 || $anyPartiallyMutated} {
            set finalStatus "PARTIAL"
            ::BoomFlowIrApplier::_bumpRevision
        }

        set orderedReceipts {}
        foreach item $plannedItems {
            set idx [::BoomFlowPlugin::_kvGet $item index 0]
            if {[info exists itemReceipt($idx)]} {
                lappend orderedReceipts $itemReceipt($idx)
            }
        }

        return [::BoomFlowIrApplier::_buildMutationEnvelope 0 $finalStatus $finalStatus \
            $planId $opId [::BoomFlowIrApplier::_designRevision] \
            $failCode $failMsg $orderedReceipts \
            [list \
                preflightFailed "false" \
                zeroWrites [::BoomFlowIrApplier::_jsonBool [expr {$nApplied == 0 && !$anyPartiallyMutated}]] \
                appliedCount $uncompensatedCount \
                compensatedCount $compensatedCount \
                uncompensatedCount $uncompensatedCount \
                failedCount $failedCount \
                skippedCount $skippedCount \
            ]]
    }

    # Phase 4: Commit touched pages & run non-mutating view effects (highlightItems.v1)
    foreach pKey [array names touchedPages] {
        if {[llength [info commands DboTclHelper_sEvalPage]] > 0} {
            catch {DboTclHelper_sEvalPage $touchedPages($pKey)}
        }
    }
    if {[llength $appliedItems] > 0} {
        ::BoomFlowIrApplier::_bumpRevision
        if {[llength [info commands ZoomRedraw]] > 0} {
            catch {ZoomRedraw}
        }
    }

    foreach vEntry $viewOps {
        set vIdx [lindex $vEntry 0]
        set vPairs [lindex $vEntry 1]
        set itemReceipt($vIdx) [::BoomFlowIrApplier::_applyHighlightOp $designObj $vPairs $vIdx $status]
    }

    set allIndices {}
    foreach idxKey [array names itemReceipt] {
        lappend allIndices $idxKey
    }
    set orderedReceipts {}
    foreach idxKey [lsort -integer $allIndices] {
        lappend orderedReceipts $itemReceipt($idxKey)
    }

    return [::BoomFlowIrApplier::_buildMutationEnvelope 1 "OK" "COMMITTED" \
        $planId $opId [::BoomFlowIrApplier::_designRevision] \
        "" "" $orderedReceipts \
        [list \
            preflightFailed "false" \
            zeroWrites [::BoomFlowIrApplier::_jsonBool [expr {[llength $appliedItems] == 0}]] \
            appliedCount [llength $appliedItems] \
            compensatedCount 0 \
            uncompensatedCount 0 \
            failedCount 0 \
            skippedCount 0 \
        ]]
}

# ==============================================================================
# 3. Draft Exporter: export_draft_v1
# ==============================================================================

proc ::BoomFlowIrApplier::export_draft_v1 {argsVal ctx} {
    ::BoomFlowIrApplier::_requireHostDispatch

    if {[bf_should_cancel]} {
        return [::BoomFlowPlugin::err "CANCELLED" "Draft export cancelled before start"]
    }

    set dInfo [::BoomFlowIrApplier::_getActiveDesignInfo]
    if {![lindex $dInfo 0]} {
        return [::BoomFlowPlugin::err [lindex $dInfo 1] [lindex $dInfo 2]]
    }
    set designObj [lindex $dInfo 1]
    set status [lindex $dInfo 2]
    set dsnPath [lindex $dInfo 3]
    set dsnName [lindex $dInfo 4]

    set reqId [::BoomFlowPlugin::_kvGet $ctx requestId "capture_draft"]
    set dropboxDir [::BoomFlowPlugin::_kvGet $ctx dropboxDir ""]

    set activePageObj ""
    set activePageJson "null"
    set activeSchOcc ""
    set activePageName ""
    set activeHier ""
    set activeSchOccId ""

    if {[llength [info procs ::BoomFlowCapture::getActivePageObject]] > 0} {
        catch {set activePageObj [::BoomFlowCapture::getActivePageObject]}
    }
    if {![::BoomFlowCapture::isNullLike $activePageObj]} {
        set rawPage [::BoomFlowCapture::tryGetObjectName $activePageObj]
        set schName ""
        if {[llength [info procs ::BoomFlowCapture::getOwnerObject]] > 0} {
            set schObj [::BoomFlowCapture::getOwnerObject $activePageObj]
            if {![::BoomFlowCapture::isNullLike $schObj]} {
                set schName [::BoomFlowCapture::tryGetObjectName $schObj]
            }
        }
        if {$schName ne "" && $rawPage ne ""} {
            set activePageName "${schName}/${rawPage}"
        } else {
            set activePageName $rawPage
        }
        if {[llength [info procs ::BoomFlowCapture::getActiveSchematicOccurrence]] > 0} {
            catch {set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]}
        }
        if {![::BoomFlowCapture::isNullLike $activeSchOcc]} {
            catch {set activeSchOccId [::BoomFlowCapture::getOccurrenceIdSafe $activeSchOcc $status]}
            foreach m {GetHierPathName GetRefPathName GetPathName} {
                set cand [::BoomFlowCapture::tryGetTextByMethod $activeSchOcc $m]
                if {$cand ne ""} {
                    set activeHier $cand
                    break
                }
            }
        }
        set activePageJson [::BoomFlowPlugin::jsonObject [list \
            "pageName" [::BoomFlowPlugin::jsonString $activePageName] \
            "schematicName" [::BoomFlowPlugin::jsonString $schName] \
            "rawPageName" [::BoomFlowPlugin::jsonString $rawPage] \
            "hierPath" [::BoomFlowPlugin::jsonString $activeHier] \
            "schOccId" [::BoomFlowPlugin::jsonString $activeSchOccId] \
        ]]
    }

    set selectedParts {}
    if {[llength [info commands GetSelectedObjects]] > 0} {
        set rawSel {}
        catch {set rawSel [GetSelectedObjects]}
        foreach selObj $rawSel {
            if {[bf_should_cancel]} {
                return [::BoomFlowPlugin::err "CANCELLED" "Draft export cancelled during selection scan"]
            }
            set partObj [::BoomFlowCapture::normalizeBomCandidateObject $selObj $status]
            if {[::BoomFlowCapture::isNullLike $partObj]} {
                set partObj $selObj
            }
            set cls [::BoomFlowCapture::getDboClassName $partObj]
            if {[::BoomFlowCapture::isDefinitionObjectClass $cls] || ![::BoomFlowCapture::isLikelyBomObjectClass $cls]} {
                continue
            }
            if {[::BoomFlowCapture::isHierarchicalBlockPart $partObj $status]} {
                continue
            }
            set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $activeSchOcc $status]
            set objId [::BoomFlowPlugin::_getPartObjectIdSafe $partObj $status]
            set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
            set objKey [::BoomFlowIrApplier::_makePartObjectKey $occId $activeSchOccId $activeHier $activePageName $objId]

            set instPair [::BoomFlowPlugin::_collectScopedObjectProps $partObj $status]
            set instProps [lindex $instPair 0]
            set occProps {}
            if {![::BoomFlowCapture::isNullLike $occObj]} {
                set occPair [::BoomFlowPlugin::_collectScopedObjectProps $occObj $status]
                set occProps [lindex $occPair 0]
            }
            set layered [::BoomFlowIrApplier::_splitLayeredProps $instProps $occProps {}]
            set effProps [lindex $layered 2]

            set refdes [::BoomFlowCapture::resolvePartRefdesEffective $partObj $occObj 1]
            set valText [::BoomFlowIrApplier::_lookupPropCI $effProps [list "Value" "Part Value" "VAL"]]
            set fpText [::BoomFlowIrApplier::_lookupPropCI $effProps [list "PCB Footprint" "Footprint" "PCB_Footprint"]]
            set mpnText [::BoomFlowIrApplier::_extractMpnFromEffectiveKv $effProps]

            lappend selectedParts [::BoomFlowPlugin::jsonObject [list \
                "objectKey" [::BoomFlowPlugin::jsonString $objKey] \
                "objectId" [::BoomFlowPlugin::jsonString $objId] \
                "occId" [::BoomFlowPlugin::jsonString $occId] \
                "refdes" [::BoomFlowPlugin::jsonString $refdes] \
                "value" [::BoomFlowPlugin::jsonString $valText] \
                "footprint" [::BoomFlowPlugin::jsonString $fpText] \
                "mpn" [::BoomFlowPlugin::jsonString $mpnText] \
            ]]
        }
    }

    set sessionId [::BoomFlowIrApplier::_sessionId $ctx]
    set docEpoch [::BoomFlowIrApplier::_documentEpoch $ctx]
    set designRev [::BoomFlowIrApplier::_designRevision]
    set designId [string tolower [::BoomFlowPlugin::_normPath $dsnPath]]
    if {$designId eq ""} {
        set designId "unsaved:[string tolower $dsnName]"
    }

    set draftJson [::BoomFlowPlugin::jsonObject [list \
        "draftVersion" 1 \
        "host" [::BoomFlowPlugin::jsonString "capture"] \
        "sessionId" [::BoomFlowPlugin::jsonString $sessionId] \
        "designIdentity" [::BoomFlowPlugin::jsonString $designId] \
        "documentEpoch" $docEpoch \
        "designRevision" $designRev \
        "dsnPath" [::BoomFlowPlugin::jsonString $dsnPath] \
        "dsnName" [::BoomFlowPlugin::jsonString $dsnName] \
        "activePage" $activePageJson \
        "selectedCount" [llength $selectedParts] \
        "selectedParts" [::BoomFlowPlugin::jsonArray $selectedParts] \
    ]]

    return [::BoomFlowPlugin::maybeSpillResponse $reqId $draftJson $dropboxDir]
}
