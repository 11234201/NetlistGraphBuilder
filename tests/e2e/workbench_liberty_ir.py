"""python3 -B tests/e2e/workbench_liberty_ir.py. Test the host with real child pipes."""
import gzip
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from zlib import adler32

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from liberty_ir_job import FRAME_BYTES, IDLE_SECONDS, MAX_WORKERS, resolve_runtime
from workbench_protocol import CommandError, Grammar
from workbench_server_files import WorkbenchFiles
from workbench_service import WorkbenchService


def fixture():
    if "--version" in sys.argv:
        print("ngb-file-ir/2")
        return
    message = json.loads(sys.stdin.buffer.readline())
    check = unittest.TestCase()
    check.assertEqual((message["kind"], message["version"]), ("liberty", 1))
    name = message["name"]

    def send(**packet):
        print(json.dumps(packet, separators=(",", ":")), flush=True)

    if name == "stall.lib":
        send(progress={"phase": "read", "bytes": 1, "retainedBytes": 1})
        time.sleep(30)
        return
    if name == "error.lib":
        send(error={"name": "SyntaxError", "code": "liberty.syntax-error", "message": "Bad syntax",
                    "line": 2, "column": 9, "stack": "at file:///hidden/src/parser/liberty_lexer.js:1:9",
                    "diagnostic": {"line": 6, "column": 1, "file": "/hidden/input", "source": "hidden"},
                    "cause": {"message": "Original error", "stack": "at ngb:/src/parser/liberty_parser.js:1:9"}})
        sys.exit(1)
    if name == "malformed.lib":
        print("x" * (FRAME_BYTES + 100))
        return

    def frame(index, tokens, done):
        payload = json.dumps(tokens, separators=(",", ":")).encode()
        header = dict(id=message["id"], kind="liberty", version=1, index=index, done=done, byteLength=len(payload))
        checksum = adler32(json.dumps(header, separators=(",", ":")).encode() + payload)
        send(frame=dict(header, checksum=checksum, tokens=tokens))
    # Fill stdout before touching a large stdin. Sequential pipe I/O would deadlock.
    frame(0, [["array", 9]] + ["z" * 16000] * 8, False)
    raw = sys.stdin.buffer.read()
    check.assertEqual(len(raw), message["size"])
    check.assertEqual(message["compressed"], name.endswith(".gz"))
    if message["compressed"]:
        raw = gzip.decompress(raw)
    frame(1, [len(raw), ["end"]], True)
    if name == "failed.lib":
        sys.exit(1)


