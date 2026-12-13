# Interactive Tcl helper for the Yosys + NGB bidirectional QA scenario.
# Usage (from repository root on Linux with Yosys & tclsh 8.5+):
#   export NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
#   tclsh
#   % source examples/yosys_adapter/qa_scenario/run_qa_commands.tcl
#   % qa_init /home/wzh/software/yosys_install/yosys /path/to/ngb

set ::qa_repo_root [file normalize [file join [file dirname [info script]] .. .. ..]]
set ::qa_dir       [file normalize [file dirname [info script]]]
foreach variable {qa_provider_chan qa_state_file qa_env_before qa_timing_files qa_default_before} {
    if {![info exists ::$variable]} {set ::$variable {}}
}
if {![info exists ::qa_step_id]} {set ::qa_step_id 0}

source [file join $::qa_repo_root tools eda ngb.tcl]
source [file join $::qa_repo_root examples yosys_adapter owner_client.tcl]
source [file join $::qa_repo_root examples yosys_adapter selection_bridge.tcl]
::ngb::ExportShellCommands

proc qa_send_owner {jsonLine {asynchronous 0}} {
    if {$::qa_provider_chan eq ""} {error "Call qa_init first"}
    set ticket [::yosys_ngb_owner::Send $::qa_provider_chan $jsonLine]
    if {$asynchronous} {return $ticket}
    return [qa_wait_owner $ticket]
}

proc qa_wait_owner {ticket {phase terminal}} {
    return [::yosys_ngb_owner::Wait $::qa_provider_chan $ticket $phase]
}

proc qa_restore_environment {previous} {
    dict for {name entry} $previous {
        if {[lindex $entry 0]} {set ::env($name) [lindex $entry 1]} else {unset -nocomplain ::env($name)}
    }
}

proc qa_init {yosysBin ngbBin {rtlFile ""}} {
    if {$::qa_provider_chan ne "" || $::qa_state_file ne ""} {error "A QA session is already managed; run qa_cleanup first"}
    if {![info exists ::env(NGB_PROVIDER_TOKEN)] || $::env(NGB_PROVIDER_TOKEN) eq ""} {
        error "Set NGB_PROVIDER_TOKEN in the environment before running qa_init"
    }
    if {$rtlFile eq ""} {
        set rtlFile [file join $::qa_dir soc_opt_demo.v]
    }
    set providerScript [file join $::qa_repo_root examples yosys_adapter yosys_provider.py]
    set wrapperScript  [file join $::qa_repo_root examples yosys_adapter start_provider_gui.sh]
    foreach executable [list $yosysBin $ngbBin $wrapperScript] {
        ::ngb::CheckPipelineArgument $executable
        if {![file executable [file normalize $executable]]} {
            return -code error -errorcode {NGB EXECUTABLE_NOT_FOUND} "QA executable is unavailable: $executable"
        }
    }
    ::ngb::CheckPipelineArgument $rtlFile
    if {![file isfile $rtlFile]} {error "QA RTL input is unavailable"}
    set cmd [list python3 -B $providerScript --yosys [file normalize $yosysBin] \
        --rtl [file normalize $rtlFile] --top soc_opt_demo]
    set previous {}
    foreach name {NGB_PROVIDER_URL NGB_LAUNCHER_BIN} {
        dict set previous $name [expr {[info exists ::env($name)] ? [list 1 $::env($name)] : [list 0]}]
    }
    set channel {}
    set stateFile {}
    set guiStarted 0
    set defaultBefore [list $::ngb::defaultState $::ngb::defaultBinary]
    set status [catch {
        set channel [open [concat [list |] $cmd [list 2>@ stderr]] r+]
        ::yosys_ngb_owner::Attach $channel
        set ready [::yosys_ngb_owner::WaitReady $channel]
        set providerPort [dict get $ready port]
        if {![string is integer -strict $providerPort] || $providerPort < 1 || $providerPort > 65535} {error "Invalid provider ready port"}
        set ::env(NGB_PROVIDER_URL) "http://127.0.0.1:$providerPort"
        set ::env(NGB_LAUNCHER_BIN) [file normalize $ngbBin]
        set temporaryDir /tmp
        if {[info exists ::env(TMPDIR)]} {set temporaryDir $::env(TMPDIR)}
        set stateFile [file join $temporaryDir "ngb-qa-[pid].state"]
        set pairUrl [gui_start -binary $wrapperScript -state $stateFile -headless auto]
        set guiStarted 1
        ::yosys_ngb::Attach $stateFile $channel
    } result options]
    if {$status} {
        set cleanupFailures {}
        if {$stateFile ne ""} {catch {::yosys_ngb::Detach $stateFile}}
        if {$guiStarted && [catch {::ngb::Stop $wrapperScript $stateFile} detail]} {lappend cleanupFailures $detail}
        if {$::ngb::defaultState eq $stateFile} {lassign $defaultBefore ::ngb::defaultState ::ngb::defaultBinary}
        if {$channel ne "" && [catch {::yosys_ngb_owner::Close $channel} detail]} {lappend cleanupFailures $detail}
        qa_restore_environment $previous
        if {[llength $cleanupFailures]} {dict set options -ngbcleanup [lrange $cleanupFailures 0 3]}
        ::yosys_ngb_owner::Diagnostic qa.init-failed $result $options
        return -options $options $result
    }
    set ::qa_provider_chan $channel
    set ::qa_state_file $stateFile
    set ::qa_env_before $previous
    set ::qa_default_before $defaultBefore
    puts "\[QA\] Attached SSE selection bridge. Open in browser: $pairUrl"
    return $pairUrl
}

