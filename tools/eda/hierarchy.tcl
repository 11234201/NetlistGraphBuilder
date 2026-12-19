# Loaded only for managed hierarchical Verilog sessions. The Provider uses
# stdout for bounded status records and stdin as a lifetime lease.
proc ::ngb::OpenHierarchyPipeline {argv mode token} {
    set restore [info exists ::env(NGB_PROVIDER_TOKEN)]
    if {$restore} {set previous $::env(NGB_PROVIDER_TOKEN)}
    set ::env(NGB_PROVIDER_TOKEN) $token
    set failed [catch {open $argv $mode} result options]
    if {$restore} {set ::env(NGB_PROVIDER_TOKEN) $previous} else {unset ::env(NGB_PROVIDER_TOKEN)}
    if {$failed} {return -options $options $result}
    return $result
}

proc ::ngb::HierarchyStatus {{stateFile {}}} {
    variable hierarchyOwners
    variable hierarchyState
    if {$stateFile eq ""} {set stateFile [CurrentState]}
    set stateFile [file normalize $stateFile]
    if {![dict exists $hierarchyOwners $stateFile]} {
        return -code error -errorcode {NGB NO_CONNECTION} "No managed hierarchy session"
    }
    set channel [dict get $hierarchyOwners $stateFile]
    ReadHierarchy $channel
    return $hierarchyState($channel)
}

proc ::ngb::ReadHierarchy {channel} {
    variable hierarchyState
    if {![info exists hierarchyState($channel)]} {return}
    if {[catch {
        while {[gets $channel line] >= 0} {
            set status [DecodeEventJson $line]
            set phase [dict get $status phase]
            if {$phase ni {listening directory indexed ready failed}} {error "Invalid hierarchy state"}
            if {$phase eq "failed"} {
                if {![regexp {^[[:alnum:]_.-]{1,128}$} [dict get $status code]]} {error "Invalid hierarchy error code"}
            } else {
                HierarchyPort $status
            }
            dict set status pid [lindex [pid $channel] 0]
            set hierarchyState($channel) $status
        }
        if {[eof $channel]} {
            fileevent $channel readable {}
            if {[dict get $hierarchyState($channel) phase] ne "failed"} {
                set hierarchyState($channel) [dict create phase failed code hierarchy.exited]
            }
        }
    }]} {
        fileevent $channel readable {}
        set hierarchyState($channel) [dict create phase failed code hierarchy.invalid-status]
    }
}

proc ::ngb::HierarchyDrain {channel} {
    variable drained
    if {[catch {read $channel 32768}] || [eof $channel]} {set drained($channel) 1}
}

proc ::ngb::EndHierarchy {channel} {
    variable hierarchyState
    variable drained
    if {![info exists hierarchyState($channel)]} {return}
    unset hierarchyState($channel)
    if {![eof $channel]} {
        fileevent $channel readable [list ::ngb::HierarchyDrain $channel]
        set timer [after 5000 [list set ::ngb::drained($channel) 0]]
        catch {puts $channel stop; flush $channel}
        vwait ::ngb::drained($channel)
        after cancel $timer
        if {!$drained($channel)} {catch {puts stderr "NGB hierarchy: shutdown deadline exceeded"}}
        unset drained($channel)
    }
    catch {close $channel}
}

proc ::ngb::HierarchyTimeout {channel} {
    variable hierarchyState
    if {[info exists hierarchyState($channel)] && [dict get $hierarchyState($channel) phase] in {starting listening}} {
        fileevent $channel readable {}
        set hierarchyState($channel) [dict create phase failed code hierarchy.timeout]
    }
}

proc ::ngb::HierarchyPort {status} {
    if {[dict get $status phase] eq "failed"} {
        set code [dict get $status code]
        set message "Could not open hierarchy ($code). Check the hierarchy-provider log."
        return -code error -errorcode [list NGB $code] -ngbdetails [dict create operation shell.hierarchy.start \
            code $code error [dict create message $message code $code]] $message
    }
    set port [dict get $status port]
    if {![string is integer -strict $port] || $port < 1 || $port > 65535} {error "Invalid hierarchy port"}
    return $port
}

