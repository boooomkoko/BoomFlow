# BoomFlow OrCAD Capture Tool Module: Shared DBO Helpers
# Lazily loaded and auto hot-reloaded by capture_bridge.tcl.

namespace eval ::BoomFlowCapture {}

proc ::BoomFlowCapture::isNullLike {value} {
    set text [string trim [string tolower [string trim "$value"]]]
    if {$text eq ""} { return 1 }
    if {$text eq "null"} { return 1 }
    if {$text eq "nil"} { return 1 }
    if {$text eq "0x0"} { return 1 }
    if {$text eq "<null>"} { return 1 }
    return 0
}

proc ::BoomFlowCapture::newDboState {} {
    if {[llength [info commands DboState]] > 0} {
        if {[catch {set state [DboState]}] == 0} {
            return $state
        }
    }
    return ""
}

# Reusable error-status holder for read-only probing. DboState is only used as a
# scratch buffer for API error codes (which we ignore), so a single instance can
# be shared across the many per-part calls instead of allocating (and leaking) a
# fresh SWIG object every time. This is the same pattern the main BOM traversal
# already uses with its single status object.
proc ::BoomFlowCapture::getSharedDboState {} {
    variable sharedDboState
    if {![info exists sharedDboState] || $sharedDboState eq ""} {
        set sharedDboState [::BoomFlowCapture::newDboState]
    }
    return $sharedDboState
}

proc ::BoomFlowCapture::makeCString {text} {
    if {[llength [info commands DboTclHelper_sMakeCString]] > 0} {
        if {[catch {set ctext [DboTclHelper_sMakeCString $text]}] == 0} {
            return $ctext
        }
    }
    return $text
}

# Allocate a CString that is NOT registered in Cadence's global
# DboTclHelper_sReleaseAllCreatedPtrs tracking set.
# Returns [list $handle $manualFree]. Callers MUST ONLY free via
# deleteUntrackedCString when $manualFree == 1.
# Why: DboTclHelper_sDeleteCString deletes the C++ CString without removing it
# from the global tracking set, causing Double-Free heap corruption when
# Capture (e.g. capCheckPackageOnPartWindowClose on Edit Part close) later
# invokes DboTclHelper_sReleaseAllCreatedPtrs.
proc ::BoomFlowCapture::makeUntrackedCString {text} {
    if {[llength [info commands DboTclHelper_sMakeCString]] > 0} {
        if {[catch {set ctext [DboTclHelper_sMakeCString $text 0]}] == 0} {
            return [list $ctext 1]
        }
    }
    if {[llength [info commands DboTclHelper_sMakeCStringAppOwned]] > 0} {
        if {[catch {set ctext [DboTclHelper_sMakeCStringAppOwned]}] == 0} {
            if {$text eq ""} {
                return [list $ctext 1]
            }
            if {[llength [info commands DboTclHelper_sSetCString]] > 0} {
                if {[catch {DboTclHelper_sSetCString $ctext $text}] == 0} {
                    return [list $ctext 1]
                }
            }
            if {[llength [info commands DboTclHelper_sDeleteCString]] > 0} {
                catch {DboTclHelper_sDeleteCString $ctext}
            }
        }
    }
    if {[llength [info commands DboTclHelper_sMakeCString]] > 0} {
        if {[catch {set ctext [DboTclHelper_sMakeCString $text]}] == 0} {
            return [list $ctext 0]
        }
    }
    return [list $text 0]
}

proc ::BoomFlowCapture::deleteUntrackedCString {handle manualFree} {
    if {!$manualFree || $handle eq ""} {
        return
    }
    if {[llength [info commands DboTclHelper_sDeleteCString]] > 0} {
        catch {DboTclHelper_sDeleteCString $handle}
    }
}

# Allocate an untracked int* (NOT in DboTclHelper_sReleaseAllCreatedPtrs).
# NOTE: Both 0-arg `sMakeInt` and 1-arg `sMakeInt 0` register into the global
# tracking set (bAddToReleaseList defaults to true); only 2-arg `sMakeInt val 0`
# or `sMakeIntAppOwned` opts out.
proc ::BoomFlowCapture::makeUntrackedInt {{initialValue 0}} {
    if {[llength [info commands DboTclHelper_sMakeInt]] > 0} {
        if {[catch {set ptr [DboTclHelper_sMakeInt $initialValue 0]}] == 0 && $ptr ne ""} {
            return [list $ptr 1]
        }
    }
    if {$initialValue == 0 && [llength [info commands DboTclHelper_sMakeIntAppOwned]] > 0} {
        if {[catch {set ptr [DboTclHelper_sMakeIntAppOwned]}] == 0 && $ptr ne ""} {
            return [list $ptr 1]
        }
    }
    if {[llength [info commands DboTclHelper_sMakeInt]] > 0} {
        if {[catch {set ptr [DboTclHelper_sMakeInt]}] == 0 && $ptr ne ""} {
            return [list $ptr 0]
        }
    }
    return [list "" 0]
}

proc ::BoomFlowCapture::deleteUntrackedInt {handle manualFree} {
    if {!$manualFree || $handle eq ""} {
        return
    }
    if {[llength [info commands DboTclHelper_sDeleteInt]] > 0} {
        catch {DboTclHelper_sDeleteInt $handle}
    }
}

# Allocate an untracked DboValue::ValueType* (NOT in global tracking set).
proc ::BoomFlowCapture::makeUntrackedDboValueType {} {
    if {[llength [info commands DboTclHelper_sMakeDboValueType]] > 0} {
        if {[catch {set ptr [DboTclHelper_sMakeDboValueType 0]}] == 0 && $ptr ne ""} {
            return [list $ptr 1]
        }
        if {[catch {set ptr [DboTclHelper_sMakeDboValueType]}] == 0 && $ptr ne ""} {
            return [list $ptr 0]
        }
    }
    return [list "" 0]
}

proc ::BoomFlowCapture::deleteUntrackedDboValueType {handle manualFree} {
    if {!$manualFree || $handle eq ""} {
        return
    }
    if {[llength [info commands DboTclHelper_sDeleteDboValueType]] > 0} {
        catch {DboTclHelper_sDeleteDboValueType $handle}
    }
}

proc ::BoomFlowCapture::isDboHandleText {text} {
    set value [string trim "$text"]
    if {$value eq ""} {
        return 0
    }
    # Match SWIG-style handles: hex_p_DboClassName or _hex_p_ClassName
    if {[regexp -nocase {^_?[0-9a-f]{6,}_p_Dbo[A-Za-z0-9_]+$} $value]} {
        return 1
    }
    if {[regexp -nocase {^_?[0-9a-f]{8,}_p_[A-Za-z][A-Za-z0-9_]+$} $value]} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::getDboClassName {obj} {
    set value [string trim "$obj"]
    if {$value eq ""} {
        return ""
    }
    if {[regexp -nocase {^_?[0-9a-f]{6,}_p_(Dbo[A-Za-z0-9_]+)$} $value _ className]} {
        return $className
    }
    return ""
}

proc ::BoomFlowCapture::isDefinitionObjectClass {className} {
    if {[lsearch -exact {DboPart DboLibPart DboPackage DboDevice DboSymbol DboCachePart} $className] >= 0} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::isLibraryContainerClass {className} {
    if {[lsearch -exact {DboLib DboCache DboPackage DboDevice DboSymbol} $className] >= 0} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::isLikelyBomObjectClass {className} {
    if {$className eq ""} {
        return 1
    }
    if {[regexp -nocase {^Dbo(Net|Wire|Port|Pin|TitleBlock|OffPage|Graphic|Arc|Bezier|Box|CommentText|Ellipse|Fill|Line|Polygon|Polyline|BitMap|OleEmbed|Bus)} $className]} {
        return 0
    }
    if {[regexp -nocase {^Dbo(Design|Schematic|Page|View|Sheet|Lib)$} $className]} {
        return 0
    }
    return 1
}

proc ::BoomFlowCapture::sanitizeTextValue {text} {
    set value [string trim "$text"]
    if {[::BoomFlowCapture::isDboHandleText $value]} {
        return ""
    }
    return $value
}

proc ::BoomFlowCapture::cstringToString {value} {
    if {[llength [info commands DboTclHelper_sGetConstCharPtr]] > 0} {
        if {[catch {set text [DboTclHelper_sGetConstCharPtr $value]}] == 0} {
            return [::BoomFlowCapture::sanitizeTextValue $text]
        }
    }
    return [::BoomFlowCapture::sanitizeTextValue $value]
}

proc ::BoomFlowCapture::invokeMethod {obj method argList} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return [list 1 "OBJECT_NULL"]
    }
    set cmd [list $obj $method]
    foreach arg $argList {
        lappend cmd $arg
    }
    set rc [catch {uplevel #0 $cmd} value]
    return [list $rc $value]
}

proc ::BoomFlowCapture::invokeMethodWithOptionalStatus {obj method status} {
    foreach args [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $obj $method $args] rc value
        if {$rc == 0} {
            return [list 0 $value]
        }
    }
    return [list 1 ""]
}

proc ::BoomFlowCapture::getOccurrencesFromObject {obj status} {
    set occObjs {}
    set occCount 0

    foreach countMethod {GetOccurrencesCount} {
        lassign [::BoomFlowCapture::invokeMethod $obj $countMethod [list]] rc countVal
        if {$rc == 0} {
            if {[catch {set maybeCount [expr {int($countVal)}]}] == 0 && $maybeCount > 0} {
                set occCount $maybeCount
                break
            }
        }

        lassign [::BoomFlowCapture::invokeMethod $obj $countMethod [list $status]] rc countVal
        if {$rc == 0} {
            if {[catch {set maybeCount [expr {int($countVal)}]}] == 0 && $maybeCount > 0} {
                set occCount $maybeCount
                break
            }
        }
    }

    if {$occCount <= 0} {
        return $occObjs
    }

    for {set i 0} {$i < $occCount} {incr i} {
        set occObj ""
        foreach args [list [list $i $status] [list $i]] {
            lassign [::BoomFlowCapture::invokeMethod $obj GetOccurrencesAtPos $args] rc candidate
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                set occObj $candidate
                break
            }
        }
        if {![::BoomFlowCapture::isNullLike $occObj]} {
            ::BoomFlowCapture::appendUniqueObject occObjs $occObj
        }
    }
    return $occObjs
}

proc ::BoomFlowCapture::tryGetTextByMethod {obj method} {
    set status [::BoomFlowCapture::getSharedDboState]

    lassign [::BoomFlowCapture::makeUntrackedCString ""] outCString outOwned
    lassign [::BoomFlowCapture::invokeMethod $obj $method [list $outCString]] rc value
    if {$rc == 0} {
        set text [::BoomFlowCapture::cstringToString $outCString]
        if {$text eq ""} {
            set text [::BoomFlowCapture::cstringToString $value]
        }
        ::BoomFlowCapture::deleteUntrackedCString $outCString $outOwned
        if {$text ne ""} {
            return $text
        }
    } else {
        ::BoomFlowCapture::deleteUntrackedCString $outCString $outOwned
    }

    lassign [::BoomFlowCapture::makeUntrackedCString ""] outCString outOwned
    lassign [::BoomFlowCapture::invokeMethod $obj $method [list $outCString $status]] rc value
    if {$rc == 0} {
        set text [::BoomFlowCapture::cstringToString $outCString]
        if {$text eq ""} {
            set text [::BoomFlowCapture::cstringToString $value]
        }
        ::BoomFlowCapture::deleteUntrackedCString $outCString $outOwned
        if {$text ne ""} {
            return $text
        }
    } else {
        ::BoomFlowCapture::deleteUntrackedCString $outCString $outOwned
    }

    lassign [::BoomFlowCapture::invokeMethod $obj $method [list $status]] rc value
    if {$rc == 0} {
        set text [::BoomFlowCapture::cstringToString $value]
        if {$text ne ""} {
            return $text
        }
    }

    lassign [::BoomFlowCapture::invokeMethod $obj $method [list]] rc value
    if {$rc == 0} {
        set text [::BoomFlowCapture::cstringToString $value]
        if {$text ne ""} {
            return $text
        }
    }

    return ""
}

proc ::BoomFlowCapture::tryGetObjectName {obj} {
    foreach method {GetPageName GetName GetDisplayName GetTitle GetPathName GetPath} {
        set nameText [::BoomFlowCapture::tryGetTextByMethod $obj $method]
        if {$nameText ne ""} {
            return $nameText
        }
    }
    return ""
}

proc ::BoomFlowCapture::tryGetPropertyValue {partObj propNames} {
    set status [::BoomFlowCapture::getSharedDboState]
    foreach propName $propNames {
        lassign [::BoomFlowCapture::makeUntrackedCString $propName] nameCString nameOwned

        # Phase 1: Try string-value methods (return string directly)
        foreach method {GetEffectivePropStringValue GetPropStringValue} {
            # (name, outValue)
            lassign [::BoomFlowCapture::makeUntrackedCString ""] valueCString valOwned
            lassign [::BoomFlowCapture::invokeMethod $partObj $method [list $nameCString $valueCString]] rc retVal
            set propValue ""
            if {$rc == 0} {
                set propValue [::BoomFlowCapture::cstringToString $valueCString]
                if {$propValue eq ""} {
                    set propValue [::BoomFlowCapture::cstringToString $retVal]
                }
            }
            ::BoomFlowCapture::deleteUntrackedCString $valueCString $valOwned
            if {$propValue ne ""} {
                ::BoomFlowCapture::deleteUntrackedCString $nameCString $nameOwned
                return $propValue
            }

            # (name, outValue, status)
            lassign [::BoomFlowCapture::makeUntrackedCString ""] valueCString valOwned
            lassign [::BoomFlowCapture::invokeMethod $partObj $method [list $nameCString $valueCString $status]] rc retVal
            set propValue ""
            if {$rc == 0} {
                set propValue [::BoomFlowCapture::cstringToString $valueCString]
                if {$propValue eq ""} {
                    set propValue [::BoomFlowCapture::cstringToString $retVal]
                }
            }
            ::BoomFlowCapture::deleteUntrackedCString $valueCString $valOwned
            if {$propValue ne ""} {
                ::BoomFlowCapture::deleteUntrackedCString $nameCString $nameOwned
                return $propValue
            }

            # (name, status, outValue)
            lassign [::BoomFlowCapture::makeUntrackedCString ""] valueCString valOwned
            lassign [::BoomFlowCapture::invokeMethod $partObj $method [list $nameCString $status $valueCString]] rc retVal
            set propValue ""
            if {$rc == 0} {
                set propValue [::BoomFlowCapture::cstringToString $valueCString]
                if {$propValue eq ""} {
                    set propValue [::BoomFlowCapture::cstringToString $retVal]
                }
            }
            ::BoomFlowCapture::deleteUntrackedCString $valueCString $valOwned
            if {$propValue ne ""} {
                ::BoomFlowCapture::deleteUntrackedCString $nameCString $nameOwned
                return $propValue
            }
        }

        # Phase 2: Try GetProperty which returns a property OBJECT, then read value from it
        foreach getMethod {GetProperty FindProperty} {
            foreach getArgs [list [list $nameCString $status] [list $nameCString]] {
                lassign [::BoomFlowCapture::invokeMethod $partObj $getMethod $getArgs] rc propObj
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $propObj]} {
                    # propObj is a DboProperty/DboEffectiveProp -- extract its string value
                    foreach valueMethod {GetStringValue GetEffectiveStringValue GetValue GetDisplayValue} {
                        set propValue [::BoomFlowCapture::tryGetTextByMethod $propObj $valueMethod]
                        if {$propValue ne ""} {
                            ::BoomFlowCapture::deleteUntrackedCString $nameCString $nameOwned
                            return $propValue
                        }
                    }
                }
            }
        }

        ::BoomFlowCapture::deleteUntrackedCString $nameCString $nameOwned
    }
    return ""
}

