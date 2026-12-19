# Run in a private OpenSTA process. The local launcher supplies trusted input
# files once. Subsequent requests carry hex-encoded names only, never scripts.
namespace eval ngb {
    proc decode {field} {
        if {$field eq "" || [string length $field] % 2 || ![string is xdigit -strict $field]} {
            error "Invalid OpenSTA input field"
        }
        encoding convertfrom utf-8 [binary decode hex $field]
    }
    proc encode {field} { binary encode hex [encoding convertto utf-8 $field] }

    # Tcl's errorInfo and errorStack can quote source text and file paths.
    # Transmit only the error category and numeric input line, when known.
    proc failure {stage message} {
        set line 0
        regexp {^Error: [^\n]+(?:, | line )([0-9]+)\M} $message _ line
        switch -exact -- $message {
            "link failed" { set code unresolved-design }
            "no clocks" { set code no-clocks }
            "no constrained paths" { set code no-paths }
            default { set code command-failed }
        }
        puts [list NGB FAILED $stage $code $line]
        flush stdout
    }

    proc load_design {top netlist sdc args} {
        variable stage
        set stage liberty
        foreach file $args { read_liberty [decode $file] }
        set stage verilog
        read_verilog [decode $netlist]
        set stage link
        if {![link_design -no_black_boxes [decode $top]]} { error "link failed" }
        set stage sdc
        read_sdc [decode $sdc]
        set clocks [llength [all_clocks]]
        if {!$clocks} { error "no clocks" }
        set stage setup
        set worst [sta::worst_slack_cmd max]
        if {abs($worst) >= $::sta::float_inf} { error "no constrained paths" }
        sta::find_requireds
        puts [list NGB READY [encode [sta::version]] $clocks [expr {$worst * 1e9}]]
    }

    # A slash inside an escaped identifier belongs to one segment. Walk
    # children by local name to avoid ambiguous string paths and glob matches.
    proc child {parent name} {
        set children [$parent child_iterator]
        try {
            while {[$children has_next]} {
                set inst [$children next]
                if {![$inst is_leaf] && [get_name $inst] eq $name} { return $inst }
            }
        } finally { $children finish }
        return NULL
    }

    # One physical pin can have several edge/clock tags or two vertices.
    # Take all three values from the same worst setup path, in SI seconds.
    proc pin_times {pin} {
        set worst $::sta::float_inf
        set result {}
        foreach vertex [$pin vertices] {
            if {$vertex eq "NULL"} { continue }
            set path [sta::vertex_worst_slack_path $vertex max]
            if {$path eq "NULL"} { continue }
            set slack [$path slack]
            if {abs($slack) >= $::sta::float_inf || $slack >= $worst} { continue }
            set arrival [$path arrival]
            set required [$path required]
            if {abs($arrival) >= $::sta::float_inf || abs($required) >= $::sta::float_inf} { continue }
            set worst $slack
            set result [list [expr {$arrival * 1e9}] [expr {$required * 1e9}] [expr {$slack * 1e9}]]
        }
        return $result
    }

    proc overlay {limit module args} {
        set parent [sta::top_instance]
        foreach segment $args {
            set parent [child $parent [decode $segment]]
            if {$parent eq "NULL"} { return OBJECT_NOT_FOUND }
        }
        if {[get_name [$parent cell]] ne [decode $module]} { return OBJECT_NOT_FOUND }
        # Only direct physical pins belong to this projection. A hierarchical
        # boundary has no unique leaf vertex and must not inherit a child tag.
        set children [$parent child_iterator]
        set count 0
        try {
            while {[$children has_next]} {
                set inst [$children next]
                if {![$inst is_leaf]} { continue }
                set name [encode [get_name $inst]]
                set pins [$inst pin_iterator]
                try {
                    while {[$pins has_next]} {
                        if {[incr count] > $limit} { return BUDGET_EXCEEDED }
                        set pin [$pins next]
                        set times [pin_times $pin]
                        if {[llength $times]} { puts [list NGB PIN $name [encode [$pin port_name]] {*}$times] }
                    }
                } finally { $pins finish }
            }
        } finally { $children finish }
        return OK
    }

    proc serve {} {
        variable stage startup
        if {[gets stdin line] < 0} { return }
        if {[catch {load_design {*}[split $line]} message]} {
            failure $stage $message
            return
        }
        flush stdout
        while {[gets stdin line] >= 0} {
            if {[catch {overlay {*}[split $line]} status]} {
                failure query $status
                return
            }
            puts [list NGB DONE $status]
            flush stdout
        }
    }
}

ngb::serve
