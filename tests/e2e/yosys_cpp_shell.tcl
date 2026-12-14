# Test-only owner in Yosys' Tcl interpreter. No Tcl or pass text crosses stdin.
# Only the two fixture objects below can reach a native selection command.
source $::env(NGB_TEST_HELPER)
set state [file normalize ngb.state]
set stage startup
set revision 1

proc requireValue {actual expected} {
    if {$actual ne $expected} {error "Unexpected fixture result"}
}
proc record {file} {
    set channel [open $file r]
    set result [string trim [read $channel]]
    close $channel
    return $result
}
proc announce {message} {
    puts "CPP_TCL $message"
    flush stdout
}
proc nextStep {name} {
    if {[gets stdin reply] < 0 || $reply ne $name} {error "Unexpected test step"}
}
proc selected {event} {
    if {[dict get $event objectRef] ne {}} {set ::received $event}
}
proc applySelection {event} {
    set scope [dict get $event sourceScope]
    set ref [dict get $scope reference]
    set ui [dict get $event objectRef]
    if {[dict get $event documentRevision] ne $::revision ||
        [dict get $scope sourceRevision] ne $::revision} {return stale}
    if {[dict get $event pageId] ne "p1" || [dict get $event side] ne {} ||
        [dict get $scope designId] ne "yosys-design" ||
        [dict get $scope documentId] ne "provider:yosys-design" ||
        [dict get $ui documentId] ne [dict get $scope documentId] ||
        [dict get $ui unitId] ne "adapter_top" || [dict get $ui kind] ne "cell" ||
        ([dict exists $ui occurrencePath] && [dict get $ui occurrencePath] ne {}) ||
        [dict get $scope rootModuleName] ne "adapter_top" ||
        [dict get $scope moduleName] ne "adapter_top" ||
        [dict get $event occurrencePath] ne {} || [dict get $scope occurrencePath] ne {} ||
        $ref eq {} || [dict get $ref moduleName] ne "adapter_top" ||
        [dict get $ref occurrencePath] ne {} || [dict get $ref kind] ne "cell" ||
        [dict get $ref signalSpan] ne {}} {return rejected}
    set id [dict get $ref canonicalId]
    if {[dict get $ui localId] ne $id} {return rejected}
    switch -exact -- $id {
        u_left {yosys select adapter_top/u_left}
        u_repeat {yosys select adapter_top/u_repeat}
        default {return rejected}
    }
    return $id
}
proc checkNative {expected} {
    yosys tee -q -o native.txt select -list
    requireValue [record native.txt] "adapter_top/$expected"
}
proc clickAndCheck {name} {
    set ::stage "selection-$name"
    unset -nocomplain ::received
    set timer [after 10000 {set ::received timeout}]
    announce "click $name"
    vwait ::received
    after cancel $timer
    if {$::received eq "timeout"} {set ::stage selection-timeout; error "No SSE callback"}
    set event $::received
    requireValue [applySelection $event] $name
    checkNative $name
    requireValue [::ngb::gui_get_selection -type instance] $name
    requireValue [::ngb::gui_get_selection -cached -type instance] $name
    announce "selected $name"
    return $event
}
proc run {} {
    global stage state revision
    yosys read_verilog sample.v
    yosys hierarchy -top adapter_top
    yosys proc
    yosys tee -q -o ready.txt ngb_provider_start -source-pass proc
    if {![regexp {^NGB_PROVIDER_READY \{"host":"127\.0\.0\.1","port":([0-9]+),"revision":1\}$} [record ready.txt] -> port]} {
        error "Missing Provider readiness"
    }
    if {$port < 1 || $port > 65535} {error "Invalid Provider port"}
    set stage pair
    ::ngb::gui_start -binary $::env(NGB_NATIVE_BINARY) -state $state -headless 1 -provider http://127.0.0.1:$port
    flush stdout
    nextStep focus
    set stage focus
    set job [::ngb::gui_focus u_left -fanin 1 -fanout 1 -async]
    requireValue [dict get [::ngb::WaitJob $job] status] committed
    requireValue [dict get [::ngb::Cmd $state focus list] result active] cell:u_left
    announce focused
    nextStep whole
    set stage whole
    requireValue [dict get [::ngb::Cmd $state view whole] status] committed
    requireValue [dict get [::ngb::Cmd $state selection clear] status] committed
    ::ngb::OnSelection $state selected
    # Test-only transport probe. Pump Tcl events until the real HTTP stream
    # has accepted this subscription before telling Chrome to click.
    set stage subscribe
    set deadline [expr {[clock milliseconds] + 3000}]
    while {![dict exists $::ngb::selectionStreams $state headers] ||
           [dict get $::ngb::selectionStreams $state headers]} {
        if {[clock milliseconds] >= $deadline} {error "SSE not ready"}
        after 10 {set ::tick 1}
        vwait ::tick
    }
    set original [clickAndCheck u_left]
    set stage reject
    foreach {path value} {{pageId} p2 {side} A {sourceScope rootModuleName} other
                         {objectRef occurrencePath} other {sourceScope reference} {}
                         {sourceScope reference canonicalId} u_repeat} {
        set changed $original
        dict set changed {*}$path $value
        requireValue [applySelection $changed] rejected
        checkNative u_left
    }
    set stage publish
    yosys select -clear
    yosys opt
    yosys tee -q -o published.txt ngb_provider_publish -source-pass opt
    requireValue [record published.txt] {NGB_PROVIDER_PUBLISHED {"revision":2}}
    set revision 2
    yosys select adapter_top/u_small
    requireValue [applySelection $original] stale
    checkNative u_small
    announce stale-rejected
    nextStep refreshed
    set stage refresh
    requireValue [dict get [::ngb::Cmd $state design info] result sourceRevision] 2
    set current [clickAndCheck u_repeat]
    if {[dict get $current eventId] <= [dict get $original eventId]} {error "Replayed selection"}
}
set failed [catch run]
if {$failed} {announce "failed $stage"}
if {[catch {::ngb::OffSelection $state}]} {set failed 1}
if {[file exists $state] && [catch {::ngb::gui_stop}]} {set failed 1}
if {[catch {yosys ngb_provider_stop}]} {set failed 1}
if {$failed} {error "C++ Tcl integration failed"}
announce stopped