proc ::BoomFlowCapture::normalizeRefdesToken {value} {
    set text [string trim "$value"]
    if {$text eq ""} {
        return ""
    }
    if {[regexp -nocase {\.normal$} $text]} {
        return ""
    }
    # Keep unannotated prefixes like U?, IC?, R?, VR? -- show them as-is
    if {[regexp -nocase {^[A-Za-z_]+\?$} $text]} {
        return $text
    }
    if {[regexp -nocase {([A-Za-z_]{1,10}[0-9]{1,6}[A-Za-z]?)\b} $text _ token]} {
        return $token
    }
    return $text
}

proc ::BoomFlowCapture::looksLikeFullRefdes {value} {
    set text [string trim "$value"]
    if {$text eq ""} {
        return 0
    }
    if {[regexp -nocase {\.normal$} $text]} {
        return 0
    }
    # Unannotated prefixes (U?, IC?) are valid but not "full"
    if {[regexp -nocase {^[A-Za-z_]+\?$} $text]} {
        return 0
    }
    return [expr {[regexp -nocase {^[A-Za-z_]{1,10}[0-9]{1,6}[A-Za-z]?$} $text] ? 1 : 0}]
}

proc ::BoomFlowCapture::isClearlyInvalidRefdes {value} {
    set text [string trim "$value"]
    if {$text eq ""} {
        return 1
    }
    if {[regexp -nocase {\.normal$} $text]} {
        return 1
    }
    # File paths (dsn/opj/olb/lib) are never valid refdes.
    if {[regexp {[/\\]} $text]} {
        return 1
    }
    if {[regexp -nocase {\.(dsn|opj|olb|lib)$} $text]} {
        return 1
    }
    if {[string length $text] > 32} {
        return 1
    }
    if {[regexp {\s} $text]} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::isWeakRefdes {value} {
    set text [string trim "$value"]
    if {$text eq ""} {
        return 1
    }
    if {[::BoomFlowCapture::isClearlyInvalidRefdes $text]} {
        return 1
    }
    if {[regexp -nocase {^[A-Za-z_]+\?$} $text]} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::resolveRefdesOnObject {obj} {
    set refdes [::BoomFlowCapture::tryGetPropertyValue $obj {
        "Part Reference"
        "Reference Designator"
        "Ref Des"
        REFDES
        RefDes
        Refdes
        "Instance Reference"
        "Occurrence Reference"
        "Placed Reference"
        "Component Reference"
        Designator
        "Instance Name"
        Name
        Reference
    }]
    set refdes [::BoomFlowCapture::normalizeRefdesToken $refdes]
    if {[::BoomFlowCapture::isClearlyInvalidRefdes $refdes]} {
        set refdes ""
    }

    set methodRefdes ""
    foreach method {GetRefDes GetRefdes GetReferenceDesignator GetReference GetInstanceName GetName GetDisplayName} {
        set candidate [::BoomFlowCapture::normalizeRefdesToken [::BoomFlowCapture::tryGetTextByMethod $obj $method]]
        if {$candidate eq ""} {
            continue
        }
        if {[::BoomFlowCapture::isClearlyInvalidRefdes $candidate]} {
            continue
        }
        if {[::BoomFlowCapture::looksLikeFullRefdes $candidate]} {
            return $candidate
        }
        if {$methodRefdes eq ""} {
            set methodRefdes $candidate
        }
    }

    if {[::BoomFlowCapture::looksLikeFullRefdes $refdes]} {
        return $refdes
    }

    if {[::BoomFlowCapture::looksLikeFullRefdes $methodRefdes]} {
        return $methodRefdes
    }

    set objectName [::BoomFlowCapture::normalizeRefdesToken [::BoomFlowCapture::tryGetObjectName $obj]]
    if {[::BoomFlowCapture::isClearlyInvalidRefdes $objectName]} {
        set objectName ""
    }
    if {[::BoomFlowCapture::looksLikeFullRefdes $objectName]} {
        return $objectName
    }

    if {$refdes ne ""} {
        return $refdes
    }
    if {$methodRefdes ne ""} {
        return $methodRefdes
    }
    return $objectName
}

proc ::BoomFlowCapture::resolvePartRefdes {partObj} {
    set bestRefdes [::BoomFlowCapture::resolveRefdesOnObject $partObj]
    if {[::BoomFlowCapture::looksLikeFullRefdes $bestRefdes]} {
        return $bestRefdes
    }

    set frontier [list $partObj]
    set seenObjIds [dict create]
    for {set depth 0} {$depth < 8 && [llength $frontier] > 0} {incr depth} {
        set nextFrontier {}
        foreach currentObj $frontier {
            if {[::BoomFlowCapture::isNullLike $currentObj]} {
                continue
            }
            set objId [string trim "$currentObj"]
            if {$objId eq "" || [dict exists $seenObjIds $objId]} {
                continue
            }
            dict set seenObjIds $objId 1

            set candidateRefdes [::BoomFlowCapture::resolveRefdesOnObject $currentObj]
            if {[::BoomFlowCapture::looksLikeFullRefdes $candidateRefdes]} {
                return $candidateRefdes
            }
            if {$bestRefdes eq "" && $candidateRefdes ne ""} {
                set bestRefdes $candidateRefdes
            } elseif {[::BoomFlowCapture::isWeakRefdes $bestRefdes] && ![::BoomFlowCapture::isWeakRefdes $candidateRefdes]} {
                set bestRefdes $candidateRefdes
            }

            foreach method {
                GetOccurrence
                GetOwnerOccurrence
                GetRootOccurrence
                GetInstOccurrence
                GetPartInst
                GetCompInst
                GetPlacedInst
                GetInst
                GetInstance
                GetPart
                GetOwner
                GetParent
                GetContainer
                GetObject
            } {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $currentObj $method [::BoomFlowCapture::getSharedDboState]] rc candidate
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    lappend nextFrontier $candidate
                }
            }

            set occObjs [::BoomFlowCapture::getOccurrencesFromObject $currentObj [::BoomFlowCapture::getSharedDboState]]
            foreach occObj $occObjs {
                lappend nextFrontier $occObj
            }
        }
        set frontier $nextFrontier
    }

    return $bestRefdes
}

proc ::BoomFlowCapture::collectIteratorItems {parentObj status createMethodCandidates nextMethodCandidates {debugLabel ""}} {
    set hasIterator 0
    foreach createMethod $createMethodCandidates {
        foreach createArgs [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $parentObj $createMethod $createArgs] createRc iterObj
            if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
                continue
            }
            set hasIterator 1

            set items {}
            set usedNextMethod ""
            while {1} {
                set hasNext 0
                set nextObj ""
                foreach nextMethod $nextMethodCandidates {
                    foreach nextArgs [list [list $status] [list]] {
                        lassign [::BoomFlowCapture::invokeMethod $iterObj $nextMethod $nextArgs] nextRc candidate
                        if {$nextRc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                            set hasNext 1
                            set nextObj $candidate
                            set usedNextMethod $nextMethod
                            break
                        }
                    }
                    if {$hasNext} { break }
                }

                if {!$hasNext || [::BoomFlowCapture::isNullLike $nextObj]} {
                    break
                }
                lappend items $nextObj
            }

            if {$debugLabel ne ""} {
                ::BoomFlowCapture::debugLog "collectIterator($debugLabel): $createMethod -> [llength $items] items (next=$usedNextMethod)"
            }

            if {[llength $items] > 0} {
                return $items
            }
        }
    }
    if {$debugLabel ne "" && !$hasIterator} {
        ::BoomFlowCapture::debugLog "collectIterator($debugLabel): no working iterator found"
    }
    return {}
}

proc ::BoomFlowCapture::collectIteratorItemsAll {parentObj status createMethodCandidates nextMethodCandidates {debugLabel ""} {maxCount 0}} {
    set hasIterator 0
    set allItems {}
    foreach createMethod $createMethodCandidates {
        foreach createArgs [list [list $status] [list]] {
            lassign [::BoomFlowCapture::invokeMethod $parentObj $createMethod $createArgs] createRc iterObj
            if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
                continue
            }
            set hasIterator 1

            set items {}
            set usedNextMethod ""
            while {1} {
                set hasNext 0
                set nextObj ""
                foreach nextMethod $nextMethodCandidates {
                    foreach nextArgs [list [list $status] [list]] {
                        lassign [::BoomFlowCapture::invokeMethod $iterObj $nextMethod $nextArgs] nextRc candidate
                        if {$nextRc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                            set hasNext 1
                            set nextObj $candidate
                            set usedNextMethod $nextMethod
                            break
                        }
                    }
                    if {$hasNext} { break }
                }

                if {!$hasNext || [::BoomFlowCapture::isNullLike $nextObj]} {
                    break
                }
                lappend items $nextObj
                if {$maxCount > 0 && ([llength $allItems] + [llength $items]) >= $maxCount} {
                    break
                }
            }

            if {$debugLabel ne ""} {
                ::BoomFlowCapture::debugLog "collectIterator($debugLabel): $createMethod -> [llength $items] items (next=$usedNextMethod)"
            }

            foreach obj $items {
                ::BoomFlowCapture::appendUniqueObject allItems $obj
                if {$maxCount > 0 && [llength $allItems] >= $maxCount} {
                    catch {delete_DboBaseObjectIter $iterObj}
                    return $allItems
                }
            }
        }
    }
    if {$debugLabel ne "" && !$hasIterator} {
        ::BoomFlowCapture::debugLog "collectIterator($debugLabel): no working iterator found"
    }
    return $allItems
}

proc ::BoomFlowCapture::normalizeSchematicObject {obj status} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return ""
    }

    set candidateObjs {}
    ::BoomFlowCapture::appendUniqueObject candidateObjs $obj

    foreach castCommand {DboViewToDboSchematic DboInstOccMapperToDboSchematic} {
        if {[llength [info commands $castCommand]] == 0} {
            continue
        }
        if {[catch {set candidate [$castCommand $obj]}] == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
            ::BoomFlowCapture::appendUniqueObject candidateObjs $candidate
        }
    }

    foreach candidate $candidateObjs {
        set className [::BoomFlowCapture::getDboClassName $candidate]
        if {$className eq "DboSchematic"} {
            return $candidate
        }

        lassign [::BoomFlowCapture::invokeMethod $candidate NewPagesIter [list $status]] rc iterObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $iterObj]} {
            catch {delete_DboSchematicPagesIter $iterObj}
            return $candidate
        }
    }

    return ""
}

proc ::BoomFlowCapture::collectDesignSchematicObjects {designObj status {debugLabel ""}} {
    set schematicObjs {}

    # Official Capture flow: design NewViewsIter(..., IterDefs_SCHEMATICS)
    # returns DboView objects that must be cast to DboSchematic.
    if {[info exists ::IterDefs_SCHEMATICS]} {
        lassign [::BoomFlowCapture::invokeMethod $designObj NewViewsIter [list $status $::IterDefs_SCHEMATICS]] rc iterObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $iterObj]} {
            set viewCount 0
            while {1} {
                lassign [::BoomFlowCapture::invokeMethod $iterObj NextView [list $status]] nextRc viewObj
                if {$nextRc != 0 || [::BoomFlowCapture::isNullLike $viewObj]} {
                    break
                }
                set schematicObj [::BoomFlowCapture::normalizeSchematicObject $viewObj $status]
                if {![::BoomFlowCapture::isNullLike $schematicObj]} {
                    ::BoomFlowCapture::appendUniqueObject schematicObjs $schematicObj
                }
                incr viewCount
            }
            catch {delete_DboLibViewsIter $iterObj}
            if {$debugLabel ne ""} {
                ::BoomFlowCapture::debugLog "collectSchematics($debugLabel): NewViewsIter(SCHEMATICS) views=$viewCount schematics=[llength $schematicObjs]"
            }
        }
    }

    foreach obj [::BoomFlowCapture::collectIteratorItemsAll \
        $designObj \
        $status \
        {NewSchematicsIter NewSchematicIter NewViewsIter NewViewIter NewRootOccurrencesIter NewRootOccurrenceIter} \
        {NextSchematic NextView NextRootOccurrence NextOccurrence Next} \
        $debugLabel \
    ] {
        set schematicObj [::BoomFlowCapture::normalizeSchematicObject $obj $status]
        if {![::BoomFlowCapture::isNullLike $schematicObj]} {
            ::BoomFlowCapture::appendUniqueObject schematicObjs $schematicObj
        }
    }

    return $schematicObjs
}

