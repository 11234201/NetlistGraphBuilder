# Optional Yosys owner-pipe transport. Source tools/eda/ngb.tcl first.
# One fileevent reader owns every reply, including asynchronous selection replies.
namespace eval ::yosys_ngb_owner {
    variable clients [dict create]
    variable requests [dict create]
    variable wake
    variable expired
    variable waitSerial 0
    variable operationTimeoutMs 30000
    variable shutdownTimeoutMs 3000
    variable maxPending 128
}

proc ::yosys_ngb_owner::Managed {channel} {
    variable clients
    return [dict exists $clients $channel]
}

proc ::yosys_ngb_owner::Diagnostic {code message {options {}} {ticket {}} {operation yosys.owner}} {
    set redactions {}
    if {[info exists ::env(NGB_PROVIDER_TOKEN)] && $::env(NGB_PROVIDER_TOKEN) ne ""} {
        lappend redactions $::env(NGB_PROVIDER_TOKEN) {[redacted]}
    }
    set original [dict create name TclError message [string range [string map $redactions $message] 0 2047]]
    if {[dict exists $options -errorinfo]} {
        dict set original stack [string range [string map $redactions [dict get $options -errorinfo]] 0 4095]
    }
    set details [dict create operation $operation code $code requestId [string range [string map $redactions $ticket] 0 127] error $original]
    catch {puts stderr [list ngb.warning $details]}
}

proc ::yosys_ngb_owner::Attach {channel} {
    variable clients
    variable wake
    if {[Managed $channel]} {return $channel}
    if {[fileevent $channel readable] ne ""} {error "The owner pipe already has a reader"}
    fconfigure $channel -blocking 0 -buffering line -encoding utf-8 -translation lf
    dict set clients $channel [dict create ready {} closed 0 failure {}]
    set wake($channel) 0
    fileevent $channel readable [list ::yosys_ngb_owner::Read $channel]
    return $channel
}

