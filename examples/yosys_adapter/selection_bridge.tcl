# Source tools/eda/ngb.tcl first. The provider channel is an owner-controlled
# writable pipe to yosys_provider.py stdin (or a relay with the same contract).
namespace eval ::yosys_ngb {
    variable channels [dict create]
    variable serial 0
}

proc ::yosys_ngb::Attach {stateFile providerChannel} {
    variable channels
    set stateFile [file normalize $stateFile]
    dict set channels $stateFile $providerChannel
    ::ngb::OnSelection $stateFile [list ::yosys_ngb::Forward $stateFile]
}

proc ::yosys_ngb::Detach {stateFile} {
    variable channels
    set stateFile [file normalize $stateFile]
    ::ngb::OffSelection $stateFile
    if {[dict exists $channels $stateFile]} {dict unset channels $stateFile}
}

proc ::yosys_ngb::Forward {stateFile event} {
    variable channels
    variable serial
    if {![dict exists $channels $stateFile] || ![dict exists $event objectRef] || [dict get $event objectRef] eq {}} {return}
    set ref [dict get $event objectRef]
    if {![dict exists $ref unitId] || ![dict exists $ref localId]} {return}
    # Only hex-encoded identities cross the owner pipe; no Tcl/JSON interpolation
    # of untrusted names, and no shell command is constructed from a GUI object.
    binary scan [encoding convertto utf-8 [dict get $ref unitId]] H* moduleHex
    binary scan [encoding convertto utf-8 [dict get $ref localId]] H* objectHex
    puts [dict get $channels $stateFile] [format {{"op":"select","id":"shell-selection-%d","moduleHex":"%s","objectHex":"%s"}} [incr serial] $moduleHex $objectHex]
    flush [dict get $channels $stateFile]
}
