"""Optional Linux regression of the original QA Tcl helpers and real Yosys."""
import json
import os
from pathlib import Path
import secrets
import queue
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import unittest

from acceptance_diagnostics import log_dir, observe_stderr

ROOT = Path(__file__).resolve().parents[2]
YOSYS = os.environ.get("NGB_YOSYS_BINARY", shutil.which("yosys") or "")
TCL = os.environ.get("NGB_TCLSH", shutil.which("tclsh"))
HELPER = ROOT / "examples/yosys_adapter/qa_scenario/run_qa_commands.tcl"
PROVIDER = ROOT / "examples/yosys_adapter/yosys_provider.py"
WRAPPER = ROOT / "examples/yosys_adapter/start_provider_gui.sh"


def alive(pid):
    try:
        return Path("/proc", str(pid), "stat").read_text().split()[2] != "Z"
    except FileNotFoundError:
        return False


@unittest.skipUnless(os.name == "posix" and YOSYS and TCL and shutil.which("node"), "Optional Linux Yosys/Tcl/Node environment is unavailable")
class OriginalQaHelpersTest(unittest.TestCase):
    def setUp(self):
        output = ROOT / "dc_runs/phase4_yosys_adapter/qa_helpers"
        output.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix="run-", dir=output)
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        # Unix-domain socket paths are limited by the OS; only ephemeral socket
        # and state files use this short runtime directory. Evidence stays above.
        self.runtime = tempfile.TemporaryDirectory(prefix="ngb-qa-")
        self.addCleanup(self.runtime.cleanup)
        self.secret = secrets.token_hex(32)
        self.env = dict(os.environ, NGB_PROVIDER_TOKEN=self.secret, NGB_QA_HELPER=str(HELPER),
                        NGB_QA_YOSYS=YOSYS, NGB_QA_BINARY=str(ROOT / "ngb"),
                        TMPDIR=self.runtime.name, NGB_LOG_DIR=log_dir(self._testMethodName, self.directory / "logs"), SSH_CONNECTION="qa-test")

    def run_tcl(self, source, success=True, timeout=12):
        script = self.directory / "test.tcl"
        script.write_text("source $::env(NGB_QA_HELPER)\n" + source, encoding="utf-8")
        result = subprocess.run([TCL, str(script)], cwd=ROOT, env=self.env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        if success:
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout[-2000:])
        self.assertNotIn(self.secret, result.stderr)
        observe_stderr(self._testMethodName, result.stderr)
        return result

    def test_passes_async_selection_failure_and_original_error(self):
        result = self.run_tcl(r'''
qa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY)
set ticks 0
proc tick {} {incr ::ticks; set ::tickTimer [after 20 tick]}
tick
foreach {command expected} {qa_stage1_hierarchy hierarchy qa_stage2_proc proc} {
    set receipt [$command]
    if {[dict get $receipt event] ne "control.completed" || [dict get $receipt result sourcePass] ne $expected} {error "Wrong pass receipt: $receipt"}
}
set port [dict get [qa_send_owner {{"id":"source-port","op":"port-info","moduleHex":"736f635f6f70745f64656d6f","portHex":"61","revision":3}}] result]
if {[dict get $port bitCount] != 8 || [dict get $port direction] ne "input" || [dict get $port range msb] != 7 || [dict get $port range lsb] != 0} {error "Source port declaration was not retained"}
set job [qa_stage5_busy_test]
if {[dict get [qa_wait_owner $job started] event] ne "control.started"} {error "Missing asynchronous start"}
set selectionReply {}
proc selected {reply} {set ::selectionReply $reply}
after 40 {
    binary scan [encoding convertto utf-8 soc_opt_demo] H* module
    binary scan [encoding convertto utf-8 u_core] H* local
    ::yosys_ngb_owner::Send $::qa_provider_chan [format {{"op":"select","id":"concurrent-selection","moduleHex":"%s","objectHex":"%s"}} $module $local] selected
}
set receipt [qa_wait_owner $job]
if {[dict get $receipt id] ne $job || [dict get $receipt result sourcePass] ne "opt"} {error "Selection stole pass reply"}
if {$selectionReply eq ""} {vwait selectionReply}
if {[dict get $selectionReply id] ne "concurrent-selection" || [dict get $selectionReply result design num_cells] != 1 || $ticks < 20} {error "Owner replies blocked or crossed requests"}
foreach invalid {-1 2500} {
    set bad [qa_stage5_busy_test $invalid]
    if {![catch {qa_wait_owner $bad} message options] || [dict get $options -ngbdetails error name] ne "ValueError" || ![dict exists $options -ngbdetails error stack]} {error "Owner failure lost the original exception"}
}
if {[dict get [qa_stage5_trace_delay 2500] result delayMs] != 2500} {error "Trace delay field was ignored"}
foreach invalid {-1 3001} {
    if {![catch {qa_stage5_trace_delay $invalid} message options] || [dict get $options -errorcode] ne {NGB adapter.control-failed}} {error "Invalid trace bound accepted"}
}
qa_stage5_trace_delay 0
after cancel $::tickTimer
set state $::qa_state_file
qa_cleanup
qa_cleanup
if {[file exists $state] || $::qa_provider_chan ne "" || $::qa_state_file ne ""} {error "QA resources leaked"}
puts PASSED
''')
        self.assertIn("PASSED", result.stdout)
        diagnostics = [json.loads(line) for line in result.stderr.splitlines() if line.startswith("{")]
        failures = [line for line in diagnostics if line.get("details", {}).get("operation") == "adapter.control"]
        self.assertEqual(len(failures), 4)
        self.assertTrue(all(item["details"]["error"]["stack"] and item["details"]["requestId"] for item in failures))

    def test_busy_cleanup_is_bounded_and_stops_owned_processes(self):
        start = time.monotonic()
        result = self.run_tcl(r'''
qa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY)
set channel $::qa_provider_chan
set providerPids [pid $channel]
set ::yosys_ngb_owner::maxPending 1
set job [qa_stage5_busy_test]
qa_wait_owner $job started
if {![catch {qa_stage5_trace_delay 0} message options] || [dict get $options -errorcode] ne {NGB PROVIDER_BUSY}} {error "Owner capacity was not enforced"}
set state $::qa_state_file
set started [clock milliseconds]
qa_cleanup
if {[clock milliseconds] - $started > 3000 || [file exists $state]} {error "Busy shutdown exceeded its budget"}
if {[::yosys_ngb_owner::Managed $channel] || [dict size $::yosys_ngb_owner::requests]} {error "Pending owner requests leaked"}
puts "OWNED_PIDS $providerPids"
''')
        self.assertLess(time.monotonic() - start, 6)
        pids = next(line.split()[1:] for line in result.stdout.splitlines() if line.startswith("OWNED_PIDS "))
        self.assertTrue(all(not alive(int(pid)) for pid in pids))
        self.assertNotIn('"level": "error"', result.stderr)

    def test_init_rejects_bad_binary_before_provider_and_rolls_back_partial_start(self):
        self.run_tcl(r'''
if {![catch {qa_init $::env(NGB_QA_YOSYS) /missing/qa-ngb} message options] || [dict get $options -errorcode] ne {NGB EXECUTABLE_NOT_FOUND}} {error "Invalid launcher was ignored"}
if {$::qa_provider_chan ne "" || $::qa_state_file ne ""} {error "Invalid launcher started a session"}
rename ::yosys_ngb::Attach ::yosys_ngb::OriginalAttach
proc ::yosys_ngb::Attach {state channel} {error "injected attach failure"}
if {![catch {qa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY)} message options] || $message ne "injected attach failure"} {error "Initialization hid its original failure"}
if {$::qa_provider_chan ne "" || $::qa_state_file ne "" || [glob -nocomplain [file join $::env(TMPDIR) *.state]] ne ""} {error "Partial initialization leaked state"}
qa_cleanup
''')

    def test_explicit_launcher_handles_all_commands_and_node_fallback_remains(self):
        calls = self.directory / "launcher_calls.txt"
        launcher = self.directory / "explicit ngb"
        launcher.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$NGB_QA_CALLS"\nexec "$NGB_QA_REAL_BINARY" "$@"\n')
        launcher.chmod(0o700)
        self.env.update(NGB_QA_CALLS=str(calls), NGB_QA_REAL_BINARY=str(ROOT / "ngb"), NGB_QA_BINARY=str(launcher))
        self.run_tcl(r'''
qa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY)
set wrapper [file join $::qa_repo_root examples yosys_adapter start_provider_gui.sh]
::ngb::Status $wrapper $::qa_state_file
::ngb::Cmd $::qa_state_file pages
qa_cleanup
''')
        self.assertTrue({"start", "status", "cmd", "stop"}.issubset(calls.read_text().splitlines()))
        fallback_env = dict(self.env)
        fallback_env.pop("NGB_LAUNCHER_BIN", None)
        fallback = subprocess.run([str(WRAPPER), "--help"], env=fallback_env, text=True, capture_output=True, timeout=5)
        observe_stderr(self._testMethodName, fallback.stderr)
        self.assertEqual(fallback.returncode, 0, fallback.stderr)
        self.assertIn("--provider", fallback.stdout)

    def test_path_resolution_rejects_changed_core_scope(self):
        result = self.run_tcl(r'''
set calls {}
proc ::ngb::Cmd {state args} {
    lappend ::calls $args
    switch -- $args {
        {design info} {
            if {[llength $::calls] == 1} {return {result {moduleName soc_opt_demo sourceRevision 3}}}
            return {result {moduleName core_pipe sourceRevision 3 occurrence {rootModuleName soc_opt_demo occurrencePath u_other}}}
        }
        {hierarchy enter u_core} {return {result {moduleName core_pipe rootModuleName soc_opt_demo occurrencePath u_core}}}
        default {error "Unexpected command: $args"}
    }
}
if {![catch {qa_d2_show_path 0} message options] || [dict get $options -errorcode] ne {NGB QA_SCOPE_MISMATCH}} {
    error "A different occurrence of the same core must not supply path endpoints"
}
if {$calls ne {{design info} {hierarchy enter u_core} {design info}}} {error "Unexpected scope reads: $calls"}
''')
        self.assertEqual(result.stderr.count("ngb.warning"), 1)
        self.assertIn("operation qa.path.show code qa.path.show.failed", result.stderr)
        self.assertIn("error {name TclError", result.stderr)
        self.assertIn("stack", result.stderr)

    def test_owner_discards_entire_oversize_records_before_next_command(self):
        tail = json.dumps({"id": "tail", "op": "shutdown"})
        oversized = json.dumps({"id": "wide", "op": "shutdown", "padding": "界" * 6000}, ensure_ascii=False)
        shutdown = json.dumps({"id": "next", "op": "shutdown"})
        result = subprocess.run(["python3", "-B", str(PROVIDER), "--yosys", YOSYS], cwd=ROOT, env=self.env,
                                input=" " * 16385 + tail + "\n" + oversized + "\n" + shutdown + "\n",
                                encoding="utf-8", capture_output=True, timeout=6)
        self.assertEqual(result.returncode, 0, result.stderr)
        replies = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([(r["event"], r["id"]) for r in replies if r["event"] != "ready"],
                         [("control.failed", None), ("control.failed", None), ("control.completed", "next")])
        observe_stderr(self._testMethodName, result.stderr)
        diagnostics = [json.loads(line)["details"] for line in result.stderr.splitlines() if line.startswith("{")]
        self.assertEqual(len(diagnostics), 2)
        for details in diagnostics:
            self.assertEqual(details["operation"], "adapter.control")
            self.assertEqual(details["error"]["name"], "ValueError")
            self.assertTrue(details["error"]["stack"])
        self.assertNotIn(self.secret, result.stderr)

    def test_owner_eof_and_sigterm_reap_yosys(self):
        for shutdown in ("eof", "sigterm"):
            with self.subTest(shutdown=shutdown):
                child = subprocess.Popen(["python3", "-B", str(PROVIDER), "--yosys", YOSYS, "--rtl",
                                          str(ROOT / "examples/yosys_adapter/qa_scenario/soc_opt_demo.v"), "--top", "soc_opt_demo"],
                                         env=self.env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    ready = json.loads(child.stdout.readline())
                    self.assertEqual(ready["event"], "ready")
                    yosys_pids = Path("/proc", str(child.pid), "task", str(child.pid), "children").read_text().split()
                    child.stdin.write(json.dumps({"id": self.secret, "op": "trace-delay", "milliseconds": 3001}) + "\n")
                    child.stdin.flush()
                    rejected = json.loads(child.stdout.readline())
                    self.assertEqual(rejected["event"], "control.failed")
                    self.assertEqual(rejected["error"]["name"], "ValueError")
                    if shutdown == "eof":
                        child.stdin.close()
                    else:
                        child.send_signal(signal.SIGTERM)
                    self.assertEqual(child.wait(timeout=3), 0)
                    self.assertTrue(all(not alive(int(pid)) for pid in yosys_pids))
                    stderr = child.stderr.read()
                    observe_stderr(self._testMethodName, stderr)
                    self.assertNotIn(self.secret, stderr)
                    diagnostic = next(json.loads(line) for line in stderr.splitlines() if line.startswith("{"))
                    self.assertEqual(diagnostic["details"]["requestId"], "[redacted]")
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=3)
                    for stream in (child.stdin, child.stdout, child.stderr):
                        if stream and not stream.closed:
                            stream.close()

    def test_owner_correlates_duplicate_unknown_replies_and_wakes_on_eof(self):
        stub = self.directory / "owner_stub.py"
        stub.write_text('import json,sys\n'
                        'print(json.dumps({"event":"ready","port":1}),flush=True)\n'
                        'one=json.loads(sys.stdin.readline())\n'
                        'for event in [{"event":"control.started","id":one["id"]},'
                        '{"event":"control.completed","id":"unrelated","result":{}},'
                        '{"event":"control.completed","id":one["id"],"result":{"answer":1}},'
                        '{"event":"control.completed","id":one["id"],"result":{"answer":2}}]:'
                        '\n print(json.dumps(event),flush=True)\n'
                        'sys.stdin.readline()\n', encoding="utf-8")
        self.env["NGB_QA_STUB"] = str(stub)
        result = self.run_tcl(r'''
set channel [open [list | python3 -B $::env(NGB_QA_STUB) 2>@ stderr] r+]
::yosys_ngb_owner::Attach $channel
::yosys_ngb_owner::WaitReady $channel
set command {{"id":"one","op":"test","label":"🚀"}}
set padding [expr {16383 - [string length [encoding convertto utf-8 $command]]}]
set full "$command[string repeat { } $padding]"
foreach invalid [list "$full " "$command\n"] {
    if {![catch {::yosys_ngb_owner::Send $channel $invalid}]} {error "Invalid owner frame accepted"}
}
::yosys_ngb_owner::Send $channel $full
if {[dict get [::yosys_ngb_owner::Wait $channel one] result answer] != 1} {error "Duplicate reply replaced the real receipt"}
::yosys_ngb_owner::Send $channel {{"id":"two","op":"test"}}
if {![catch {::yosys_ngb_owner::Wait $channel two} message options] || [dict get $options -errorcode] ne {NGB OWNER_EOF}} {error "EOF did not wake its pending request"}
::yosys_ngb_owner::Close $channel
if {[dict size $::yosys_ngb_owner::requests]} {error "Owner requests leaked after EOF"}
''')
        self.assertEqual(result.stderr.count("code owner.unexpected-reply"), 2)

    def test_shell_sigkill_stops_gui_provider_and_yosys(self):
        script = self.directory / "parent_death.tcl"
        script.write_text('source $::env(NGB_QA_HELPER)\n'
                          'qa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY)\n'
                          'puts "OWNED [lindex [pid $::qa_provider_chan] 0] $::qa_state_file"\n'
                          'flush stdout\nvwait ::forever\n', encoding="utf-8")
        shell = subprocess.Popen([TCL, str(script)], env=self.env, cwd=ROOT, text=True,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 10
            owned = None
            lines = queue.Queue()
            def read_lines():
                for line in shell.stdout:
                    lines.put(line)
            threading.Thread(target=read_lines, daemon=True).start()
            while time.monotonic() < deadline:
                try:
                    line = lines.get(timeout=.1)
                except queue.Empty:
                    continue
                if line.startswith("OWNED "):
                    _, provider_pid, state_name = line.split()
                    owned = int(provider_pid), Path(state_name)
                    break
            self.assertIsNotNone(owned, "QA Shell did not publish its owned processes")
            provider_pid, state = owned
            ngb_pid = json.loads(state.read_text())["pid"]
            yosys_pids = Path("/proc", str(provider_pid), "task", str(provider_pid), "children").read_text().split()
            shell.kill()
            shell.wait(timeout=3)
            deadline = time.monotonic() + 3
            pids = [provider_pid, ngb_pid, *map(int, yosys_pids)]
            while time.monotonic() < deadline and (state.exists() or any(alive(pid) for pid in pids)):
                time.sleep(.025)
            self.assertFalse(state.exists())
            self.assertTrue(all(not alive(pid) for pid in pids))
            stderr = shell.stderr.read()
            observe_stderr(self._testMethodName, stderr)
            self.assertNotIn(self.secret, stderr)
        finally:
            if shell.poll() is None:
                shell.kill()
                shell.wait(timeout=3)
            shell.stdout.close()
            shell.stderr.close()


if __name__ == "__main__":
    unittest.main()