proc ::yosys_ngb_owner::Fail {channel code message {options {}}} {
    variable clients
    variable requests
    variable wake
    if {![Managed $channel]} {return}
    dict set clients $channel closed 1
    dict set clients $channel failure [list $code $message $options]
    catch {fileevent $channel readable {}}
    foreach key [dict keys $requests] {
        if {[lindex $key 0] ne $channel || [dict get $requests $key callback] eq ""} {continue}
        set callback [dict get $requests $key callback]
        dict unset requests $key
        set reply [dict create event control.failed id [lindex $key 1] code $code error [dict create message $message]]
        if {[catch {uplevel #0 [linsert $callback end $reply]} detail callbackOptions]} {
            Diagnostic owner.callback-failed $detail $callbackOptions [lindex $key 1]
        }
    }
    incr wake($channel)
}

proc ::yosys_ngb_owner::Read {channel} {
    variable clients
    variable requests
    variable wake
    if {![Managed $channel]} {return}
    if {[catch {
        for {set count 0} {$count < 64 && [gets $channel line] >= 0} {incr count} {
            set reply [::ngb::DecodeEventJson $line]
            if {![dict exists $reply event]} {error "Owner reply has no event"}
            set event [dict get $reply event]
            if {$event eq "ready"} {
                if {[dict get $clients $channel ready] ne ""} {error "Duplicate owner ready record"}
                dict set clients $channel ready $reply
            } else {
                if {![dict exists $reply id]} {error "Owner reply has no request identity"}
                set ticket [dict get $reply id]
                set key [list $channel $ticket]
                if {![dict exists $requests $key] || [dict exists $requests $key terminal]} {
                    Diagnostic owner.unexpected-reply "Unmatched or duplicate owner reply" {} $ticket
                    continue
                }
                if {$event eq "control.started"} {
                    dict set requests $key started $reply
                } elseif {$event in {control.completed control.failed}} {
                    dict set requests $key terminal $reply
                    set callback [dict get $requests $key callback]
                    if {$callback ne ""} {
                        dict unset requests $key
                        if {[catch {uplevel #0 [linsert $callback end $reply]} detail options]} {
                            Diagnostic owner.callback-failed $detail $options $ticket
                        }
                    }
                } else {error "Unknown owner reply event"}
            }
            incr wake($channel)
        }
        if {[eof $channel]} {Fail $channel OWNER_EOF "Yosys owner pipe closed"}
    } detail options]} {
        Diagnostic owner.transport-failed $detail $options
        Fail $channel OWNER_TRANSPORT_FAILED "Yosys owner transport failed" $options
    }
}

proc ::yosys_ngb_owner::Send {channel jsonLine {callback {}}} {
    variable clients
    variable requests
    variable maxPending
    if {![Managed $channel] || [dict get $clients $channel closed]} {
        return -code error -errorcode {NGB OWNER_EOF} "Yosys owner pipe is not connected"
    }
    # puts adds the LF included in the provider's 16 KiB record budget.
    if {[string length $jsonLine] >= 16384 || [string length [encoding convertto utf-8 $jsonLine]] >= 16384} {
        error "Owner request exceeds 16 KiB"
    }
    if {[string first "\n" $jsonLine] >= 0} {error "Owner request must be a single line"}
    set command [::ngb::DecodeEventJson $jsonLine]
    if {![dict exists $command id] || [dict get $command id] eq ""} {error "Owner request identity is required"}
    set ticket [dict get $command id]
    set key [list $channel $ticket]
    if {[dict exists $requests $key]} {error "Duplicate owner request identity"}
    # Keep one bounded slot for shutdown even when all regular requests are busy.
    set shutdown [expr {[dict exists $command op] && [dict get $command op] eq "shutdown"}]
    if {[dict size $requests] >= $maxPending + $shutdown} {
        return -code error -errorcode {NGB PROVIDER_BUSY} "Owner request capacity reached"
    }
    dict set requests $key [dict create callback $callback]
    if {[catch {puts $channel $jsonLine; flush $channel} detail options]} {
        dict unset requests $key
        Fail $channel OWNER_EOF "Could not write to Yosys owner pipe" $options
        return -options $options $detail
    }
    return $ticket
}

proc ::yosys_ngb_owner::Timeout {channel token} {
    variable expired
    variable wake
    set expired($token) 1
    if {[info exists wake($channel)]} {incr wake($channel)}
}

proc ::yosys_ngb_owner::Await {channel ticket field timeoutMs} {
    variable clients
    variable requests
    variable wake
    variable expired
    variable waitSerial
    set key [list $channel $ticket]
    set token [incr waitSerial]
    set expired($token) 0
    set timer [after $timeoutMs [list ::yosys_ngb_owner::Timeout $channel $token]]
    set status [catch {
        while {1} {
            if {$expired($token)} {
                return -code error -errorcode {NGB OWNER_TIMEOUT} "Timed out waiting for Yosys owner response"
            }
            if {![Managed $channel]} {return -code error -errorcode {NGB OWNER_EOF} "Owner pipe is not managed"}
            if {$field eq "ready"} {
                set reply [dict get $clients $channel ready]
            } elseif {$field eq "closed"} {
                set reply [expr {[dict get $clients $channel closed] ? 1 : ""}]
            } else {
                if {![dict exists $requests $key]} {error "Unknown owner request"}
                set reply [expr {[dict exists $requests $key $field] ? [dict get $requests $key $field] : ""}]
                if {$reply eq "" && [dict exists $requests $key terminal]} {set reply [dict get $requests $key terminal]}
            }
            if {$reply ne ""} {break}
            if {[dict get $clients $channel closed]} {
                lassign [dict get $clients $channel failure] code message original
                return -code error -errorcode [list NGB $code] -ngbdetails [dict create operation yosys.owner requestId $ticket error $original] $message
            }
            vwait ::yosys_ngb_owner::wake($channel)
        }
        set reply
    } result options]
    after cancel $timer
    unset expired($token)
    if {$status} {return -options $options $result}
    return $result
}

proc ::yosys_ngb_owner::WaitReady {channel} {return [Await $channel {} ready 10000]}

proc ::yosys_ngb_owner::Wait {channel ticket {phase terminal}} {
    variable requests
    variable operationTimeoutMs
    if {$phase ni {terminal started}} {error "Owner wait phase must be terminal or started"}
    set reply [Await $channel $ticket $phase $operationTimeoutMs]
    if {[dict get $reply event] in {control.completed control.failed}} {
        dict unset requests [list $channel $ticket]
    }
    if {[dict get $reply event] eq "control.failed"} {
        set code [dict get $reply code]
        set details [dict create operation yosys.owner requestId $ticket code $code]
        if {[dict exists $reply error]} {dict set details error [dict get $reply error]}
        return -code error -errorcode [list NGB $code] -ngbdetails $details "Yosys owner operation failed ($code)"
    }
    return $reply
}

proc ::yosys_ngb_owner::Close {channel} {
    variable clients
    variable requests
    variable wake
    variable shutdownTimeoutMs
    if {![Managed $channel]} {return}
    if {![dict get $clients $channel closed]} {
        set ticket "owner-shutdown-[clock clicks]"
        Send $channel [format {{"id":"%s","op":"shutdown"}} $ticket]
        Await $channel $ticket terminal $shutdownTimeoutMs
        Await $channel {} closed $shutdownTimeoutMs
    }
    fileevent $channel readable {}
    fconfigure $channel -blocking 1
    set status [catch {close $channel} result options]
    foreach key [dict keys $requests] {
        if {[lindex $key 0] eq $channel} {dict unset requests $key}
    }
    dict unset clients $channel
    unset wake($channel)
    if {$status} {return -options $options $result}
}
