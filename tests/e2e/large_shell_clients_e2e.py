"""Exercise Shell HTTP, rejection and replay over real loopback sockets."""
from contextlib import redirect_stdout, redirect_stderr
import http.client
import http.server
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit, parse_qs

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/eda"))
from ngb_shell import Shell, ShellError


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body, status=200):
        self.send_response(status)
        if status == 302:
            self.send_header("Location", "/unexpected")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authenticated(self):
        if self.headers.get("Authorization") == "Bearer fixture-session":
            return True
        self.reply(b"{}", 403)
        return False

    def do_POST(self):
        if not self.authenticated():
            return
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.commands.append((self.path, req))
        response = dict(version=1, requestId="req1", status="committed" if req["op"] == "status" else "queued")
        if req.get("id") == "stalled":
            self.server.release.wait(3)
        elif req.get("argv", [])[:2] == ["selection", "get"]:
            self.reply(json.dumps(dict(response, status="committed", result=dict(selection={"kind": "cell"}))).encode())
        elif req.get("id") in ("cancelled", "other-job"):
            self.reply(json.dumps(dict(version=1, status="cancelled", requestId="cancelled",
                                       error=dict(code="CANCELLED", message="Superseded"))).encode())
        elif "broken" in req.get("argv", []):
            self.reply(b'{"version":1,"error":false}')
        elif "redirect" in req.get("argv", []):
            self.reply(json.dumps(response).encode(), 302)
        else:
            self.reply(json.dumps(response).encode())

    def do_GET(self):
        if not self.authenticated():
            return
        self.server.replays.append(self.headers.get("Last-Event-ID"))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.server.ready.wait(3)
        initial = len(self.server.replays) == 1
        for seq, kind in ([(1, "page.connected")] if initial else
                          [(1, "page.connected"), (2, "job.completed"), (3, "selection.changed")]):
            event = dict(eventId=seq, type=kind, topic=kind.split(".")[0], pageId="p1")
            if seq == 3:
                event.update(objectRef=dict(kind="cell", localId="cell:x"),
                             sourceScope=dict(reference=dict(canonicalId="x[0]/leaf")))
            frame = "id: %d\nevent: %s\ndata: %s\n\n" % (seq, kind, json.dumps(event))
            self.wfile.write(frame.encode())
        self.wfile.flush()
        if not initial:
            if self.server.invalid_frame.wait(2):
                # The two sequence numbers disagree. Do not poison the
                # Last-Event-ID cursor or serve the stale cached selection.
                self.wfile.write(b'id: 4\nevent: selection.changed\ndata: {"type":"selection.changed",'
                                 b'"topic":"selection","eventId":90,"pageId":"p1","objectRef":null}\n\n')
                self.wfile.flush()
            self.server.release.wait(6)


