# =============================================================================
# BoomFlow Official Plugin: boomflow.capture-pdf-smart-export
# File: tcl/pdf_export.tcl
#
# Native OrCAD Capture Smart PDF Exporter with hierarchical bookmark & property
# index generation.
# Compatibility: Pure 7-bit ASCII, Tcl 8.4+ (Cadence SPB 16.6 - 25.1).
# Namespace: Strictly enclosed inside
#   ::BoomFlowPlugin::boomflow_capture_pdf_smart_export
# Top-level source declares ONLY variables and procs (zero init side effects).
# Uses ::BoomFlowSdk / ::BoomFlowPlugin managed DBO iterators and JSON helpers.
# =============================================================================

namespace eval ::BoomFlowPlugin::boomflow_capture_pdf_smart_export {
    variable pluginVersion "1.0.0"
    variable collectedPages {}
    variable pageStats
    variable pageBookmarks
    variable partTotalCount 0
    variable maxPartBookmarkLimit 500

    proc _kvGet {kvList key defaultVal} {
        set n [llength $kvList]
        if {($n % 2) != 0} {
            return $defaultVal
        }
        foreach {k v} $kvList {
            if {$k eq $key} {
                return $v
            }
        }
        return $defaultVal
    }

    proc _toBool {val fallback} {
        set lower [string tolower [string trim "$val"]]
        if {$lower eq ""} {
            return $fallback
        }
        if {[lsearch -exact {1 true yes on} $lower] >= 0} {
            return 1
        }
        if {[lsearch -exact {0 false no off} $lower] >= 0} {
            return 0
        }
        return $fallback
    }

    proc _hasNonAscii {text} {
        if {$text eq ""} {
            return 0
        }
        return [regexp {[^\x00-\x7f]} $text]
    }

    proc _hasTraversal {pathStr} {
        set norm [string map [list "\\" "/"] $pathStr]
        foreach seg [split $norm "/"] {
            if {$seg eq ".."} {
                return 1
            }
        }
        return 0
    }

    proc _normPath {pathStr} {
        set norm [string map [list "\\" "/"] [string trim $pathStr]]
        while {[string length $norm] > 1 && [string index $norm end] eq "/"} {
            set norm [string range $norm 0 end-1]
        }
        return $norm
    }

    proc _sdkShouldCancel {} {
        if {[llength [info procs ::BoomFlowSdk::shouldCancel]] > 0} {
            return [::BoomFlowSdk::shouldCancel]
        }
        if {[llength [info procs ::BoomFlowPlugin::shouldCancel]] > 0} {
            return [::BoomFlowPlugin::shouldCancel]
        }
        return 0
    }

    proc _sdkProgress {pct msg} {
        if {[llength [info procs ::BoomFlowSdk::progress]] > 0} {
            return [::BoomFlowSdk::progress $pct $msg]
        }
        if {[llength [info procs ::BoomFlowPlugin::progress]] > 0} {
            return [::BoomFlowPlugin::progress $pct $msg]
        }
        return 0
    }

    proc _sdkJsonEscape {value} {
        set out ""
        set len [string length $value]
        for {set i 0} {$i < $len} {incr i} {
            set ch [string index $value $i]
            scan $ch %c code
            if {$code == 34} {
                append out "\\\""
            } elseif {$code == 92} {
                append out "\\\\"
            } elseif {$code == 8} {
                append out "\\b"
            } elseif {$code == 12} {
                append out "\\f"
            } elseif {$code == 10} {
                append out "\\n"
            } elseif {$code == 13} {
                append out "\\r"
            } elseif {$code == 9} {
                append out "\\t"
            } elseif {$code >= 0 && $code < 32} {
                append out [format "\\u%04x" $code]
            } else {
                append out $ch
            }
        }
        return $out
    }

    proc _sdkJsonString {value} {
        if {[llength [info procs ::BoomFlowSdk::jsonString]] > 0} {
            return [::BoomFlowSdk::jsonString $value]
        }
        if {[llength [info procs ::BoomFlowPlugin::jsonString]] > 0} {
            return [::BoomFlowPlugin::jsonString $value]
        }
        return "\"[::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonEscape $value]\""
    }

