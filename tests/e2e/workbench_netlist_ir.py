"""Python/Windows workbench contract. Set NGB_FILE_IR_RUNTIME to a built ngb-file-ir."""
import gzip
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from liberty_ir_job import IDLE_SECONDS, resolve_runtime
from workbench_protocol import CommandError, Grammar
from workbench_server_files import WorkbenchFiles
from workbench_service import WorkbenchService

DESIGN = "// input-only 标记\nmodule probe(input x, output z); assign z = x; endmodule"


class NetlistIR(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runtime = resolve_runtime(str(ROOT))

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        home = Path(temporary.name)
        self.root = home / "browse"
        self.root.mkdir()
        self.file = self.root / "same.sv"
        self.file.write_bytes(DESIGN.encode())
        self.log = Mock()
        self.log.contains.return_value = False
        self.files = WorkbenchFiles([str(self.root)], str(home / "state"), str(home / "private"), self.log)
        self.host = WorkbenchService(Grammar(str(ROOT)), self.files, self.log, self.runtime)
        self.addCleanup(self.host.close)
        self.page = self.join()
        self.assertEqual(self.page["fileInput"], "ir-v1")
        self.owner = self.host.pages[self.page["page"]]

    def join(self, **options):
        body = dict(version=1, op="join", token=self.host.pair, fileIr=1)
        body.update(options)
        return self.host.handle(body, False)

    def reload(self):
        self.page = self.join(page=self.page["page"], resume=self.page["resume"], reload=True)

    def send(self, op, who=None, **fields):
        return self.host.handle(dict(who or self.page, version=1, op=op, **fields), False)

    def issue(self, *argv, who=None):
        return self.host.handle(dict(version=1, op="command", argv=list(argv), cwd=str(self.root),
                                     page=(who or self.page)["page"]), True)

    def error(self, code, op, **fields):
        with self.assertRaises(CommandError) as raised:
            self.send(op, **fields)
        self.assertEqual(raised.exception.code, code)
        return raised.exception

    def queued(self, *args):
        receipt = self.issue(*args)
        self.assertEqual(receipt["status"], "queued", receipt)
        rid = receipt["requestId"]
        payload = self.send("poll")["job"]
        self.assertEqual(payload["id"], rid)
        self.assertEqual(payload["args"], [args[2]] if args[0] == "compare" else [])
        files = self.send("inputs", id=rid)["files"]
        self.assertEqual(self.send("inputs", id=rid)["files"], files)
        wire = json.dumps([files, payload], ensure_ascii=False)
        self.assertNotIn("input-only", wire)
        self.assertNotIn(str(self.root), wire)
        return rid, files

    def read(self, op, fields):
        for _ in range(20):
            value = self.send(op, **fields)
            if value.get("pending"):
                continue
            frame = value["frame"]
            self.assertTrue(frame["done"])
            self.assertEqual(frame["id"], fields["inputId"])
            self.assertEqual(frame, self.send(op, **fields)["frame"])
            self.assertNotIn("input-only", json.dumps(frame))
            return frame
        self.fail("Parser produced no result")

    def reference(self, path=None):
        rid, files = self.queued("design", "open", str(path or self.file))
        self.send("grant", id=rid)
        self.send("ack", id=rid, result={})
        return files[0]["source"]["serverRef"]

    def restore(self, ref):
        file = self.send("restore-open", serverRef=ref)["file"]
        self.assertEqual(file["name"], self.file.name)
        self.assertEqual(file["source"]["serverRef"], ref)
        return dict(id=ref, inputId=file["source"]["id"])

    def test_commands_byte_identity_and_mixed_library_batch(self):
        lib = self.root / "two.lib.gz"
        lib.write_bytes(gzip.compress(b"library(two){cell(B){pin(X){direction:input;}}}"))
        for args in [("design", "open", self.file.name), ("design", "add", self.file.name),
                     ("compare", "design", "B", self.file.name), ("files", "import", self.file.name, lib.name)]:
            rid, files = self.queued(*args)
            source = files[0]["source"]
            self.assertEqual(set(source), {"id", "kind", "version", "size", "compressed", "serverRef"})
            self.assertEqual((source["kind"], source["version"], source["compressed"]), ("netlist", 1, False))
            self.assertEqual(source["size"], len(DESIGN.encode()))
            self.assertRegex(source["serverRef"], r"^[A-Za-z0-9_-]{16,128}$")
            self.assertNotEqual(source["serverRef"], source["id"])
            reader = self.host.jobs[rid].sources[source["id"]]
            self.assertNotIn("serverRef", reader.metadata)
            request = dict(id=rid, inputId=source["id"], index=0)
            self.error("INVALID_STATE", "input-ir", **request)
            self.send("grant", id=rid)
            self.error("INVALID_STATE", "input-chunk", **request)
            frame = self.read("input-ir", request)
            self.assertEqual(frame["kind"], "netlist")
            for item in ["identity", "parsed", "modules", "probe"]:
                self.assertIn(item, frame["tokens"])
            if args[0] == "files":
                other = files[1]["source"]
                self.assertNotIn("serverRef", other)
                self.assertEqual(self.read("input-ir", dict(request, inputId=other["id"]))["kind"], "liberty")
            self.send("ack", id=rid, result={})

    def test_capabilities_inline_text_and_explicit_extensions(self):
        for who in (self.join(fileIr=0), self.join(fileIr="1"), self.join(fileIr=True)):
            self.assertEqual(self.issue("design", "open", self.file.name, who=who)["error"]["code"], "UNAVAILABLE")
            self.error("UNAVAILABLE", "restore-open", who=who, serverRef="missing")
        self.assertEqual(self.issue("design", "open", "missing.json")["error"]["code"], "ENOENT")
        self.error("ACCESS_DENIED", "import", argv=["design", "open", "--text", DESIGN])
        self.assertEqual(self.issue("design", "open", "bad\x00name.v")["error"]["code"], "INVALID_ARGUMENT")
        for command in [("design", "open"), ("design", "add"), ("compare", "design", "A"), ("files", "import")]:
            rid, files = self.queued(*command, "--text", DESIGN)
            self.assertEqual(files[0]["name"], "pasted input")
            self.assertEqual(files[0]["source"]["kind"], "auto")
            self.send("grant", id=rid)
            frame = self.read("input-ir", dict(id=rid, inputId=files[0]["source"]["id"], index=0))
            self.assertIn("netlist", frame["tokens"])
            self.send("ack", id=rid, result={})
            self.reload()
            self.error("ACCESS_DENIED", "restore-open", serverRef=files[0]["source"]["serverRef"])
        self.assertFalse(self.owner.references)

    def test_picker_handle_is_local_to_the_original_page(self):
        item, = self.send("list")["entries"]
        handle = item["handle"]
        denied = self.send("import", who=self.join(), argv=["files", "import", handle])
        self.assertEqual(denied["error"]["code"], "ACCESS_DENIED")
        rid = self.send("import", argv=["files", "import", handle])["requestId"]
        payload = self.send("poll")["job"]
        self.assertEqual(payload["id"], rid)
        self.assertEqual(payload["args"], [])
        descriptor = self.send("inputs", id=rid)["files"][0]["source"]
        self.assertEqual(descriptor["kind"], "netlist")
        self.send("grant", id=rid)
        self.send("ack", id=rid, result={})
        self.reload()
        self.assertFalse(self.owner.handles)
        request = self.restore(descriptor["serverRef"])
        self.assertNotEqual(request["inputId"], descriptor["id"])
        self.send("restore-close", **request)

    def test_aig_level_and_detected_inputs_keep_their_original_kind_on_restore(self):
        blif = ".model cut\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end\n"
        level = "ci,newCiLv\na,2\n"
        cases = [
            (("design", "open"), "cut.BLIF", blif, "aig"),
            (("aig", "add"), "cut.data", blif, "aig"),
            (("level", "open"), "metadata.csv", level, "level"),
            (("files", "import"), "cut.level", level, "level"),
            (("files", "import"), "detected.csv", level, "auto"),
            (("files", "import"), "no_ext", blif, "auto"),
        ]
        for command, name, contents, kind in cases:
            with self.subTest(name=name):
                (self.root / name).write_bytes(contents.encode())
                rid, files = self.queued(*command, name)
                first = files[0]["source"]
                self.assertEqual(first["kind"], kind)
                self.send("grant", id=rid)
                frame = self.read("input-ir", dict(id=rid, inputId=first["id"], index=0))
                self.assertIn("identity", frame["tokens"])
                self.send("ack", id=rid, result={})
                self.reload()
                ref = first["serverRef"]
                restored = self.send("restore-open", serverRef=ref)["file"]["source"]
                self.assertNotEqual(first["id"], restored["id"])
                self.assertEqual(dict(first, id=restored["id"]), restored)
                args = dict(id=ref, inputId=restored["id"])
                self.assertEqual(self.read("restore-ir", dict(args, index=0))["tokens"], frame["tokens"])
                self.send("restore-close", **args)

    def test_aig_add_preparation_failure_revokes_earlier_inputs_and_names_each_file(self):
        (self.root / "first.dot").write_text("digraph {}", encoding="utf8")
        reply = self.issue("aig", "add", "first.dot", "missing.aig")
        self.assertEqual(reply["status"], "failed")
        self.assertEqual(reply["error"]["files"], [{"name":"first.dot", "status":"uncommitted"},
                                                   {"name":"missing.aig", "status":"failed"}])
        self.assertFalse(self.host.jobs[reply["requestId"]].sources)
        self.assertNotIn(str(self.root), json.dumps(reply))

    def test_independent_restore_revalidates_page_and_rejects_stale_ids(self):
        rid, files = self.queued("design", "open", self.file.name)
        original = files[0]["source"]
        ref = original["serverRef"]
        self.send("grant", id=rid)
        self.send("ack", id=rid, result={})
        self.error("ACCESS_DENIED", "restore-open", serverRef=ref)
        peer = self.join(page=self.page["page"], resume="wrong", reload=True)
        self.error("ACCESS_DENIED", "restore-open", serverRef=ref, who=peer)
        old = self.page
        self.reload()
        self.error("PAGE_UNAVAILABLE", "restore-open", serverRef=ref, who=old)
        self.error("ACCESS_DENIED", "restore-open", serverRef=ref, path=str(self.file))
        self.error("ACCESS_DENIED", "restore-open", serverRef=str(self.file))
        first = self.restore(ref)
        self.assertNotEqual(first["inputId"], original["id"])
        pinned = self.owner.restore.sources[first["inputId"]].source
        next_read = self.restore(ref)
        self.assertTrue(pinned.closed)
        self.error("ACCESS_DENIED", "restore-ir", index=0, **first)
        self.error("ACCESS_DENIED", "restore-close", **first)
        self.error("ACCESS_DENIED", "restore-ir", index=0, who=peer, **next_read)
        self.error("INVALID_ARGUMENT", "restore-ir", index=1, **next_read)
        self.assertIn("probe", self.read("restore-ir", dict(next_read, index=0))["tokens"])
        self.assertEqual(self.send("restore-close", **next_read), {})
        self.assertIsNone(self.owner.restore)
        self.assertEqual(list(self.host.jobs), [rid])

    def test_restore_rejects_removed_changed_protected_or_out_of_root_file(self):
        outside = self.root.parent / self.file.name
        outside.write_bytes(DESIGN.encode())
        ref = self.reference()
        cli = self.reference(outside)
        self.reload()
        self.error("ACCESS_DENIED", "restore-open", serverRef=cli)
        self.log.contains.return_value = True
        self.error("ACCESS_DENIED", "restore-open", serverRef=ref)
        self.log.contains.return_value = False
        outside.replace(self.file)
        self.error("FILE_CHANGED", "restore-open", serverRef=ref)
        self.assertEqual(self.log.write.call_args[1]["operation"], "restore-open")
        self.file.unlink()
        self.error("FILE_CHANGED", "restore-open", serverRef=ref)
        self.assertIsNone(self.owner.restore)

    def test_restore_parser_failure_is_reported_once_and_revokes_its_read(self):
        self.file.write_bytes(b"// no modules")
        ref = self.reference()
        self.reload()
        fields = self.restore(ref)
        err = self.error("netlist.empty", "restore-ir", index=0, **fields)
        self.assertIsNone(self.owner.restore)
        self.error("ACCESS_DENIED", "restore-ir", index=0, **fields)
        self.log.write.assert_called_once()
        details = self.log.write.call_args[1]
        self.assertIs(details["error"], err)
        self.assertEqual(details["operation"], "restore-ir")
        self.assertEqual(details["page"], self.page["page"])
        self.assertEqual(details["inputDiagnostic"]["code"], "netlist.empty")
        self.assertNotIn(ref, repr(details))
        self.assertNotIn(str(self.root), json.dumps(err.details))

    def test_file_limits_exclude_streamed_libraries_and_keep_reference_table_bounded(self):
        first = self.reference()
        for _ in range(4):
            rid, _ = self.queued("design", "open", *([self.file.name] * 64))
            self.send("grant", id=rid)
            self.send("ack", id=rid, result={})
        self.assertEqual(len(self.owner.references), 256)
        self.assertNotIn(first, self.owner.references)
        for name, size in [("large.lib", 33), ("large.v", 17), ("one.v", 16), ("two.sv", 8)]:
            with (self.root / name).open("wb") as data:
                data.truncate(size * 1024 ** 2)
        for names in [("large.v",), ("one.v", "two.sv", self.file.name)]:
            receipt = self.issue("files", "import", *names)
            self.assertEqual(receipt["error"]["code"], "FILE_LIMIT")
            self.assertFalse(self.host.jobs[receipt["requestId"]].sources)
        _, files = self.queued("files", "import", "one.v", "large.lib", "two.sv")
        self.assertEqual(len(files), 3)

    def test_expiry_disconnect_and_supersession_release_pinned_sources(self):
        ref = self.reference()
        self.reload()
        for action in ("pulse", "leave"):
            fields = self.restore(ref)
            pinned = self.owner.restore.sources[fields["inputId"]].source
            if action == "pulse":
                self.owner.restore.at -= IDLE_SECONDS + 1
            self.send(action)
            self.assertTrue(pinned.closed)
            self.assertIsNone(self.owner.restore)
        self.reload()
        entered, release = threading.Event(), threading.Event()
        original = self.files.restore_source
        pinned = []

        def delayed(*args):
            pinned.append(original(*args))
            entered.set()
            release.wait(timeout=5)
            return pinned[0]

        with patch.object(self.files, "restore_source", delayed), ThreadPoolExecutor(2) as pool:
            opening = pool.submit(self.send, "restore-open", serverRef=ref)
            try:
                self.assertTrue(entered.wait(timeout=3))
                pool.submit(self.send, "leave").result(timeout=2)
            finally:
                release.set()
            with self.assertRaises(CommandError) as caught:
                opening.result(timeout=2)
            self.assertEqual(caught.exception.code, "CANCELLED")
            self.assertTrue(pinned[0].closed)


if __name__ == "__main__":
    unittest.main()
