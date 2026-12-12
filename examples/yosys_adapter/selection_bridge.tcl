# Source tools/eda/ngb.tcl first. The provider channel is an owner-controlled
# writable pipe to yosys_provider.py stdin (or a relay with the same contract).
namespace eval ::yosys_ngb {
    variable channels [dict create]
    variable serial 0
    variable receipts [dict create]
}

proc ::yosys_ngb::Attach {stateFile providerChannel} {
    variable channels
    set stateFile [file normalize $stateFile]
    dict set channels $stateFile $providerChannel
    ::ngb::OnSelection $stateFile [list ::yosys_ngb::Forward $stateFile]
}

proc ::yosys_ngb::Detach {stateFile} {
    variable channels
    variable receipts
    set stateFile [file normalize $stateFile]
    ::ngb::OffSelection $stateFile
    if {[dict exists $channels $stateFile]} {dict unset channels $stateFile}
    if {[dict exists $receipts $stateFile]} {dict unset receipts $stateFile}
}

proc ::yosys_ngb::JsonString {value} {
    set result {"}
    foreach char [split $value {}] {
        scan $char %c number
        if {$number == 34 || $number == 92} {append result \\ $char} elseif {$number < 32} {
            append result [format {\u%04x} $number]
        } else {append result $char}
    }
    append result {"}
    return $result
}

proc ::yosys_ngb::JsonPath {path} {
    set values {}
    foreach part $path {lappend values [JsonString $part]}
    return "\[[join $values ,]\]"
}

proc ::yosys_ngb::SelectionReceipt {stateFile reply} {
    variable receipts
    variable channels
    if {[dict exists $channels $stateFile]} {dict set receipts $stateFile $reply}
}

proc ::yosys_ngb::LastSelectionReceipt {stateFile} {
    variable receipts
    set stateFile [file normalize $stateFile]
    return [expr {[dict exists $receipts $stateFile] ? [dict get $receipts $stateFile] : {}}]
}

proc ::yosys_ngb::Forward {stateFile event} {
    variable channels
    variable serial
    if {![dict exists $channels $stateFile] || ![dict exists $event objectRef] || [dict get $event objectRef] eq {}} {return}
    set ref [dict get $event objectRef]
    if {![dict exists $event sourceScope] || ![dict exists $event documentRevision] || ![dict exists $event pageId] ||
        ![dict exists $ref unitId] || ![dict exists $ref localId] || ![dict exists $ref kind] || ![dict exists $ref documentId]} {
        return -code error -errorcode {NGB SELECTION_SOURCE_REQUIRED} "Selection event requires a managed Provider source scope"
    }
    set scope [dict get $event sourceScope]
    foreach field {designId documentId sourceRevision moduleName rootModuleName occurrencePath reference} {
        if {![dict exists $scope $field]} {return -code error -errorcode {NGB SELECTION_SOURCE_REQUIRED} "Selection source scope is incomplete"}
    }
    set revision [dict get $event documentRevision]
    set reference [dict get $scope reference]
    # Explicit null identifies a UI-only adapter/alias. This is different from
    # a legacy GUI event with no validated source-reference field at all.
    if {$reference eq {}} {return}
    foreach field {canonicalId kind moduleName occurrencePath signalSpan} {
        if {![dict exists $reference $field]} {return -code error -errorcode {NGB SELECTION_SOURCE_REQUIRED} "Selection requires a proven Provider object reference"}
    }
    set path [expr {[dict exists $ref occurrencePath] ? [dict get $ref occurrencePath] : {}}]
    set side [expr {[dict exists $event side] ? [dict get $event side] : {}}]
    if {![string is entier -strict $revision] || $revision < 1 || $revision > 9007199254740991 ||
        [dict get $scope sourceRevision] ne $revision || [dict get $scope documentId] ne [dict get $ref documentId] ||
        [dict get $scope moduleName] ne [dict get $ref unitId] || [list {*}[dict get $scope occurrencePath]] ne [list {*}$path] ||
        [dict get $reference moduleName] ne [dict get $scope moduleName] ||
        [list {*}[dict get $reference occurrencePath]] ne [list {*}$path] || $side ni {{} A B}} {
        return -code error -errorcode {NGB SELECTION_SOURCE_MISMATCH} "Selection does not match its committed Provider source scope"
    }
    # Only hex-encoded identities cross the owner pipe; no Tcl/JSON interpolation
    # of untrusted names, and no shell command is constructed from a GUI object.
    binary scan [encoding convertto utf-8 [dict get $reference moduleName]] H* moduleHex
    binary scan [encoding convertto utf-8 [dict get $reference canonicalId]] H* objectHex
    set fields {}
    foreach {field value} [list designId [dict get $scope designId] documentId [dict get $scope documentId] \
        referenceDocumentId [dict get $ref documentId] moduleName [dict get $ref unitId] \
        rootModuleName [dict get $scope rootModuleName] kind [dict get $reference kind] pageId [dict get $event pageId] \
        uiLocalId [dict get $ref localId] uiKind [dict get $ref kind]] {
        lappend fields "[JsonString $field]:[JsonString $value]"
    }
    lappend fields "\"documentRevision\":$revision" "\"occurrencePath\":[JsonPath $path]" \
        "\"side\":[expr {$side eq {} ? {null} : [JsonString $side]}]"
    if {[dict exists $reference terminalId]} {lappend fields "\"terminalId\":[JsonString [dict get $reference terminalId]]"}
    set span [dict get $reference signalSpan]
    if {$span ne {}} {
        lappend fields [format {"signalSpan":{"signalId":%s,"left":%s,"right":%s}} [JsonString [dict get $span signalId]] [dict get $span left] [dict get $span right]]
    }
    set json [format {{"op":"select","source":"gui","id":"shell-selection-%d-%d","moduleHex":"%s","objectHex":"%s","provenance":{%s}}} \
        [pid] [incr serial] $moduleHex $objectHex [join $fields ,]]
    set channel [dict get $channels $stateFile]
    if {[llength [info commands ::yosys_ngb_owner::Managed]] && [::yosys_ngb_owner::Managed $channel]} {
        ::yosys_ngb_owner::Send $channel $json [list ::yosys_ngb::SelectionReceipt $stateFile]
    } else {
        # A caller-owned relay still receives the same versioned owner message.
        puts $channel $json
        flush $channel
    }
}
