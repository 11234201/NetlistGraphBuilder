"""Verify the shell launch lifecycle with a real Tcl interpreter and native ELF."""

import json
import os
from pathlib import Path
import re
import selectors
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[2]
BINARY = Path(sys.argv.pop(1) if len(sys.argv) > 1 else ROOT / "build/native/ngb").resolve()
TCL = os.environ.get("NGB_TCLSH", shutil.which("tclsh"))
sys.path.insert(0, str(ROOT / "tools/eda"))
from ngb_shell import Shell, ShellError


class ShellLifecycleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="ngb-shell-", dir=os.getcwd())
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.binary = self.root / "shared ngb"
        shutil.copy2(str(BINARY), str(self.binary))
        self.env = dict(os.environ, NGB_TEST_BINARY=str(self.binary), NGB_TEST_HELPER=str(ROOT / "tools/eda/ngb.tcl"),
                        NGB_LOG_DIR=str(self.root / "logs"), TMPDIR=str(self.root), USER="test-eda",
                        PATH="/nonexistent", SSH_CONNECTION="client 1000 host 22",
                        DISPLAY=":0")
        self.tcl = self.root / "shell.tcl"

    def run_tcl(self, script):
        self.tcl.write_text("source $::env(NGB_TEST_HELPER)\n" + script, encoding="utf-8")
        child = subprocess.run([TCL, str(self.tcl)], cwd=self.root, env=self.env,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", timeout=15)
        self.assertEqual(child.returncode, 0, child.stderr)
        return child.stdout

    def test_tcl_start_reuse_replace_and_failures(self):
        output = self.run_tcl(r"""
set bin $::env(NGB_TEST_BINARY)
if {![::ngb::Headless auto]} {error "SSH did not override desktop detection"}
unset ::env(SSH_CONNECTION) ::env(DISPLAY)
if {![::ngb::Headless auto]} {error "Linux without a display was not headless"}
set ::env(SSH_CONNECTION) test
set ::env(DISPLAY) :0
proc ::gui_start {} {return existing}
if {![catch {::ngb::ExportShellCommands} message options] ||
    [dict get $options -errorcode] ne {NGB COMMAND_EXISTS} || [::gui_start] ne "existing"} {
    error "Unsafe global command export"
}
rename ::gui_start {}
if {[llength [::ngb::ExportShellCommands]] != 7} {error "Missing shell commands"}
::ngb::ExportShellCommands
foreach input {2> | < &} {
    if {![catch {gui_start -binary $bin -netlist $input} message options] ||
        [dict get $options -errorcode] ne {NGB UNSAFE_ARGUMENT}} {
        error "Unsafe pipeline input accepted"
    }
}
set url [gui_start -binary $bin]
set state $::ngb::defaultState
if {$state ne [file join $::env(TMPDIR) "ngb-test-eda-[pid].state"]} {error "Wrong default state"}
set before [::ngb::Status $bin $state]
if {[gui_start] ne $url || [::ngb::Status $bin $state] ne $before} {
    error "Second start did not reuse the original session"
}
if {![catch {gui_start -replace 1 -netlist {missing netlist.v}} diagnostic options] ||
    [lindex [dict get $options -errorcode] 0] ne "CHILDSTATUS" ||
    [dict get $options -ngbdetails operation] ne "shell.start" ||
    [dict get $options -ngbdetails error message] ne $diagnostic ||
    ![string match {*missing netlist.v*} $diagnostic]} {
    error "Native startup failure lost its context: $diagnostic"
}
if {[::ngb::Status $bin $state] ne $before} {error "Failed replacement modified the current service"}
if {[gui_start -replace 1] eq $url || [::ngb::Status $bin $state] eq $before} {
    error "Explicit replacement reused the original session"
}
gui_stop
if {[file exists $state]} {error "State remains after gui_stop"}
puts "TCL_VERSION [info patchlevel]"
""")
        urls = re.findall(r"^Open workbench: (http://127\.0\.0\.1:[0-9]+/\S*#ngb=\w+)$", output, re.MULTILINE)
        self.assertEqual(len(urls), 3)
        self.assertEqual(urls[0], urls[1])
        self.assertNotEqual(urls[1], urls[2])
        self.assertIn("TCL_VERSION ", output)

    def test_tcl_sigkill_cleans_up_native_service(self):
        state = self.root / "abrupt.state"
        self.tcl.write_text(r"""
source $::env(NGB_TEST_HELPER)
::ngb::StartGui -binary $::env(NGB_TEST_BINARY) -state [lindex $argv 0]
flush stdout
vwait ::test_done
""", encoding="utf-8")
        with subprocess.Popen([TCL, str(self.tcl), str(state)], cwd=self.root, env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as parent:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(parent.stdout, selectors.EVENT_READ)
                    self.assertTrue(selector.select(10), "no startup result from Tcl")
                self.assertIn(b"Open workbench: http://127.0.0.1:", parent.stdout.readline())
                record = json.loads(state.read_text(encoding="utf-8"))
                private_dir = Path(record["control"]).parent
            finally:
                parent.kill()
                parent.wait(timeout=3)
        deadline = time.monotonic() + 3
        while (state.exists() or private_dir.exists()) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertFalse(state.exists())
        self.assertFalse(private_dir.exists())

    def test_python_native_reuse_replace_and_failure(self):
        state = self.root / "python.state"
        shell = Shell(self.binary, state)
        try:
            with self.assertRaisesRegex(ValueError, "Unsafe pipeline"):
                shell.start_gui(netlist="2>bad", headless=1)
            self.assertFalse(state.exists())
            with self.assertRaises(ShellError) as failed:
                shell.start_gui(netlist=self.root / "missing design.v", headless=1)
            self.assertEqual(failed.exception.operation, "shell.start")
            self.assertEqual(failed.exception.code, "START_FAILED")
            self.assertIn("missing design.v", str(failed.exception))
            self.assertEqual(failed.exception.__cause__.returncode, 2)
            self.assertFalse(state.exists())
            first = shell.gui_start(headless=1)
            original = state.read_bytes()
            self.assertEqual(shell.gui_start(headless=1), first)
            self.assertEqual(state.read_bytes(), original)
            self.assertNotEqual(shell.gui_start(replace=True, headless=1), first)
            self.assertNotEqual(state.read_bytes(), original)
        finally:
            if state.exists():
                shell.gui_stop()
        self.assertFalse(state.exists())


if __name__ == "__main__":
    unittest.main()
