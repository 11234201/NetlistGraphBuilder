# Keep the Tcl event loop alive between commands, as in an interactive shell.
source $::env(NGB_QA_HELPER)
# Use the test-only audited owner and the real GUI launcher. All Tcl helpers,
# selection forwarding, transport and synthesis still use the shipped code.
set ::qa_repo_root $::env(NGB_TEST_ROOT)
proc Input {} {
    if {[gets stdin line] < 0} {set ::done 1; return}
    lassign $line id hex
    set command [encoding convertfrom utf-8 [binary format H* $hex]]
    set failed [catch {uplevel #0 $command} result options]
    if {$failed && [dict exists $options -ngbdetails]} {append result "\n" [dict get $options -ngbdetails]}
    binary scan [encoding convertto utf-8 $result] H* encoded
    puts "QA_REPLY $id $failed $encoded"
    flush stdout
}

# Report the actual event and ticket. Forward owns source validation and
# the one asynchronous owner write. No browser queries in the callback.
proc RecordEvent {state event} {
    set ticket [::yosys_ngb::Forward $state $event]
    if {[dict get $event objectRef] eq {}} {
        puts QA_CLEAR
    } elseif {$ticket ne {}} {
        set scope [dict get $event sourceScope]
        set fields [list $ticket [dict get $event pageId] [dict get $event side] [dict get $event documentRevision] \
            [dict get $scope rootModuleName] [dict get $scope occurrencePath] [dict get $scope moduleName] \
            [dict get $scope reference kind] [dict get $scope reference canonicalId] [dict get $event objectRef localId]]
        set encoded {}
        foreach field $fields {
            binary scan [encoding convertto utf-8 $field] H* hex
            lappend encoded $hex
        }
        puts "QA_EVENT [join $encoded { }]"
    }
    flush stdout
}

proc RecordReceipt {args} {
    set reply [::yosys_ngb::LastSelectionReceipt $::qa_state_file]
    if {[dict exists $reply result design num_cells]} {
        binary scan [encoding convertto utf-8 [dict get $reply result observedSelection]] H* selected
        puts "QA_OWNER [dict get $reply id] [dict get $reply result design num_cells] $selected"
        flush stdout
    }
}

proc wb {args} {return [::ngb::Cmd $::qa_state_file --timeout 90000 {*}$args]}
proc result {args} {
    set reply [wb {*}$args]
    if {[dict get $reply status] ne "committed"} {error "Command did not commit: [dict get $reply status]"}
    return [dict get $reply result]
}
proc checkCore {revision} {
    set info [result design info]
    if {[dict get $info sourceRevision] ne $revision || [dict get $info providerScope sourceRevision] ne $revision ||
        [dict get $info occurrence rootModuleName] ne "soc_opt_demo" || [dict get $info occurrence occurrencePath] ne "u_core" ||
        [dict get $info moduleName] ne $::core} {error "Wrong design revision or occurrence"}
    return [dict get $info providerScope designId]
}
fileevent stdin readable Input
vwait ::done
qa_cleanup