class RemoteLibrary(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.log = Mock()
        self.log.contains.return_value = False
        files = WorkbenchFiles([str(self.root)], str(self.root / "state"), str(self.root / "private"), self.log)
        self.children = []
        popen = subprocess.Popen

        def launch(argv, **options):
            self.assertEqual(argv[0], sys.executable)
            child = popen([sys.executable, "-B", __file__, "--worker-fixture"] + argv[1:], **options)
            self.children.append(child)
            return child
        parser = patch("liberty_ir_job.subprocess.Popen", side_effect=launch)
        parser.start()
        self.addCleanup(parser.stop)
        self.service = WorkbenchService(Grammar(str(ROOT)), files, self.log, sys.executable)
        self.addCleanup(self.service.close)
        self.page = self.join(fileIr=1)
        self.assertEqual(self.page["fileInput"], "ir-v1")
        self.send("poll", context={"documentVersion": 3, "documentId": "netlist-test"})

    def join(self, **options):
        return self.service.handle(dict(version=1, op="join", token=self.service.pair, **options), False)

    def send(self, op, **fields):
        return self.service.handle(dict(self.page, version=1, op=op, **fields), False)

    def issue(self, *words, page=None):
        return self.service.handle(dict(version=1, op="command", argv=list(words), cwd=str(self.root),
                                        page=(page or self.page)["page"]), True)

    def begin(self, name, data=b"library(t){}"):
        (self.root / name).write_bytes(data)
        receipt = self.issue("files", "import", str(self.root / name))
        rid = receipt["requestId"]
        payload = self.send("poll")["job"]
        self.assertEqual(payload["args"], [])
        files = self.send("inputs", id=rid)["files"]
        self.assertNotIn(str(self.root), json.dumps([payload, files]))
        source = files[0]["source"]
        self.assertEqual(set(source), {"kind", "id", "version", "compressed", "size"})
        return dict(id=rid, inputId=source["id"])

    def read(self, fields, index):
        for _ in range(20):
            value = self.send("input-ir", index=index, **fields)
            if not value.get("pending"):
                return value["frame"]
        self.fail("IR result deadline exceeded")

    def failure(self, code, action):
        with self.assertRaises(CommandError) as raised:
            action()
        self.assertEqual(raised.exception.code, code)
        return raised.exception

    def test_offline_package_ignores_even_a_valid_development_override(self):
        app = str(self.root / "app")
        binary = self.root / "runtime" / ("ngb-file-ir.exe" if os.name == "nt" else "ngb-file-ir")
        with patch.dict(os.environ, NGB_FILE_IR_RUNTIME=sys.executable), patch("liberty_ir_job.subprocess.run") as run:
            run.return_value = Mock(returncode=0, stdout=b"ngb-file-ir/2\n")
            with self.assertRaisesRegex(ValueError, "bundled"):
                resolve_runtime(app, packaged=True)
            run.assert_not_called()
            binary.parent.mkdir()
            binary.touch(mode=0o700)
            self.assertEqual(resolve_runtime(app, packaged=True), str(binary))
            self.assertEqual(run.call_args[0][0], [str(binary), "--version"])

    def test_preflight_capability_filter_and_inline_redaction(self):
        with patch.dict(os.environ, NGB_FILE_IR_RUNTIME="relative"):
            with self.assertRaises(ValueError):
                resolve_runtime(str(self.root))
        with patch.dict(os.environ, NGB_FILE_IR_RUNTIME=sys.executable):
            self.assertEqual(resolve_runtime(str(self.root)), sys.executable)
            with patch("liberty_ir_job.subprocess.run", return_value=Mock(returncode=0, stdout=b"ngb-file-ir/1\n")):
                with self.assertRaises(ValueError):
                    resolve_runtime(str(self.root))
        for page in (self.join(), self.join(libertyIr=1, netlistIr=1, attachmentIr=1)):
            self.assertNotIn("fileInput", page)
            for words in [("liberty", "load", "t.lib"), ("design", "open", "n.v"), ("files", "import", "t.v")]:
                self.assertEqual(self.issue(*words, page=page)["error"]["code"], "UNAVAILABLE")
        missing = self.issue("liberty", "load", "private.lib")
        self.assertNotIn(str(self.root), json.dumps(missing))
        self.assertEqual(missing["error"]["code"], "ENOENT")
        text = "library(NOT_FOR_WIRE){}"
        rid = self.issue("liberty", "load", "--text", text, "--name", "folder/test.lib")["requestId"]
        payload = self.send("poll")["job"]
        info = self.send("inputs", id=rid)["files"][0]
        self.assertNotIn(text, json.dumps([payload, info]))
        self.assertEqual(info["name"], "test.lib")
        self.assertEqual(info["source"]["size"], len(text))

    def test_grant_transport_identity_retry_and_exact_bytes(self):
        for name, data, size in [("t.lib.gz", gzip.compress(b"abc"), 3), ("t.lib", b"X" * 2000003, 2000003)]:
            fields = self.begin(name, data)
            get = lambda: self.read(fields, 0)
            self.failure("INVALID_STATE", get)
            self.send("grant", id=fields["id"])
            self.failure("INVALID_STATE", lambda: self.send("input-chunk", offset=0, **fields))
            other = self.join(fileIr=1)
            self.failure("ACCESS_DENIED", lambda: self.service.handle(
                dict(other, version=1, op="input-ir", index=0, **fields), False))
            for invalid in (True, 2, -1, "0"):
                self.failure("INVALID_ARGUMENT", lambda: self.read(fields, invalid))
            self.assertFalse(get()["done"])
            self.assertEqual(get(), get())
            self.assertEqual(self.read(fields, 1)["tokens"][0], size)
            self.send("ack", id=fields["id"], result={})
            self.failure("INVALID_STATE", get)
        self.assertEqual(len(self.children), 2)
        self.assertTrue(all(child.returncode == 0 for child in self.children))

    def test_ack_releases_results_but_receipt_survives_ten_minutes(self):
        fields = self.begin("receipt.lib")
        rid = fields["id"]
        self.send("grant", id=rid)
        self.read(fields, 0)
        self.read(fields, 1)
        receipt = self.send("ack", id=rid, result={"loaded": True})
        self.failure("INVALID_STATE", lambda: self.read(fields, 0))
        completed = self.service.jobs[rid].at
        with patch("workbench_service.time.monotonic", return_value=completed + 600):
            self.assertEqual(self.issue("job", "status", rid), receipt)
        with patch("workbench_service.time.monotonic", return_value=completed + 600.001):
            self.failure("REQUEST_EXPIRED", lambda: self.issue("job", "status", rid))

    def test_disconnect_cancels_a_blocked_writer_and_reaps_child(self):
        fields = self.begin("stall.lib", b"x" * 2000003)
        self.send("grant", id=fields["id"])
        progress = self.send("input-ir", index=0, **fields)
        self.assertTrue(progress["pending"])
        self.send("leave")
        self.children[0].wait(timeout=3)
        self.assertEqual(self.service.jobs[fields["id"]].phase, "unknown")
        self.log.write.assert_not_called()

    def test_only_the_next_frame_demand_renews_a_transfer(self):
        fields = self.begin("stall.lib", b"x" * 2000003)
        self.send("grant", id=fields["id"])
        source = self.service.jobs[fields["id"]].sources[fields["inputId"]]
        self.assertIsNone(source.deadline)
        self.assertEqual(IDLE_SECONDS, 45)
        self.assertTrue(self.send("input-ir", index=0, **fields)["pending"])
        self.assertGreater(source.deadline, time.monotonic() + 40)
        with source.changed:
            source.deadline -= IDLE_SECONDS + 1
        self.send("pulse")
        self.children[0].wait(timeout=3)
        self.failure("INPUT_EXPIRED", lambda: self.read(fields, 0))
        self.assertTrue(self.send("ack", id=fields["id"], error={"code": "INPUT_EXPIRED"}))

    def test_late_change_rejected_before_last_frame_and_old_connection_revoked(self):
        fields = self.begin("late.lib")
        self.send("grant", id=fields["id"])
        source = self.service.jobs[fields["id"]].sources[fields["inputId"]]
        first = self.read(fields, 0)
        deadline = source.deadline
        self.assertEqual(self.read(fields, 0), first)
        self.assertEqual(deadline, source.deadline)
        with source.changed:
            self.assertTrue(source.changed.wait_for(lambda: source.ready and source.ready["done"], 3))
        (self.root / "late.lib").write_bytes(b"modified after parsing")
        self.failure("FILE_CHANGED", lambda: self.read(fields, 1))
        self.send("ack", id=fields["id"], error={"code": "FILE_CHANGED"})
        fields = self.begin("reload.lib")
        self.send("grant", id=fields["id"])
        connected = self.join(page=self.page["page"], resume=self.page["resume"], reload=True, fileIr=1)
        self.failure("PAGE_UNAVAILABLE", lambda: self.read(fields, 0))
        self.page = connected
        self.failure("INVALID_STATE", lambda: self.read(fields, 0))

    def test_busy_pool_does_not_spawn_or_keep_an_orphan_input(self):
        slots = self.service.ir_pool.slots
        for _ in range(MAX_WORKERS):
            self.assertTrue(slots.acquire(False))
            self.addCleanup(slots.release)
        fields = self.begin("busy.lib")
        self.send("grant", id=fields["id"])
        source = self.service.jobs[fields["id"]].sources[fields["inputId"]]
        self.failure("QUEUE_FULL", lambda: self.read(fields, 0))
        self.assertTrue(source.source.stream.closed)
        self.assertEqual(self.children, [])

    def test_malformed_results_file_change_and_nonzero_exit_never_publish(self):
        for name, code in (("malformed.lib", "INVALID_IR"), ("failed.lib", "INPUT_WORKER_EXIT"),
                           ("changed.lib", "FILE_CHANGED")):
            fields = self.begin(name)
            self.send("grant", id=fields["id"])
            if name == "changed.lib":
                (self.root / name).write_bytes(b"modified")
            def consume():
                self.assertFalse(self.read(fields, 0)["done"])
                self.read(fields, 1)
            self.failure(code, consume)
            self.send("ack", id=fields["id"], error={"code": code})

    def test_parser_error_is_bounded_scoped_and_reported_once(self):
        fields = self.begin("error.lib")
        self.send("grant", id=fields["id"])
        err = self.failure("liberty.syntax-error", lambda: self.read(fields, 0))
        diagnostic = err.details["inputDiagnostic"]
        self.assertEqual(diagnostic["line"], 2)
        self.assertEqual(diagnostic["column"], 9)
        self.assertEqual(diagnostic["diagnostic"], {"line": 6, "column": 1})
        self.assertIn("liberty_lexer.js:1:9", diagnostic["stack"])
        self.assertNotIn("hidden", json.dumps(diagnostic))
        self.assertEqual(diagnostic["cause"]["message"], "Original error")
        self.failure("ACCESS_DENIED", lambda: self.read(fields, 0))
        self.log.write.assert_called_once()
        details = self.log.write.call_args[1]
        self.assertEqual(details["page"], self.page["page"])
        self.assertEqual(details["requestId"], fields["id"])
        self.assertEqual(details["documentVersion"], 3)
        self.assertEqual(details["operation"], "input-ir")
        self.assertEqual(details["inputDiagnostic"], diagnostic)
        self.assertIs(details["error"], err)

    def test_log_failure_does_not_hide_a_failed_import(self):
        self.log.write.side_effect = OSError("offline")
        self.assertEqual(self.issue("liberty", "load", "missing.lib")["error"]["code"], "ENOENT")
        fields = self.begin("error.lib")
        self.send("grant", id=fields["id"])
        self.failure("liberty.syntax-error", lambda: self.read(fields, 0))
        self.assertFalse(self.service.jobs[fields["id"]].sources)


if __name__ == "__main__":
    if "--worker-fixture" in sys.argv:
        fixture()
    else:
        unittest.main()
