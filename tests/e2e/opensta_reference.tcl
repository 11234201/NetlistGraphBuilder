# Run "$NGB_LARGE_STA -no_init -no_splash -threads 1 -exit tests/e2e/opensta_reference.tcl"
# with the same registered Liberty, SDC and bp_quad.v as the hierarchy E2E.
# Keep these native reports independent of the provider and its SWIG calls.
set lib $::env(NGB_LARGE_LIBERTY)
set root [file dirname $lib]
for {set i 0} {$i < 4} {incr i} { set root [file dirname $root] }
set netlist [file join $root bp_quad.v]
if {[info exists ::env(NGB_LARGE_NETLIST)]} { set netlist $::env(NGB_LARGE_NETLIST) }
read_liberty $lib
foreach f [lsort [glob -directory [file dirname $lib] fakeram45_*.lib]] { read_liberty $f }
read_verilog $netlist
if {![link_design -no_black_boxes bsg_chip]} { error "bp_quad link failed" }
read_sdc $::env(NGB_LARGE_SDC)
set sta_report_default_digits 9
puts [list clocks [llength [all_clocks]] version [sta::version]]
report_worst_slack -max -digits 9

# For each pin, take AT/RT/slack from the same clock and transition as
# report_checks -through. These are bp_clk fall then router_clk rise.
foreach p {
    btc_bp/_14_/Q
    btc_host/_14_/Q
    repeater_0__next_bypass_repeater/A_to_B/_18_/ZN
    repeater_0__next_bypass_repeater/B_to_A/_18_/ZN
} {
    puts [list pin $p]
    if {[llength [get_pins $p]] != 1} { error "Expected exactly one reference pin" }
    report_arrival $p
    report_required $p
    report_slack $p
    report_checks -through [get_pins $p] -path_delay max -digits 9 -format full
}
