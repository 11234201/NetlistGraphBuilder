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
    variable helperDirectory [file dirname [file normalize [info script]]]
    variable hierarchyOwners [dict create]
    variable hierarchyTokens [dict create]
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
    if {[string first "\x00" $value] >= 0 || [regexp {^(2?>|[<|&])} $value]} {
        return -code error -errorcode {NGB UNSAFE_ARGUMENT} "Unsafe Tcl pipeline argument"
    }
}

proc ::ngb::DrainLauncher {channel} {
    set data [read $channel 4096]
    if {$data ne ""} {catch {puts -nonewline stderr $data}}
    if {[eof $channel]} {
        fileevent $channel readable {}
        variable channels
        variable hierarchyOwners
        dict for {state owner} $hierarchyOwners {
            if {[dict exists $channels $state] && [dict get $channels $state] eq $channel} {
                CloseChannel $state
                break
            }
        }
    }
}

proc ::ngb::CloseChannel {stateFile} {
    CloseEvents $stateFile
    variable hierarchyOwners
    variable channels
    # EndHierarchy pumps the Tcl event loop. Detach both old handles before
    # waiting so a replacement session cannot be closed by this cleanup.
    if {[dict exists $channels $stateFile]} {
        set channel [dict get $channels $stateFile]
        dict unset channels $stateFile
        catch {fileevent $channel readable {}}
        catch {close $channel}
    }
    if {[dict exists $hierarchyOwners $stateFile]} {
        set owner [dict get $hierarchyOwners $stateFile]
        dict unset hierarchyOwners $stateFile
        EndHierarchy $owner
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
        if {$option ni {--netlist --timing --cell-config --browse-root --module --focus --fanin-depth --fanout-depth --provider}} {
            error "Unsupported ngb option: $option"
        }
        CheckPipelineArgument $value
        if {$option eq "--provider" && ![regexp {^http://(127\.0\.0\.1|\[::1\]):[0-9]+/?$} $value]} {
            FastError UNSAFE_ARGUMENT "Expected a loopback provider without credentials"
        }
        if {$option in {--netlist --timing --cell-config --browse-root}} {
            set value [file normalize $value]
        }
        lappend command $option $value
    }
    file mkdir [file dirname $stateFile]
    variable hierarchyTokens
    set pipeline [concat [list |] $command [list 2>@1]]
    if {[dict exists $hierarchyTokens $stateFile]} {
        set channel [OpenHierarchyPipeline $pipeline r [dict get $hierarchyTokens $stateFile]]
    } else {
        set channel [open $pipeline r]
    }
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
        CheckPipelineArgument $arg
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
    if {[catch {
        set valid [expr {[dict get $reply version] eq "1" &&
            ([dict exists $reply error] ? ([dict get $reply status] in {failed cancelled unknown} &&
              [dict get $reply error code] ne "" && [dict exists $reply error message]) :
              ([dict get $reply status] in {queued reading delivered executing writing committed partial waiting} &&
               (("--async" ni $args && "--deferred" ni $args && [dict get $reply status] in {committed partial waiting}) ||
                ([dict get $reply status] ne "waiting" && [dict get $reply requestId] ne ""))))}]
    }] || !$valid} {
        return -code error -errorcode {NGB INVALID_RECEIPT} -ngbdetails [dict create operation shell.cmd \
            code INVALID_RECEIPT error [dict create message "Invalid command receipt"]] "Invalid command receipt"
    }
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

proc ::ngb::CloseEvents {stateFile} {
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
    dict unset stream cached
    if {[dict exists $stream channel]} {
        set channel [dict get $stream channel]
        catch {fileevent $channel readable {}}
        catch {close $channel}
        dict unset stream channel
        dict unset stream reader
    }
    if {$reconnect} {dict set stream timer [after 1000 [list ::ngb::OpenSelection $stateFile]]}
    dict set selectionStreams $stateFile $stream
}

proc ::ngb::OpenSelection {stateFile} {
    variable selectionStreams
    variable serial
    if {![dict exists $selectionStreams $stateFile]} {return}
    set stream [dict get $selectionStreams $stateFile]
    if {[dict exists $stream timer]} {dict unset stream timer}
    dict set selectionStreams $stateFile $stream
    if {[catch {
        set channel [socket -async 127.0.0.1 [dict get $stream port]]
        fconfigure $channel -blocking 0 -buffering line -encoding utf-8 -translation {auto crlf}
        dict set stream channel $channel
        dict set stream reader [incr serial]
        dict set stream headers 1
        dict set stream headerBytes 0
        dict set stream httpStatus {}
        dict set stream eventContent 0
        dict set stream data {}
        dict set stream event {}
        dict set stream id {}
        dict set selectionStreams $stateFile $stream
        fileevent $channel readable [list ::ngb::ReadSelection $stateFile $channel [dict get $stream reader]]
        puts $channel "GET /api/workbench/events?topics=selection,revision,page,job HTTP/1.1"
        puts $channel "Host: 127.0.0.1:[dict get $stream port]"
        puts $channel "Authorization: Bearer [dict get $stream token]"
        puts $channel "Accept: text/event-stream"
        if {[dict get $stream lastId] ne ""} {puts $channel "Last-Event-ID: [dict get $stream lastId]"}
        puts $channel "Connection: close"
        puts $channel {}
        flush $channel
    } message options]} {SelectionFailure $stateFile "Could not connect to selection event stream" $options}
}

proc ::ngb::SelectionReaderCurrent {stateFile reader} {
    variable selectionStreams
    return [expr {[dict exists $selectionStreams $stateFile reader] &&
                  [dict get $selectionStreams $stateFile reader] eq $reader}]
}

proc ::ngb::ReadSelection {stateFile channel reader} {
    variable selectionStreams
    variable selectionErrors
    if {![SelectionReaderCurrent $stateFile $reader]} {return}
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
                } elseif {$line eq ""} {
                    if {![dict get $stream eventContent]} {error "Missing event stream content type"}
                    dict set stream headers 0
                } elseif {[regexp -nocase {^location:} $line]} {
                    error "Rejected event stream redirect"
                } elseif {[regexp -nocase {^content-type: *text/event-stream([; ]|$)} $line]} {
                    dict set stream eventContent 1
                }
                dict set selectionStreams $stateFile $stream
                continue
            }
            if {$line eq ""} {
                set data [dict get $stream data]
                dict set selectionStreams $stateFile data {}
                dict set selectionStreams $stateFile event {}
                dict set selectionStreams $stateFile id {}
                if {$data eq ""} {continue}
                set event [DecodeEventJson $data]
                if {![dict exists $event eventId] || ![string is wideinteger -strict [dict get $event eventId]] ||
                    [dict get $event eventId] < 1 || [dict get $event eventId] > 9007199254740991 ||
                    ([dict get $stream id] ne "" && [dict get $stream id] ne [dict get $event eventId])} {
                    error "Invalid event identity"
                }
                set eventId [dict get $event eventId]
                if {[dict get $stream lastId] ne "" && $eventId <= [dict get $stream lastId]} {continue}
                set topic [dict get $event topic]
                if {[dict get $stream event] ne [dict get $event type] || $topic ni {selection revision job page} ||
                    ![string match "$topic.*" [dict get $event type]]} {error "Inconsistent event topic"}
                if {$topic eq "selection"} {
                    set ref [dict get $event objectRef]
                    if {[dict get $event type] ne "selection.changed" || [dict get $event pageId] eq "" ||
                        ($ref ne "" && (![dict exists $ref kind] || ![dict exists $ref localId]))} {
                        error "Invalid selection reference"
                    }
                    dict set selectionStreams $stateFile cached $event
                } elseif {$topic in {page revision} && [dict exists $stream cached] &&
                          [dict get $stream cached pageId] eq [dict get $event pageId]} {
                    dict unset selectionStreams $stateFile cached
                }
                dict set selectionStreams $stateFile lastId $eventId
                if {[dict exists $stream callbacks $topic]} {
                    set callback [dict get $stream callbacks $topic]
                    set failed [catch {uplevel #0 [linsert $callback end $event]} callbackMessage callbackOptions]
                    # The callback may have closed and replaced this subscription.
                    # A retired reader must never diagnose or close the new one.
                    if {![SelectionReaderCurrent $stateFile $reader]} {return}
                    if {![dict exists $selectionStreams $stateFile callbacks $topic] ||
                        [dict get $selectionStreams $stateFile callbacks $topic] ne $callback} {continue}
                    if {$failed} {
                        SelectionDiagnostic $stateFile events.callback-failed $callbackMessage $callbackOptions
                    } elseif {[dict exists $selectionErrors $stateFile]} {dict unset selectionErrors $stateFile}
                }
            } elseif {[string match {data:*} $line]} {
                set data [string range $line 5 end]
                if {[string index $data 0] eq " "} {set data [string range $data 1 end]}
                dict append stream data $data
                if {[string bytelength [dict get $stream data]] > 32768} {error "Event frame exceeds budget"}
                dict set selectionStreams $stateFile $stream
            } elseif {[string match {id:*} $line]} {
                dict set selectionStreams $stateFile id [string trim [string range $line 3 end]]
            } elseif {[string match {event:*} $line]} {
                dict set selectionStreams $stateFile event [string trim [string range $line 6 end]]
            }
        }
        if {[eof $channel]} {error "Selection event stream disconnected"}
    } message options] && [SelectionReaderCurrent $stateFile $reader]} {
        SelectionFailure $stateFile $message $options
    }
}

