# Tcl 8.5+, no Tcllib or shell. Keep this namespace alive until Stop is called.
namespace eval ::ngb {
    variable channels [dict create]
    variable launchers [dict create]
    variable sessions [dict create]
    variable starting [dict create]
    variable defaultState {}
    variable defaultBinary {}
    variable serial 0
    variable pending
    variable diagnostics
}

proc ::ngb::ReadReady {channel ticket} {
    variable pending
    variable diagnostics
    for {set lineCount 0} {$lineCount < 16 && [gets $channel line] >= 0} {incr lineCount} {
        if {[regexp {"event":"ready"} $line]} {
            if {[regexp {"url":"(http://127\.0\.0\.1:[0-9]+/[^" ]*)"} $line -> url]} {
                regexp {"pairUrl":"(http://127\.0\.0\.1:[0-9]+/[^" ]*)"} $line -> pairUrl
                set pending($ticket) [list ready [dict create url $url pairUrl [expr {[info exists pairUrl] ? $pairUrl : $url}]]]
                return
            }
        } else {
            set diagnostics($ticket) [string range "$diagnostics($ticket)\n$line" end-4095 end]
        }
    }
    if {[eof $channel]} {
        set pending($ticket) [list exited "ngb exited before ready"]
    }
}

proc ::ngb::CheckPipelineArgument {value} {
    # Tcl exec/open interprets redirection tokens even inside a Tcl list.
    if {[regexp {^(2?>|[<|&])} $value]} {
        return -code error -errorcode {NGB UNSAFE_ARGUMENT} "Unsafe Tcl pipeline argument"
    }
}

proc ::ngb::DrainLauncher {channel} {
    set data [read $channel 4096]
    if {$data ne ""} {catch {puts -nonewline stderr $data}}
    if {[eof $channel]} {fileevent $channel readable {}}
}

proc ::ngb::CloseChannel {stateFile} {
    variable channels
    if {[dict exists $channels $stateFile]} {
        set channel [dict get $channels $stateFile]
        dict unset channels $stateFile
        catch {close $channel}
    }
}

proc ::ngb::Start {binary stateFile args} {
    set session [StartSession [file normalize $binary] [file normalize $stateFile] 0 1 {*}$args]
    return [dict get $session url]
}

proc ::ngb::StartSession {binary stateFile replace headless args} {
    variable serial
    variable pending
    variable diagnostics
    variable channels
    variable launchers
    variable sessions
    variable starting
    if {![file executable $binary]} { error "ngb is not executable: $binary" }
    if {[dict exists $starting $stateFile]} { error "Session already starting: $stateFile" }
    if {!$replace && [dict exists $channels $stateFile]} { error "Session already managed: $stateFile" }
    if {!$replace && [file exists $stateFile]} { error "State file already exists; inspect or stop it explicitly: $stateFile" }
    set command [list $binary start --state-file $stateFile --port 0 --parent-death --no-interactive]
    if {$replace} {lappend command --replace}
    if {$headless} {lappend command --no-open}
    if {[llength $args] % 2} { error "Start expects option/value pairs" }
    foreach {option value} $args {
        if {$option ni {--netlist --timing --cell-config --browse-root --module --focus --fanin-depth --fanout-depth}} {
            error "Unsupported ngb option: $option"
        }
        CheckPipelineArgument $value
        if {$option in {--netlist --timing --cell-config --browse-root}} {
            set value [file normalize $value]
        }
        lappend command $option $value
    }
    file mkdir [file dirname $stateFile]
    set channel [open [concat [list |] $command [list 2>@1]] r]
    set pipelinePids [pid $channel]
    fconfigure $channel -blocking 0 -buffering line -encoding utf-8
    set ticket [incr serial]
    dict set starting $stateFile 1
    set pending($ticket) {}
    set diagnostics($ticket) {}
    fileevent $channel readable [list ::ngb::ReadReady $channel $ticket]
    set timer [after 10000 [list set ::ngb::pending($ticket) [list timeout "Timed out waiting for ngb ready"]]]
    vwait ::ngb::pending($ticket)
    after cancel $timer
    dict unset starting $stateFile
    fileevent $channel readable {}
    lassign $pending($ticket) status result
    set diagnostic [string trim $diagnostics($ticket)]
    unset pending($ticket) diagnostics($ticket)
    if {$status ne "ready"} {
        # A failed replacement must leave any previously verified owner alone.
        if {![catch {Status $binary $stateFile} state] &&
            [regexp {"pid":([0-9]+)} $state -> ownerPid] &&
            [lsearch -exact $pipelinePids $ownerPid] >= 0} {
            catch {exec $binary stop --state-file $stateFile 2>@ stderr}
        }
        set errorCode [list NGB START_[string toupper $status]]
        if {$status eq "exited"} {
            fconfigure $channel -blocking 1
            if {[catch {close $channel} detail options]} {
                set errorCode [dict get $options -errorcode]
                if {$diagnostic eq ""} {set diagnostic $detail}
            }
        } else {
            catch {close $channel}
        }
        if {$diagnostic ne ""} {append result ": " $diagnostic}
        return -code error -errorcode $errorCode -ngbdetails [dict create operation shell.start code shell.start-failed \
            error [dict create message $result code $errorCode]] $result
    }
    CloseChannel $stateFile
    if {$diagnostic ne ""} {catch {puts stderr $diagnostic}}
    fileevent $channel readable [list ::ngb::DrainLauncher $channel]
    dict set result pid [lindex $pipelinePids 0]
    dict set launchers $stateFile [list $binary]
    dict set channels $stateFile $channel
    dict set sessions $stateFile $result
    return $result
}