# A failed initial directory read may follow a successful launcher handshake.
# Never stop a replacement process that acquired the state file meanwhile.
proc ::ngb::DiscardEarlySession {binary stateFile session} {
    variable sessions
    variable launchers
    if {![dict exists $sessions $stateFile] || [dict get $sessions $stateFile] ne $session} {return}
    if {![catch {Status $binary $stateFile} state] && [regexp {"pid":([0-9]+)} $state -> ownerPid] &&
        $ownerPid == [dict get $session pid]} {
        if {[catch {Stop $binary $stateFile}]} {catch {puts stderr "NGB hierarchy: launcher shutdown failed"}}
    } else {
        dict unset sessions $stateFile
        dict unset launchers $stateFile
        CloseChannel $stateFile
    }
}

proc ::ngb::StartHierarchy {binary stateFile replace headless startup settings} {
    variable helperDirectory
    variable hierarchyTokens
    variable hierarchyOwners
    variable hierarchyState
    if {[llength $startup] != 2 || [lindex $startup 0] ne "--module" || [lindex $startup 1] eq "" ||
        ![dict exists $settings -hierarchy] || [dict get $settings -hierarchy] eq "" ||
        ![dict exists $settings -liberty] || [dict get $settings -liberty] eq "" ||
        ([dict exists $settings -sdc] && [dict get $settings -sdc] eq "") ||
        ([dict exists $settings -sta] && ([dict get $settings -sta] eq "" || ![dict exists $settings -sdc]))} {
        return -code error -errorcode {NGB INVALID_ARGUMENT} "Use -hierarchy FILE -module TOP -liberty LIBRARIES ?-sdc FILE ?-sta EXECUTABLE??"
    }
    set node [lindex [auto_execok node] 0]
    if {$node eq ""} {error "Node 24 is required for a hierarchy session"}
    set script [file normalize [file join $helperDirectory .. hierarchy_provider.mjs]]
    set input [file normalize [dict get $settings -hierarchy]]
    set libraries [dict get $settings -liberty]
    if {[file isfile $libraries]} {set libraries [list $libraries]}
    if {[catch {llength $libraries} count] || !$count} {
        return -code error -errorcode {NGB INVALID_ARGUMENT} "Expected a Liberty file or list of files"
    }
    set sdc {}
    set sta {}
    if {[dict exists $settings -sdc]} {set sdc [file normalize [dict get $settings -sdc]]}
    if {[dict exists $settings -sta]} {set sta [dict get $settings -sta]}
    set command [list $node --disable-warning=ExperimentalWarning $script]
    # Only the desktop can open a page before gui_start returns. Validate a
    # replacement first, so bad input cannot displace an existing session.
    if {!$headless && !$replace} {lappend command --early-listen}
    lappend command $input [lindex $startup 1] $sdc $sta
    foreach library $libraries {
        if {$library eq ""} {return -code error -errorcode {NGB INVALID_ARGUMENT} "Empty Liberty file name"}
        CheckPipelineArgument $library
        lappend command [file normalize $library]
    }
    foreach value $command {CheckPipelineArgument $value}
    if {[dict exists $hierarchyTokens $stateFile]} {error "Hierarchy session already starting"}
    set token [exec $node -e {process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))}]
    set channel [OpenHierarchyPipeline [concat [list |] $command [list 2>@ stderr]] r+ $token]
    set hierarchyState($channel) [dict create phase starting]
    dict set hierarchyTokens $stateFile $token
    set session {}
    set timer [after 30000 [list ::ngb::HierarchyTimeout $channel]]
    set failed [catch {
        fconfigure $channel -blocking 0 -encoding utf-8 -buffering line -translation lf
        fileevent $channel readable [list ::ngb::ReadHierarchy $channel]
        vwait ::ngb::hierarchyState($channel)
        set status $hierarchyState($channel)
        set port [HierarchyPort $status]
        set session [StartSession $binary $stateFile $replace $headless --provider http://127.0.0.1:$port]
        if {[dict get $status phase] eq "listening"} {
            dict set hierarchyOwners $stateFile $channel
            # StartSession has its own event loop. The directory may already
            # be available, or the Provider may have failed while it ran.
            if {[dict get $hierarchyState($channel) phase] eq "listening"} {
                vwait ::ngb::hierarchyState($channel)
            }
            if {![info exists hierarchyState($channel)]} {HierarchyPort [dict create phase failed code hierarchy.exited]}
            if {[HierarchyPort $hierarchyState($channel)] != $port} {error "Hierarchy port changed during launch"}
        }
    } result options]
    after cancel $timer
    dict unset hierarchyTokens $stateFile
    if {$failed} {
        if {$session ne ""} {DiscardEarlySession $binary $stateFile $session}
        EndHierarchy $channel
        return -options $options $result
    }
    dict set hierarchyOwners $stateFile $channel
    return $session
}