proc ::BoomFlowCapture::sortPageObjectsByName {pageObjs} {
    if {[llength $pageObjs] <= 1} {
        return $pageObjs
    }
    set entries {}
    set idx 0
    foreach pageObj $pageObjs {
        set pageName [::BoomFlowCapture::tryGetTextByMethod $pageObj GetName]
        if {$pageName eq ""} {
            set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
        }
        lappend entries [list $pageName $idx $pageObj]
        incr idx
    }
    set sorted {}
    foreach entry [lsort -dictionary -index 0 $entries] {
        lappend sorted [lindex $entry 2]
    }
    return $sorted
}

proc ::BoomFlowCapture::collectSchematicPageObjects {schematicObj status {debugLabel ""} {readAllPages 1} {maxCount 0}} {
    set normalizedSchematic [::BoomFlowCapture::normalizeSchematicObject $schematicObj $status]
    if {[::BoomFlowCapture::isNullLike $normalizedSchematic]} {
        return {}
    }

    # Some sessions lazy-load pages; this is harmless when pages are already loaded.
    if {$readAllPages} {
        catch {::BoomFlowCapture::invokeMethodWithOptionalStatus $normalizedSchematic ReadAllPages $status}
    }

    # NewPagesIter returns pages in internal .DSN storage order (often reversed/jumbled
    # after edits). Sort by natural dictionary order to match Capture Project Manager.
    set pageObjs [::BoomFlowCapture::collectIteratorItemsAll \
        $normalizedSchematic \
        $status \
        {NewPagesIter NewPageIter NewSheetsIter NewSheetIter NewViewsIter NewViewIter NewSchematicPagesIter NewSchematicPageIter} \
        {NextPage NextSheet NextView NextSchematicPage Next} \
        $debugLabel \
        0 \
    ]
    set pageObjs [::BoomFlowCapture::sortPageObjectsByName $pageObjs]
    if {$maxCount > 0 && [llength $pageObjs] > $maxCount} {
        set pageObjs [lrange $pageObjs 0 [expr {$maxCount - 1}]]
    }
    return $pageObjs
}

proc ::BoomFlowCapture::getPartObjectsFromPage {pageObj status {debugLabel ""} {maxCount 0} {skipCount 0}} {
    set partObjs {}
    set seenPartCount 0
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        return $partObjs
    }

    foreach createArgs [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $pageObj NewPartInstsIter $createArgs] createRc iterObj
        if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
            continue
        }

        set usedNextMethod ""
        while {1} {
            set hasNext 0
            set nextObj ""
            foreach nextArgs [list [list $status] [list]] {
                lassign [::BoomFlowCapture::invokeMethod $iterObj NextPartInst $nextArgs] nextRc candidate
                if {$nextRc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    set hasNext 1
                    set nextObj $candidate
                    set usedNextMethod "NextPartInst"
                    break
                }
            }

            if {!$hasNext || [::BoomFlowCapture::isNullLike $nextObj]} {
                break
            }

            set normalizedObj [::BoomFlowCapture::normalizeBomCandidateObject $nextObj $status]
            if {[::BoomFlowCapture::isNullLike $normalizedObj]} {
                set normalizedObj $nextObj
            }
            set objClass [::BoomFlowCapture::getDboClassName $normalizedObj]
            if {[::BoomFlowCapture::isDefinitionObjectClass $objClass]} {
                continue
            }
            if {![::BoomFlowCapture::isLikelyBomObjectClass $objClass]} {
                continue
            }
            incr seenPartCount
            if {$skipCount > 0 && $seenPartCount <= $skipCount} {
                continue
            }
            ::BoomFlowCapture::appendUniqueObject partObjs $normalizedObj
            if {$maxCount > 0 && [llength $partObjs] >= $maxCount} {
                break
            }
        }

        catch {delete_DboPagePartInstsIter $iterObj}
        if {$debugLabel ne ""} {
            ::BoomFlowCapture::debugLog "collectPageParts($debugLabel): [llength $partObjs] items (next=$usedNextMethod)"
        }
        if {[llength $partObjs] > 0} {
            return $partObjs
        }
    }

    if {$debugLabel ne ""} {
        ::BoomFlowCapture::debugLog "collectPageParts($debugLabel): no page part iterator found"
    }
    return $partObjs
}

proc ::BoomFlowCapture::getRootSchematicObject {designObj status} {
    foreach method {GetRootSchematic GetRootView GetSchematic GetRoot} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj $method $status] rc candidate
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
            set schematicObj [::BoomFlowCapture::normalizeSchematicObject $candidate $status]
            if {![::BoomFlowCapture::isNullLike $schematicObj]} {
                set schematicName [::BoomFlowCapture::tryGetObjectName $schematicObj]
                if {[::BoomFlowCapture::isBackupLikeSchematicName $schematicName]} {
                    continue
                }
                return $schematicObj
            }
        }
    }

    return ""
}

proc ::BoomFlowCapture::isBackupLikeSchematicName {schematicName} {
    set name [string trim "$schematicName"]
    if {$name eq ""} {
        return 0
    }
    return [expr {[regexp -nocase "(backup|bak|\u5907\u4efd|\u526f\u672c|copy)" $name] ? 1 : 0}]
}

proc ::BoomFlowCapture::filterSchematicsToRoot {designObj schematicObjs status {debugLabel ""}} {
    set rootSchematicObj [::BoomFlowCapture::getRootSchematicObject $designObj $status]
    if {![::BoomFlowCapture::isNullLike $rootSchematicObj]} {
        if {$debugLabel ne ""} {
            set rootName [::BoomFlowCapture::tryGetObjectName $rootSchematicObj]
            ::BoomFlowCapture::debugLog "filterSchematics($debugLabel): using root schematic $rootName"
        }
        return [list $rootSchematicObj]
    }

    set nonBackupSchematics {}
    foreach schematicObj $schematicObjs {
        set schematicName [::BoomFlowCapture::tryGetObjectName $schematicObj]
        if {[::BoomFlowCapture::isBackupLikeSchematicName $schematicName]} {
            continue
        }
        lappend nonBackupSchematics $schematicObj
    }
    if {[llength $nonBackupSchematics] > 0} {
        if {$debugLabel ne "" && [llength $nonBackupSchematics] != [llength $schematicObjs]} {
            ::BoomFlowCapture::debugLog "filterSchematics($debugLabel): no root schematic found; ignored backup-like schematic(s)"
        }
        return $nonBackupSchematics
    }

    return $schematicObjs
}

proc ::BoomFlowCapture::getActiveDesignObject {sessionObj status} {
    if {![::BoomFlowCapture::isNullLike $sessionObj]} {
        # Try 0-arg GetActiveDesign first (exact SPB 17.2+ signature), then with status
        foreach method {GetActiveDesign GetCurrentDesign GetDesign} {
            foreach args [list [list] [list $status]] {
                lassign [::BoomFlowCapture::invokeMethod $sessionObj $method $args] rc designObj
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $designObj]} {
                    return $designObj
                }
            }
        }
    }

    # Fallback 1: derive owning DboDesign from the active SchematicView page (multi-design safe)
    set activePage [::BoomFlowCapture::getActivePageObject]
    if {![::BoomFlowCapture::isNullLike $activePage]} {
        set ownerSch [::BoomFlowCapture::getOwnerObject $activePage]
        if {![::BoomFlowCapture::isNullLike $ownerSch]} {
            set ownerLib [::BoomFlowCapture::getOwnerObject $ownerSch]
            if {![::BoomFlowCapture::isNullLike $ownerLib]} {
                if {[string equal -nocase [::BoomFlowCapture::getDboClassName $ownerLib] "DboDesign"]} {
                    return $ownerLib
                }
                if {[llength [info commands DboLibToDboDesign]] > 0} {
                    if {[catch {set dsnFromPage [DboLibToDboDesign $ownerLib]}] == 0 && ![::BoomFlowCapture::isNullLike $dsnFromPage]} {
                        return $dsnFromPage
                    }
                }
            }
        }
    }

    # Fallback 2: Capture Project Manager active design (official Cadence Tcl API)
    if {[llength [info commands GetActivePMDesign]] > 0} {
        if {[catch {set pmDesign [GetActivePMDesign]}] == 0 && ![::BoomFlowCapture::isNullLike $pmDesign]} {
            return $pmDesign
        }
    }

    # Fallback 3: first open design in DboSession
    if {![::BoomFlowCapture::isNullLike $sessionObj]} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $sessionObj NewDesignsIter $status] iterRc dIter
        if {$iterRc == 0 && ![::BoomFlowCapture::isNullLike $dIter]} {
            lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $dIter NextDesign $status] nextRc firstDesign
            catch {delete_DboSessionDesignsIter $dIter}
            catch {$dIter -delete}
            if {$nextRc == 0 && ![::BoomFlowCapture::isNullLike $firstDesign]} {
                return $firstDesign
            }
        }
    }
    return ""
}

proc ::BoomFlowCapture::appendUniqueObject {varName obj} {
    upvar 1 $varName objList
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return
    }
    set key [string trim "$obj"]
    if {$key eq ""} {
        return
    }
    if {[lsearch -exact $objList $key] < 0} {
        lappend objList $key
    }
}

proc ::BoomFlowCapture::summarizeObjectClasses {objList {maxClasses 8}} {
    set counts [dict create]
    foreach obj $objList {
        set className [::BoomFlowCapture::getDboClassName $obj]
        if {$className eq ""} {
            set className "UnknownClass"
        }
        if {[dict exists $counts $className]} {
            dict set counts $className [expr {[dict get $counts $className] + 1}]
        } else {
            dict set counts $className 1
        }
    }

    set ranked {}
    dict for {className classCount} $counts {
        lappend ranked [list $classCount $className]
    }
    set ranked [lsort -decreasing -integer -index 0 $ranked]

    set parts {}
    set shown 0
    foreach row $ranked {
        lassign $row classCount className
        lappend parts "$className=$classCount"
        incr shown
        if {$shown >= $maxClasses} {
            break
        }
    }
    return [join $parts ","]
}

proc ::BoomFlowCapture::normalizeBomCandidateObject {obj status} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return ""
    }

    set objClass [::BoomFlowCapture::getDboClassName $obj]
    if {[lsearch -exact {DboInstOccurrence DboOccurrence} $objClass] < 0} {
        return $obj
    }

    foreach method {GetPartInst GetCompInst GetPlacedInst GetInstance GetInst GetObject GetParent} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $obj $method $status] rc candidate
        if {$rc != 0 || [::BoomFlowCapture::isNullLike $candidate]} {
            continue
        }
        set candidateClass [::BoomFlowCapture::getDboClassName $candidate]
        if {[::BoomFlowCapture::isDefinitionObjectClass $candidateClass]} {
            continue
        }
        if {![::BoomFlowCapture::isLikelyBomObjectClass $candidateClass]} {
            continue
        }
        return $candidate
    }

    return $obj
}

proc ::BoomFlowCapture::expandPartContainerCandidates {containerObj status} {
    set candidateObjs {}
    set frontier [list $containerObj]
    set seenObjIds [dict create]

    for {set depth 0} {$depth < 3 && [llength $frontier] > 0} {incr depth} {
        set nextFrontier {}
        foreach currentObj $frontier {
            if {[::BoomFlowCapture::isNullLike $currentObj]} {
                continue
            }
            set objId [string trim "$currentObj"]
            if {$objId eq "" || [dict exists $seenObjIds $objId]} {
                continue
            }
            dict set seenObjIds $objId 1
            ::BoomFlowCapture::appendUniqueObject candidateObjs $currentObj

            foreach method {
                GetSchematic
                GetRootSchematic
                GetPage
                GetContainingPage
                GetSheet
                GetContainingSheet
                GetView
                GetCurrentView
                GetOwner
                GetContainer
                GetParent
                GetObject
            } {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $currentObj $method $status] rc candidate
                if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    lappend nextFrontier $candidate
                }
            }
        }
        set frontier $nextFrontier
    }

    return $candidateObjs
}