proc ::ngb::Connect {launcherArgv stateFile} {
    variable launchers
    set stateFile [file normalize $stateFile]
    if {![llength $launcherArgv]} {error "Missing launcher"}
    foreach arg $launcherArgv {
        if {[regexp {^(2?>|[<|&])} $arg]} {error "Invalid launcher argument"}
    }
    set reply [RunCommand $launcherArgv $stateFile pages]
    dict set launchers $stateFile $launcherArgv
    return [dict create version [dict get $reply version] stateFile $stateFile]
}

proc ::ngb::Cmd {stateFile args} {
    variable launchers
    set stateFile [file normalize $stateFile]
    if {![dict exists $launchers $stateFile]} {return -code error -errorcode {NGB NO_CONNECTION} "Connect to this state file first"}
    return [RunCommand [dict get $launchers $stateFile] $stateFile {*}$args]
}

proc ::ngb::RunCommand {launcher stateFile args} {
    set encoded {}
    foreach arg $args {
        binary scan [encoding convertto utf-8 $arg] H* hex
        lappend encoded x$hex
    }
    # Workbench replies use UTF-8 regardless of the EDA shell's system encoding.
    set pipeline [concat [list |] $launcher [list cmd --state-file $stateFile --tcl --argv-stdin << [join $encoded " "] 2>@ stderr]]
    set channel [open $pipeline r]
    set status [catch {
        fconfigure $channel -encoding utf-8 -translation lf
        set reply [read $channel]
    } message options]
    if {$status} {
        catch {close $channel}
        return -options $options $message
    }
    close $channel
    set reply [string trimright $reply "\r\n"]
    if {[dict exists $reply error]} {
        return -code error -errorcode [list NGB [dict get $reply error code]] -ngbreceipt $reply [dict get $reply error message]
    }
    return $reply
}

proc ::ngb::Status {binary stateFile} {
    # Tcl treats captured stderr as an exec error even for exit status 0.
    # Forward diagnostics separately; nonzero child exit status still propagates.
    return [exec [file normalize $binary] status --state-file [file normalize $stateFile] 2>@ stderr]
}

proc ::ngb::Stop {binary stateFile} {
    set stateFile [file normalize $stateFile]
    # Errors are intentionally propagated. EDA must not report success when
    # ownership verification or shutdown fails.
    exec [file normalize $binary] stop --state-file $stateFile 2>@ stderr
    variable launchers
    if {[dict exists $launchers $stateFile]} {dict unset launchers $stateFile}
    variable sessions
    if {[dict exists $sessions $stateFile]} {dict unset sessions $stateFile}
    CloseChannel $stateFile
}

