lassign $argv binary helper
source $helper
set root [file join [pwd] "ngb_tcl_[pid] 空格"]
file mkdir $root
set state [file join $root session.json]
set netlist [file join $root {net list.v}]
set output [open $netlist w]
puts $output {module top(input a, output z); assign z=a; endmodule}
close $output
set code [catch {
    foreach {option value} {--module 2> --focus 2>> --browse-root 2>@} {
        if {![catch {::ngb::Start $binary $state $option $value} detail] ||
            $detail ne "Unsafe Tcl pipeline argument" || [file exists $state]} {
            error "Unsafe argument was not rejected during validation"
        }
    }
    set url [::ngb::Start $binary $state --netlist $netlist --module top --fanin-depth 0 --browse-root .]
    if {![regexp {^http://127\.0\.0\.1:[0-9]+/\?startup=1#startupIr=([0-9a-f]{32})$} $url -> ticket]} {
        error "Missing startup credential"
    }
    ::ngb::OnPage $state [list set ::lastPage]
    if {[dict get $::ngb::selectionStreams $state token] eq $ticket} {error "Used launch ticket for event access"}
    set queued [::ngb::FastCmd $state --deferred module open top]
    if {[dict get $queued status] ne "queued"} {error "Fast command did not authenticate"}
    ::ngb::OffPage $state
    if {![string match {*status=running*} [::ngb::Status $binary $state]]} {error "not running"}
    if {![catch {::ngb::Start $binary $state}]} {error "duplicate session accepted"}
    ::ngb::Stop $binary $state
    if {[file exists $state]} {error "state retained after stop"}
    if {![catch {::ngb::Start $binary $state --netlist [file join $root absent.v]}]} {error "unreadable input accepted"}
    if {![catch {::ngb::Start $binary $state --module {|}}]} {error "pipeline injection accepted"}
    set invalid [open $state w]
    puts $invalid {{"invalid":true}}
    close $invalid
    if {![catch {::ngb::Status $binary $state}]} {error "invalid status was accepted"}
    if {![catch {::ngb::Stop $binary $state}]} {error "failed stop was accepted"}
} message]
catch {::ngb::Stop $binary $state}
# Exact test-created directory, never a user-supplied target.
file delete -force $root
if {$code} {puts stderr $message; exit 1}
puts "Tcl ready/status/stop, Unicode paths and failure propagation passed"