proc ::BoomFlowCapture::getPartObjectsFromContainer {containerObj status {debugLabel ""} {allowAncestorExpansion 1} {allowDefinitionExpansion 1} {maxCount 0}} {
    if {$allowAncestorExpansion} {
        set containers [::BoomFlowCapture::expandPartContainerCandidates $containerObj $status]
    } else {
        set containers [list $containerObj]
    }
    set rawPartObjs {}
    set candidateIndex 0
    foreach candidateObj $containers {
        set label $debugLabel
        set containerClass [::BoomFlowCapture::getDboClassName $candidateObj]
        if {$debugLabel ne ""} {
            set className $containerClass
            if {$className eq ""} {
                set className "UnknownClass"
            }
            set label "$debugLabel#container$candidateIndex:$className"
        }

        set partObjs [::BoomFlowCapture::collectIteratorItemsAll \
            $candidateObj \
            $status \
            {NewCompInstsIter NewCompInstIter NewComponentInstsIter NewPartInstsIter NewPartInstIter NewPartInstancesIter NewPlacedInstsIter NewPlacedInstIter NewPlacedInstancesIter NewOccInstsIter NewOccInstIter NewInstOccurrencesIter NewInstOccurrenceIter NewOccurrencesIter NewOccurrenceIter NewObjectsIter NewObjInstsIter NewInstancesIter NewPartsIter} \
            {NextCompInst NextComponentInst NextPartInst NextPartInstance NextPlacedInst NextOccInst NextInstOccurrence NextOccurrence NextObject NextObjInst NextInstance NextPart Next} \
            $label \
            $maxCount \
        ]
        foreach partObj $partObjs {
            ::BoomFlowCapture::appendUniqueObject rawPartObjs $partObj
            if {$maxCount > 0 && [llength $rawPartObjs] >= $maxCount} {
                break
            }
        }
        if {$maxCount > 0 && [llength $rawPartObjs] >= $maxCount} {
            break
        }
        incr candidateIndex
    }

    if {[llength $rawPartObjs] == 0} {
        return {}
    }

    if {$debugLabel ne ""} {
        ::BoomFlowCapture::debugLog "collectParts($debugLabel): raw=[llength $rawPartObjs] classes=[::BoomFlowCapture::summarizeObjectClasses $rawPartObjs]"
    }

    if {$allowDefinitionExpansion} {
        set expandedPartObjs [::BoomFlowCapture::expandDefinitionPartsToInstances $rawPartObjs $status "${debugLabel}-expand-all"]
    } else {
        set expandedPartObjs $rawPartObjs
    }
    if {[llength $expandedPartObjs] == 0} {
        return {}
    }

    if {$debugLabel ne ""} {
        ::BoomFlowCapture::debugLog "collectParts($debugLabel): expanded=[llength $expandedPartObjs] classes=[::BoomFlowCapture::summarizeObjectClasses $expandedPartObjs]"
    }

    set filteredPartObjs {}
    foreach obj $expandedPartObjs {
        set objClass [::BoomFlowCapture::getDboClassName $obj]
        if {[::BoomFlowCapture::isDefinitionObjectClass $objClass]} {
            continue
        }
        if {![::BoomFlowCapture::isLikelyBomObjectClass $objClass]} {
            continue
        }
        ::BoomFlowCapture::appendUniqueObject filteredPartObjs $obj
    }

    if {$debugLabel ne ""} {
        ::BoomFlowCapture::debugLog "collectParts($debugLabel): filtered=[llength $filteredPartObjs] classes=[::BoomFlowCapture::summarizeObjectClasses $filteredPartObjs]"
    }

    if {[llength $filteredPartObjs] > 0} {
        set normalizedPartObjs {}
        foreach obj $filteredPartObjs {
            set normalizedObj [::BoomFlowCapture::normalizeBomCandidateObject $obj $status]
            if {[::BoomFlowCapture::isNullLike $normalizedObj]} {
                continue
            }
            set normalizedClass [::BoomFlowCapture::getDboClassName $normalizedObj]
            if {[::BoomFlowCapture::isDefinitionObjectClass $normalizedClass]} {
                continue
            }
            if {![::BoomFlowCapture::isLikelyBomObjectClass $normalizedClass]} {
                continue
            }
            ::BoomFlowCapture::appendUniqueObject normalizedPartObjs $normalizedObj
        }
        if {$debugLabel ne ""} {
            ::BoomFlowCapture::debugLog "collectParts($debugLabel): normalized=[llength $normalizedPartObjs] classes=[::BoomFlowCapture::summarizeObjectClasses $normalizedPartObjs]"
        }
        if {[llength $normalizedPartObjs] > 0} {
            return $normalizedPartObjs
        }
        return $filteredPartObjs
    }
    return {}
}

proc ::BoomFlowCapture::expandDefinitionPartsToInstances {partObjs status {debugLabel ""}} {
    set expandedObjs {}
    set idx 0
    foreach partObj $partObjs {
        if {[::BoomFlowCapture::isNullLike $partObj]} {
            continue
        }
        set className [::BoomFlowCapture::getDboClassName $partObj]

        # Definition objects tend to return template refdes (U?, R?, ...). Prefer instance/occurrence objects.
        if {[::BoomFlowCapture::isDefinitionObjectClass $className]} {
            set occObjs [::BoomFlowCapture::getOccurrencesFromObject $partObj $status]
            if {[llength $occObjs] > 0} {
                foreach occObj $occObjs {
                    ::BoomFlowCapture::appendUniqueObject expandedObjs $occObj
                }
                incr idx
                continue
            }

            set label ""
            if {$debugLabel ne ""} {
                set label "$debugLabel#$idx:$className"
            }
            set instObjs [::BoomFlowCapture::collectIteratorItems \
                $partObj \
                $status \
                {NewCompInstsIter NewCompInstIter NewComponentInstsIter NewPartInstsIter NewPartInstIter NewPartInstancesIter NewPlacedInstsIter NewPlacedInstIter NewPlacedInstancesIter NewOccInstsIter NewOccInstIter NewInstOccurrencesIter NewInstOccurrenceIter NewOccurrencesIter NewOccurrenceIter NewInstancesIter} \
                {NextCompInst NextComponentInst NextPartInst NextPartInstance NextPlacedInst NextOccInst NextInstOccurrence NextOccurrence NextInstance Next} \
                $label \
            ]
            if {[llength $instObjs] > 0} {
                foreach instObj $instObjs {
                    ::BoomFlowCapture::appendUniqueObject expandedObjs $instObj
                }
                incr idx
                continue
            }
        }

        ::BoomFlowCapture::appendUniqueObject expandedObjs $partObj
        incr idx
    }
    return $expandedObjs
}

proc ::BoomFlowCapture::isSchematicLikeName {name} {
    set text [string trim "$name"]
    if {$text eq ""} {
        return 0
    }
    return [expr {[regexp -nocase {^(SCHEMATIC|ROOT|MAIN)[A-Za-z0-9_ -]*$} $text] ? 1 : 0}]
}

proc ::BoomFlowCapture::composeSchematicPageName {schematicName pageName} {
    set schematic [string trim "$schematicName"]
    set page [string trim "$pageName"]
    regsub -all {\\} $page "/" page

    set lastSlashIdx [string last "/" $page]
    if {$lastSlashIdx > 0} {
        set prefixPart [string trim [string range $page 0 [expr {$lastSlashIdx - 1}]]]
        set suffixPart [string trim [string range $page [expr {$lastSlashIdx + 1}] end]]
        if {$schematic eq "" && [::BoomFlowCapture::isSchematicLikeName $suffixPart] && ![::BoomFlowCapture::isSchematicLikeName $prefixPart]} {
            return "$suffixPart/$prefixPart"
        }
    }

    if {$schematic eq "" || $schematic eq "Unknown Page"} {
        return $page
    }
    if {$page eq "" || $page eq "Unknown Page"} {
        return $schematic
    }
    if {[string equal -nocase $schematic $page]} {
        return $schematic
    }

    set trailingSuffix "/$schematic"
    if {[string length $page] > [string length $trailingSuffix] && [string equal -nocase [string range $page end-[expr {[string length $trailingSuffix] - 1}] end] $trailingSuffix]} {
        set page [string trim [string range $page 0 end-[string length $trailingSuffix]]]
        if {$page eq ""} {
            return $schematic
        }
    }

    # If page already starts with schematic prefix (SCHEMATIC1:xx / SCHEMATIC1/xx / SCHEMATIC1\xx),
    # normalize it to SCHEMATIC1/xx.
    set sLen [string length $schematic]
    if {[string length $page] > $sLen && [string equal -nocase [string range $page 0 [expr {$sLen - 1}]] $schematic]} {
        set sepChar [string index $page $sLen]
        if {[lsearch -exact [list ":" "/" "\\"] $sepChar] >= 0} {
            set suffix [string trim [string range $page [expr {$sLen + 1}] end]]
            if {$suffix eq ""} {
                return $schematic
            }
            return "$schematic/$suffix"
        }
    }

    return "$schematic/$page"
}

proc ::BoomFlowCapture::tryGetTextByMethodNoOut {obj method} {
    set status [::BoomFlowCapture::getSharedDboState]

    lassign [::BoomFlowCapture::invokeMethod $obj $method [list $status]] rc value
    if {$rc == 0} {
        set text [::BoomFlowCapture::cstringToString $value]
        if {$text ne ""} {
            return $text
        }
    }

    lassign [::BoomFlowCapture::invokeMethod $obj $method [list]] rc value
    if {$rc == 0} {
        set text [::BoomFlowCapture::cstringToString $value]
        if {$text ne ""} {
            return $text
        }
    }

    return ""
}

proc ::BoomFlowCapture::resolvePartRefdesLightweight {partObj} {
    # Reannotate must prefer explicit properties. Generic methods such as GetName
    # or GetDisplayName can return object/pin names that look like refdes tokens,
    # which can make the tool rename the wrong physical component.
    foreach propName {"Part Reference" "Reference Designator" "Ref Des" REFDES RefDes Refdes "Component Reference" Designator Reference} {
        set candidate [::BoomFlowCapture::normalizeRefdesToken [::BoomFlowCapture::tryGetPropertyValue $partObj [list $propName]]]
        if {$candidate eq "" || [::BoomFlowCapture::isClearlyInvalidRefdes $candidate]} {
            continue
        }
        return $candidate
    }

    foreach method {GetRefDes GetRefdes GetReferenceDesignator} {
        set candidate [::BoomFlowCapture::normalizeRefdesToken [::BoomFlowCapture::tryGetTextByMethodNoOut $partObj $method]]
        if {$candidate eq "" || [::BoomFlowCapture::isClearlyInvalidRefdes $candidate]} {
            continue
        }
        return $candidate
    }

    return ""
}

proc ::BoomFlowCapture::trySetPropertyValue {partObj propName newValue} {
    set status [::BoomFlowCapture::getSharedDboState]
    set nameCString [::BoomFlowCapture::makeCString $propName]
    set valueCString [::BoomFlowCapture::makeCString $newValue]

    # Try SetEffectivePropStringValue with different argument orders
    foreach method {SetEffectivePropStringValue SetPropStringValue} {
        foreach args [list \
            [list $nameCString $valueCString] \
            [list $nameCString $valueCString $status] \
            [list $nameCString $status $valueCString] \
        ] {
            lassign [::BoomFlowCapture::invokeMethod $partObj $method $args] rc retVal
            if {$rc == 0} {
                return 1
            }
        }
    }

    # Fallback: Try GetProperty then SetStringValue on the property object
    foreach getMethod {GetProperty FindProperty} {
        foreach getArgs [list [list $nameCString $status] [list $nameCString]] {
            lassign [::BoomFlowCapture::invokeMethod $partObj $getMethod $getArgs] rc propObj
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $propObj]} {
                foreach setMethod {SetStringValue SetValue} {
                    lassign [::BoomFlowCapture::invokeMethod $propObj $setMethod [list $valueCString]] rc2 retVal2
                    if {$rc2 == 0} {
                        return 1
                    }
                    lassign [::BoomFlowCapture::invokeMethod $propObj $setMethod [list $valueCString $status]] rc2 retVal2
                    if {$rc2 == 0} {
                        return 1
                    }
                }
            }
        }
    }

    return 0
}

proc ::BoomFlowCapture::getObjectTypeValue {obj} {
    set status [::BoomFlowCapture::newDboState]
    foreach args [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $obj GetObjectType $args] rc value
        if {$rc == 0 && $value ne ""} {
            return $value
        }
    }
    return ""
}

proc ::BoomFlowCapture::objectTypeMatchesAny {obj constNames} {
    set objectType [::BoomFlowCapture::getObjectTypeValue $obj]
    if {$objectType eq ""} {
        return 0
    }
    foreach constName $constNames {
        if {![info exists ::$constName]} {
            continue
        }
        if {$objectType == [set ::$constName]} {
            return 1
        }
    }
    return 0
}

proc ::BoomFlowCapture::isDisplayPropObject {obj} {
    if {[::BoomFlowCapture::objectTypeMatchesAny $obj {DboBaseObject_DISPLAY_PROP}]} {
        return 1
    }
    return [expr {[regexp -nocase {DisplayProp} [::BoomFlowCapture::getDboClassName $obj]] ? 1 : 0}]
}

proc ::BoomFlowCapture::isAliasObject {obj} {
    if {[::BoomFlowCapture::objectTypeMatchesAny $obj {DboBaseObject_ALIAS}]} {
        return 1
    }
    return [expr {[regexp -nocase {Alias} [::BoomFlowCapture::getDboClassName $obj]] ? 1 : 0}]
}

proc ::BoomFlowCapture::isWireLikeObject {obj} {
    if {[::BoomFlowCapture::objectTypeMatchesAny $obj {
        DboBaseObject_WIRE
        DboBaseObject_WIRE_SCALAR
        DboBaseObject_WIRE_BUS
        DboBaseObject_WIRE_BUNDLE
    }]} {
        return 1
    }
    return [expr {[regexp -nocase {DboWire} [::BoomFlowCapture::getDboClassName $obj]] ? 1 : 0}]
}

proc ::BoomFlowCapture::isOffpageLikeObject {obj} {
    if {[::BoomFlowCapture::objectTypeMatchesAny $obj {DboBaseObject_OFF_PAGE_CONNECTOR}]} {
        return 1
    }
    return [expr {[regexp -nocase {OffPage} [::BoomFlowCapture::getDboClassName $obj]] ? 1 : 0}]
}

proc ::BoomFlowCapture::isPartInstanceLikeObject {obj} {
    set className [::BoomFlowCapture::getDboClassName $obj]
    if {$className ne "" && [regexp -nocase {(Pin|PortInst|Connector)} $className]} {
        return 0
    }
    if {[::BoomFlowCapture::objectTypeMatchesAny $obj {DboBaseObject_PART_INST}]} {
        return 1
    }
    set objectType [::BoomFlowCapture::getObjectTypeValue $obj]
    if {[catch {expr {$objectType == 13}} isPartType] == 0 && $isPartType} {
        return 1
    }
    if {$className eq ""} {
        return 0
    }
    if {[regexp -nocase {^Dbo(PartInst|PlacedInst|CompInst|HierBlockInst)$} $className]} {
        return 1
    }
    if {[regexp -nocase {PartInst(Occ)?$} $className]} {
        return 1
    }
    return 0
}

proc ::BoomFlowCapture::normalizeSelectionObject {obj} {
    set currentObj $obj
    for {set depth 0} {$depth < 4} {incr depth} {
        if {[::BoomFlowCapture::isOffpageLikeObject $currentObj]} {
            break
        }
        set shouldPromote [expr {[::BoomFlowCapture::isDisplayPropObject $currentObj] || [::BoomFlowCapture::isAliasObject $currentObj] || [::BoomFlowCapture::isWireLikeObject $currentObj]}]
        if {!$shouldPromote} {
            break
        }
        set ownerObj ""
        foreach method {GetOwner GetParent GetObject} {
            lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $currentObj $method [::BoomFlowCapture::newDboState]] rc candidateObj
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidateObj]} {
                set ownerObj $candidateObj
                break
            }
        }
        if {[::BoomFlowCapture::isNullLike $ownerObj]} {
            break
        }
        if {[::BoomFlowCapture::isOffpageLikeObject $ownerObj] ||
            [::BoomFlowCapture::isDisplayPropObject $currentObj] ||
            [::BoomFlowCapture::isAliasObject $currentObj]} {
            set currentObj $ownerObj
            continue
        }
        break
    }
    return $currentObj
}