proc ::ngb::DefaultStateFile {} {
    set tmpDir /tmp
    if {[info exists ::env(TMPDIR)] && $::env(TMPDIR) ne ""} {set tmpDir $::env(TMPDIR)}
    set user $::tcl_platform(user)
    if {[info exists ::env(USER)] && $::env(USER) ne ""} {set user $::env(USER)}
    regsub -all {[^a-zA-Z0-9._-]} $user _ user
    return [file join $tmpDir "ngb-$user-[pid].state"]
}

proc ::ngb::Headless {mode} {
    if {$mode in {0 1}} {return $mode}
    if {$mode ne "auto"} {
        return -code error -errorcode {NGB INVALID_ARGUMENT} "-headless expects auto, 0, or 1"
    }
    return [expr {[info exists ::env(SSH_CONNECTION)] ||
        ([info exists ::env(SSH_TTY)] && $::env(SSH_TTY) ne "") ||
        ($::tcl_platform(os) eq "Linux" && (![info exists ::env(DISPLAY)] || $::env(DISPLAY) eq ""))}]
}

proc ::ngb::StartGui {args} {
    variable defaultState
    variable defaultBinary
    variable sessions
    if {[llength $args] % 2} {error "StartGui expects option/value pairs"}
    set settings [dict create -binary $defaultBinary -state $defaultState -replace 0 -headless auto]
    set startup {}
    foreach {option value} $args {
        CheckPipelineArgument $value
        switch -- $option {
            -binary - -state - -replace - -headless {dict set settings $option $value}
            -netlist - -timing - -module {lappend startup -$option $value}
            default {error "Unsupported StartGui option: $option"}
        }
    }
    set replace [dict get $settings -replace]
    if {$replace ni {0 1}} {error "-replace expects 0 or 1"}
    set headless [Headless [dict get $settings -headless]]
    set binary [dict get $settings -binary]
    if {$binary eq ""} {
        set binary [lindex [auto_execok ngb] 0]
        if {$binary eq ""} {error "ngb not found on PATH; use -binary /path/to/ngb"}
    }
    set binary [file normalize $binary]
    set stateFile [dict get $settings -state]
    if {$stateFile eq ""} {set stateFile [DefaultStateFile]}
    set stateFile [file normalize $stateFile]
    set session {}
    if {!$replace && [dict exists $sessions $stateFile]} {
        set previous [dict get $sessions $stateFile]
        set status [Status $binary $stateFile]
        if {[lindex [split $status \n] end] eq "status=running" &&
            [regexp {"pid":([0-9]+)} $status -> ownerPid] && $ownerPid == [dict get $previous pid]} {
            set session $previous
            if {!$headless && [llength [set opener [auto_execok xdg-open]]]} {
                exec {*}$opener [dict get $session pairUrl] 2>@ stderr &
            }
        } elseif {![file exists $stateFile]} {
            CloseChannel $stateFile
        }
    }
    if {$session eq ""} {
        set session [StartSession $binary $stateFile $replace $headless {*}$startup]
    }
    set defaultState $stateFile
    set defaultBinary $binary
    set pairUrl [dict get $session pairUrl]
    puts "Open workbench: $pairUrl"
    return $pairUrl
}

proc ::ngb::CurrentState {} {
    variable defaultState
    if {$defaultState eq ""} {
        return -code error -errorcode {NGB NO_CONNECTION} "Start a GUI session with gui_start first"
    }
    return $defaultState
}

proc ::ngb::gui_start {args} {return [StartGui {*}$args]}
proc ::ngb::gui_stop {} {
    variable defaultState
    variable defaultBinary
    Stop $defaultBinary [CurrentState]
    set defaultState {}
}
proc ::ngb::gui_open_module {moduleName} {return [Cmd [CurrentState] module open $moduleName]}

proc ::ngb::gui_focus {name args} {
    if {[llength $args] % 2} {error "gui_focus expects option/value pairs"}
    set depths {}
    foreach {option value} $args {
        if {$option ni {-fanin -fanout} || ![regexp {^[0-9]+$} $value]} {
            error "Use -fanin and -fanout with non-negative integer depths"
        }
        dict set depths -$option $value
    }
    set stateFile [CurrentState]
    set result [Cmd $stateFile focus replace $name]
    if {[dict size $depths]} {
        set result [Cmd $stateFile --page [dict get $result page] focus depth {*}$depths]
    }
    return $result
}