# Stage 1..4 Yosys optimization passes
proc qa_pass {name {holdMs 0} {asynchronous 0}} {
    set id "qa-step-[incr ::qa_step_id]"
    return [qa_send_owner [format {{"id":"%s","op":"pass","name":"%s","holdMs":%d}} $id $name $holdMs] $asynchronous]
}

proc qa_stage1_hierarchy {} {return [qa_pass hierarchy]}
proc qa_stage2_proc {}      {return [qa_pass proc]}
proc qa_stage3_opt {}       {return [qa_pass opt]}
proc qa_stage4_techmap {}   {return [qa_pass techmap]}
proc qa_stage4_abc {}       {return [qa_pass abc]}
proc qa_stage4_abc_clean {} {return [qa_pass abc_clean]}

# Stage 5 fault-injection helpers
proc qa_stage5_busy_test {{holdMs 1000}} {return [qa_pass opt $holdMs 1]}
proc qa_stage5_trace_delay {delayMs} {
    set id "qa-delay-[incr ::qa_step_id]"
    return [qa_send_owner [format {{"id":"%s","op":"trace-delay","milliseconds":%d}} $id $delayMs]]
}

# Developer workflow helpers (D1 - D9)
proc qa_operation {operation script} {
    set status [catch {uplevel 1 $script} result options]
    if {$status} {
        # Remote command failures already have their owning Process Log record.
        if {![dict exists $options -ngbreceipt]} {
            ::yosys_ngb_owner::Diagnostic "$operation.failed" $result $options {} $operation
        }
        return -options $options $result
    }
    return $result
}

proc qa_core_occurrence {} {
    set rows [dict get [::ngb::Cmd $::qa_state_file hierarchy list] result items]
    set found {}
    foreach row $rows {
        if {[dict get $row rootModuleName] eq "soc_opt_demo" && [dict get $row occurrencePath] eq {u_core}} {lappend found $row}
    }
    if {[llength $found] != 1} {
        return -code error -errorcode {NGB OCCURRENCE_NOT_FOUND} "Load the soc_opt_demo/u_core hierarchy occurrence before using this QA helper"
    }
    return [lindex $found 0]
}

proc qa_open_core {} {
    set info [dict get [::ngb::Cmd $::qa_state_file design info] result]
    if {[dict exists $info occurrence rootModuleName] && [dict get $info occurrence rootModuleName] eq "soc_opt_demo" &&
        [dict get $info occurrence occurrencePath] eq {u_core}} {
        return [dict create moduleName [dict get $info moduleName] rootModuleName soc_opt_demo occurrencePath {u_core}]
    }
    if {[dict get $info moduleName] ne "soc_opt_demo"} {gui_open_module soc_opt_demo -wait}
    set opened [::ngb::Cmd $::qa_state_file hierarchy enter u_core]
    return [dict get $opened result]
}