proc ::BoomFlowCapture::getActivePageObject {} {
    if {[llength [info commands GetActivePage]] > 0} {
        if {[catch {set pageObj [GetActivePage]}] == 0 && ![::BoomFlowCapture::isNullLike $pageObj]} {
            return $pageObj
        }
    }

    if {![info exists ::DboSession_s_pDboSession] || [::BoomFlowCapture::isNullLike $::DboSession_s_pDboSession]} {
        return ""
    }

    set sessionObj $::DboSession_s_pDboSession
    set status [::BoomFlowCapture::newDboState]
    foreach method {GetActivePage GetCurrentPage GetPage} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $sessionObj $method $status] rc pageObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $pageObj]} {
            return $pageObj
        }
    }
    return ""
}

proc ::BoomFlowCapture::getSelectedObjectsList {} {
    set selectedObjs {}
    if {[llength [info commands GetSelectedObjects]] == 0} {
        return $selectedObjs
    }
    if {[catch {set rawSelection [GetSelectedObjects]}] != 0} {
        return $selectedObjs
    }

    foreach selectedObj $rawSelection {
        set baseObj [::BoomFlowCapture::normalizeSelectionObject $selectedObj]
        if {[::BoomFlowCapture::isNullLike $baseObj]} {
            continue
        }
        ::BoomFlowCapture::appendUniqueObject selectedObjs $baseObj
    }
    return $selectedObjs
}

proc ::BoomFlowCapture::resolveActiveDesignForCommand {} {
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
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        error "Unable to resolve active design object."
    }

    return [list $designObj $status]
}

proc ::BoomFlowCapture::sanitizeFileStem {value {fallback "capture_design"}} {
    set stem [file rootname [file tail [string trim "$value"]]]
    if {$stem eq "" || $stem eq "."} {
        set stem $fallback
    }
    regsub -all {[^A-Za-z0-9_.-]+} $stem "_" stem
    if {$stem eq ""} {
        set stem $fallback
    }
    return $stem
}

proc ::BoomFlowCapture::getDesignOutputInfo {designObj} {
    set designName [::BoomFlowCapture::tryGetObjectName $designObj]
    if {$designName eq ""} {
        set designName "Capture"
    }

    set outputDir [::BoomFlowCapture::getBridgeDir]
    if {[regexp -nocase {\.((dsn)|(opj))$} $designName]} {
        if {[catch {set normalizedPath [file normalize $designName]}] == 0} {
            set candidateDir [file dirname $normalizedPath]
            if {[file isdirectory $candidateDir]} {
                set outputDir $candidateDir
            }
        }
    }

    catch {file mkdir $outputDir}
    return [dict create \
        designName $designName \
        outputDir $outputDir \
        fileStem [::BoomFlowCapture::sanitizeFileStem $designName] \
    ]
}

proc ::BoomFlowCapture::getOwnerObject {obj} {
    foreach method {GetOwner GetParent GetObject} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $obj $method [::BoomFlowCapture::newDboState]] rc ownerObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $ownerObj]} {
            return $ownerObj
        }
    }
    return ""
}

proc ::BoomFlowCapture::getObjectDisplayPropByName {obj propName} {
    if {[::BoomFlowCapture::isNullLike $obj]} {
        return ""
    }

    set status [::BoomFlowCapture::newDboState]
    foreach candidateName [list $propName [string toupper $propName] [string tolower $propName]] {
        set propNameCStr [::BoomFlowCapture::makeCString $candidateName]
        lassign [::BoomFlowCapture::invokeMethod $obj GetDisplayProp [list $propNameCStr $status]] rc displayPropObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $displayPropObj]} {
            return $displayPropObj
        }
    }
    return ""
}

proc ::BoomFlowCapture::dboStateFailed {stateObj} {
    if {[::BoomFlowCapture::isNullLike $stateObj]} {
        return 0
    }
    if {[::BoomFlowCapture::isDboHandleText $stateObj]} {
        if {[catch {set failed [$stateObj Failed]}] == 0} {
            if {[string is integer -strict $failed] && $failed != 0} {
                return 1
            }
        }
    }
    return 0
}

proc ::BoomFlowCapture::selectObjectsByIds {objList} {
    catch {UnSelectAll}
    set status [::BoomFlowCapture::newDboState]
    set selectedCount 0
    foreach obj $objList {
        if {[::BoomFlowCapture::isNullLike $obj]} {
            continue
        }
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $obj GetId $status] rc objId
        if {$rc == 0 && [string trim "$objId"] ne ""} {
            if {[catch {SelectObjectById $objId}] == 0} {
                incr selectedCount
            }
        }
    }
    return $selectedCount
}

proc ::BoomFlowCapture::tryDeleteProperty {partObj propName} {
    if {[::BoomFlowCapture::isNullLike $partObj] || $propName eq ""} {
        return 0
    }
    set existing [::BoomFlowCapture::tryGetPropertyValue $partObj [list $propName [string toupper $propName] [string tolower $propName]]]
    set status [::BoomFlowCapture::newDboState]
    set nameCString [::BoomFlowCapture::makeCString $propName]

    foreach method {DeleteEffectiveProp DeleteUserProp} {
        foreach args [list [list $nameCString] [list $nameCString $status] [list $status $nameCString]] {
            lassign [::BoomFlowCapture::invokeMethod $partObj $method $args] rc result
            if {$rc == 0 && ![::BoomFlowCapture::dboStateFailed $result]} {
                set remaining [::BoomFlowCapture::tryGetPropertyValue $partObj [list $propName [string toupper $propName] [string tolower $propName]]]
                if {$remaining eq ""} {
                    catch {$partObj MarkModified [::BoomFlowCapture::newDboState]}
                    catch {$partObj MarkModified}
                    return 1
                }
            }
        }
    }

    if {$existing ne ""} {
        if {[::BoomFlowCapture::trySetPropertyValue $partObj $propName ""]} {
            catch {$partObj MarkModified [::BoomFlowCapture::newDboState]}
            catch {$partObj MarkModified}
            return 1
        }
        return 0
    }
    return 1
}

proc ::BoomFlowCapture::collectSelectedPartInstances {} {
    set partObjs {}
    foreach selectedObj [::BoomFlowCapture::getSelectedObjectsList] {
        set baseObj [::BoomFlowCapture::normalizeSelectionObject $selectedObj]
        if {[::BoomFlowCapture::isNullLike $baseObj]} {
            continue
        }
        if {[::BoomFlowCapture::isPartInstanceLikeObject $baseObj]} {
            ::BoomFlowCapture::appendUniqueObject partObjs $baseObj
            continue
        }
        set ownerObj [::BoomFlowCapture::getOwnerObject $baseObj]
        if {![::BoomFlowCapture::isNullLike $ownerObj] && [::BoomFlowCapture::isPartInstanceLikeObject $ownerObj]} {
            ::BoomFlowCapture::appendUniqueObject partObjs $ownerObj
        }
    }
    return $partObjs
}

proc ::BoomFlowCapture::registerPageInfo {varName pageObj pageName {schematicName ""} {rawPageName ""}} {
    upvar 1 $varName pageInfoMap
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        return
    }
    set pageKey [string trim "$pageObj"]
    if {$pageKey eq "" || [dict exists $pageInfoMap $pageKey]} {
        return
    }
    set cleanPageName [string trim "$pageName"]
    set cleanSchName [string trim "$schematicName"]
    set cleanRawPageName [string trim "$rawPageName"]
    if {$cleanRawPageName eq ""} {
        if {$cleanSchName ne "" && [string first "${cleanSchName}/" $cleanPageName] == 0} {
            set cleanRawPageName [string range $cleanPageName [expr {[string length $cleanSchName] + 1}] end]
        } else {
            set slashIdx [string first "/" $cleanPageName]
            if {$slashIdx > 0} {
                if {$cleanSchName eq ""} {
                    set cleanSchName [string range $cleanPageName 0 [expr {$slashIdx - 1}]]
                }
                set cleanRawPageName [string range $cleanPageName [expr {$slashIdx + 1}] end]
            } else {
                set cleanRawPageName $cleanPageName
            }
        }
    }
    dict set pageInfoMap $pageKey [dict create \
        object $pageObj \
        pageName $cleanPageName \
        schematicName $cleanSchName \
        rawPageName $cleanRawPageName \
    ]
}

proc ::BoomFlowCapture::getActiveRootSchematicObject {designObj status} {
    # Trust explicit Make Root schematic (GetRootSchematic) unconditionally first
    foreach method {GetRootSchematic GetRootView} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj $method $status] rc candidate
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
            set schematicObj [::BoomFlowCapture::normalizeSchematicObject $candidate $status]
            if {![::BoomFlowCapture::isNullLike $schematicObj]} {
                return $schematicObj
            }
        }
    }
    return [::BoomFlowCapture::getRootSchematicObject $designObj $status]
}

proc ::BoomFlowCapture::collectDesignPageInfoMap {designObj status} {
    set pageInfoMap [dict create]

    # Strictly prioritize the active Make Root schematic so inactive/backup SCHEMATIC folders are ignored
    set schematicObjs {}
    set rootSchematicObj [::BoomFlowCapture::getActiveRootSchematicObject $designObj $status]
    if {![::BoomFlowCapture::isNullLike $rootSchematicObj]} {
        set schematicObjs [list $rootSchematicObj]
    } else {
        set allSchematics [::BoomFlowCapture::collectDesignSchematicObjects $designObj $status "design-schematics"]
        set schematicObjs [::BoomFlowCapture::filterSchematicsToRoot $designObj $allSchematics $status "design"]
    }

    foreach schematicObj $schematicObjs {
        set schematicName [::BoomFlowCapture::tryGetObjectName $schematicObj]
        if {$schematicName eq ""} {
            set schematicName "Schematic"
        }

        set childPageObjs [::BoomFlowCapture::collectSchematicPageObjects $schematicObj $status "design-schematic-pages"]
        if {[llength $childPageObjs] == 0} {
            ::BoomFlowCapture::registerPageInfo pageInfoMap $schematicObj $schematicName $schematicName $schematicName
            continue
        }

        foreach pageObj $childPageObjs {
            set rawPageName [::BoomFlowCapture::tryGetObjectName $pageObj]
            if {$rawPageName eq ""} {
                set rawPageName $schematicName
            }
            set fullPageName [::BoomFlowCapture::composeSchematicPageName $schematicName $rawPageName]
            ::BoomFlowCapture::registerPageInfo pageInfoMap $pageObj $fullPageName $schematicName $rawPageName
        }
    }

    # Last-resort fallback only if root schematic traversal yielded no pages
    if {[dict size $pageInfoMap] == 0} {
        set designPageObjs [::BoomFlowCapture::collectIteratorItemsAll \
            $designObj \
            $status \
            {NewPagesIter NewPageIter NewSheetsIter NewSheetIter NewViewsIter NewViewIter} \
            {NextPage NextSheet NextView Next} \
            "design-pages" \
        ]
        set designPageObjs [::BoomFlowCapture::sortPageObjectsByName $designPageObjs]
        foreach pageObj $designPageObjs {
            set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
            if {$pageName eq ""} {
                set pageName "Unknown Page"
            }
            ::BoomFlowCapture::registerPageInfo pageInfoMap $pageObj $pageName "" $pageName
        }
    }

    return $pageInfoMap
}

proc ::BoomFlowCapture::openSchematicPageSafe {pageInfoMap targetPageName {schematicName ""} {rawPageName ""}} {
    set schName [string trim "$schematicName"]
    set rawName [string trim "$rawPageName"]
    if {$schName eq "" || $rawName eq ""} {
        dict for {pageKey pageInfo} $pageInfoMap {
            set pName [dict get $pageInfo pageName]
            if {[string equal -nocase $pName $targetPageName]} {
                if {[dict exists $pageInfo schematicName] && $schName eq ""} {
                    set schName [dict get $pageInfo schematicName]
                }
                if {[dict exists $pageInfo rawPageName] && $rawName eq ""} {
                    set rawName [dict get $pageInfo rawPageName]
                }
                break
            }
        }
    }
    if {$schName eq "" || $rawName eq ""} {
        set slashIdx [string first "/" $targetPageName]
        if {$slashIdx > 0} {
            if {$schName eq ""} { set schName [string range $targetPageName 0 [expr {$slashIdx - 1}]] }
            if {$rawName eq ""} { set rawName [string range $targetPageName [expr {$slashIdx + 1}] end] }
        }
    }
    if {$schName eq "" || $rawName eq ""} {
        return 0
    }
    if {[llength [info commands OPage]] > 0} {
        if {[catch {OPage $schName $rawName} err] == 0} {
            return 1
        }
        ::BoomFlowCapture::log "openSchematicPageSafe: OPage '$schName' '$rawName' failed: $err"
    }
    return 0
}

proc ::BoomFlowCapture::getPageNameFromInfoMap {pageInfoMap pageObj {defaultName ""}} {
    set pageKey [string trim "$pageObj"]
    if {$pageKey ne "" && [dict exists $pageInfoMap $pageKey]} {
        return [dict get $pageInfoMap $pageKey pageName]
    }
    set pageName [::BoomFlowCapture::tryGetObjectName $pageObj]
    if {$pageName ne ""} {
        return $pageName
    }
    return $defaultName
}

# ==============================================================================
# Hierarchical Schematic & Occurrence Support (Shared Across Capture Tools)
# ==============================================================================

proc ::BoomFlowCapture::castToInstOccurrence {occObj} {
    if {[::BoomFlowCapture::isNullLike $occObj]} {
        return ""
    }
    set className [::BoomFlowCapture::getDboClassName $occObj]
    if {[string equal -nocase $className "DboInstOccurrence"]} {
        return $occObj
    }
    if {[llength [info commands DboOccurrenceToDboInstOccurrence]] > 0} {
        if {[catch {set casted [DboOccurrenceToDboInstOccurrence $occObj]}] == 0 && ![::BoomFlowCapture::isNullLike $casted]} {
            return $casted
        }
    }
    return $occObj
}

