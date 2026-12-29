# Run with tclsh Frontend/scripts/test-cadence-runtime.tcl. No live Capture session needed.
set scripts [file dirname [file normalize [info script]]]
set capture [file normalize [file join $scripts .. .. Cadence capture]]
set ::BOOMFLOW_CAPTURE_NO_AUTOSTART 1

proc check {expression} {
    if {![uplevel 1 [list expr $expression]]} {
        error "assertion failed: $expression"
    }
}

proc writeFile {path bytes} {
    file mkdir [file dirname $path]
    set f [open $path wb]
    puts -nonewline $f $bytes
    close $f
}

proc runTests {root} {
    global scripts capture
    set ::env(TEMP) $root
    set stub [file join $root Cadence capture capture_bridge.tcl]
    set pointer [file join $root Cadence current.txt]
    set core [file join $capture capture_bridge.tcl]
    set a [file join $root Cadence runtime old Cadence capture capture_bridge.tcl]
    set b [file join $root Cadence runtime updated Cadence capture capture_bridge.tcl]
    writeFile $stub [exec node -e {process.stdout.write(require(process.argv[1]).buildCaptureStubScript())} \
        [file join $scripts build-opensource-cadence-resources.cjs]]
    writeFile $pointer "runtime=old\r\n"
    file mkdir [file dirname $a]
    file copy $core $a
    source $stub
    check {$::BoomFlowRuntime::activeRuntimeId eq "old"}
    set sig $::BoomFlowRuntime::pointerSig
    set ::BoomFlowCapture::moduleSignatures(hot) old
    set ::BoomFlowCapture::offpageLibPath cached
    writeFile $pointer "runtime=updated\r\n"

    # The target can disappear, fail mid-source or explicitly decline to reload.
    foreach failure {missing partial refused} {
        if {$failure eq "partial"} {
            writeFile $b {set ::BoomFlowCapture::scriptDir invalid
                set ::BoomFlowCapture::scriptPath invalid
                set ::BoomFlowCapture::coreSignature invalid
                error "broken core"}
        } elseif {$failure eq "refused"} {
            rename ::BoomFlowRuntime::loadActive ::BoomFlowRuntime::originalLoader
            proc ::BoomFlowRuntime::loadActive {force} { return 0 }
        }
        set response [::BoomFlowCapture::dispatchCommand test reload {{"restart":true}}]
        check {[string first "RELOAD_FAILED" $response] >= 0}
        check {$::BoomFlowCapture::deferredRestartTimerId eq ""}
        check {$::BoomFlowRuntime::activeRuntimeId eq "old" && $::BoomFlowRuntime::activeCorePath eq $a}
        check {$::BoomFlowRuntime::pointerSig eq $sig}
        check {$::BoomFlowCapture::scriptPath eq $a && $::BoomFlowCapture::scriptDir eq [file dirname $a]}
        check {$::BoomFlowCapture::moduleSignatures(hot) eq "old" && $::BoomFlowCapture::offpageLibPath eq "cached"}
    }
    rename ::BoomFlowRuntime::loadActive {}
    rename ::BoomFlowRuntime::originalLoader ::BoomFlowRuntime::loadActive
    file copy -force $core $b
    check {[::BoomFlowRuntime::maybeSwitch] == 1}
    check {$::BoomFlowRuntime::activeRuntimeId eq "updated" && $::BoomFlowCapture::scriptPath eq $b}
    check {![info exists ::BoomFlowCapture::moduleSignatures(hot)] && $::BoomFlowCapture::offpageLibPath eq ""}
    set response [::BoomFlowCapture::dispatchCommand test reload {{"restart":true}}]
    check {[string first {"reloaded":true} $response] >= 0}
    check {$::BoomFlowCapture::deferredRestartTimerId ne ""}
    ::BoomFlowCapture::stopBridge
    check {$::BoomFlowCapture::deferredRestartTimerId eq ""}

    # Consume the scheduled callbacks synchronously so the test doesn't need to sleep.
    rename ::BoomFlowCapture::startBridge ::BoomFlowCapture::originalStart
    proc ::BoomFlowCapture::startBridge {port} {
        incr ::calls
        if {$::calls <= $::failures} { error "test port busy" }
        return $port
    }
    foreach ::failures {2 3} {
        set ::calls 0
        ::BoomFlowCapture::scheduleUnexpectedReconnect
        for {set i 1} {$i <= 3} {incr i} {
            set timer $::BoomFlowCapture::routerReconnectTimerId
            check {$timer ne "" && $::BoomFlowCapture::routerReconnectAttempts == $i}
            set callback [lindex [after info $timer] 0]
            after cancel $timer
            uplevel #0 $callback
        }
        check {$::calls == 3 && $::BoomFlowCapture::routerReconnectTimerId eq ""}
        check {$::BoomFlowCapture::routerReconnectAttempts == ($::failures == 2 ? 0 : 3)}
    }
    source [file join $capture tools offpage_common.tcl]
    set olb [file join $root source.olb]
    foreach name {A B} {
        writeFile $olb "data\x00\xff$name"
        file mtime $olb 1780000000
        set copy($name) [::BoomFlowCapture::stageOffpageLibraryCopy $olb]
        check {$copy($name) ne $olb && [::BoomFlowCapture::readOffpageBytes $copy($name)] eq "data\x00\xff$name"}
        check {[::BoomFlowCapture::stageOffpageLibraryCopy $olb] eq $copy($name)}
    }
    check {$copy(A) ne $copy(B) && [file exists $copy(A)]}
}

set temp [file tempfile tempFile]
close $temp
set root [file normalize "$tempFile.cadence-test"]
file delete $tempFile
if {[file exists $root]} { error "test directory already exists" }
file mkdir $root
try {
    runTests $root
    puts "Cadence runtime regression tests passed"
} finally {
    if {$root eq [file normalize "$tempFile.cadence-test"]} {
        file delete -force $root
    }
}