proc ::ngb::OnSelection {stateFile callback} {return [Subscribe $stateFile selection $callback]}
proc ::ngb::OnPage {stateFile callback} {return [Subscribe $stateFile page $callback]}
proc ::ngb::OnJob {stateFile callback} {return [Subscribe $stateFile job $callback]}
proc ::ngb::OffSelection {stateFile} {Unsubscribe $stateFile selection}
proc ::ngb::OffPage {stateFile} {Unsubscribe $stateFile page}
proc ::ngb::OffJob {stateFile} {Unsubscribe $stateFile job}

proc ::ngb::Unsubscribe {stateFile topic} {
    variable selectionStreams
    set stateFile [file normalize $stateFile]
    if {![dict exists $selectionStreams $stateFile]} {return}
    dict unset selectionStreams $stateFile callbacks $topic
    if {$topic eq "selection"} {dict unset selectionStreams $stateFile cached}
    if {![dict size [dict get $selectionStreams $stateFile callbacks]]} {CloseEvents $stateFile}
}

proc ::ngb::PairCredentials {stateFile portName tokenName} {
    variable sessions
    upvar 1 $portName port $tokenName token
    # A launch ticket can precede the workbench credential. Never send it to
    # command or event endpoints, which require the separate ngb token.
    return [expr {[dict exists $sessions $stateFile pairUrl] &&
        [regexp {^http://127\.0\.0\.1:([0-9]+)/[^#]*#(?:startupIr=[a-zA-Z0-9_-]{16,128}&)?ngb=([a-zA-Z0-9_-]+)(?:&|$)} \
            [dict get $sessions $stateFile pairUrl] -> port token] && $port >= 1 && $port <= 65535}]
}

proc ::ngb::Subscribe {stateFile topic callback} {
    variable selectionStreams
    variable selectionErrors
    set stateFile [file normalize $stateFile]
    if {![llength $callback]} {return -code error -errorcode {NGB INVALID_ARGUMENT} "Selection callback required"}
    if {![PairCredentials $stateFile port token]} {
        return -code error -errorcode {NGB EVENT_SESSION_REQUIRED} "OnSelection requires a session managed by StartGui"
    }
    if {[dict exists $selectionStreams $stateFile]} {
        dict set selectionStreams $stateFile callbacks $topic $callback
        return $stateFile
    }
    if {[dict exists $selectionErrors $stateFile]} {dict unset selectionErrors $stateFile}
    dict set selectionStreams $stateFile [dict create port $port token $token callbacks [dict create $topic $callback] lastId {}]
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
    set hierarchy {}
    foreach {option value} $args {
        CheckPipelineArgument $value
        switch -- $option {
            -binary - -state - -replace - -headless {dict set settings $option $value}
            -hierarchy - -liberty - -sdc - -sta {dict set hierarchy $option $value}
            -netlist - -timing - -module - -provider - -focus {lappend startup -$option $value}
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
            if {[dict size $hierarchy]} {
                set message "A GUI session is running. Use gui_stop or -replace 1 to open a new hierarchy."
                return -code error -errorcode {NGB SESSION_RUNNING} -ngbdetails [dict create \
                    operation shell.hierarchy.start code SESSION_RUNNING error [dict create message $message]] $message
            }
            set session $previous
            if {!$headless && [llength [set opener [auto_execok xdg-open]]]} {
                exec {*}$opener [dict get $session pairUrl] 2>@ stderr &
            }
        } elseif {![file exists $stateFile]} {
            CloseChannel $stateFile
        }
    }
    if {$session eq "" && [dict size $hierarchy]} {
        variable helperDirectory
        if {![llength [info commands ::ngb::StartHierarchy]]} {
            if {![file isfile [file join $helperDirectory hierarchy.tcl]]} {
                return -code error -errorcode {NGB UNAVAILABLE} "Use the Linux checkout or handoff package for -hierarchy"
            }
            source [file join $helperDirectory hierarchy.tcl]
        }
        set session [StartHierarchy $binary $stateFile $replace $headless $startup $hierarchy]
    } elseif {$session eq ""} {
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
# No external JSON package or shell interpolation. The broker owns argument
# parsing, including the distinction between literals and command options.
proc ::ngb::JsonString {value} {
    set text [string map [list \\ \\\\ \" \\\" \n \\n \r \\r \t \\t \b \\b \f \\f] $value]
    if {[regexp {[\x00-\x1f]} $text]} {return -code error -errorcode {NGB UNSAFE_ARGUMENT} "Control character in argument"}
    return "\"$text\""
}

proc ::ngb::JsonList {values} {
    set encoded {}
    foreach value $values {lappend encoded [JsonString $value]}
    return "\[[join $encoded ,]\]"
}

proc ::ngb::FastError {code message {receipt {}}} {
    return -code error -errorcode [list NGB $code] -ngbreceipt $receipt \
        -ngbdetails [dict create operation shell.fast-cmd code $code error [dict create message $message]] $message
}

proc ::ngb::ReceiveReply {ticket socket} {
    variable replies
    variable pending
    if {[catch {
        append replies($ticket) [read $socket 65536]
        if {[string length $replies($ticket)] > 1064960} {error "Reply too large"}
        if {[eof $socket]} {fileevent $socket readable {}; set pending($ticket) ready}
    }]} {
        fileevent $socket readable {}
        set pending($ticket) failed
    }
}

proc ::ngb::DecodeReply {bytes {expected {}}} {
    set split [string first "\r\n\r\n" $bytes]
    if {$split < 0 || $split > 16384} {error "Missing HTTP response headers"}
    set headers [string range $bytes 0 [expr {$split-1}]]
    set body [string range $bytes [expr {$split+4}] end]
    if {![regexp {^HTTP/1\.[01] (200|400|403) } $headers -> status] ||
        ![regexp -nocase -line {^content-type: *application/json([; \r]|$)} $headers] ||
        [regexp -nocase -line {^(location|transfer-encoding):} $headers] ||
        [regexp -nocase -line -all {^content-length:} $headers] != 1 ||
        ![regexp -nocase -line {^content-length: *([0-9]+)\r?$} $headers -> length] ||
        $length > 1048576 || $length != [string length $body]} {error "Invalid HTTP response"}
    set text [encoding convertfrom utf-8 $body]
    if {[encoding convertto utf-8 $text] ne $body || [string index [string trimleft $text] 0] ne "\{"} {error "Invalid encoding"}
    set count 0
    set index 0
    set reply [EventJsonValue text index count]
    if {[string trim [string range $text $index end]] ne "" || [dict get $reply version] != 1} {error "Invalid version"}
    if {$expected ne "" && ($status == 200 || [dict exists $reply requestId]) && [dict get $reply requestId] ne $expected} {
        error "Mismatched job receipt"
    }
    if {[dict exists $reply error]} {
        if {[dict get $reply status] ni {failed cancelled unknown} || [dict get $reply error code] eq "" ||
            ![dict exists $reply error message]} {error "Invalid failure"}
    } elseif {$status != 200 || [dict get $reply status] ni {queued reading delivered executing writing committed partial} ||
        [dict get $reply requestId] eq ""} {error "Invalid receipt"}
    return $reply
}

proc ::ngb::FastRequest {stateFile json {timeoutMs 5000} {expected {}}} {
    variable serial
    variable pending
    variable replies
    if {![PairCredentials $stateFile port token]} {
        FastError UNSAFE_ARGUMENT "Expected a managed loopback session"
    }
    set body [encoding convertto utf-8 $json]
    if {[string length $body] > 131072} {FastError REQUEST_LIMIT "Command exceeds 128 KiB"}
    set ticket [incr serial]
    set replies($ticket) {}
    set timer [after $timeoutMs [list set ::ngb::pending($ticket) timeout]]
    set failed [catch {
        set channel [socket -async 127.0.0.1 $port]
        fconfigure $channel -blocking 0 -translation binary -buffering none
        fileevent $channel readable [list ::ngb::ReceiveReply $ticket $channel]
        set head "POST /api/workbench/command HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nAuthorization: Bearer $token\r\n"
        append head "Content-Type: application/json\r\nConnection: close\r\nContent-Length: [string length $body]\r\n\r\n"
        puts -nonewline $channel $head$body
        vwait ::ngb::pending($ticket)
    }]
    after cancel $timer
    if {[info exists channel]} {catch {fileevent $channel readable {}}; catch {close $channel}}
    set bytes $replies($ticket)
    set result [expr {$failed ? "failed" : $pending($ticket)}]
    unset -nocomplain replies($ticket) pending($ticket)
    if {$result eq "timeout"} {FastError WAIT_TIMEOUT "Workbench reply timed out"}
    if {$result ne "ready" || [catch {DecodeReply $bytes $expected} reply]} {FastError INVALID_RECEIPT "Invalid workbench reply"}
    if {[dict exists $reply error]} {FastError [dict get $reply error code] [dict get $reply error message] $reply}
    return $reply
}

proc ::ngb::WaitJob {requestId {timeoutMs 60000} {stateFile {}}} {
    variable sessions
    variable serial
    variable pending
    if {$stateFile eq ""} {set stateFile [CurrentState]}
    set stateFile [file normalize $stateFile]
    if {![string is integer -strict $timeoutMs] || $timeoutMs < 1} {FastError INVALID_ARGUMENT "Expected positive timeout"}
    if {![dict exists $sessions $stateFile]} {return [Cmd $stateFile --timeout $timeoutMs job wait $requestId]}
    set deadline [expr {[clock milliseconds]+$timeoutMs}]
    set query "{\"version\":1,\"op\":\"status\",\"id\":[JsonString $requestId]}"
    while {[set left [expr {$deadline-[clock milliseconds]}]] > 0} {
        set receipt [FastRequest $stateFile $query [expr {min($left,5000)}] $requestId]
        if {[dict get $receipt status] in {committed partial}} {return $receipt}
        set left [expr {$deadline-[clock milliseconds]}]
        if {$left <= 0} {break}
        set ticket [incr serial]
        after [expr {min($left,25)}] [list set ::ngb::pending($ticket) 1]
        vwait ::ngb::pending($ticket)
        unset pending($ticket)
    }
    FastError WAIT_TIMEOUT "Job did not finish in time"
}

proc ::ngb::FastCmd {stateFile args} {
    variable sessions
    set stateFile [file normalize $stateFile]
    if {![dict exists $sessions $stateFile]} {return [Cmd $stateFile {*}$args]}
    set receipt [FastRequest $stateFile "{\"version\":1,\"op\":\"command\",\"argv\":[JsonList $args]}"]
    if {"--async" in $args || "--deferred" in $args || [dict get $receipt status] in {committed partial}} {return $receipt}
    return [WaitJob [dict get $receipt requestId] 60000 $stateFile]
}

proc ::ngb::Navigate {command args} {
    set wait [expr {[info exists ::env(NGB_SHELL_WAIT)] && $::env(NGB_SHELL_WAIT) eq "1"}]
    set deferred 0
    foreach option $args {
        switch -- $option {
            -wait {set wait 1}
            -async {set wait 0}
            -deferred {set deferred 1}
            default {FastError INVALID_ARGUMENT "Unknown navigation option"}
        }
    }
    if {!$wait} {lappend command --async --supersede}
    if {$deferred} {lappend command --deferred}
    set receipt [FastCmd [CurrentState] {*}$command]
    if {!$wait} {return [dict get $receipt requestId]}
    if {$deferred && [dict get $receipt status] ni {committed partial}} {
        return [WaitJob [dict get $receipt requestId]]
    }
    return $receipt
}

proc ::ngb::gui_open_module {moduleName args} {
    CheckPipelineArgument $moduleName
    return [Navigate [list module open $moduleName] {*}$args]
}

proc ::ngb::gui_focus {name args} {
    CheckPipelineArgument $name
    set command [list focus replace $name]
    set flags {}
    for {set i 0} {$i < [llength $args]} {incr i} {
        set option [lindex $args $i]
        if {$option in {-fanin -fanout -occurrence}} {
            if {[incr i] >= [llength $args]} {FastError INVALID_ARGUMENT "Missing focus option value"}
            set value [lindex $args $i]
            if {$option eq "-occurrence"} {
                set value [JsonList $value]
            } elseif {![regexp {^[0-9]+$} $value]} {FastError INVALID_ARGUMENT "Invalid depth"}
            lappend command -$option $value
        } else {lappend flags $option}
    }
    return [Navigate $command {*}$flags]
}

proc ::ngb::gui_show_path {args} {
    set command {path apply}
    set flags {}
    set cross 0
    set endpoints {}
    for {set i 0} {$i < [llength $args]} {incr i} {
        set option [lindex $args $i]
        if {$option in {-from -to -through}} {
            set values [lindex $args [incr i]]
            if {[llength $values] < 1 || [llength $values] > 32} {FastError INVALID_ARGUMENT "Expected 1 to 32 endpoints"}
            foreach value $values {CheckPipelineArgument $value}
            dict set endpoints $option [JsonList $values]
            if {$option eq "-through"} {set cross 1}
        } elseif {$option eq "-cross_hier"} {set cross 1} else {lappend flags $option}
    }
    if {![dict exists $endpoints -from] || ![dict exists $endpoints -to]} {FastError INVALID_ARGUMENT "Expected -from and -to"}
    dict for {key values} $endpoints {lappend command -$key $values}
    lappend command [expr {$cross ? "--cross-hierarchy" : "--local"}]
    return [Navigate $command {*}$flags]
}

proc ::ngb::gui_load_timing {path} {
    CheckPipelineArgument $path
    return [Cmd [CurrentState] timing open [file normalize $path]]
}

proc ::ngb::gui_get_selection {args} {
    set type {}
    set raw 0
    set cached 0
    for {set index 0} {$index < [llength $args]} {incr index} {
        set option [lindex $args $index]
        if {$option eq "-cached"} {
            set cached 1
        } elseif {$option eq "-raw"} {
            set raw 1
        } elseif {$option eq "-type" && $index+1 < [llength $args]} {
            set type [lindex $args [incr index]]
            if {$type ni {instance net port}} {error "-type expects instance, net, or port"}
        } else {
            error "gui_get_selection expects ?-type instance|net|port? ?-raw?"
        }
    }
    if {$cached} {
        variable selectionStreams
        set state [CurrentState]
        if {![dict exists $selectionStreams $state cached]} {return {}}
        set event [dict get $selectionStreams $state cached]
        if {$raw} {return $event}
        set selection [dict get $event objectRef]
        if {$selection ne ""} {
            dict set selection name [dict get $selection localId]
            if {[dict exists $event sourceScope reference canonicalId]} {
                dict set selection name [dict get $event sourceScope reference canonicalId]
            }
        }
    } else {
        variable sessions
        set state [CurrentState]
        set reply [FastCmd $state selection get --json]
        if {[catch {
            set selection [dict get $reply result selection]
            if {$selection ne ""} {
                dict get $selection kind
                dict get $selection name
            }
        }]} {
            set operation [expr {[dict exists $sessions $state] ? "shell.fast-cmd" : "shell.cmd"}]
            return -code error -errorcode {NGB INVALID_RECEIPT} -ngbdetails [dict create operation $operation \
                code INVALID_RECEIPT error [dict create message "Invalid selection receipt"]] "Invalid selection receipt"
        }
        if {$raw} {return $reply}
    }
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