proc ::BoomFlowCapture::getPartOccurrenceCount {partObj {status ""}} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return 0
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    foreach args [list [list] [list $status]] {
        lassign [::BoomFlowCapture::invokeMethod $partObj GetOccurrencesCount $args] rc val
        if {$rc == 0 && [string is integer -strict $val] && $val >= 0} {
            return [expr {int($val)}]
        }
    }
    return 0
}

proc ::BoomFlowCapture::getOccurrenceIdSafe {occObj {status ""}} {
    if {[::BoomFlowCapture::isNullLike $occObj]} {
        return ""
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $instOcc GetId $status] rc occId
    if {$rc == 0} {
        set cleaned [string trim "$occId"]
        if {$cleaned ne "" && ![::BoomFlowCapture::isNullLike $cleaned]} {
            return $cleaned
        }
    }
    return ""
}

proc ::BoomFlowCapture::getOccurrenceById {designObj occId {status ""}} {
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return ""
    }
    set cleanId [string trim "$occId"]
    if {$cleanId eq "" || ![string is integer -strict $cleanId]} {
        return ""
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    foreach args [list [list $cleanId $status] [list $cleanId]] {
        lassign [::BoomFlowCapture::invokeMethod $designObj GetOccurrence $args] rc rawOcc
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $rawOcc]} {
            set casted [::BoomFlowCapture::castToInstOccurrence $rawOcc]
            if {![::BoomFlowCapture::isNullLike $casted]} {
                return $casted
            }
        }
    }
    return ""
}

proc ::BoomFlowCapture::getPartInstFromOccurrence {occObj {status ""}} {
    if {[::BoomFlowCapture::isNullLike $occObj]} {
        return ""
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    foreach method {GetPartInst GetPlacedInst GetCompInst GetInstance GetInst GetObject} {
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $instOcc $method $status] rc candidate
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $candidate] && "$candidate" ne "$instOcc" && "$candidate" ne "$occObj"} {
            set cls [::BoomFlowCapture::getDboClassName $candidate]
            if {![regexp -nocase {Occurrence$} $cls]} {
                return $candidate
            }
        }
    }
    return ""
}

proc ::BoomFlowCapture::isHierarchicalBlockPart {partObj {status ""}} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return 0
    }
    set className [::BoomFlowCapture::getDboClassName $partObj]
    if {[string equal -nocase $className "DboHierBlockInst"]} {
        return 1
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    # Fast path: physical components are primitive (IsPrimitive == 1)
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj IsPrimitive $status] primRc isPrim
    if {$primRc == 0 && [string is integer -strict $isPrim] && $isPrim == 1} {
        return 0
    }

    set schTypeVal 9
    if {[info exists ::DboBaseObject_SCHEMATIC]} {
        set schTypeVal $::DboBaseObject_SCHEMATIC
    }
    set schViewTypeVal 1
    if {[info exists ::DboValue_SCHEMATIC_VIEW_TYPE]} {
        set schViewTypeVal $::DboValue_SCHEMATIC_VIEW_TYPE
    }

    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetContentsViewType $status] cvtRc cvtVal
    if {$cvtRc == 0 && [string is integer -strict $cvtVal] && ($cvtVal == $schViewTypeVal || $cvtVal == $schTypeVal)} {
        return 1
    }

    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $partObj GetContents $status] cRc contentsObj
    if {$cRc == 0 && ![::BoomFlowCapture::isNullLike $contentsObj]} {
        set cType [::BoomFlowCapture::getObjectTypeValue $contentsObj]
        if {[string is integer -strict $cType] && $cType == $schTypeVal} {
            return 1
        }
        set maybeSch [::BoomFlowCapture::normalizeSchematicObject $contentsObj $status]
        if {![::BoomFlowCapture::isNullLike $maybeSch]} {
            return 1
        }
    }

    return 0
}

proc ::BoomFlowCapture::getHierarchicalBlockSchematic {partObj occObj designObj status {schematicByNameMap ""}} {
    set schTypeVal 9
    if {[info exists ::DboBaseObject_SCHEMATIC]} {
        set schTypeVal $::DboBaseObject_SCHEMATIC
    }

    foreach holder [list [::BoomFlowCapture::castToInstOccurrence $occObj] $partObj] {
        if {[::BoomFlowCapture::isNullLike $holder]} {
            continue
        }
        lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $holder GetContents $status] rc viewObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $viewObj]} {
            set vType [::BoomFlowCapture::getObjectTypeValue $viewObj]
            if {![string is integer -strict $vType] || $vType == $schTypeVal} {
                set schObj [::BoomFlowCapture::normalizeSchematicObject $viewObj $status]
                if {![::BoomFlowCapture::isNullLike $schObj]} {
                    return $schObj
                }
            }
        }
    }

    # Fallback: resolve by contents view / implementation name from the design's schematics
    set viewName ""
    foreach holder [list $partObj [::BoomFlowCapture::castToInstOccurrence $occObj]] {
        if {[::BoomFlowCapture::isNullLike $holder]} {
            continue
        }
        foreach m {GetContentsViewName GetImplementationName} {
            set cand [::BoomFlowCapture::tryGetTextByMethod $holder $m]
            if {$cand ne ""} {
                set viewName $cand
                break
            }
        }
        if {$viewName ne ""} {
            break
        }
    }
    if {$viewName eq ""} {
        set viewName [::BoomFlowCapture::tryGetPropertyValue $partObj {"Implementation"}]
    }
    if {$viewName ne ""} {
        set lowKey [string tolower [string trim "$viewName"]]
        if {$schematicByNameMap ne "" && [dict exists $schematicByNameMap $lowKey]} {
            return [dict get $schematicByNameMap $lowKey]
        }
        if {![::BoomFlowCapture::isNullLike $designObj]} {
            lassign [::BoomFlowCapture::makeUntrackedCString $viewName] nameCs nameOwned
            lassign [::BoomFlowCapture::invokeMethod $designObj GetSchematic [list $nameCs $status]] sRc sObj
            ::BoomFlowCapture::deleteUntrackedCString $nameCs $nameOwned
            if {$sRc == 0 && ![::BoomFlowCapture::isNullLike $sObj]} {
                set schObj [::BoomFlowCapture::normalizeSchematicObject $sObj $status]
                if {![::BoomFlowCapture::isNullLike $schObj]} {
                    return $schObj
                }
            }
        }
    }

    return ""
}

proc ::BoomFlowCapture::resolvePartOccurrenceInSchOcc {partObj schOcc {status ""}} {
    if {[::BoomFlowCapture::isNullLike $partObj]} {
        return ""
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set partClass [::BoomFlowCapture::getDboClassName $partObj]
    if {[regexp -nocase {^Dbo(Inst)?Occurrence$} $partClass]} {
        return [::BoomFlowCapture::castToInstOccurrence $partObj]
    }

    if {![::BoomFlowCapture::isNullLike $schOcc]} {
        set parentOcc [::BoomFlowCapture::castToInstOccurrence $schOcc]
        # Primary: DboBaseObject::GetObjectOccurrence(pParentSchematicOcc) (official Capture idiom)
        lassign [::BoomFlowCapture::invokeMethod $partObj GetObjectOccurrence [list $parentOcc]] rc occObj
        if {$rc == 0 && ![::BoomFlowCapture::isNullLike $occObj] && "$occObj" ne "$partObj"} {
            return [::BoomFlowCapture::castToInstOccurrence $occObj]
        }
        # Secondary: DboInstOccurrence::GetInstOccurrence(pInst, status)
        foreach occArgs [list [list $partObj $status] [list $partObj]] {
            lassign [::BoomFlowCapture::invokeMethod $parentOcc GetInstOccurrence $occArgs] rc occObj
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $occObj] && "$occObj" ne "$partObj"} {
                return [::BoomFlowCapture::castToInstOccurrence $occObj]
            }
        }
    }

    # Single-occurrence fallback when schematic occurrence context was unavailable
    if {[::BoomFlowCapture::getPartOccurrenceCount $partObj $status] == 1} {
        foreach posArgs [list [list 0 $status] [list 0]] {
            lassign [::BoomFlowCapture::invokeMethod $partObj GetOccurrencesAtPos $posArgs] rc occObj
            if {$rc == 0 && ![::BoomFlowCapture::isNullLike $occObj]} {
                return [::BoomFlowCapture::castToInstOccurrence $occObj]
            }
        }
    }

    return ""
}

proc ::BoomFlowCapture::normalizeHierPath {pathText} {
    set clean [string trim "$pathText"]
    regsub -all {\\} $clean "/" clean
    regsub -all {/+} $clean "/" clean
    set clean [string trimright $clean "/"]
    if {$clean eq "" || $clean eq "/"} {
        return ""
    }
    if {[string index $clean 0] ne "/"} {
        set clean "/$clean"
    }
    return $clean
}

proc ::BoomFlowCapture::getDesignHierarchyInfo {designObj {status ""}} {
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set info [dict create \
        isOccurrenceMode 0 \
        hasOccProps 0 \
        hasReusedSchematics 0 \
        rootOcc "" \
        rootSch "" \
        preferOccurrence 0 \
    ]
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return $info
    }

    # Ensure root occurrence tree is initialized (matches Cadence capAnnotateHBlockPageNumber.tcl)
    set hasRootOcc 0
    lassign [::BoomFlowCapture::invokeMethod $designObj IsRootOccurrenceExisting [list]] exRc exVal
    if {$exRc == 0 && [string is integer -strict $exVal] && $exVal != 0} {
        set hasRootOcc 1
    }
    set rootOcc ""
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj GetRootOccurrence $status] rOccRc rOccVal
    if {$rOccRc == 0 && ![::BoomFlowCapture::isNullLike $rOccVal]} {
        set rootOcc [::BoomFlowCapture::castToInstOccurrence $rOccVal]
    }

    set rootSch [::BoomFlowCapture::getActiveRootSchematicObject $designObj $status]

    set isOccMode 0
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj IsDesignInOccurrenceMode $status] mRc mVal
    if {$mRc == 0 && [string is integer -strict $mVal] && $mVal != 0} {
        set isOccMode 1
    }

    set hasOccProps 0
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj DesignHasOccurrenceProperties $status] pRc pVal
    if {$pRc == 0 && [string is integer -strict $pVal] && $pVal != 0} {
        set hasOccProps 1
    }

    set hasReused 0
    lassign [::BoomFlowCapture::invokeMethod $designObj DesignHasReusedSchematics [list]] reRc reVal
    if {$reRc != 0} {
        lassign [::BoomFlowCapture::invokeMethod $designObj DesignHasReusedSchematics [list $status]] reRc reVal
    }
    if {$reRc == 0 && [string is integer -strict $reVal] && $reVal != 0} {
        set hasReused 1
    }

    set preferOcc [expr {$isOccMode || $hasOccProps || $hasReused}]
    return [dict create \
        isOccurrenceMode $isOccMode \
        hasOccProps $hasOccProps \
        hasReusedSchematics $hasReused \
        rootOcc $rootOcc \
        rootSch $rootSch \
        preferOccurrence $preferOcc \
    ]
}

proc ::BoomFlowCapture::getHierBlockDisplayLabel {partObj occObj childSch} {
    set label ""
    if {![::BoomFlowCapture::isNullLike $occObj]} {
        set label [::BoomFlowCapture::tryGetPropertyValue $occObj {"Part Reference" Reference Name}]
        if {$label eq ""} {
            foreach m {GetReference GetReferenceDesignator GetName} {
                set cand [::BoomFlowCapture::tryGetTextByMethod $occObj $m]
                if {$cand ne ""} {
                    set label $cand
                    break
                }
            }
        }
    }
    if {$label eq "" && ![::BoomFlowCapture::isNullLike $partObj]} {
        set label [::BoomFlowCapture::tryGetPropertyValue $partObj {"Part Reference" Reference Name}]
        if {$label eq ""} {
            set label [::BoomFlowCapture::tryGetObjectName $partObj]
        }
    }
    if {$label eq "" && ![::BoomFlowCapture::isNullLike $childSch]} {
        set label [::BoomFlowCapture::tryGetObjectName $childSch]
    }
    set label [string trim "$label"]
    regsub -all {[/\\]+} $label "_" label
    if {$label eq ""} {
        set label "BLOCK"
    }
    return $label
}

proc ::BoomFlowCapture::composeHierarchicalPageName {rootSchName hierPath schematicName rawPageName} {
    set cleanHier [string trimleft [::BoomFlowCapture::normalizeHierPath $hierPath] "/"]
    set cleanRaw [string trim "$rawPageName"]
    if {$cleanHier eq ""} {
        return [::BoomFlowCapture::composeSchematicPageName $schematicName $cleanRaw]
    }
    set prefix [string trim "$rootSchName"]
    if {$prefix eq ""} {
        set prefix [string trim "$schematicName"]
    }
    if {$cleanRaw eq ""} {
        set cleanRaw [string trim "$schematicName"]
    }
    if {$prefix ne ""} {
        return "${prefix}/${cleanHier}/${cleanRaw}"
    }
    return "${cleanHier}/${cleanRaw}"
}

