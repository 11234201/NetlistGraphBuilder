"""Startup v2 tests. Requires an absolute NGB_FILE_IR_RUNTIME or the packaged parser."""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

from workbench_attachment_ir import ROOT, CONFIG, REPORT
from liberty_ir_job import resolve_runtime
from workbench_protocol import CommandError, Grammar
from workbench_server_files import WorkbenchFiles
from workbench_startup_ir import StartupSnapshot


class StartupFiles(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.netlist = self.home / "design.v"
        self.netlist.write_bytes(b"// input-only marker\nmodule top(input x,output z); USER gate(.X(x),.Y(z)); endmodule")
        (self.home / "cells.json").write_bytes(CONFIG.encode())
        (self.home / "timing.rpt").write_bytes(REPORT.encode())
        self.logs = self.home / "logs"
        self.state = self.home / "state.json"
        self.command = [sys.executable, "-B", str(ROOT / "tools/serve.py")]
        self.env = dict(os.environ, NGB_LOG_DIR=str(self.logs))
        self.env.pop("TMPDIR", None)  # Keep the control socket under the platform path length limit.
        self.options = dict(env=self.env, cwd=self.home, stderr=subprocess.DEVNULL, stdout=subprocess.PIPE)

    def start_args(self, *args):
        return self.command + ["start", "--no-open", "--no-interactive", "--port", "0",
                               "--state-file", str(self.state), *args]

    def start(self, *args):
        process = subprocess.Popen(self.start_args(*args), **self.options)
        self.addCleanup(process.stdout.close)

        def stop():
            if process.poll() is not None:
                return
            try:
                # Reap concurrently so the stop command never sees a zombie.
                with ThreadPoolExecutor(1) as pool:
                    stopped = pool.submit(subprocess.run, self.command + ["stop", "--state-file", str(self.state)],
                                          check=True, timeout=10, **self.options)
                    self.assertEqual(process.wait(timeout=10), 0)
                    stopped.result(timeout=10)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
        self.addCleanup(stop)
        with ThreadPoolExecutor(1) as pool:
            try:
                line = pool.submit(process.stdout.readline).result(timeout=20)
            except Exception:
                process.kill()
                raise
        self.assertTrue(line, "Startup failed before ready")
        ready = json.loads(line)
        self.assertEqual(ready["event"], "ready")
        self.port = ready["port"]
        return ready

    def request(self, operation=None, origin=True, status=200, **fields):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            if operation:
                headers = {"Content-Type": "application/json"}
                if origin:
                    headers["Origin"] = "http://127.0.0.1:" + str(self.port)
                body = dict(version=1, op=operation, **fields)
                conn.request("POST", "/__ngb/workbench", json.dumps(body), headers)
            else:
                conn.request("GET", "/__ngb_startup__.json")
            response = conn.getresponse()
            self.assertEqual(response.status, status)
            return json.loads(response.read())
        finally:
            conn.close()

    def test_snapshot_requires_separate_startup_access_before_page_join(self):
        ready = self.start("--netlist", "design.v", "--module", "top", "--focus", "gate",
                           "--fanin-depth", "0", "--timing", "timing.rpt", "--cell-config", "cells.json")
        key = parse_qs(urlsplit(ready["url"]).fragment)["startupIr"][0]
        pair = parse_qs(urlsplit(ready["pairUrl"]).fragment)["ngb"][0]
        self.assertTrue(ready["pairUrl"].startswith(ready["url"] + "&ngb=") and len(key) >= 16)
        self.assertEqual(self.request(), {"version": 2})
        for request in [dict(token=pair, startupIr=1), dict(token=key), dict(token=key, startupIr=True),
                        dict(token=key, startupIr=1, origin=False)]:
            self.request("startup-open", status=403, **request)
        self.request("join", status=403, token=key)
        first = self.request("startup-open", startupIr=1, token=key)
        self.assertEqual(first["version"], 2)
        self.assertEqual(first["target"], {"module": "top", "focus": "gate", "faninDepth": 0})
        access = first["access"]
        self.assertTrue(access not in (key, pair))
        self.assertEqual(set(first["inputs"]), {"cellConfig", "netlist", "timing"})
        # A refresh receives the original prepared model, with no second disk read.
        self.netlist.unlink()
        second = self.request("startup-open", startupIr=1, token=key)
        self.assertTrue(second["access"] != access)
        for label, kind in (("netlist", "netlist"), ("timing", "timing"), ("cellConfig", "cell-config")):
            file = first["inputs"][label]
            self.assertEqual(set(file), {"name", "source"})
            source = file["source"]
            expected = {"kind", "version", "size", "id", "compressed"}
            if label == "netlist":
                expected.add("serverRef")
                self.assertTrue(source["id"] != source["serverRef"])
            self.assertEqual(set(source), expected)
            self.assertEqual((source["kind"], source["version"], source["compressed"]), (kind, 1, False))
            index = dict(inputId=source["id"], index=0)
            frame = self.request("startup-ir", access=access, **index)["frame"]
            self.assertEqual(frame["kind"], kind)
            self.assertEqual(frame["id"], source["id"])
            self.assertTrue(frame["done"])
            self.assertNotIn("input-only", json.dumps(frame))
            self.assertEqual(self.request("startup-ir", access=second["access"], **index)["frame"], frame)
        self.request("startup-ir", access=access, inputId=str(self.netlist), index=0, status=403)
        self.request("startup-ir", access=access, inputId=index["inputId"], index=True, status=403)
        self.request("startup-ir", access=key, status=403, **index)
        self.assertEqual(self.request("startup-close", access=access), {})
        self.request("startup-ir", access=access, status=403, **index)
        self.assertTrue(self.request("startup-ir", access=second["access"], **index)["frame"]["done"])
        self.request("startup-close", access=second["access"])
        records = self.state.read_text(encoding="utf8") + "".join(
            file.read_text(encoding="utf8") for file in self.logs.glob("*.jsonl"))
        for secret in (key, pair, access, second["access"], "input-only marker"):
            self.assertFalse(secret in records)

    def test_missing_parser_fails_closed_without_disabling_service_controls(self):
        missing = str(self.home / "missing")
        options = dict(self.options, stderr=subprocess.PIPE, env=dict(self.env, NGB_FILE_IR_RUNTIME=missing))
        result = subprocess.run(self.start_args(), timeout=10, **options)
        self.assertEqual(result.returncode, 2)
        self.assertIn(b"NGB_FILE_IR_RUNTIME", result.stderr)
        self.assertFalse(result.stdout or self.state.exists())
        failure, _ = [json.loads(line) for file in self.logs.glob("*.error.jsonl")
                      for line in file.read_text(encoding="utf8").splitlines()]
        self.assertEqual(failure["event"], "startup.failed")
        self.assertEqual(failure["details"]["code"], "FILE_IR_UNAVAILABLE")
        self.assertTrue(failure["details"]["error"]["stack"])
        self.start()
        self.env["NGB_FILE_IR_RUNTIME"] = missing  # Also exercises stop during cleanup.
        for args in [["status", "--state-file", str(self.state)],
                     ["cmd", "--state-file", str(self.state), "page", "list"], ["--help"]]:
            with self.subTest(args=args[:1]):
                result = subprocess.run(self.command + args, timeout=10, **self.options)
                self.assertEqual(result.returncode, 0)

    def test_invalid_startup_has_one_failure_no_ready_or_state(self):
        for kind, value, code in (("--module", "unknown", "startup.module-not-found"),
                                  ("--focus", "missing", "startup.focus-not-found"),
                                  ("--timing", "absent.rpt", "ENOENT")):
            previous = set(self.logs.glob("*.error.jsonl"))
            result = subprocess.run(self.start_args("--netlist", "design.v", kind, value), timeout=15, **self.options)
            self.assertEqual(result.returncode, 2)
            self.assertFalse(result.stdout or self.state.exists())
            failures = [json.loads(line) for file in set(self.logs.glob("*.error.jsonl")) - previous
                        for line in file.read_text(encoding="utf8").splitlines()]
            self.assertEqual([entry["event"] for entry in failures], ["startup.failed", "process.exit"])
            details = failures[0]["details"]
            self.assertEqual(details["operation"], "startup.parse")
            self.assertEqual(details["code"], code)
            self.assertTrue(details["error"]["stack"])
            if code.startswith("startup."):
                self.assertTrue(details["inputDiagnostic"]["stack"])

    def test_bad_replacement_cannot_stop_the_authorized_session(self):
        ready = self.start("--netlist", "design.v")
        contents = self.state.read_bytes()
        result = subprocess.run(self.start_args("--replace", "--netlist", "design.v", "--module", "missing"),
                                timeout=15, **self.options)
        self.assertEqual(result.returncode, 2)
        self.assertFalse(result.stdout)
        self.assertTrue(contents == self.state.read_bytes())
        key = parse_qs(urlsplit(ready["url"]).fragment)["startupIr"][0]
        self.assertEqual(self.request("startup-open", startupIr=1, token=key)["version"], 2)

    def test_no_startup_files_preserves_the_empty_manifest(self):
        ready = self.start()
        self.assertFalse(urlsplit(ready["url"]).fragment)
        self.assertEqual(self.request(), {"version": 1, "inputs": {}, "target": {}})
        result = self.request("startup-open", status=400, token="missing", startupIr=1)
        self.assertEqual(result["error"]["code"], "UNAVAILABLE")

    def snapshot(self, module="top", **paths):
        log = Mock()
        log.contains.return_value = False
        files = WorkbenchFiles([str(self.home)], str(self.state), str(self.logs), log)
        return StartupSnapshot(files, dict(netlist=str(self.netlist), **paths), dict(module=module),
                               resolve_runtime(str(ROOT)), Grammar(str(ROOT)).catalogue["inputTransfer"])

    def test_access_capacity_refresh_expiry_and_snapshot_release(self):
        startup = self.snapshot()
        request = dict(version=1, op="startup-open", token=startup.secret, startupIr=1)
        pages = [startup.handle(request)["access"] for _ in range(64)]
        self.assertEqual(len(set(pages)), 64)
        with self.assertRaises(CommandError) as busy:
            startup.handle(request)
        self.assertEqual(busy.exception.code, "QUEUE_FULL")
        startup.accesses[pages[0]] -= 46
        startup.handle(request)
        self.assertFalse(pages[0] in startup.accesses)
        startup.deadline -= 601
        with self.assertRaises(CommandError) as expired:
            startup.handle(request)
        self.assertEqual(expired.exception.code, "ACCESS_DENIED")
        for access in startup.accesses:
            startup.accesses[access] -= 46
        startup.expire()
        self.assertFalse(startup.frames or startup.accesses)

    def test_several_frames_can_be_retrieved_again_without_reopening_the_file(self):
        instances = ["USER u%d(.X(x),.Y(w%d));" % (index, index) for index in range(1200)]
        self.netlist.write_bytes(("module top(input x);" + "".join(instances) + "endmodule").encode())
        startup = self.snapshot()
        grant = startup.handle(dict(version=1, op="startup-open", token=startup.secret, startupIr=1))
        self.netlist.unlink()
        request = dict(version=1, op="startup-ir", access=grant["access"],
                       inputId=grant["inputs"]["netlist"]["source"]["id"])
        first = startup.handle(dict(request, index=0))
        self.assertFalse(first["frame"]["done"])
        self.assertEqual(startup.handle(dict(request, index=1))["frame"]["index"], 1)
        self.assertEqual(startup.handle(dict(request, index=0)), first)

    def test_source_limits_are_applied_before_parser_start(self):
        timing = self.home / "timing.rpt"
        with self.netlist.open("wb") as stream:
            stream.truncate(16 * 1024 ** 2)
        for size in (17 * 1024 ** 2, 8 * 1024 ** 2 + 1):
            with timing.open("wb") as stream:
                stream.truncate(size)
            with patch("workbench_startup_ir.FileIrPool") as pool:
                with self.assertRaises(CommandError) as failure:
                    self.snapshot(timing=str(timing))
                self.assertEqual(failure.exception.code, "FILE_LIMIT")
                pool.assert_not_called()

    def test_utf8_header_and_combined_snapshot_limit(self):
        for module, code in (("模" * 11000, "startup.module-not-found"), ("模" * 22000, "FILE_LIMIT")):
            with self.assertRaises(CommandError) as result:
                self.snapshot(module)
            self.assertEqual(result.exception.code, code)
        bytes_used = self.snapshot().used
        with patch("workbench_startup_ir.TOTAL_BYTES", bytes_used + 100):
            with self.assertRaises(CommandError) as limit:
                self.snapshot(timing=str(self.home / "timing.rpt"))
        self.assertEqual(limit.exception.code, "FILE_LIMIT")


if __name__ == "__main__":
    unittest.main()