class ShellClients(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.replays, self.server.commands = [], []
        self.server.ready, self.server.release = threading.Event(), threading.Event()
        self.server.invalid_frame = threading.Event()
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.release.set)
        self.shell = Shell(binary=sys.executable)
        self.shell._url = "http://127.0.0.1:%d/#ngb=fixture-session" % self.server.server_port
        self.addCleanup(self.shell.close_events)

    def test_command_no_subprocess_and_rejection_without_resubmission(self):
        with patch("subprocess.run", side_effect=AssertionError("unexpected launcher")):
            req = self.shell.gui_focus("reg[0]", fanin=0, fanout=1, async_mode=True)
            self.assertEqual(self.shell.wait_job(req)["status"], "committed")
            for name in ("broken", "redirect", "|bad"):
                with self.assertRaises(ShellError) as failure:
                    self.shell.gui_focus(name)
                exc = failure.exception
                self.assertEqual(exc.operation, "shell.fast-cmd")
                self.assertEqual(exc.code, "UNSAFE_ARGUMENT" if name == "|bad" else "INVALID_RECEIPT")
                self.assertNotIn("fixture-session", str(exc))
            for name, code in (("other-job", "INVALID_RECEIPT"), ("cancelled", "CANCELLED")):
                with self.assertRaises(ShellError) as failure:
                    self.shell.wait_job(name)
                self.assertEqual((failure.exception.operation, failure.exception.code), ("shell.fast-cmd", code))
            self.assertEqual(len(self.server.commands), 6)
            self.assertTrue(all(path == "/api/workbench/command" for path, _ in self.server.commands))

    def test_status_timeout_is_not_reported_as_transport_failure(self):
        with self.assertRaises(ShellError) as failure:
            self.shell.wait_job("stalled", timeout_ms=150)
        self.assertEqual((failure.exception.operation, failure.exception.code), ("shell.fast-cmd", "WAIT_TIMEOUT"))
        self.assertIsInstance(failure.exception.__cause__, socket.timeout)
        self.assertEqual(self.shell.wait_job("req1")["status"], "committed")
        self.assertEqual([body["id"] for _, body in self.server.commands], ["stalled", "req1"])

    def test_malformed_selection_is_a_structured_failure(self):
        with self.assertRaises(ShellError) as failure:
            self.shell.gui_get_selection()
        self.assertEqual((failure.exception.operation, failure.exception.code), ("shell.fast-cmd", "INVALID_RECEIPT"))
        self.assertIsNotNone(failure.exception.__cause__)
        self.assertEqual(len(self.server.commands), 1)

    def test_synchronous_deferred_preserves_already_terminal_receipt(self):
        shell = Shell(binary=sys.executable, state="fixture.state")
        receipt = dict(version=1, requestId="job1", status="partial", result={"reason": "limit"})
        reply = subprocess.CompletedProcess([], 0, json.dumps(receipt), "")
        with patch.object(shell, "_invoke", return_value=reply) as invoke:
            self.assertEqual(shell.gui_focus("reg", deferred=True, async_mode=False), receipt)
            invoke.assert_called_once()

    def test_python_sse_replay_and_selection_copy(self):
        events, delivered = [], threading.Event()

        def receive(event):
            events.append(event["eventId"])
            if event["topic"] == "job":
                raise RuntimeError("callback fixture")
            if event["topic"] == "selection":
                event["objectRef"].clear()
                delivered.set()

        self.shell.on_page(receive)
        self.shell.on_selection(receive)
        self.shell.on_job(receive)
        self.server.ready.set()
        self.assertTrue(delivered.wait(6))
        self.assertEqual(events, [1, 2, 3])
        self.assertEqual(self.server.replays, [None, "1"])
        self.assertEqual(self.shell.gui_get_selection(type="instance", cached=True), ["x[0]/leaf"])
        self.assertEqual(self.shell.event_error.code, "events.callback-failed")
        self.assertIsInstance(self.shell.event_error.__cause__, RuntimeError)
        self.server.invalid_frame.set()
        deadline = time.monotonic() + 2
        while self.shell.event_error.code != "events.disconnected":
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)
        self.assertEqual(events, [1, 2, 3])
        self.assertEqual(self.shell.gui_get_selection(cached=True), [])
        self.assertIsInstance(self.shell.event_error.__cause__, ValueError)
        reader = self.shell._reader
        self.shell.close_events()
        self.assertFalse(reader.is_alive())
        self.assertEqual(self.shell.gui_get_selection(cached=True), [])
        self.assertFalse(self.server.commands)

    def test_python_callback_cannot_poison_replacement_reader(self):
        delivered = threading.Event()

        def rejoin(_):
            self.shell.close_events()
            self.shell.on_selection(lambda _: delivered.set())
            raise RuntimeError("retired reader")

        self.shell.on_page(rejoin)
        first = self.shell._reader
        self.server.ready.set()
        self.assertTrue(delivered.wait(5))
        first.join(timeout=2)
        self.assertFalse(first.is_alive())
        self.assertIsNone(self.shell.event_error)
        self.assertEqual(self.server.replays, [None, None])
        self.assertEqual(self.shell.gui_get_selection(cached=True), ["x[0]/leaf"])

    def run_tcl(self, body):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "check.tcl"
            script.write_text(r'''
source tools/eda/ngb.tcl
set st [file normalize fixture.state]
set ::ngb::defaultState $st
dict set ::ngb::sessions $st pairUrl "http://127.0.0.1:$::env(NGB_TEST_PORT)/#ngb=fixture-session"
''' + body, encoding="utf-8")
            run = subprocess.run([os.environ.get("NGB_TCLSH", "tclsh"), str(script)], cwd=ROOT, timeout=10,
                                 env=dict(os.environ, NGB_TEST_PORT=str(self.server.server_port)), capture_output=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertNotIn(b"fixture-session", run.stdout + run.stderr)
            return run

    def test_tcl_callback_cannot_disconnect_replacement_reader(self):
        self.server.ready.set()
        run = self.run_tcl(r'''
proc selected {event} {set ::done selected}
proc rejoin {event} {
    ::ngb::OffPage $::st
    ::ngb::OnSelection $::st selected
    error "retired reader"
}
::ngb::OnPage $st rejoin
after 4000 {set ::done timeout}
vwait ::done
if {$::done ne "selected" || [lindex [::ngb::gui_get_selection -cached] 0] ne {x[0]/leaf}} {
    error "Lost replacement selection"
}
::ngb::CloseEvents $st
''')
        self.assertNotIn(b"ngb.warning", run.stderr)
        self.assertEqual(self.server.replays, [None, None])

    def test_tcl_fast_receipt_and_rejection(self):
        self.run_tcl(r'''
set reply [::ngb::FastCmd $st focus replace {x[0]} --async --supersede]
if {[dict get $reply requestId] ne "req1"} {error "No request id"}
if {[dict get [::ngb::WaitJob req1 3000 $st] status] ne "committed"} {error "No final receipt"}
foreach {id expected} {other-job INVALID_RECEIPT cancelled CANCELLED} {
    if {![catch {::ngb::WaitJob $id 3000 $st} message options] ||
        [dict get $options -errorcode] ne [list NGB $expected] ||
        [dict get $options -ngbdetails operation] ne "shell.fast-cmd"} {error "Invalid error correlation"}
}
foreach name {broken redirect} {
    if {![catch {::ngb::FastCmd $st focus replace $name --async} message options] ||
        [dict get $options -errorcode] ne {NGB INVALID_RECEIPT} ||
        [dict get $options -ngbdetails operation] ne "shell.fast-cmd"} {error "Rejected response accepted"}
}
''')
        self.assertEqual(len(self.server.commands), 6)

    def test_state_only_invalid_receipt(self):
        shell = Shell(binary=sys.executable, state="fixture.state")
        for text in ("[]", "{}", '{"version":1,"error":false}', '{"version":1,"status":"queued"}',
                     '{"version":1,"status":"committed"}', '{"version":1,"status":"queued","requestId":""}',
                     '{"version":1,"version":1,"status":"committed","requestId":"x"}'):
            with patch.object(shell, "_invoke", return_value=subprocess.CompletedProcess([], 0, text, "")):
                with self.assertRaises(ShellError) as failure:
                    shell.gui_focus("x", async_mode=True)
            self.assertEqual((failure.exception.operation, failure.exception.code), ("shell.cmd", "INVALID_RECEIPT"))

    def test_tcl_relative_state_wait_selection_and_sync_deferred(self):
        self.run_tcl(r'''
if {[dict get [::ngb::WaitJob req1 3000 fixture.state] status] ne "committed"} {error "Wrong receipt"}
if {![catch {::ngb::gui_get_selection} message options] ||
    [dict get $options -errorcode] ne {NGB INVALID_RECEIPT} ||
    [dict get $options -ngbdetails operation] ne "shell.fast-cmd"} {error "Untyped invalid selection"}
if {![catch {::ngb::WaitJob stalled 150 $st} message options] ||
    [dict get $options -errorcode] ne {NGB WAIT_TIMEOUT} ||
    [array size ::ngb::pending] || [array size ::ngb::replies]} {error "Unclean wait timeout"}
dict unset ::ngb::sessions $st
rename ::ngb::Cmd ::ngb::savedCmd
set calls 0
proc ::ngb::Cmd {state args} {incr ::calls; return {version 1 requestId job1 status partial}}
set reply [::ngb::gui_focus reg -wait -deferred]
if {[dict get $reply status] ne "partial" || $calls != 1} {error "Terminal receipt was fetched again"}
''')
        self.assertEqual(len(self.server.commands), 3)


@unittest.skipUnless(sys.platform.startswith("linux"), "Managed Python launcher runs on Linux")
class ManagedShell(unittest.TestCase):
    def test_submit_before_join_then_read_events_and_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            shell = Shell(binary=os.environ.get("NGB_NATIVE_BINARY") or ROOT / "ngb", state=Path(folder) / "p.state")
            diagnostics = io.StringIO()
            with patch.dict(os.environ, NGB_LOG_DIR=folder), redirect_stdout(io.StringIO()), redirect_stderr(diagnostics):
                url = urlsplit(shell.gui_start(headless=1))
            token = parse_qs(url.fragment)["ngb"][0]
            self.assertNotIn(token, diagnostics.getvalue())

            def post(**fields):
                client = http.client.HTTPConnection("127.0.0.1", url.port, timeout=4)
                try:
                    client.request("POST", "/__ngb/workbench", json.dumps(dict(version=1, **fields)),
                                   {"Content-Type": "application/json", "Origin": "http://" + url.netloc})
                    with client.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        return json.load(response)
                finally:
                    client.close()

            try:
                req = shell.gui_focus("reg[3]", fanin=2, fanout=0, deferred=True, async_mode=True)
                identity = post(op="join", token=token, cancelLane=True)
                auth = dict(page=identity["page"], connection=identity["connection"])
                events = []
                callback = lambda item: events.append((item["type"], item.get("requestId")))
                shell.on_job(callback)
                shell.on_page(callback)
                shell.on_selection(callback)
                deadline = time.monotonic() + 5
                while not post(op="events-status", **auth)["eventsSubscribed"]:
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.02)
                context = dict(documentVersion=1, mode="Single", moduleName="cpu")
                post(op="context-update", context=context, **auth)
                job = post(op="poll", lane="work", context=context, **auth)["job"]
                self.assertEqual(job["id"], req)
                self.assertEqual([job["opts"][k] for k in ("fanin", "fanout")], ["2", "0"])
                self.assertTrue(post(op="grant", id=req, context=context, **auth)["granted"])
                post(op="ack", id=req, context=context, result={"mode": "focused"}, **auth)
                self.assertEqual(shell.wait_job(req)["status"], "committed")
                post(op="events-publish", event=dict(topic="selection", side=None, documentRevision=1,
                     occurrencePath=[], objectRef=dict(kind="cell", localId="reg[3]")), **auth)
                while not shell.gui_get_selection(cached=True):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.02)
                self.assertEqual(shell.gui_get_selection(cached=True), ["reg[3]"])
                self.assertIn(("job.completed", req), events)
                self.assertIn(("page.context", None), events)
                post(op="leave", **auth)
            finally:
                shell.gui_stop()
            self.assertFalse(shell.state.exists())


if __name__ == "__main__":
    unittest.main()
