"""Linux distribution acceptance. Pass a cross-built x86_64-linux-gnu.2.17 runtime directory."""
import gzip
import http.client
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import selectors
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
import package_file_ir_source as distribution


def run(args, cwd, env=None):
    return subprocess.run(args, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=60)


class Distribution(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        (ROOT / "dc_runs").mkdir(exist_ok=True)
        cls.temp = tempfile.TemporaryDirectory(dir=str(ROOT / "dc_runs"))
        cls.home = Path(cls.temp.name)
        cls.command = [sys.executable, "-B", "tools/package_file_ir_source.py"]
        cls.build = ["--runtime-dir", str(cls.runtime), "--output-dir", str(cls.home)]
        result = run(cls.command + cls.build + ["--development"], ROOT)
        if result.returncode:
            raise AssertionError(result.stderr.decode())
        cls.receipt = json.loads(result.stdout)
        cls.archive = cls.home / cls.receipt["package"]
        cls.package = cls.home / cls.archive.name[:-7]

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def rejected(self, args):
        result = run(self.command + args, ROOT)
        self.assertEqual(result.returncode, 1)
        diagnostic = json.loads(result.stderr)
        self.assertEqual(diagnostic["operation"], "release.file-ir-source")
        self.assertEqual(diagnostic["code"], "source-package.failed")
        self.assertTrue(diagnostic["details"]["error"]["name"])
        self.assertIn("package_file_ir_source.py:", diagnostic["details"]["error"]["stack"])
        self.assertNotIn(str(ROOT), result.stderr.decode())

    def test_archive_identity_and_rejection(self):
        verify = ["--verify", str(self.archive), "--development"]
        result = run(self.command + verify, ROOT)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(json.loads(result.stdout), self.receipt)
        self.assertTrue(self.receipt["development"])
        self.assertEqual(self.receipt["protocol"], "ngb-file-ir/2")
        self.assertEqual(self.receipt["target"], "x86_64-linux-gnu.2.17")
        self.rejected(self.build + ["--development"])  # Never overwrite an existing package.
        invalid = self.home / "unverified.json"
        invalid.write_text("{}", encoding="ascii")
        self.rejected(self.build + ["--acceptance-report", str(invalid)])
        checksum = Path(str(self.archive) + ".sha256")
        original = checksum.read_bytes()
        try:
            checksum.write_bytes(b"0" * 64)
            self.rejected(verify)
        finally:
            checksum.write_bytes(original)

    def test_reject_wrong_target_parser_notice_or_compiled_input(self):
        files, _, _ = distribution.snapshot(None, self.home)
        extras = distribution.runtime_files(self.runtime)
        key = "runtime/" + distribution.MANIFEST
        for field in ("target", "protocol", "binarySha256", "notices", "inputs"):
            meta = json.loads(extras[key][0])
            if isinstance(meta[field], dict):
                meta[field].pop(next(iter(meta[field])))
            else:
                meta[field] = "invalid"
            broken = {**extras, key: (json.dumps(meta).encode(), 0o644)}
            with self.subTest(field=field), self.assertRaises(ValueError):
                distribution.check_runtime(files, broken, self.home, False)
        files["native/file_ir/parse_text.js"] = (b"// changed\n", 0o644)
        with self.assertRaisesRegex(ValueError, "Git snapshot"):
            distribution.check_runtime(files, extras, self.home, False)
        for broken, code in [(b"ELF64\nMachine: Other", "x86-64"),
                             (b"ELF64\nMachine: Advanced Micro Devices X86-64\n(NEEDED) [libnode.so]", "shared library"),
                             (b"ELF64\nMachine: Advanced Micro Devices X86-64\n(NEEDED) [libc.so.6]\nName: GLIBC_2.18", "glibc")]:
            with patch.object(distribution, "run", return_value=b"Class: " + broken), self.assertRaisesRegex(ValueError, code):
                distribution.check_elf(self.runtime / distribution.PARSER)

    def test_build_verifier_reconstructs_dependencies_without_compiler_or_upstream_checkouts(self):
        copy = self.home / "parser-copy"
        copy.mkdir()
        for name in (distribution.MANIFEST, distribution.PARSER, *distribution.NOTICES):
            shutil.copyfile(str(self.runtime / name), str(copy / name))

        def check(target=distribution.TARGET):
            args = [shutil.which("node"), "tools/build_file_ir_runtime.mjs", str(copy), "--check-build", target]
            return run(args, ROOT, {"PATH":str(copy)}).returncode

        self.assertEqual(check(), 0)
        self.assertNotEqual(check("x86_64-windows-gnu"), 0)
        record = copy / distribution.MANIFEST
        original = record.read_bytes()
        for mutation in ("omitted", "stale", "extraneous"):
            meta = json.loads(original)
            inputs = meta["inputs"]
            dependency = next(name for name in inputs if name.startswith("src/"))
            if mutation == "omitted":
                del inputs[dependency]
            elif mutation == "stale":
                inputs[dependency] = "0" * 64
            else:
                inputs["src/imaginary.js"] = "0" * 64
            record.write_text(json.dumps(meta), encoding="utf8")
            with self.subTest(mutation=mutation):
                self.assertNotEqual(check(), 0)
        record.write_bytes(original)
        (copy / distribution.NOTICES[0]).write_bytes(b"unrelated notice")
        self.assertNotEqual(check(), 0)

    def test_offline_startup_import_and_recovery(self):
        # This archive was created in the private test directory from clean HEAD.
        with tarfile.open(str(self.archive), "r:gz") as archive:
            archive.extractall(str(self.home))
        self.assertEqual((self.package / "SOURCE-COMMIT").read_text().strip(), self.receipt["commit"])
        self.assertFalse((self.package / "RELEASE-COMMIT").exists())
        self.assertEqual((self.package / "ELKJS-LICENSE.md").read_bytes(), (ROOT / distribution.ELK).read_bytes())
        path = self.home / "isolated"
        path.mkdir()
        for program in ["bash", "date", "mkdir", "dirname", "readlink"]:
            (path / program).symlink_to(shutil.which(program))
        (path / "python3").symlink_to(sys.executable)
        offline = dict(PATH=str(path), HOME=str(self.home), NGB_LOG_DIR=str(self.home / "logs"), PYTHONDONTWRITEBYTECODE="1")
        self.assertFalse(shutil.which("node", path=str(path)) or shutil.which("gzip", path=str(path)))
        self.exercise(["./ngb"], offline)
        parser = self.package / "runtime" / distribution.PARSER
        saved = parser.with_suffix(".saved")
        parser.rename(saved)
        python = dict(offline, NGB_RUNTIME="python")
        try:
            for contents in (None, b"broken", b"#!/bin/sh\necho ngb-file-ir/1\n"):
                if contents:
                    parser.write_bytes(contents)
                    parser.chmod(0o755)
                failed = run(["./ngb", "start", "--port", "0", "--no-open", "--no-interactive"], self.package, python)
                self.assertEqual(failed.returncode, 2)
                self.assertFalse(failed.stdout)
                self.assertIn(b"FILE_IR_UNAVAILABLE", failed.stderr)
        finally:
            saved.replace(parser)
        self.exercise(["./ngb"], python)
        self.exercise(["bash", "ngb"], python)
        self.exercise(["python3", "tools/serve.py"], python)
        (path / "node").symlink_to(shutil.which("node"))
        for cmd in [["./ngb"], ["bash", "ngb"], ["node", "tools/serve.mjs"]]:
            self.exercise(cmd, dict(offline, NGB_RUNTIME="node"))

    def exercise(self, cmd, env):
        state = str(self.home / "active.state")
        design, library = self.home / "top.v", self.home / "cell.lib.gz"
        design.write_bytes(b"// source-only-marker\nmodule top(input x, output y); assign y=x; endmodule")
        library.write_bytes(gzip.compress(b"library(a){cell(TAIL){pin(X){direction:input;}}}"))
        args = cmd + ["start", "--no-open", "--no-interactive", "--port", "0", "--state-file", state,
                      "--netlist", str(design), "--browse-root", str(self.home)]
        server = subprocess.Popen(args, env=env, cwd=str(self.package), stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(server.stdout, selectors.EVENT_READ)
                self.assertTrue(selector.select(15), "No ready event")
            ready = json.loads(server.stdout.readline())
            port = ready["port"]
            tickets = parse_qs(urlsplit(ready["pairUrl"]).fragment)

            def post(op, **fields):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                try:
                    conn.request("POST", "/__ngb/workbench", json.dumps(dict(version=1, op=op, **fields)),
                                 {"Origin":"http://127.0.0.1:" + str(port), "Content-Type":"application/json"})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200, op)
                    body = response.read()
                    self.assertTrue(b"source-only-marker" not in body and b"module top(" not in body)
                    return json.loads(body)
                finally:
                    conn.close()

            start = post("startup-open", token=tickets["startupIr"][0], startupIr=1)
            source = start["inputs"]["netlist"]["source"]
            self.assertEqual(post("startup-ir", access=start["access"], inputId=source["id"], index=0)["frame"]["kind"],
                             "netlist")
            post("startup-close", access=start["access"])
            page = post("join", token=tickets["ngb"][0], fileIr=1)
            self.assertEqual(page["fileInput"], "ir-v1")
            job = run(cmd + ["cmd", "--state-file", state, "--page", page["page"], "liberty", "load",
                             str(library), "--async"], self.package, env)
            self.assertEqual(job.returncode, 0)
            rid = json.loads(job.stdout)["requestId"]
            self.assertTrue(post("poll", waitMs=3000, **page)["job"]["id"] == rid)
            file, = post("inputs", id=rid, **page)["files"]
            self.assertEqual(set(file), {"name", "source"})
            self.assertTrue(file["source"]["compressed"])
            self.assertTrue(post("grant", id=rid, **page)["granted"])
            for _ in range(20):
                reply = post("input-ir", id=rid, inputId=file["source"]["id"], index=0, **page)
                if not reply.get("pending"):
                    break
            self.assertTrue(reply["frame"]["done"])
            self.assertIn("TAIL", reply["frame"]["tokens"])
            self.assertEqual(post("ack", id=rid, result={}, **page)["status"], "committed")
            post("leave", **page)
            with ThreadPoolExecutor(1) as pool:
                stop = pool.submit(run, cmd + ["stop", "--state-file", state], self.package, env)
                self.assertEqual(server.wait(timeout=12), 0)
                self.assertEqual(stop.result().returncode, 0)
            self.assertFalse(Path(state).exists())
        finally:
            if server.poll() is None:
                server.kill()
                server.wait()
            server.stdout.close()


if __name__ == "__main__":
    Distribution.runtime = Path(sys.argv.pop(1)).resolve()
    unittest.main()
