"""Exercise the dependency-free Tcl SSE reader against a real loopback socket."""
import http.server
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import urlsplit, parse_qs
from urllib.request import Request, urlopen

from acceptance_diagnostics import log_dir, observe_stderr

ROOT = Path(__file__).resolve().parents[2]
TCL = os.environ.get("NGB_TCLSH", shutil.which("tclsh"))


class EventHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.requests.append(dict(self.headers))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Connection", "close")
        self.end_headers()
        count = len(self.server.requests)
        if self.server.malformed:
            self.wfile.write(b'event: selection.changed\ndata: {broken}\n\n')
        else:
            for event_id in ([1] if count == 1 and not self.server.callback_test else [1, 2]):
                event = dict(eventId=event_id, topic="selection", type="selection.changed", sessionId="public-session",
                             pageId="p1", side="B", documentRevision=4, occurrencePath=["u0", "escaped/name"],
                             objectRef=dict(kind="net", localId="a[7:4]", displayName='escaped \\"name;[set ::pwned 1]'))
                frame = "id: %d\nevent: selection.changed\ndata: %s\n\n" % (event_id, json.dumps(event))
                self.wfile.write(frame.encode("utf-8"))
        self.wfile.flush()
        if count > 1 or self.server.malformed or self.server.callback_test:
            time.sleep(0.3)
        self.close_connection = True