proc ::BoomFlowCapture::_walkHierarchicalSchematic {designObj rootSchName schObj schOcc hierPath depth readAllPages status schematicByNameMap visitedSchChain entriesVar visitedSchOccsVar schUseCountVar} {
    upvar 1 $entriesVar entries
    upvar 1 $visitedSchOccsVar visitedSchOccs
    upvar 1 $schUseCountVar schUseCount

    if {$depth > 16 || [::BoomFlowCapture::isNullLike $schObj]} {
        return
    }
    set schKey [string trim "$schObj"]
    if {$schKey eq "" || [lsearch -exact $visitedSchChain $schKey] >= 0} {
        return
    }

    set normSchOcc [::BoomFlowCapture::castToInstOccurrence $schOcc]
    set schOccKey [string trim "$normSchOcc"]
    if {$schOccKey ne ""} {
        if {[dict exists $visitedSchOccs $schOccKey]} {
            return
        }
        dict set visitedSchOccs $schOccKey 1
    }

    if {[dict exists $schUseCount $schKey]} {
        dict set schUseCount $schKey [expr {[dict get $schUseCount $schKey] + 1}]
    } else {
        dict set schUseCount $schKey 1
    }

    set nextChain $visitedSchChain
    lappend nextChain $schKey

    set schName [::BoomFlowCapture::tryGetObjectName $schObj]
    if {$schName eq ""} {
        set schName [expr {$rootSchName ne "" ? $rootSchName : "Schematic"}]
    }
    set schOccId [::BoomFlowCapture::getOccurrenceIdSafe $normSchOcc $status]
    set normHierPath [::BoomFlowCapture::normalizeHierPath $hierPath]

    set pageObjs [::BoomFlowCapture::collectSchematicPageObjects $schObj $status "hier-sch-pages" $readAllPages]
    set childBlocks {}

    if {[llength $pageObjs] == 0} {
        set fullPageName [::BoomFlowCapture::composeHierarchicalPageName $rootSchName $normHierPath $schName $schName]
        lappend entries [dict create \
            pageObj $schObj \
            schematicObj $schObj \
            schematicKey $schKey \
            schematicName $schName \
            rawPageName $schName \
            pageName $fullPageName \
            schOcc $normSchOcc \
            schOccId $schOccId \
            hierPath $normHierPath \
            depth $depth \
            isReusedSchematic 0 \
            isSchematicContainer 1 \
        ]
        return
    }

    foreach pageObj $pageObjs {
        set rawPageName [::BoomFlowCapture::tryGetObjectName $pageObj]
        if {$rawPageName eq ""} {
            set rawPageName $schName
        }
        set fullPageName [::BoomFlowCapture::composeHierarchicalPageName $rootSchName $normHierPath $schName $rawPageName]
        lappend entries [dict create \
            pageObj $pageObj \
            schematicObj $schObj \
            schematicKey $schKey \
            schematicName $schName \
            rawPageName $rawPageName \
            pageName $fullPageName \
            schOcc $normSchOcc \
            schOccId $schOccId \
            hierPath $normHierPath \
            depth $depth \
            isReusedSchematic 0 \
            isSchematicContainer 0 \
        ]

        # Discover hierarchical blocks on this page to recurse into child schematics
        set rawParts [::BoomFlowCapture::getPartObjectsFromPage $pageObj $status ""]
        foreach partInst $rawParts {
            if {![::BoomFlowCapture::isHierarchicalBlockPart $partInst $status]} {
                continue
            }
            set childOcc [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partInst $normSchOcc $status]
            set childSch [::BoomFlowCapture::getHierarchicalBlockSchematic $partInst $childOcc $designObj $status $schematicByNameMap]
            if {[::BoomFlowCapture::isNullLike $childSch]} {
                continue
            }
            set blockLabel [::BoomFlowCapture::getHierBlockDisplayLabel $partInst $childOcc $childSch]
            lappend childBlocks [list $blockLabel $childSch $childOcc]
        }
    }

    if {[llength $childBlocks] > 0} {
        set sortedBlocks [lsort -dictionary -index 0 $childBlocks]
        set labelCounts [dict create]
        foreach blk $sortedBlocks {
            lassign $blk blockLabel childSch childOcc
            set baseKey [string tolower $blockLabel]
            if {[dict exists $labelCounts $baseKey]} {
                set dupIdx [expr {[dict get $labelCounts $baseKey] + 1}]
                dict set labelCounts $baseKey $dupIdx
                set uniqueLabel "${blockLabel}_${dupIdx}"
            } else {
                dict set labelCounts $baseKey 1
                set uniqueLabel $blockLabel
            }
            set childHierPath [expr {$normHierPath ne "" ? "${normHierPath}/${uniqueLabel}" : "/${uniqueLabel}"}]
            ::BoomFlowCapture::_walkHierarchicalSchematic \
                $designObj $rootSchName $childSch $childOcc $childHierPath [expr {$depth + 1}] \
                $readAllPages $status $schematicByNameMap $nextChain \
                entries visitedSchOccs schUseCount
        }
    }
}

proc ::BoomFlowCapture::collectHierarchicalPageEntries {designObj status {readAllPages 1}} {
    set entries {}
    if {[::BoomFlowCapture::isNullLike $designObj]} {
        return $entries
    }

    set hierInfo [::BoomFlowCapture::getDesignHierarchyInfo $designObj $status]
    set rootSch [dict get $hierInfo rootSch]
    set rootOcc [dict get $hierInfo rootOcc]

    # Pre-index all design schematics by lowercase name for fast block-content lookup
    set schematicByNameMap [dict create]
    foreach sObj [::BoomFlowCapture::collectDesignSchematicObjects $designObj $status "hier-index-schematics"] {
        set sName [::BoomFlowCapture::tryGetObjectName $sObj]
        if {$sName ne ""} {
            dict set schematicByNameMap [string tolower [string trim "$sName"]] $sObj
        }
    }

    set rootSchName ""
    if {![::BoomFlowCapture::isNullLike $rootSch]} {
        set rootSchName [::BoomFlowCapture::tryGetObjectName $rootSch]
    }

    set visitedSchOccs [dict create]
    set schUseCount [dict create]

    if {![::BoomFlowCapture::isNullLike $rootSch]} {
        ::BoomFlowCapture::_walkHierarchicalSchematic \
            $designObj $rootSchName $rootSch $rootOcc "" 0 \
            $readAllPages $status $schematicByNameMap {} \
            entries visitedSchOccs schUseCount
    }

    # Safety net: visit any schematic occurrence reported by DboDesign::NewSchematicOccurrencesIter
    # that was not reached by page block traversal (e.g. external/complex hierarchical blocks).
    lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $designObj NewSchematicOccurrencesIter $status] iterRc schOccIter
    if {$iterRc == 0 && ![::BoomFlowCapture::isNullLike $schOccIter]} {
        set guard 0
        while {$guard < 1000} {
            incr guard
            lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $schOccIter NextSchematicOccurrence $status] nextRc rawSchOcc
            if {$nextRc != 0 || [::BoomFlowCapture::isNullLike $rawSchOcc]} {
                break
            }
            set extraSchOcc [::BoomFlowCapture::castToInstOccurrence $rawSchOcc]
            set extraKey [string trim "$extraSchOcc"]
            if {$extraKey eq "" || [dict exists $visitedSchOccs $extraKey]} {
                continue
            }
            set extraSch ""
            lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $extraSchOcc GetContents $status] cRc cView
            if {$cRc == 0 && ![::BoomFlowCapture::isNullLike $cView]} {
                set extraSch [::BoomFlowCapture::normalizeSchematicObject $cView $status]
            }
            if {[::BoomFlowCapture::isNullLike $extraSch]} {
                lassign [::BoomFlowCapture::invokeMethodWithOptionalStatus $extraSchOcc GetSchematic $status] sRc sObj
                if {$sRc == 0 && ![::BoomFlowCapture::isNullLike $sObj]} {
                    set extraSch [::BoomFlowCapture::normalizeSchematicObject $sObj $status]
                }
            }
            if {[::BoomFlowCapture::isNullLike $extraSch]} {
                continue
            }
            set extraPath ""
            foreach m {GetHierPathName GetRefPathName GetPathName GetName} {
                set cand [::BoomFlowCapture::tryGetTextByMethod $extraSchOcc $m]
                if {$cand ne ""} {
                    set extraPath $cand
                    break
                }
            }
            if {$extraPath eq ""} {
                set extraPath [::BoomFlowCapture::tryGetObjectName $extraSch]
            }
            set extraDepth 1
            if {![::BoomFlowCapture::isNullLike $rootOcc] && "$extraSchOcc" eq "$rootOcc"} {
                set extraPath ""
                set extraDepth 0
            }
            ::BoomFlowCapture::_walkHierarchicalSchematic \
                $designObj $rootSchName $extraSch $extraSchOcc $extraPath $extraDepth \
                $readAllPages $status $schematicByNameMap {} \
                entries visitedSchOccs schUseCount
        }
        catch {delete_DboDesignSchematicOccurrencesIter $schOccIter}
        catch {$schOccIter -delete}
    }

    # Fallback to flat pageInfoMap if hierarchical traversal yielded nothing
    if {[llength $entries] == 0} {
        set pageInfoMap [::BoomFlowCapture::collectDesignPageInfoMap $designObj $status]
        dict for {pageKey pageInfo} $pageInfoMap {
            set pObj [dict get $pageInfo object]
            set pName [dict get $pageInfo pageName]
            set sName [dict get $pageInfo schematicName]
            set rName [dict get $pageInfo rawPageName]
            lappend entries [dict create \
                pageObj $pObj \
                schematicObj $rootSch \
                schematicKey [string trim "$rootSch"] \
                schematicName $sName \
                rawPageName $rName \
                pageName $pName \
                schOcc $rootOcc \
                schOccId [::BoomFlowCapture::getOccurrenceIdSafe $rootOcc $status] \
                hierPath "" \
                depth 0 \
                isReusedSchematic 0 \
                isSchematicContainer 0 \
            ]
        }
        return $entries
    }

    # Post-pass: flag reused schematics (instantiated multiple times across hierarchy)
    set finalEntries {}
    foreach entry $entries {
        set sKey [dict get $entry schematicKey]
        set reused 0
        if {[dict exists $schUseCount $sKey] && [dict get $schUseCount $sKey] > 1} {
            set reused 1
        }
        dict set entry isReusedSchematic $reused
        lappend finalEntries $entry
    }
    return $finalEntries
}

proc ::BoomFlowCapture::getPhysicalPartObjectsFromPage {pageObj status {debugLabel ""} {maxCount 0} {skipCount 0}} {
    set partObjs {}
    set seenPartCount 0
    if {[::BoomFlowCapture::isNullLike $pageObj]} {
        return $partObjs
    }

    foreach createArgs [list [list $status] [list]] {
        lassign [::BoomFlowCapture::invokeMethod $pageObj NewPartInstsIter $createArgs] createRc iterObj
        if {$createRc != 0 || [::BoomFlowCapture::isNullLike $iterObj]} {
            continue
        }

        while {1} {
            set hasNext 0
            set nextObj ""
            foreach nextArgs [list [list $status] [list]] {
                lassign [::BoomFlowCapture::invokeMethod $iterObj NextPartInst $nextArgs] nextRc candidate
                if {$nextRc == 0 && ![::BoomFlowCapture::isNullLike $candidate]} {
                    set hasNext 1
                    set nextObj $candidate
                    break
                }
            }
            if {!$hasNext || [::BoomFlowCapture::isNullLike $nextObj]} {
                break
            }

            set normalizedObj [::BoomFlowCapture::normalizeBomCandidateObject $nextObj $status]
            if {[::BoomFlowCapture::isNullLike $normalizedObj]} {
                set normalizedObj $nextObj
            }
            set objClass [::BoomFlowCapture::getDboClassName $normalizedObj]
            if {[::BoomFlowCapture::isDefinitionObjectClass $objClass]} {
                continue
            }
            if {![::BoomFlowCapture::isLikelyBomObjectClass $objClass]} {
                continue
            }
            # Exclude hierarchical block containers (IsPrimitive==0 pointing to a DboSchematic)
            if {[::BoomFlowCapture::isHierarchicalBlockPart $normalizedObj $status]} {
                continue
            }
            incr seenPartCount
            if {$skipCount > 0 && $seenPartCount <= $skipCount} {
                continue
            }
            ::BoomFlowCapture::appendUniqueObject partObjs $normalizedObj
            if {$maxCount > 0 && [llength $partObjs] >= $maxCount} {
                break
            }
        }

        catch {delete_DboPagePartInstsIter $iterObj}
        if {$debugLabel ne ""} {
            ::BoomFlowCapture::debugLog "collectPhysicalPageParts($debugLabel): [llength $partObjs] items"
        }
        return $partObjs
    }

    return $partObjs
}

proc ::BoomFlowCapture::getActiveSchematicOccurrence {designObj {activePageObj ""} {status ""}} {
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    # Primary: Capture's official command returning the active SchematicView's DboInstOccurrence
    if {[llength [info commands GetInstanceOccurrence]] > 0} {
        if {[catch {set schOcc [GetInstanceOccurrence]}] == 0 && ![::BoomFlowCapture::isNullLike $schOcc]} {
            return [::BoomFlowCapture::castToInstOccurrence $schOcc]
        }
    }

    # Secondary: match activePageObj against hierarchical page entries
    if {![::BoomFlowCapture::isNullLike $designObj] && ![::BoomFlowCapture::isNullLike $activePageObj]} {
        set activePageKey [string trim "$activePageObj"]
        set activeRawName [::BoomFlowCapture::tryGetObjectName $activePageObj]
        set entries [::BoomFlowCapture::collectHierarchicalPageEntries $designObj $status 0]
        set nameFallback ""
        foreach entry $entries {
            set ePageObj [dict get $entry pageObj]
            set eSchOcc [dict get $entry schOcc]
            if {[string trim "$ePageObj"] eq $activePageKey && ![::BoomFlowCapture::isNullLike $eSchOcc]} {
                return $eSchOcc
            }
            if {$nameFallback eq "" && $activeRawName ne "" && [string equal -nocase [dict get $entry rawPageName] $activeRawName] && ![::BoomFlowCapture::isNullLike $eSchOcc]} {
                set nameFallback $eSchOcc
            }
        }
        if {$nameFallback ne ""} {
            return $nameFallback
        }
    }

    # Tertiary: design root occurrence
    if {![::BoomFlowCapture::isNullLike $designObj]} {
        set hierInfo [::BoomFlowCapture::getDesignHierarchyInfo $designObj $status]
        return [dict get $hierInfo rootOcc]
    }
    return ""
}

proc ::BoomFlowCapture::resolvePartRefdesEffective {partObj {occObj ""} {preferOccurrence 1}} {
    if {$preferOccurrence && ![::BoomFlowCapture::isNullLike $occObj]} {
        set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
        set occRef [::BoomFlowCapture::resolvePartRefdesLightweight $instOcc]
        if {$occRef ne "" && ![::BoomFlowCapture::isClearlyInvalidRefdes $occRef]} {
            return $occRef
        }
        foreach method {GetReferenceDesignator GetReference GetRefDes} {
            set cand [::BoomFlowCapture::normalizeRefdesToken [::BoomFlowCapture::tryGetTextByMethod $instOcc $method]]
            if {$cand ne "" && ![::BoomFlowCapture::isClearlyInvalidRefdes $cand]} {
                return $cand
            }
        }
    }
    if {![::BoomFlowCapture::isNullLike $partObj]} {
        set instRef [::BoomFlowCapture::resolvePartRefdesLightweight $partObj]
        if {$instRef ne "" && ![::BoomFlowCapture::isClearlyInvalidRefdes $instRef]} {
            return $instRef
        }
        return [::BoomFlowCapture::resolvePartRefdes $partObj]
    }
    return ""
}

