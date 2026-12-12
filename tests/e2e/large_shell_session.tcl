# Keep the Tcl event loop alive between requests so selection callbacks run
# while Node is driving Chrome. Only test scripts arrive on the private pipe.
proc ProbeReply {kind id value} {
    binary scan [encoding convertto utf-8 $value] H* encoded
    puts "NGB_PROBE $kind $id $encoded"
    flush stdout
}

proc ProbeSelection {event} {
    if {[dict exists $event objectRef localId] && [dict get $event objectRef kind] eq "cell"} {
        ProbeReply selection [dict get $event eventId] [dict get $event objectRef localId]
    }
    if {[info exists ::qa_state_file] && $::qa_state_file ne ""} {
        ::yosys_ngb::Forward $::qa_state_file $event
    }
}

proc ProbeControl {event} {
    set id [expr {[dict exists $event requestId] ? [dict get $event requestId] : {}}]
    set code [expr {[dict exists $event error code] ? [dict get $event error code] : {}}]
    ProbeReply control [dict get $event eventId] "[dict get $event type] $id $code"
}

proc ProbeRead {} {
    if {[gets stdin line] < 0} {
        if {[eof stdin]} {set ::done 1}
        return
    }
    lassign $line id hex
    fileevent stdin readable {}
    if {[catch {uplevel #0 [encoding convertfrom utf-8 [binary format H* $hex]]} value options]} {
        ProbeReply error $id [dict get $options -errorcode]
    } else {
        ProbeReply result $id $value
    }
    fileevent stdin readable ProbeRead
}

fconfigure stdin -blocking 0
fileevent stdin readable ProbeRead
vwait ::done
if {[info exists ::qa_state_file]} {
    qa_cleanup
} elseif {[info exists ::ngb::defaultState] && $::ngb::defaultState ne ""} {
    ::ngb::gui_stop
}
