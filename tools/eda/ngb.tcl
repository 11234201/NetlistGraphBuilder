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
    variable selectionStreams [dict create]
    variable selectionErrors [dict create]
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
    OffSelection $stateFile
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

# Small bounded JSON reader for SSE payloads. It never evaluates JSON as Tcl.
# Objects become dicts, arrays become lists, null becomes an empty Tcl value.
proc ::ngb::EventJsonString {textVar indexVar} {
    upvar 1 $textVar text $indexVar index
    incr index
    set result {}
    while {$index < [string length $text]} {
        set char [string index $text $index]
        incr index
        if {$char eq {"}} {return $result}
        scan $char %c number
        if {$number == 92} {
            set char [string index $text $index]
            incr index
            if {$char eq ""} {error "Invalid event JSON escape"}
            scan $char %c number
            switch -- $number {
                34 - 92 - 47 {append result $char}
                98 {append result \b}
                102 {append result \f}
                110 {append result \n}
                114 {append result \r}
                116 {append result \t}
                117 {
                    set hex [string range $text $index [expr {$index + 3}]]
                    if {![regexp {^[0-9a-fA-F]{4}$} $hex]} {error "Invalid event JSON unicode escape"}
                    scan $hex %x number
                    append result [format %c $number]
                    incr index 4
                }
                default {error "Invalid event JSON escape"}
            }
        } else {
            scan $char %c number
            if {$number < 32} {error "Invalid event JSON string"}
            append result $char
        }
    }
    error "Unterminated event JSON string"
}

proc ::ngb::EventJsonValue {textVar indexVar countVar {depth 0}} {
    upvar 1 $textVar text $indexVar index $countVar count
    if {$depth > 12 || [incr count] > 4096} {error "Event JSON exceeds structural budget"}
    while {[string is space -strict [string index $text $index]]} {incr index}
    set char [string index $text $index]
    if {$char eq {"}} {return [EventJsonString text index]}
    if {$char eq "\{" || $char eq "\["} {
        set object [expr {$char eq "\{"}]
        set end [expr {$object ? "\}" : "\]"}]
        incr index
        set result {}
        while {1} {
            while {[string is space -strict [string index $text $index]]} {incr index}
            if {[string index $text $index] eq $end} {incr index; return $result}
            if {$object} {
                if {[string index $text $index] ne {"}} {error "Invalid event JSON object key"}
                set key [EventJsonString text index]
                if {$key in {__proto__ constructor prototype} || [dict exists $result $key]} {error "Invalid event JSON field"}
                while {[string is space -strict [string index $text $index]]} {incr index}
                if {[string index $text $index] ne {:}} {error "Invalid event JSON object"}
                incr index
            }
            set value [EventJsonValue text index count [expr {$depth + 1}]]
            if {$object} {dict set result $key $value} else {lappend result $value}
            while {[string is space -strict [string index $text $index]]} {incr index}
            if {[string index $text $index] eq $end} {incr index; return $result}
            if {[string index $text $index] ne {,}} {error "Invalid event JSON separator"}
            incr index
            # A comma must be followed by a value, never by the closing token.
            while {[string is space -strict [string index $text $index]]} {incr index}
            if {[string index $text $index] eq $end} {error "Invalid event JSON trailing comma"}
        }
    }
    set remaining [string range $text $index end]
    if {[regexp {^(true|false|null)(\y|$)} $remaining token]} {
        incr index [string length $token]
        if {$token eq "null"} {return {}}
        return [expr {$token eq "true"}]
    }
    if {[regexp {^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?} $remaining token]} {
        incr index [string length $token]
        return $token
    }
    error "Invalid event JSON value"
}

proc ::ngb::DecodeEventJson {text} {
    if {[string bytelength $text] > 32768} {error "Event JSON exceeds 32 KiB"}
    set index 0
    set count 0
    set result [EventJsonValue text index count]
    if {[string trim [string range $text $index end]] ne ""} {error "Trailing event JSON data"}
    return $result
}

proc ::ngb::OffSelection {stateFile} {
    variable selectionStreams
    set stateFile [file normalize $stateFile]
    if {![dict exists $selectionStreams $stateFile]} {return}
    set stream [dict get $selectionStreams $stateFile]
    dict unset selectionStreams $stateFile
    if {[dict exists $stream timer]} {after cancel [dict get $stream timer]}
    if {[dict exists $stream channel]} {
        set channel [dict get $stream channel]
        catch {fileevent $channel readable {}}
        catch {close $channel}
    }
}

proc ::ngb::SelectionDiagnostic {stateFile code message options} {
    variable selectionStreams
    variable selectionErrors
    if {![dict exists $selectionStreams $stateFile]} {return}
    set stream [dict get $selectionStreams $stateFile]
    if {![dict exists $selectionErrors $stateFile] || [dict get $selectionErrors $stateFile code] ne $code} {
        set redact [list [dict get $stream token] {[redacted]}]
        set original [dict create message [string range [string map $redact $message] 0 2047]]
        if {[dict exists $options -errorinfo]} {
            dict set original stack [string range [string map $redact [dict get $options -errorinfo]] 0 4095]
        }
        set details [dict create operation workbench.events code $code error $original]
        dict set selectionErrors $stateFile $details
        catch {puts stderr [list ngb.warning $details]}
    }
}

proc ::ngb::SelectionFailure {stateFile message options {reconnect 1}} {
    variable selectionStreams
    if {![dict exists $selectionStreams $stateFile]} {return}
    SelectionDiagnostic $stateFile events.disconnected $message $options
    set stream [dict get $selectionStreams $stateFile]
    if {[dict exists $stream channel]} {
        set channel [dict get $stream channel]
        catch {fileevent $channel readable {}}
        catch {close $channel}
        dict unset stream channel
    }
    if {$reconnect} {dict set stream timer [after 1000 [list ::ngb::OpenSelection $stateFile]]}
    dict set selectionStreams $stateFile $stream
}

proc ::ngb::OpenSelection {stateFile} {
    variable selectionStreams
    if {![dict exists $selectionStreams $stateFile]} {return}
    set stream [dict get $selectionStreams $stateFile]
    if {[dict exists $stream timer]} {dict unset stream timer}
    dict set selectionStreams $stateFile $stream
    if {[catch {
        set channel [socket -async 127.0.0.1 [dict get $stream port]]
        fconfigure $channel -blocking 0 -buffering line -encoding utf-8 -translation {auto crlf}
        dict set stream channel $channel
        dict set stream headers 1
        dict set stream headerBytes 0
        dict set stream httpStatus {}
        dict set stream data {}
        dict set stream event {}
        dict set stream id {}
        dict set selectionStreams $stateFile $stream
        fileevent $channel readable [list ::ngb::ReadSelection $stateFile $channel]
        puts $channel "GET /api/workbench/events?topics=selection HTTP/1.1"
        puts $channel "Host: 127.0.0.1:[dict get $stream port]"
        puts $channel "Authorization: Bearer [dict get $stream token]"
        puts $channel "Accept: text/event-stream"
        if {[dict get $stream lastId] ne ""} {puts $channel "Last-Event-ID: [dict get $stream lastId]"}
        puts $channel "Connection: close"
        puts $channel {}
        flush $channel
    } message options]} {SelectionFailure $stateFile "Could not connect to selection event stream" $options}
}

proc ::ngb::ReadSelection {stateFile channel} {
    variable selectionStreams
    variable selectionErrors
    if {![dict exists $selectionStreams $stateFile channel] || [dict get $selectionStreams $stateFile channel] ne $channel} {return}
    if {[catch {
        for {set lineCount 0} {$lineCount < 64 && [gets $channel line] >= 0} {incr lineCount} {
            if {[string bytelength $line] > 32768} {error "Event stream line exceeds budget"}
            set stream [dict get $selectionStreams $stateFile]
            if {[dict get $stream headers]} {
                dict incr stream headerBytes [string bytelength $line]
                if {[dict get $stream headerBytes] > 16384} {error "Event stream headers exceed budget"}
                if {[dict get $stream httpStatus] eq ""} {
                    if {![regexp {^HTTP/1\.[01] ([0-9]{3}) } $line -> status] || $status ne "200"} {error "Event stream request rejected"}
                    dict set stream httpStatus $status
                } elseif {$line eq ""} {dict set stream headers 0}
                dict set selectionStreams $stateFile $stream
                continue
            }
            if {$line eq ""} {
                set data [dict get $stream data]
                dict set stream data {}
                dict set selectionStreams $stateFile $stream
                if {$data eq ""} {continue}
                set event [DecodeEventJson $data]
                if {![dict exists $event eventId] || ![string is wideinteger -strict [dict get $event eventId]] ||
                    [dict get $event eventId] < 1} {error "Invalid event identity"}
                set eventId [dict get $event eventId]
                if {[dict get $stream lastId] ne "" && $eventId <= [dict get $stream lastId]} {continue}
                dict set selectionStreams $stateFile lastId $eventId
                if {[dict get $stream event] eq "selection.changed"} {
                    if {[catch {uplevel #0 [linsert [dict get $stream callback] end $event]} callbackMessage callbackOptions]} {
                        SelectionDiagnostic $stateFile events.callback-failed $callbackMessage $callbackOptions
                    } elseif {[dict exists $selectionErrors $stateFile]} {dict unset selectionErrors $stateFile}
                    if {![dict exists $selectionStreams $stateFile channel] || [dict get $selectionStreams $stateFile channel] ne $channel} {return}
                }
            } elseif {[string match {data:*} $line]} {
                set data [string range $line 5 end]
                if {[string index $data 0] eq " "} {set data [string range $data 1 end]}
                dict append stream data $data
                if {[string bytelength [dict get $stream data]] > 32768} {error "Event frame exceeds budget"}
                dict set selectionStreams $stateFile $stream
            } elseif {[string match {event:*} $line]} {
                dict set selectionStreams $stateFile event [string trim [string range $line 6 end]]
            }
        }
        if {[eof $channel]} {error "Selection event stream disconnected"}
    } message options]} {SelectionFailure $stateFile $message $options}
}

proc ::ngb::OnSelection {stateFile callback} {
    variable sessions
    variable selectionStreams
    variable selectionErrors
    set stateFile [file normalize $stateFile]
    if {![llength $callback]} {return -code error -errorcode {NGB INVALID_ARGUMENT} "Selection callback required"}
    if {![dict exists $sessions $stateFile pairUrl] ||
        ![regexp {^http://127\.0\.0\.1:([0-9]+)/[^#]*#ngb=([a-zA-Z0-9-]+)(?:&|$)} [dict get $sessions $stateFile pairUrl] -> port token]} {
        return -code error -errorcode {NGB EVENT_SESSION_REQUIRED} "OnSelection requires a session managed by StartGui"
    }
    OffSelection $stateFile
    if {[dict exists $selectionErrors $stateFile]} {dict unset selectionErrors $stateFile}
    dict set selectionStreams $stateFile [dict create port $port token $token callback $callback lastId {}]
    OpenSelection $stateFile
    return $stateFile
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