proc ::ngb::SetPathDraft {stateFile target old starts ends} {
    foreach {field role values} [list starts start $starts ends end $ends] {
        set prior [dict get $old $field]
        if {[llength $prior]} {Cmd $stateFile {*}$target path remove $role {*}$prior}
        if {[llength $values]} {Cmd $stateFile {*}$target path add $role {*}$values}
    }
}

proc ::ngb::gui_show_path {args} {
    set endpoints [dict create -from {} -to {}]
    set crossHierarchy 0
    for {set index 0} {$index < [llength $args]} {incr index} {
        set option [lindex $args $index]
        if {$option eq "-cross_hier"} {
            set crossHierarchy 1
        } elseif {[dict exists $endpoints $option] && $index+1 < [llength $args]} {
            dict set endpoints $option [lindex $args [incr index]]
        } else {
            error "gui_show_path expects -from <list> -to <list> ?-cross_hier?"
        }
    }
    set starts [dict get $endpoints -from]
    set ends [dict get $endpoints -to]
    if {![llength $starts] || ![llength $ends] || [llength $starts] > 63 || [llength $ends] > 63} {
        error "Specify 1 to 63 endpoints for both -from and -to"
    }
    set stateFile [CurrentState]
    set draft [Cmd $stateFile path draft]
    set old [dict get $draft result]
    set target [list --page [dict get $draft page]]
    if {[dict exists $old side] && [dict get $old side] in {left right}} {
        lappend target --side [dict get {left A right B} [dict get $old side]]
    }
    set scope {}
    if {$crossHierarchy} {
        set scope {--cross-hierarchy}
    } elseif {[dict exists $old acrossHierarchy] && [dict get $old acrossHierarchy]} {
        set scope {--local}
    }
    if {[catch {
        SetPathDraft $stateFile $target $old $starts $ends
        Cmd $stateFile {*}$target path apply {*}$scope
    } result options]} {
        if {[dict get $options -errorcode] ni {{NGB WAIT_TIMEOUT} {NGB CANCELLED} {NGB STALE_DOCUMENT} {NGB PAGE_UNAVAILABLE}} &&
            [catch {
                set current [dict get [Cmd $stateFile {*}$target path draft] result]
                SetPathDraft $stateFile $target $current [dict get $old starts] [dict get $old ends]
            } rollback]} {
            dict set options -ngbrollbackerror $rollback
        }
        return -options $options $result
    }
    return $result
}

proc ::ngb::gui_load_timing {path} {
    CheckPipelineArgument $path
    return [Cmd [CurrentState] timing open [file normalize $path]]
}

proc ::ngb::gui_get_selection {args} {
    set type {}
    set raw 0
    for {set index 0} {$index < [llength $args]} {incr index} {
        set option [lindex $args $index]
        if {$option eq "-raw"} {
            set raw 1
        } elseif {$option eq "-type" && $index+1 < [llength $args]} {
            set type [lindex $args [incr index]]
            if {$type ni {instance net port}} {error "-type expects instance, net, or port"}
        } else {
            error "gui_get_selection expects ?-type instance|net|port? ?-raw?"
        }
    }
    # The workbench JSON receipt has a lossless, typed Tcl transport.
    set reply [Cmd [CurrentState] selection get --json]
    if {$raw} {return $reply}
    set selection [dict get $reply result selection]
    if {$selection eq ""} {return {}}
    set kind [dict get $selection kind]
    if {$type ne "" && $kind ni [dict get {instance {cell instance} net net port {input output port}} $type]} {
        return {}
    }
    return [list [dict get $selection name]]
}

proc ::ngb::ExportShellCommands {} {
    set commands {gui_start gui_stop gui_open_module gui_focus gui_show_path gui_load_timing gui_get_selection}
    foreach command $commands {
        set existing [namespace which -command ::$command]
        if {$existing ne "" && [namespace origin $existing] ne "::ngb::$command"} {
            return -code error -errorcode {NGB COMMAND_EXISTS} "Global command $command already exists"
        }
    }
    namespace export {*}$commands
    foreach command $commands {namespace eval :: [list namespace import ::ngb::$command]}
    return $commands
}
