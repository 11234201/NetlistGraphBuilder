"""Real parser attachment tests for the Python and Windows workbench."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from liberty_ir_job import resolve_runtime
from workbench_protocol import CommandError, Grammar
from workbench_server_files import WorkbenchFiles
from workbench_service import WorkbenchService

REPORT = "@module top\npoint at rt slack\ngate/Y 0.25 0.125 -0.125"
TIMING_JSON = json.dumps({"module": "top", "unit": "ps",
                          "paths": [{"id": "setup", "starts": ["in"], "ends": ["out"], "slack": -30}]})
GOLDEN = json.dumps({"kind": "netlist-layout-golden", "version": 3, "moduleName": "top",
                     "nodes": [{"id": "cell:gate", "x": 25, "y": -50, "width": 60, "height": 100}]})
CONFIG = json.dumps({"kind": "netlist-cell-config", "version": 1,
                     "cells": {"USER": {"gateKind": "BUF", "pins": {"X": "input", "Y": "output"}}}})


class Attachments(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name)
        self.log = Mock()
        self.log.contains.return_value = False
        files = WorkbenchFiles([home.name], str(self.root / "state"), str(self.root / "private"), self.log)
        self.host = WorkbenchService(Grammar(str(ROOT)), files, self.log, resolve_runtime(str(ROOT)))
        self.addCleanup(self.host.close)
        self.page = self.join()

    def join(self, version=1):
        return self.host.handle(dict(version=1, op="join", token=self.host.pair,
                                     fileIr=version), False)

    def issue(self, args, page=None):
        return self.host.handle(dict(version=1, op="command", argv=args, cwd=str(self.root),
                                     page=(page or self.page)["page"]), True)

    def send(self, op, **fields):
        return self.host.handle(dict(self.page, version=1, op=op, **fields), False)

    def queue(self, args):
        receipt = self.issue(args)
        self.assertEqual(receipt["status"], "queued", receipt)
        rid = receipt["requestId"]
        payload = self.send("poll")["job"]
        self.assertEqual(payload["id"], rid)
        self.assertEqual(payload["args"], [])
        self.assertNotIn("text", payload["opts"])
        files = self.send("inputs", id=rid)["files"]
        self.assertNotIn(str(self.root), json.dumps(files))
        self.send("grant", id=rid)
        return rid, files

    def read(self, rid, file, kind):
        self.assertEqual(set(file), {"name", "source"})
        source = file["source"]
        self.assertEqual(set(source), {"kind", "version", "id", "compressed", "size"} |
                         ({"serverRef"} if kind == "auto" else set()))
        self.assertEqual((source["kind"], source["version"], source["compressed"]), (kind, 1, False))
        for _ in range(20):
            reply = self.send("input-ir", id=rid, inputId=source["id"], index=0)
            if not reply.get("pending"):
                frame = reply["frame"]
                self.assertTrue(frame["done"])
                self.assertEqual((frame["kind"], frame["id"]), (kind, source["id"]))
                return frame["tokens"]
        self.fail("Missing attachment result")

    def test_explicit_file_and_inline_inputs(self):
        for verb, kind, text in [("timing open", "timing", REPORT), ("timing add", "timing", REPORT),
                                 ("golden load", "golden", GOLDEN), ("cell-config import", "cell-config", CONFIG)]:
            path = self.root / "附件.data"
            path.write_bytes(text.encode())
            for form in [[str(path)], ["--text", text]]:
                rid, files = self.queue(verb.split() + form)
                self.assertEqual(files[0]["source"]["size"], len(text.encode()))
                self.assertTrue(self.read(rid, files[0], kind))
                self.send("ack", id=rid, result={})

    def test_auto_detection_and_mixed_failure_preserve_remaining_inputs(self):
        cases = [("first." + ext, REPORT, "auto") for ext in ("timing", "RPT", "log", "sta")]
        cases.extend([("bad.json", "{", "auto"), ("time.json", TIMING_JSON, "auto"),
                      ("view.json", GOLDEN, "auto")])
        for name, text, _ in cases:
            (self.root / name).write_bytes(text.encode())
        rid, files = self.queue(["files", "import"] + [name for name, _, _ in cases])
        for file, (name, _, kind) in zip(files, cases):
            if name == "bad.json":
                with self.assertRaises(CommandError):
                    self.read(rid, file, kind)
            else:
                tokens = self.read(rid, file, kind)
                self.assertIn("golden" if name == "view.json" else "timing", tokens)
        self.log.write.assert_called_once()
        details = self.log.write.call_args[1]
        self.assertEqual(details["requestId"], rid)
        self.assertEqual(details["operation"], "input-ir")
        self.assertEqual(details["code"], "INPUT_PARSE_FAILED")
        self.assertTrue(details["inputDiagnostic"]["stack"])
        self.assertFalse(self.host.jobs[rid].finished)
        self.send("ack", id=rid, result={"partial": True})

    def test_capability_and_input_budgets_precede_delivery(self):
        for page in (self.join(0), self.join("1"), self.join(True)):
            for args in (["timing", "open", "a.rpt"], ["files", "import", "a.json"]):
                self.assertEqual(self.issue(args, page)["error"]["code"], "UNAVAILABLE")
        for name, size in [("large.rpt", 17), ("one.rpt", 16), ("two.json", 9)]:
            with (self.root / name).open("wb") as data:
                data.truncate(size * 1024 ** 2)
        for names in [["large.rpt"], ["one.rpt", "two.json"]]:
            reply = self.issue(["files", "import"] + names)
            self.assertEqual(reply["error"]["code"], "FILE_LIMIT")
            self.assertFalse(self.host.jobs[reply["requestId"]].sources)


if __name__ == "__main__":
    unittest.main()