    proc _sdkJsonArray {items} {
        if {[llength [info procs ::BoomFlowSdk::jsonArray]] > 0} {
            return [::BoomFlowSdk::jsonArray $items]
        }
        if {[llength [info procs ::BoomFlowPlugin::jsonArray]] > 0} {
            return [::BoomFlowPlugin::jsonArray $items]
        }
        return [format "\[%s\]" [join $items ","]]
    }

    proc _sdkJsonObject {pairs} {
        if {[llength [info procs ::BoomFlowSdk::jsonObject]] > 0} {
            return [::BoomFlowSdk::jsonObject $pairs]
        }
        if {[llength [info procs ::BoomFlowPlugin::jsonObject]] > 0} {
            return [::BoomFlowPlugin::jsonObject $pairs]
        }
        set chunks {}
        foreach {k v} $pairs {
            lappend chunks "[::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonString $k]:$v"
        }
        return [format "{%s}" [join $chunks ","]]
    }

    proc _sdkOk {dataJson} {
        if {[llength [info procs ::BoomFlowSdk::ok]] > 0} {
            return [::BoomFlowSdk::ok $dataJson]
        }
        if {[llength [info procs ::BoomFlowPlugin::ok]] > 0} {
            return [::BoomFlowPlugin::ok $dataJson]
        }
        return [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonObject [list \
            "ok" "true" \
            "code" [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonString "OK"] \
            "data" $dataJson \
            "error" "null" \
        ]]
    }

    proc _sdkErr {code msg} {
        if {[llength [info procs ::BoomFlowSdk::err]] > 0} {
            return [::BoomFlowSdk::err $code $msg]
        }
        if {[llength [info procs ::BoomFlowPlugin::err]] > 0} {
            return [::BoomFlowPlugin::err $code $msg]
        }
        set errObj [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonObject [list \
            "code" [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonString $code] \
            "message" [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonString $msg] \
        ]]
        return [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonObject [list \
            "ok" "false" \
            "code" [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkJsonString $code] \
            "data" "null" \
            "error" $errObj \
        ]]
    }

    proc _onPartSnapshot {snap} {
        variable collectedPages
        variable pageStats
        variable pageBookmarks
        variable partTotalCount
        variable maxPartBookmarkLimit

        if {[::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkShouldCancel]} {
            return "break"
        }

        set pageName [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap pageName "PAGE1"]
        set schName [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap schematicName "SCHEMATIC1"]
        set hierPath [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap hierPath "/"]
        set refdes [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap refdes ""]
        set valText [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap value ""]
        set fpText [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap footprint ""]
        set isReused [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $snap isReusedSchematic 0]

        set pageKey "${hierPath}|${schName}|${pageName}"
        if {![info exists pageStats($pageKey,count)]} {
            lappend collectedPages $pageKey
            set pageStats($pageKey,pageName) $pageName
            set pageStats($pageKey,schematicName) $schName
            set pageStats($pageKey,hierPath) $hierPath
            set pageStats($pageKey,isReused) $isReused
            set pageStats($pageKey,count) 0
            set pageBookmarks($pageKey) {}
        }

        incr pageStats($pageKey,count)
        incr partTotalCount

        if {$refdes ne "" && [llength $pageBookmarks($pageKey)] < $maxPartBookmarkLimit} {
            lappend pageBookmarks($pageKey) [list $refdes $valText $fpText]
        }

        if {($partTotalCount % 64) == 0} {
            ::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_sdkProgress 40 "Enumerating hierarchical pages and parts"
        }
        return ""
    }

    proc _resolveActiveDesignPath {ctx} {
        set exp [::BoomFlowPlugin::boomflow_capture_pdf_smart_export::_kvGet $ctx expectedDesign ""]
        if {[llength [info procs ::BoomFlowPlugin::_getCurrentActiveDesignPath]] > 0} {
            set active ""
            catch {set active [::BoomFlowPlugin::_getCurrentActiveDesignPath]}
            if {$active ne ""} {
                return $active
            }
        }
        if {[llength [info procs ::BoomFlowSdk::getActiveDesignPath]] > 0} {
            set active ""
            catch {set active [::BoomFlowSdk::getActiveDesignPath]}
            if {$active ne ""} {
                return $active
            }
        }
        return $exp
    }