proc ::BoomFlowCapture::tryGetPartEffectiveProp {partObj occObj propNames {preferOccurrence 1}} {
    if {$preferOccurrence && ![::BoomFlowCapture::isNullLike $occObj]} {
        set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
        set val [::BoomFlowCapture::tryGetPropertyValue $instOcc $propNames]
        if {$val ne ""} {
            return $val
        }
    }
    if {![::BoomFlowCapture::isNullLike $partObj]} {
        return [::BoomFlowCapture::tryGetPropertyValue $partObj $propNames]
    }
    return ""
}

proc ::BoomFlowCapture::_trySetPropOnObjectExact {obj propName newValue {status ""}} {
    if {[::BoomFlowCapture::isNullLike $obj] || $propName eq ""} {
        return 0
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set lowerProp [string tolower [string trim "$propName"]]
    lassign [::BoomFlowCapture::makeUntrackedCString $propName] nameCStr nameOwned
    lassign [::BoomFlowCapture::makeUntrackedCString $newValue] valCStr valOwned

    set ok 0
    foreach method {SetEffectivePropStringValue SetEffectivePropStringValueForced SetPropStringValue SetUserPropStringValue} {
        foreach args [list \
            [list $nameCStr $valCStr] \
            [list $nameCStr $valCStr $status] \
            [list $nameCStr $status $valCStr] \
        ] {
            lassign [::BoomFlowCapture::invokeMethod $obj $method $args] rc retVal
            if {$rc == 0} {
                set failed [::BoomFlowCapture::dboStateFailed $retVal]
                if {[string equal -nocase [::BoomFlowCapture::getDboClassName $retVal] "DboState"]} {
                    catch {$retVal -delete}
                }
                if {!$failed} {
                    set ok 1
                    break
                }
            }
        }
        if {$ok} {
            break
        }
    }

    # Specialized setters on DboInstOccurrence / DboPartInst for Reference and Value
    if {!$ok && ($lowerProp eq "part reference" || $lowerProp eq "reference" || $lowerProp eq "reference designator" || $lowerProp eq "refdes" || $lowerProp eq "ref des")} {
        foreach method {SetReference SetReferenceDesignator} {
            lassign [::BoomFlowCapture::invokeMethod $obj $method [list $valCStr]] rc retVal
            if {$rc == 0} {
                set failed [::BoomFlowCapture::dboStateFailed $retVal]
                if {[string equal -nocase [::BoomFlowCapture::getDboClassName $retVal] "DboState"]} {
                    catch {$retVal -delete}
                }
                if {!$failed} {
                    set ok 1
                    break
                }
            }
        }
    } elseif {!$ok && $lowerProp eq "value"} {
        lassign [::BoomFlowCapture::invokeMethod $obj SetPartValue [list $valCStr]] rc retVal
        if {$rc == 0} {
            set failed [::BoomFlowCapture::dboStateFailed $retVal]
            if {![::BoomFlowCapture::isNullLike $retVal] && [::BoomFlowCapture::isDboHandleText $retVal]} {
                catch {$retVal -delete}
            }
            if {!$failed} {
                set ok 1
            }
        }
    }

    ::BoomFlowCapture::deleteUntrackedCString $nameCStr $nameOwned
    ::BoomFlowCapture::deleteUntrackedCString $valCStr $valOwned

    if {!$ok} {
        set ok [::BoomFlowCapture::trySetPropertyValue $obj $propName $newValue]
    }
    return $ok
}

proc ::BoomFlowCapture::setPartPropertySmart {partObj occObj propName newValue {status ""}} {
    if {$propName eq ""} {
        return 0
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    if {[::BoomFlowCapture::isNullLike $partObj] && ![::BoomFlowCapture::isNullLike $instOcc]} {
        set partObj [::BoomFlowCapture::getPartInstFromOccurrence $instOcc $status]
    }

    set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
    # Reused multi-channel block: edit ONLY this specific channel's Occurrence so sibling channels stay untouched
    if {$occCount > 1 && ![::BoomFlowCapture::isNullLike $instOcc]} {
        set ok [::BoomFlowCapture::_trySetPropOnObjectExact $instOcc $propName $newValue $status]
        if {$ok} {
            catch {$instOcc MarkModified $status}
            catch {$instOcc MarkModified}
            if {![::BoomFlowCapture::isNullLike $partObj]} {
                catch {$partObj SetOccsModified 1}
                catch {$partObj MarkModified $status}
                catch {$partObj MarkModified}
            }
        }
        return $ok
    }

    # Single-occurrence or flat design:
    # 1. Write to Instance (partObj) so clean flat designs never get unwanted yellow Occurrence columns.
    # 2. If an Occurrence override (solid yellow cell) still shadows the Instance value, update instOcc too.
    set ok 0
    if {![::BoomFlowCapture::isNullLike $partObj]} {
        if {[::BoomFlowCapture::_trySetPropOnObjectExact $partObj $propName $newValue $status]} {
            set ok 1
        }
        if {![::BoomFlowCapture::isNullLike $instOcc]} {
            # Compare instAfter vs occAfter (handles multi-unit suffixes like U101 -> U101A cleanly!)
            set instAfter [::BoomFlowCapture::tryGetPropertyValue $partObj [list $propName]]
            set occAfter [::BoomFlowCapture::tryGetPropertyValue $instOcc [list $propName]]
            set needsOccSync 0
            if {!$ok} {
                set needsOccSync 1
            } elseif {$occAfter ne $instAfter} {
                set needsOccSync 1
            }
            if {$needsOccSync} {
                if {[::BoomFlowCapture::_trySetPropOnObjectExact $instOcc $propName $newValue $status]} {
                    set ok 1
                    catch {$instOcc MarkModified $status}
                    catch {$instOcc MarkModified}
                }
            }
        }
        if {$ok} {
            catch {$partObj MarkModified $status}
            catch {$partObj MarkModified}
        }
        return $ok
    }

    if {![::BoomFlowCapture::isNullLike $instOcc]} {
        set ok [::BoomFlowCapture::_trySetPropOnObjectExact $instOcc $propName $newValue $status]
        if {$ok} {
            catch {$instOcc MarkModified $status}
            catch {$instOcc MarkModified}
        }
        return $ok
    }
    return 0
}

proc ::BoomFlowCapture::_tryDeletePropOnObjectExact {obj propName {status ""}} {
    if {[::BoomFlowCapture::isNullLike $obj] || $propName eq ""} {
        return 0
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set existing [::BoomFlowCapture::tryGetPropertyValue $obj [list $propName [string toupper $propName] [string tolower $propName]]]
    lassign [::BoomFlowCapture::makeUntrackedCString $propName] nameCStr nameOwned

    set deleted 0
    foreach method {DeleteEffectiveProp DeleteUserProp DeleteUserPropValue DeleteDBProp} {
        foreach args [list [list $nameCStr] [list $nameCStr $status] [list $status $nameCStr]] {
            lassign [::BoomFlowCapture::invokeMethod $obj $method $args] rc result
            if {$rc == 0} {
                set failed [::BoomFlowCapture::dboStateFailed $result]
                if {[string equal -nocase [::BoomFlowCapture::getDboClassName $result] "DboState"]} {
                    catch {$result -delete}
                }
                if {!$failed} {
                    set remaining [::BoomFlowCapture::tryGetPropertyValue $obj [list $propName [string toupper $propName] [string tolower $propName]]]
                    if {$remaining eq ""} {
                        set deleted 1
                        break
                    }
                }
            }
        }
        if {$deleted} {
            break
        }
    }

    ::BoomFlowCapture::deleteUntrackedCString $nameCStr $nameOwned

    if {$deleted} {
        catch {$obj MarkModified $status}
        catch {$obj MarkModified}
        return 1
    }
    if {$existing ne ""} {
        if {[::BoomFlowCapture::_trySetPropOnObjectExact $obj $propName "" $status]} {
            catch {$obj MarkModified $status}
            catch {$obj MarkModified}
            return 1
        }
        return 0
    }
    return 1
}

proc ::BoomFlowCapture::deletePartPropertySmart {partObj occObj propName {status ""}} {
    if {$propName eq ""} {
        return 0
    }
    if {$status eq ""} {
        set status [::BoomFlowCapture::getSharedDboState]
    }
    set instOcc [::BoomFlowCapture::castToInstOccurrence $occObj]
    if {[::BoomFlowCapture::isNullLike $partObj] && ![::BoomFlowCapture::isNullLike $instOcc]} {
        set partObj [::BoomFlowCapture::getPartInstFromOccurrence $instOcc $status]
    }

    set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
    if {$occCount > 1 && ![::BoomFlowCapture::isNullLike $instOcc]} {
        return [::BoomFlowCapture::_tryDeletePropOnObjectExact $instOcc $propName $status]
    }

    set ok 0
    if {![::BoomFlowCapture::isNullLike $partObj]} {
        if {[::BoomFlowCapture::_tryDeletePropOnObjectExact $partObj $propName $status]} {
            set ok 1
        }
    }
    if {![::BoomFlowCapture::isNullLike $instOcc]} {
        set occRem [::BoomFlowCapture::tryGetPropertyValue $instOcc [list $propName [string toupper $propName] [string tolower $propName]]]
        if {$occRem ne "" || !$ok} {
            if {[::BoomFlowCapture::_tryDeletePropOnObjectExact $instOcc $propName $status]} {
                set ok 1
            }
        }
    }
    return $ok
}

proc ::BoomFlowCapture::collectSelectedPartEntries {} {
    set status [::BoomFlowCapture::getSharedDboState]
    set sessionObj ""
    catch {set sessionObj $::DboSession_s_pDboSession}
    set designObj ""
    if {![::BoomFlowCapture::isNullLike $sessionObj]} {
        set designObj [::BoomFlowCapture::getActiveDesignObject $sessionObj $status]
    }
    set activePageObj [::BoomFlowCapture::getActivePageObject]
    set activeSchOcc [::BoomFlowCapture::getActiveSchematicOccurrence $designObj $activePageObj $status]

    set activeHierPath ""
    if {![::BoomFlowCapture::isNullLike $activeSchOcc]} {
        foreach m {GetHierPathName GetRefPathName GetPathName} {
            set cand [::BoomFlowCapture::tryGetTextByMethod $activeSchOcc $m]
            if {$cand ne ""} {
                set activeHierPath [::BoomFlowCapture::normalizeHierPath $cand]
                break
            }
        }
    }

    set entries {}
    set seenKeys [dict create]
    foreach selectedObj [::BoomFlowCapture::getSelectedObjectsList] {
        set baseObj [::BoomFlowCapture::normalizeSelectionObject $selectedObj]
        if {[::BoomFlowCapture::isNullLike $baseObj]} {
            continue
        }

        set partObj ""
        set occObj ""
        set className [::BoomFlowCapture::getDboClassName $baseObj]
        if {[regexp -nocase {^Dbo(Inst)?Occurrence$} $className]} {
            set occObj [::BoomFlowCapture::castToInstOccurrence $baseObj]
            set partObj [::BoomFlowCapture::getPartInstFromOccurrence $occObj $status]
        } elseif {[::BoomFlowCapture::isPartInstanceLikeObject $baseObj]} {
            set partObj $baseObj
        } else {
            set ownerObj [::BoomFlowCapture::getOwnerObject $baseObj]
            if {![::BoomFlowCapture::isNullLike $ownerObj] && [::BoomFlowCapture::isPartInstanceLikeObject $ownerObj]} {
                set partObj $ownerObj
            }
        }

        if {[::BoomFlowCapture::isNullLike $partObj] && [::BoomFlowCapture::isNullLike $occObj]} {
            continue
        }
        # Skip hierarchical block containers
        if {![::BoomFlowCapture::isNullLike $partObj] && [::BoomFlowCapture::isHierarchicalBlockPart $partObj $status]} {
            continue
        }

        if {[::BoomFlowCapture::isNullLike $occObj] && ![::BoomFlowCapture::isNullLike $partObj]} {
            set occObj [::BoomFlowCapture::resolvePartOccurrenceInSchOcc $partObj $activeSchOcc $status]
        }

        set occId [::BoomFlowCapture::getOccurrenceIdSafe $occObj $status]
        set occCount [::BoomFlowCapture::getPartOccurrenceCount $partObj $status]
        set dedupKey [expr {$occId ne "" ? "occ:$occId" : [string trim "$partObj"]}]
        if {$dedupKey eq "" || [dict exists $seenKeys $dedupKey]} {
            continue
        }
        dict set seenKeys $dedupKey 1

        lappend entries [dict create \
            partObj $partObj \
            occObj $occObj \
            occId $occId \
            occCount $occCount \
            hierPath $activeHierPath \
        ]
    }
    return $entries
}

proc ::BoomFlowCapture::openHierarchicalPageSafe {schematicName rawPageName {hierPath ""}} {
    set schName [string trim "$schematicName"]
    set rawName [string trim "$rawPageName"]
    set normHier [::BoomFlowCapture::normalizeHierPath $hierPath]
    if {$schName eq "" || $rawName eq ""} {
        return 0
    }
    if {[llength [info commands OPage]] > 0} {
        if {$normHier ne ""} {
            if {[catch {OPage $schName $rawName $normHier}] == 0} {
                return 1
            }
            set trimmedHier [string trimleft $normHier "/"]
            if {$trimmedHier ne "" && [catch {OPage $schName $rawName $trimmedHier}] == 0} {
                return 1
            }
        }
        if {[catch {OPage $schName $rawName} err] == 0} {
            return 1
        }
        ::BoomFlowCapture::log "openHierarchicalPageSafe: OPage '$schName' '$rawName' (hier='$normHier') failed: $err"
    }
    return 0
}