proc qa_d1_load_timing {{which "before"}} {return [qa_operation qa.timing.load [list qa_load_timing $which]]}
proc qa_load_timing {which} {
    if {$which ni {before after}} {error "Choose before or after timing"}
    set name [expr {$which eq "after" ? "soc_opt_demo_opt_after.rpt" : "soc_opt_demo_core_local.rpt"}]
    set actualModule [dict get [qa_core_occurrence] moduleName]
    set input [open [file join $::qa_dir $name] r]
    fconfigure $input -encoding utf-8
    set contents [read $input]
    close $input
    set lines [split $contents \n]
    set marker [lsearch -exact $lines {# QA_CORE_SCOPE: bind the next module directive to the u_core occurrence.}]
    if {$marker < 0} {error "The QA timing fixture has no canonical-scope marker"}
    lset lines [expr {$marker + 1}] "@module $actualModule"
    set directory /tmp
    if {[info exists ::env(TMPDIR)]} {set directory $::env(TMPDIR)}
    set output [file join $directory "ngb-qa-timing-[pid]-[incr ::qa_step_id].rpt"]
    set channel [open $output {WRONLY CREAT EXCL}]
    fconfigure $channel -encoding utf-8 -translation lf
    puts -nonewline $channel [join $lines \n]
    close $channel
    lappend ::qa_timing_files $output
    return [gui_load_timing $output]
}

proc qa_path_endpoint {name direction {crossHier 0} {info {}}} {
    set matches {}
    set labels {}
    set page 1
    while {1} {
        set scope [expr {$crossHier ? "--cross-hierarchy" : "--local"}]
        set term [expr {$crossHier ? $name : "$name $direction"}]
        set result [dict get [::ngb::Cmd $::qa_state_file path find $term $scope --page-number $page] result]
        foreach entry [dict get $result entries] {
            set label [dict get $entry label]
            set kind [dict get $entry kind]
            if {$crossHier} {
                # The exact qualified name is resolved by the owning endpoint
                # picker. Verify its typed key instead of accepting a first hit.
                set key [dict get $entry key]
                set parts [::ngb::DecodeEventJson $key]
                if {$label eq $name && [lindex $parts 0] eq "hierarchy-endpoint" && [lindex $parts 3] eq "port"} {lappend matches $key}
            } elseif {$kind eq $direction} {
                set base $label
                regexp {^(.*)\[-?[0-9]+(?::-?[0-9]+)?\]$} $label -> base
                if {$label eq $name || $base eq $name} {
                    set key [dict get $entry key]
                    if {[dict exists $labels $label] && [dict get $labels $label] ne $key} {
                        return -code error -errorcode {NGB AMBIGUOUS_ENDPOINT} "Different source endpoints share this port label"
                    }
                    dict set labels $label $key
                }
            }
        }
        if {![dict get $result more]} {break}
        incr page
    }
    if {$crossHier} {
        if {[llength $matches] != 1} {
            set code [expr {[llength $matches] ? "AMBIGUOUS_ENDPOINT" : "ENDPOINT_NOT_FOUND"}]
            return -code error -errorcode [list NGB $code] "QA endpoint must resolve uniquely by name and direction"
        }
        return $matches
    }
    # A logical vector port may be displayed as individual bit ports. Prove its
    # exact declaration and direction before collecting the real endpoint keys.
    if {$info eq ""} {set info [dict get [::ngb::Cmd $::qa_state_file design info] result]}
    binary scan [encoding convertto utf-8 [dict get $info moduleName]] H* moduleHex
    binary scan [encoding convertto utf-8 $name] H* portHex
    set id "qa-port-[incr ::qa_step_id]"
    set port [dict get [qa_send_owner [format {{"id":"%s","op":"port-info","moduleHex":"%s","portHex":"%s","revision":%d}} $id $moduleHex $portHex [dict get $info sourceRevision]]] result]
    if {[dict get $port direction] ne $direction} {error "The source port has a different direction"}
    set range [dict get $port range]
    if {$range eq ""} {
        if {[dict exists $labels $name]} {return [list [dict get $labels $name]]}
    } else {
        set msb [dict get $range msb]
        set lsb [dict get $range lsb]
        set aggregate [format {%s[%d:%d]} $name $msb $lsb]
        if {[dict exists $labels $aggregate]} {return [list [dict get $labels $aggregate]]}
        if {[dict get $port bitCount] > 63} {
            return -code error -errorcode {NGB ENDPOINT_LIMIT} "The whole port exceeds the Shell path endpoint budget"
        }
        set selected {}
        set keys {}
        set step [expr {$msb >= $lsb ? -1 : 1}]
        for {set bit $msb} {1} {incr bit $step} {
            set label [format {%s[%d]} $name $bit]
            if {![dict exists $labels $label]} {
                return -code error -errorcode {NGB ENDPOINT_NOT_FOUND} "The whole source port is not covered by available endpoints"
            }
            set key [dict get $labels $label]
            if {[dict exists $keys $key]} {error "The port endpoint coverage contains duplicate keys"}
            dict set keys $key 1
            lappend selected $key
            if {$bit == $lsb} {break}
        }
        return $selected
    }
    return -code error -errorcode {NGB ENDPOINT_NOT_FOUND} "The source port has no exact endpoint"
}

proc qa_d2_show_path {{crossHier 0}} {return [qa_operation qa.path.show [list qa_show_path $crossHier]]}
proc qa_show_path {crossHier} {
    if {$crossHier} {
        gui_open_module soc_opt_demo -wait
        set start [qa_path_endpoint soc_opt_demo/a input 1]
        set end [qa_path_endpoint soc_opt_demo/y output 1]
        return [gui_show_path -from $start -to $end -cross_hier -wait]
    }
    set core [qa_open_core]
    # Bind both typed port queries to the same displayed revision. Do not
    # reuse endpoint keys across navigation, connection modes or refreshes.
    set info [dict get [::ngb::Cmd $::qa_state_file design info] result]
    if {[dict get $info moduleName] ne [dict get $core moduleName] ||
        [dict get $info occurrence rootModuleName] ne "soc_opt_demo" ||
        [dict get $info occurrence occurrencePath] ne {u_core}} {
        return -code error -errorcode {NGB QA_SCOPE_MISMATCH} "The displayed core changed before resolving path endpoints"
    }
    set start [qa_path_endpoint a input 0 $info]
    set end [qa_path_endpoint pipe_q output 0 $info]
    return [gui_show_path -from $start -to $end -wait]
}

proc qa_d3_wns_focus {} {return [qa_operation qa.wns.focus qa_focus_wns]}
proc qa_focus_wns {} {
    qa_open_core
    gui_focus u_alu_lo -fanin 2 -fanout 2 -wait
    ::ngb::Cmd $::qa_state_file selection set u_alu_lo
    return [::ngb::Cmd $::qa_state_file selection zoom]
}

proc qa_d4_hide_clk {{routeOn "off"}} {
    return [::ngb::Cmd $::qa_state_file net route clk $routeOn]
}

proc qa_large_preflight {{actualWholeNodeCount ""}} {return [qa_operation qa.large.preflight [list qa_check_large $actualWholeNodeCount]]}
proc qa_check_large {actualWholeNodeCount} {
    set info [dict get [::ngb::Cmd $::qa_state_file design info] result]
    set core [qa_core_occurrence]
    if {[dict get $info moduleName] ne [dict get $core moduleName]} {
        return -code error -errorcode {NGB QA_SCOPE_MISMATCH} "Open the u_core occurrence before checking its large graph"
    }
    binary scan [encoding convertto utf-8 [dict get $core moduleName]] H* moduleHex
    set revision [dict get $info sourceRevision]
    set id "qa-stats-[incr ::qa_step_id]"
    set stats [dict get [qa_send_owner [format {{"id":"%s","op":"module-stats","moduleHex":"%s","revision":%d}} $id $moduleHex $revision]] result]
    if {[dict get $stats cellCount] <= 2000} {
        return -code error -errorcode {NGB QA_GRAPH_TOO_SMALL} "The selected Yosys module does not exceed 2000 cells"
    }
    if {$actualWholeNodeCount ne "" && (![string is integer -strict $actualWholeNodeCount] || $actualWholeNodeCount <= 2000)} {
        return -code error -errorcode {NGB QA_GRAPH_TOO_SMALL} "The measured Whole graph must exceed 2000 nodes"
    }
    return [dict merge $stats [dict create uiVerified [expr {$actualWholeNodeCount ne ""}] actualWholeNodeCount $actualWholeNodeCount]]
}

proc qa_d9_push_page2 {cellName} {
    puts [::ngb::Cmd $::qa_state_file pages]
    return [::ngb::Cmd $::qa_state_file --page p2 focus replace $cellName]
}

proc qa_get_sel {{type ""}} {
    if {$type eq ""} {return [gui_get_selection -raw]}
    return [gui_get_selection -type $type]
}

proc qa_cleanup {} {
    set failures {}
    if {$::qa_state_file ne ""} {
        if {[catch {::yosys_ngb::Detach $::qa_state_file} detail]} {lappend failures $detail}
        set wrapper [file join $::qa_repo_root examples yosys_adapter start_provider_gui.sh]
        if {[catch {::ngb::Stop $wrapper $::qa_state_file} detail]} {lappend failures $detail} else {
            if {$::ngb::defaultState eq $::qa_state_file} {lassign $::qa_default_before ::ngb::defaultState ::ngb::defaultBinary}
            set ::qa_state_file {}
        }
    }
    if {$::qa_provider_chan ne ""} {
        if {[catch {::yosys_ngb_owner::Close $::qa_provider_chan} detail]} {lappend failures $detail} else {set ::qa_provider_chan {}}
    }
    set retained {}
    foreach path $::qa_timing_files {
        if {[catch {file delete $path} detail]} {lappend failures $detail; lappend retained $path}
    }
    set ::qa_timing_files $retained
    if {[llength $failures]} {
        set message "QA cleanup did not release all resources"
        set options [dict create -ngbcleanup [lrange $failures 0 3]]
        ::yosys_ngb_owner::Diagnostic qa.cleanup-failed $message $options
        return -code error -errorcode {NGB CLEANUP_FAILED} -ngbdetails $options $message
    }
    qa_restore_environment $::qa_env_before
    set ::qa_env_before {}
    puts "\[QA\] Cleaned up provider and NGB session."
}

puts "Loaded Yosys+NGB QA helpers. Run: qa_init <yosys_bin> <ngb_bin>"