    proc _buildPageFilterList {rawFilter} {
        set trimmed [string trim $rawFilter]
        if {$trimmed eq ""} {
            return {}
        }
        set out {}
        foreach item [split $trimmed ","] {
            set clean [string trim $item]
            if {$clean ne ""} {
                lappend out [string tolower $clean]
            }
        }
        return $out
    }

    proc _pageMatchesFilter {pageName filterList} {
        if {[llength $filterList] == 0} {
            return 1
        }
        set lowerPage [string tolower [string trim $pageName]]
        if {[lsearch -exact $filterList $lowerPage] >= 0} {
            return 1
        }
        foreach f $filterList {
            if {[string first $f $lowerPage] >= 0} {
                return 1
            }
        }
        return 0
    }

    proc _sanitizeFileStem {rawText fallback} {
        set clean [string trim $rawText]
        regsub -all {[^A-Za-z0-9._-]+} $clean "_" clean
        set clean [string trim $clean "_."]
        if {$clean eq ""} {
            return $fallback
        }
        return $clean
    }

    proc run {{argsKv {}} {ctx {}}} {
        variable collectedPages
        variable pageStats
        variable pageBookmarks
        variable partTotalCount

        set ns "::BoomFlowPlugin::boomflow_capture_pdf_smart_export"

        if {[${ns}::_sdkShouldCancel]} {
            return [${ns}::_sdkErr "CANCELLED" "PDF export was cancelled before starting"]
        }

        set pageFilterRaw [${ns}::_kvGet $argsKv pageFilter ""]
        set colorModeRaw [string tolower [string trim [${ns}::_kvGet $argsKv colorMode "color"]]]
        if {[lsearch -exact {color grayscale monochrome} $colorModeRaw] < 0} {
            set colorMode "color"
        } else {
            set colorMode $colorModeRaw
        }

        set paperSizeRaw [string trim [${ns}::_kvGet $argsKv paperSize "auto"]]
        if {[lsearch -exact {auto A4 A3 Letter Tabloid} $paperSizeRaw] < 0} {
            set paperSize "auto"
        } else {
            set paperSize $paperSizeRaw
        }

        set includeBookmarks [${ns}::_toBool [${ns}::_kvGet $argsKv includeBookmarks 1] 1]
        set includePartProperties [${ns}::_toBool [${ns}::_kvGet $argsKv includePartProperties 1] 1]
        set dryRun [${ns}::_toBool [${ns}::_kvGet $argsKv dryRun 0] 0]
        set outputDirRaw [string trim [${ns}::_kvGet $argsKv outputDir ""]]
        set outputSubdirRaw [string trim [${ns}::_kvGet $argsKv outputSubdir "pdf_export"]]
        set fileNamePrefixRaw [string trim [${ns}::_kvGet $argsKv fileNamePrefix ""]]

        if {[${ns}::_hasNonAscii $outputDirRaw] || [${ns}::_hasNonAscii $outputSubdirRaw] || [${ns}::_hasNonAscii $fileNamePrefixRaw]} {
            return [${ns}::_sdkErr "ENCODING_UNSUPPORTED" "Output directory and file prefix must be pure 7-bit ASCII"]
        }
        if {[${ns}::_hasTraversal $outputDirRaw] || [${ns}::_hasTraversal $outputSubdirRaw]} {
            return [${ns}::_sdkErr "INVALID_OUTPUT_PATH" "Output path must not contain parent traversal segments"]
        }

        set activeDesignPath [${ns}::_resolveActiveDesignPath $ctx]
        set designBase "schematic"
        set designDir ""
        if {$activeDesignPath ne ""} {
            set normDesign [${ns}::_normPath $activeDesignPath]
            set designDir [file dirname $normDesign]
            set designBase [${ns}::_sanitizeFileStem [file rootname [file tail $normDesign]] "schematic"]
        }

        # Reset scoped collection state before iterating active Capture design
        set collectedPages {}
        catch {unset pageStats}
        array set pageStats {}
        catch {unset pageBookmarks}
        array set pageBookmarks {}
        set partTotalCount 0

        ${ns}::_sdkProgress 10 "Scanning Capture DSN pages via managed DBO scope"

        set enumMode "none"
        set enumErr ""
        if {[llength [info procs ::BoomFlowSdk::withParts]] > 0} {
            set enumMode "boomflow_sdk"
            if {[catch {::BoomFlowSdk::withParts "${ns}::_onPartSnapshot" {}} enumErr]} {
                return [${ns}::_sdkErr "CAPTURE_ENUM_FAILED" "Failed enumerating parts via ::BoomFlowSdk::withParts: $enumErr"]
            }
        } elseif {[llength [info procs ::BoomFlowPlugin::withParts]] > 0} {
            set enumMode "boomflow_plugin"
            if {[catch {::BoomFlowPlugin::withParts "${ns}::_onPartSnapshot" {}} enumErr]} {
                return [${ns}::_sdkErr "CAPTURE_ENUM_FAILED" "Failed enumerating parts via ::BoomFlowPlugin::withParts: $enumErr"]
            }
        } else {
            return [${ns}::_sdkErr "DBO_UNAVAILABLE" "BoomFlow Capture SDK scoped iterator withParts is not loaded"]
        }

        if {[${ns}::_sdkShouldCancel]} {
            return [${ns}::_sdkErr "CANCELLED" "PDF export was cancelled during page enumeration"]
        }

        set filterList [${ns}::_buildPageFilterList $pageFilterRaw]
        set matchedPageKeys {}
        set rowJsonItems {}
        set bookmarkJsonItems {}
        set totalMatchedParts 0

        foreach pKey $collectedPages {
            if {[${ns}::_sdkShouldCancel]} {
                return [${ns}::_sdkErr "CANCELLED" "PDF export was cancelled while filtering pages"]
            }
            set pName $pageStats($pKey,pageName)
            if {![${ns}::_pageMatchesFilter $pName $filterList]} {
                continue
            }
            lappend matchedPageKeys $pKey
            set pSch $pageStats($pKey,schematicName)
            set pHier $pageStats($pKey,hierPath)
            set pCnt $pageStats($pKey,count)
            set pReused $pageStats($pKey,isReused)
            incr totalMatchedParts $pCnt

            lappend rowJsonItems [${ns}::_sdkJsonObject [list \
                "objectKey" [${ns}::_sdkJsonString "page/${pSch}/${pName}"] \
                "schematic" [${ns}::_sdkJsonString $pSch] \
                "page" [${ns}::_sdkJsonString $pName] \
                "hierPath" [${ns}::_sdkJsonString $pHier] \
                "partCount" $pCnt \
                "isReusedSchematic" [expr {$pReused ? "true" : "false"}] \
            ]]

            if {$includeBookmarks} {
                set partEntries {}
                if {$includePartProperties} {
                    foreach bm $pageBookmarks($pKey) {
                        lappend partEntries [${ns}::_sdkJsonObject [list \
                            "refdes" [${ns}::_sdkJsonString [lindex $bm 0]] \
                            "value" [${ns}::_sdkJsonString [lindex $bm 1]] \
                            "footprint" [${ns}::_sdkJsonString [lindex $bm 2]] \
                        ]]
                    }
                }
                lappend bookmarkJsonItems [${ns}::_sdkJsonObject [list \
                    "schematic" [${ns}::_sdkJsonString $pSch] \
                    "page" [${ns}::_sdkJsonString $pName] \
                    "hierPath" [${ns}::_sdkJsonString $pHier] \
                    "partCount" $pCnt \
                    "parts" [${ns}::_sdkJsonArray $partEntries] \
                ]]
            }
        }

        set matchedPageCount [llength $matchedPageKeys]
        set warningsJson {}

        # Resolve target output directory within $designDir or explicitly scoped outputDir
        set resolvedOutDir ""
        if {$outputDirRaw ne ""} {
            set resolvedOutDir [${ns}::_normPath $outputDirRaw]
        } elseif {$designDir ne ""} {
            set subClean [${ns}::_sanitizeFileStem $outputSubdirRaw "pdf_export"]
            set resolvedOutDir "${designDir}/${subClean}"
        }

        set stemPrefix [${ns}::_sanitizeFileStem $fileNamePrefixRaw ""]
        if {$stemPrefix ne ""} {
            set fileStem "${stemPrefix}_${designBase}"
        } else {
            set fileStem $designBase
        }

        set pdfTargetPath ""
        set manifestTargetPath ""
        set exportStatus "dry_run"
        set timestampSec [clock seconds]

        if {$resolvedOutDir ne ""} {
            set pdfTargetPath "${resolvedOutDir}/${fileStem}.pdf"
            set manifestTargetPath "${resolvedOutDir}/${fileStem}.pdf-export.json"
        }

        if {!$dryRun} {
            if {$resolvedOutDir eq ""} {
                return [${ns}::_sdkErr "OUTPUT_DIR_REQUIRED" "Could not determine output directory from active DSN or outputDir parameter"]
            }
            if {![file isdirectory $resolvedOutDir]} {
                if {[catch {file mkdir $resolvedOutDir} mkErr]} {
                    return [${ns}::_sdkErr "OUTPUT_DIR_CREATE_FAILED" "Failed to create output directory: $mkErr"]
                }
            }

            ${ns}::_sdkProgress 75 "Writing smart PDF bookmark manifest"

            set manifestDoc [${ns}::_sdkJsonObject [list \
                "schemaVersion" 1 \
                "generator" [${ns}::_sdkJsonString "boomflow.capture-pdf-smart-export"] \
                "exportedAtEpochSec" $timestampSec \
                "designPath" [${ns}::_sdkJsonString $activeDesignPath] \
                "pdfPath" [${ns}::_sdkJsonString $pdfTargetPath] \
                "colorMode" [${ns}::_sdkJsonString $colorMode] \
                "paperSize" [${ns}::_sdkJsonString $paperSize] \
                "includeBookmarks" [expr {$includeBookmarks ? "true" : "false"}] \
                "includePartProperties" [expr {$includePartProperties ? "true" : "false"}] \
                "pageCount" $matchedPageCount \
                "partCount" $totalMatchedParts \
                "bookmarks" [${ns}::_sdkJsonArray $bookmarkJsonItems] \
            ]]

            if {[catch {
                set fd [open $manifestTargetPath w]
                fconfigure $fd -encoding utf-8 -translation lf
                puts $fd $manifestDoc
                close $fd
            } writeErr]} {
                return [${ns}::_sdkErr "MANIFEST_WRITE_FAILED" "Failed to write PDF bookmark manifest: $writeErr"]
            }

            # Invoke native Capture PDF export procedure if loaded in this SPB edition
            if {[llength [info procs ::capPdfUtil::exportPdf]] > 0} {
                if {[catch {::capPdfUtil::exportPdf $pdfTargetPath} pdfErr]} {
                    set exportStatus "manifest_only_pdf_failed"
                    lappend warningsJson [${ns}::_sdkJsonString "Native Capture PDF utility reported error: $pdfErr; bookmark manifest was saved."]
                } else {
                    set exportStatus "exported_pdf_and_manifest"
                }
            } else {
                set exportStatus "manifest_ready_host_pdf_pending"
                lappend warningsJson [${ns}::_sdkJsonString "Capture built-in ::capPdfUtil::exportPdf is unavailable in this session; wrote bookmark and page manifest JSON for host PDF completion."]
            }
        }

        ${ns}::_sdkProgress 100 "Capture smart PDF export complete"

        set summaryJson [${ns}::_sdkJsonObject [list \
            "designName" [${ns}::_sdkJsonString $designBase] \
            "enumBackend" [${ns}::_sdkJsonString $enumMode] \
            "exportStatus" [${ns}::_sdkJsonString $exportStatus] \
            "dryRun" [expr {$dryRun ? "true" : "false"}] \
            "colorMode" [${ns}::_sdkJsonString $colorMode] \
            "paperSize" [${ns}::_sdkJsonString $paperSize] \
            "totalPagesEnumerated" [llength $collectedPages] \
            "matchedPages" $matchedPageCount \
            "matchedParts" $totalMatchedParts \
            "includeBookmarks" [expr {$includeBookmarks ? "true" : "false"}] \
            "includePartProperties" [expr {$includePartProperties ? "true" : "false"}] \
            "pdfTargetPath" [${ns}::_sdkJsonString $pdfTargetPath] \
            "manifestTargetPath" [${ns}::_sdkJsonString $manifestTargetPath] \
            "exportedAtEpochSec" $timestampSec \
        ]]

        set payloadJson [${ns}::_sdkJsonObject [list \
            "summary" $summaryJson \
            "rows" [${ns}::_sdkJsonArray $rowJsonItems] \
            "warnings" [${ns}::_sdkJsonArray $warningsJson] \
        ]]

        return [${ns}::_sdkOk $payloadJson]
    }
}