@unittest.skipUnless(TCL, "Tcl interpreter unavailable")
class SelectionTclTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="ngb-selection-tcl-")
        self.addCleanup(self.temp.cleanup)
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), EventHandler)
        self.server.daemon_threads = True
        self.server.requests = []
        self.server.malformed = False
        self.server.callback_test = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def run_tcl(self, script):
        path = Path(self.temp.name) / "test.tcl"
        path.write_text("source $::env(NGB_TEST_HELPER)\n" + script, encoding="utf-8")
        env = dict(os.environ, NGB_TEST_HELPER=str(ROOT / "tools/eda/ngb.tcl"),
                   NGB_TEST_PORT=str(self.server.server_port), NGB_TEST_STATE=str(Path(self.temp.name) / "test.state"))
        result = subprocess.run([TCL, str(path)], env=env, encoding="utf-8", stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=8)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("test-pair-token", result.stderr)
        observe_stderr(self._testMethodName, result.stderr)
        return result

    def test_nonblocking_callback_reconnect_replay_and_release(self):
        result = self.run_tcl(r'''
set state [file normalize $::env(NGB_TEST_STATE)]
if {![catch {::ngb::OnSelection $state callback} message options] ||
    [dict get $options -errorcode] ne {NGB EVENT_SESSION_REQUIRED}} {error "Missing managed-session check"}
dict set ::ngb::sessions $state pairUrl "http://127.0.0.1:$::env(NGB_TEST_PORT)/#ngb=test-pair-token"
set count 0
set ticks 0
set ::pwned 0
proc tick {} {incr ::ticks; set ::tickTimer [after 20 tick]}
proc callback {event} {
    incr ::count
    if {[dict get $event eventId] != $::count || [dict get $event side] ne "B" ||
        [dict get $event objectRef localId] ne {a[7:4]} ||
        [dict get $event occurrencePath] ne {u0 escaped/name}} {error "Lost event identity or replay duplicated"}
    if {$::pwned} {error "Event text was evaluated"}
    if {$::count == 2} {
        ::ngb::OffSelection $::state
        ::ngb::OffSelection $::state
        after 50 {set ::done 1}
    }
}
tick
::ngb::OnSelection $state callback
set timeout [after 5000 {set ::done timeout}]
vwait ::done
after cancel $timeout
after cancel $::tickTimer
if {$::done ne "1" || $count != 2 || $ticks < 20 || [dict size $::ngb::selectionStreams]} {
    error "SSE blocked the shell, failed to reconnect, or leaked a handle: $::done/$count/$ticks"
}
puts passed
''')
        self.assertIn("passed", result.stdout)
        self.assertGreaterEqual(len(self.server.requests), 2)
        self.assertEqual(self.server.requests[0].get("Authorization"), "Bearer test-pair-token")
        self.assertEqual(self.server.requests[1].get("Last-Event-ID"), "1")

    def test_invalid_json_diagnostic_and_idempotent_cleanup(self):
        self.server.malformed = True
        self.run_tcl(r'''
set state [file normalize $::env(NGB_TEST_STATE)]
dict set ::ngb::sessions $state pairUrl "http://127.0.0.1:$::env(NGB_TEST_PORT)/#ngb=test-pair-token"
foreach value {{"a":1,} {"constructor":1} {"a":[1,]} {"a":01} {"a":"\q"}} {
    if {![catch {::ngb::DecodeEventJson "\{$value\}"}]} {error "Malformed JSON accepted"}
}
::ngb::OnSelection $state {error should-not-be-called}
after 200 {set ::done 1}
vwait ::done
::ngb::OffSelection $state
::ngb::OffSelection $state
if {[dict size $::ngb::selectionStreams] || ![dict exists $::ngb::selectionErrors $state]} {error "Missing failure or cleanup"}
set details [dict get $::ngb::selectionErrors $state]
if {[dict get $details operation] ne "workbench.events" || [dict get $details code] ne "events.disconnected" ||
    ![dict exists $details error stack]} {error "Missing structured original failure"}
''')

    @unittest.skipUnless(os.environ.get("NGB_NATIVE_BINARY"), "Native launcher not requested")
    def test_native_managed_session_callback(self):
        path = Path(self.temp.name) / "native.tcl"
        state = Path(self.temp.name) / "native.state"
        path.write_text(r'''
source $::env(NGB_TEST_HELPER)
set state [file normalize $::env(NGB_TEST_STATE)]
set url [::ngb::StartGui -binary $::env(NGB_NATIVE_BINARY) -state $state -headless 1]
proc selected {event} {
    if {[dict get $event side] ne "B" || [dict get $event documentRevision] != 4 ||
        [dict get $event objectRef localId] ne {a[7:4]}} {error "Native event context missing"}
    set ::done 1
}
::ngb::OnSelection $state selected
puts "NATIVE_READY $url"
flush stdout
set timeout [after 5000 {set ::done timeout}]
vwait ::done
after cancel $timeout
::ngb::OffSelection $state
::ngb::gui_stop
if {$::done ne "1"} {error "Native selection callback timed out"}
puts NATIVE_PASSED
''', encoding="utf-8")
        env = dict(os.environ, NGB_TEST_HELPER=str(ROOT / "tools/eda/ngb.tcl"), NGB_TEST_STATE=str(state),
                   NGB_LOG_DIR=log_dir(self._testMethodName, Path(self.temp.name) / "native_logs"))
        child = subprocess.Popen([TCL, str(path)], env=env, encoding="utf-8", stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            ready = ""
            lines = queue.Queue()
            def read_lines():
                for line in child.stdout:
                    lines.put(line)
            reader = threading.Thread(target=read_lines, daemon=True)
            reader.start()
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline:
                try:
                    line = lines.get(timeout=0.1)
                except queue.Empty:
                    continue
                if line.startswith("NATIVE_READY "):
                    ready = line[len("NATIVE_READY "):].strip()
                    break
            self.assertTrue(ready, "Native Tcl session did not start")
            parsed = urlsplit(ready)
            token = parse_qs(parsed.fragment)["ngb"][0]
            def post(body):
                request = Request("http://127.0.0.1:%d/__ngb/workbench" % parsed.port,
                                  data=json.dumps(dict(version=1, **body)).encode(),
                                  headers={"Content-Type":"application/json", "Origin":"http://127.0.0.1:%d" % parsed.port})
                with urlopen(request, timeout=3) as response:
                    return json.load(response)
            identity = post(dict(op="join", token=token))
            auth = dict(page=identity["page"], connection=identity["connection"])
            deadline = time.monotonic() + 3
            while not post(dict(auth, op="events-status"))["eventsSubscribed"]:
                self.assertLess(time.monotonic(), deadline, "Tcl subscription did not connect")
                time.sleep(0.02)
            receipt = post(dict(auth, op="events-publish", event=dict(topic="selection", side="B", documentRevision=4,
                           objectRef=dict(kind="net", localId="a[7:4]"), occurrencePath=["u0"])))
            self.assertTrue(receipt["eventsSubscribed"])
            child.wait(timeout=6)
            reader.join(timeout=1)
            output = "".join(list(lines.queue))
            error = child.stderr.read()
            observe_stderr(self._testMethodName, error)
            self.assertEqual(child.returncode, 0, error)
            self.assertIn("NATIVE_PASSED", output)
            self.assertNotIn(token, error)
            self.assertFalse(state.exists())
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=3)
            child.stdout.close()
            child.stderr.close()

    def test_callback_failure_keeps_stream_and_deduplicates_diagnostics(self):
        self.server.callback_test = True
        result = self.run_tcl(r'''
set state [file normalize $::env(NGB_TEST_STATE)]
dict set ::ngb::sessions $state pairUrl "http://127.0.0.1:$::env(NGB_TEST_PORT)/#ngb=test-pair-token"
set calls 0
proc badCallback {event} {incr ::calls; error "bad callback test-pair-token"}
::ngb::OnSelection $state badCallback
after 150 {set ::done 1}
vwait ::done
if {$calls != 2 || ![dict exists $::ngb::selectionStreams $state channel] ||
    [dict exists $::ngb::selectionStreams $state timer]} {error "Callback failure disconnected or stopped events"}
if {[dict get $::ngb::selectionErrors $state code] ne "events.callback-failed"} {error "Callback error misclassified"}
::ngb::OffSelection $state
''')
        self.assertEqual(result.stderr.count("ngb.warning"), 1)
        self.assertIn("events.callback-failed", result.stderr)


if __name__ == "__main__":
    unittest.main()
