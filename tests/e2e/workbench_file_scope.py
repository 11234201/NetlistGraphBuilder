"""Verify default filesystem access, explicit roots and picker failure ownership."""
import errno
import io
import json
import ntpath
import os
import sys
import tempfile
import unittest
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from workbench_protocol import CommandError, Grammar
from workbench_server_files import WorkbenchFiles, canonical, default_browse_roots, filesystem_root
from workbench_service import WorkbenchService
from workbench_transport import handle_post


class FileScopeTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="ngb-scope-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.cwd = self.base / "launch"
        self.sibling = self.base / "designs"
        self.private = self.base / "private"
        for directory in (self.cwd, self.sibling, self.private):
            directory.mkdir()
        (self.cwd / "local.v").write_text("local fixture", encoding="utf8")
        (self.sibling / "outside.v").write_text("sibling fixture", encoding="utf8")
        self.state = self.base / "session.state"
        self.state.write_text("protected fixture", encoding="utf8")
        self.log = Mock()
        self.log.contains.return_value = False

    def files(self, roots=()):
        with patch("workbench_server_files.os.getcwd", return_value=str(self.cwd)):
            return WorkbenchFiles(list(roots), str(self.state), str(self.private), self.log)

    def read(self, files, path, browser):
        source = files.open_source(str(path), browser, Grammar(str(ROOT)).catalogue["inputTransfer"])
        try:
            return source.read_bytes(0).decode("utf8")
        finally:
            source.close()

    def assert_local_input(self, files):
        item, = files
        self.assertEqual(set(item), {"name", "source"})
        self.assertEqual(item["name"], "local.v")
        self.assertEqual(item["source"]["kind"], "netlist")
        self.assertEqual(item["source"]["size"], len("local fixture"))
        self.assertIn("serverRef", item["source"])

    def assert_denied(self, operation):
        with self.assertRaises(CommandError) as failure:
            operation()
        self.assertEqual(failure.exception.code, "ACCESS_DENIED")

    def test_default_opens_cwd_and_browses_parent_and_sibling(self):
        files = self.files()
        self.assertEqual(canonical(files.default_path), canonical(str(self.cwd)))
        self.assertEqual(canonical(files.list(None)["path"]), canonical(str(self.cwd)))
        self.assertEqual(files.list(str(self.base))["total"], 2)
        self.assertEqual(self.read(files, self.sibling / "outside.v", True), "sibling fixture")
        self.assertIn(filesystem_root(files.default_path), files.roots)
        self.assert_denied(lambda: self.read(files, self.state, True))
        self.assert_denied(lambda: files.list(str(self.private)))

    def test_explicit_roots_keep_their_scope_and_first_directory(self):
        files = self.files([str(self.sibling)])
        self.assertEqual(canonical(files.list(None)["path"]), canonical(str(self.sibling)))
        self.assert_denied(lambda: files.list(str(self.cwd)))
        self.assert_denied(lambda: self.read(files, self.cwd / "local.v", True))
        self.assertEqual(self.read(files, self.cwd / "local.v", False), "local fixture")
        if os.name != "nt":
            linked = self.sibling / "outside-link"
            linked.symlink_to(self.cwd, target_is_directory=True)
            self.assert_denied(lambda: files.list(str(linked)))
            self.assertEqual(canonical(self.files().list(str(linked))["path"]), canonical(str(self.cwd)))

    def test_windows_roots_include_logical_drives_and_unc_working_directory(self):
        kernel = SimpleNamespace(GetLogicalDrives=Mock(return_value=(1 << 2) | (1 << 3)))
        platform = SimpleNamespace(name="nt", path=ntpath, sep="\\")
        with patch("workbench_server_files.os", platform), patch("ctypes.WinDLL", return_value=kernel, create=True):
            self.assertEqual(default_browse_roots("C:\\work"), ["C:\\", "D:\\"])
            self.assertEqual(default_browse_roots("\\\\server\\share\\work"), ["C:\\", "D:\\", "\\\\server\\share\\"])

    def test_default_scope_does_not_turn_windows_navigation_drives_into_a_whitelist(self):
        files = self.files()
        platform = SimpleNamespace(name="nt", path=ntpath, sep="\\")
        with patch("workbench_server_files.os", platform), patch.object(files, "protected", return_value=False):
            self.assertEqual(files.check("\\\\server\\share\\design.v", True), "\\\\server\\share\\design.v")

    def test_browser_relative_inputs_use_launch_directory(self):
        service = WorkbenchService(Grammar(str(ROOT)), self.files(), self.log, Mock())
        self.addCleanup(service.close)
        joined = service.handle({"version":1, "op":"join", "token":service.pair, "fileIr":1}, False)
        response = service.handle(dict(joined, version=1, op="import", id="relative-import",
                                       argv=["design", "open", "local.v"]), False)
        self.assertEqual(response["status"], "queued")
        service.handle(dict(joined, version=1, op="poll"), False)
        inputs = service.handle(dict(joined, version=1, op="inputs", id="relative-import"), False)
        self.assert_local_input(inputs["files"])
        service.handle(dict(joined, version=1, op="grant", id="relative-import"), False)
        service.handle(dict(joined, version=1, op="ack", id="relative-import", result={}), False)
        picker = service.handle({"version":1, "op":"command", "argv":["files", "submit"], "page":joined["page"]}, True)
        service.handle(dict(joined, version=1, op="poll"), False)
        service.handle(dict(joined, version=1, op="grant", id=picker["requestId"]), False)
        selected = service.handle(dict(joined, version=1, op="picker-files", id=picker["requestId"],
                                       argv=["files", "import", "local.v"]), False)
        self.assert_local_input(selected["files"])
        self.log.write.assert_not_called()

    def test_permission_failure_preserves_original_error_and_request_context(self):
        files = self.files()
        service = WorkbenchService(Grammar(str(ROOT)), files, self.log, Mock())
        self.addCleanup(service.close)
        joined = service.handle({"version":1, "op":"join", "token":service.pair, "fileIr":1}, False)
        body = json.dumps(dict(joined, version=1, op="list", id="denied-directory",
                               path=str(self.sibling))).encode("utf8")
        headers = Message()
        for name, value in {"Host":"localhost", "Origin":"http://localhost", "Content-Type":"application/json",
                            "Content-Length":str(len(body))}.items():
            headers[name] = value
        handler = Mock(path="/__ngb/workbench", headers=headers, rfile=io.BytesIO(body), wfile=io.BytesIO(),
                       server=SimpleNamespace(dispatch=service.handle, log=self.log))
        failure = PermissionError(errno.EACCES, "fixture permission denied")
        with patch.object(files, "list", side_effect=failure):
            handle_post(handler)
        response = json.loads(handler.wfile.getvalue())
        self.assertEqual(response["error"]["code"], "EACCES")
        self.log.write.assert_called_once_with(
            "error", "workbench.files_failed", "File request failed", error=failure,
            operation="list", code="EACCES", page=joined["page"], requestId="denied-directory")
        self.assertEqual(service.handle(dict(joined, version=1, op="list", path=str(self.sibling)), False)["total"], 1)
        self.assertEqual(self.log.write.call_count, 1)


if __name__ == "__main__":
    unittest.main()
