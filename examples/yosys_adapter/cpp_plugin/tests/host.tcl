# Owner-only test harness. Nothing from HTTP can reach this command channel.
# Commands come from the trusted integration test, never GUI/netlist text.
while {[gets stdin command] >= 0} {
    if {$command eq "quit"} {break}
    set failed [catch {yosys $command}]
    # Use the same stream as the pass logger, so Tcl/C stdio buffering cannot
    # let the completion marker overtake the plugin's ready/published record.
    yosys "log -stdout -nolog NGB_TEST_COMMAND_DONE $failed"
}
