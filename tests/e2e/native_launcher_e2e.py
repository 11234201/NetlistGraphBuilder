"""Linux-only, standard-library integration tests against a copied single file."""
import gzip
import json
import os
from pathlib import Path
import selectors
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.parse import parse_qs, urlsplit
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BINARY = Path(sys.argv.pop(1)).resolve()
SOURCE = Path(sys.argv.pop(1)).resolve()


class NativeLauncherTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="ngb 空格 ", dir=os.getcwd())
        self.root = Path(self.temp.name)
        self.binary = self.root / "single ngb"
        shutil.copy2(str(BINARY), str(self.binary))
        self.state = self.root / "session.json"
        self.env = dict(os.environ, PATH="/nonexistent", NGB_LOG_DIR=str(self.root / "logs"))
        self.children = []

    def tearDown(self):
        if self.state.exists():
            self.command("stop", "--state-file", str(self.state))
        for child in self.children:
            if child.poll() is None:
                child.terminate()
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            for stream in (child.stdout, child.stderr, child.stdin):
                if stream:
                    stream.close()
        self.temp.cleanup()

    def command(self, *args):
        return subprocess.run([str(self.binary)] + list(args), cwd=str(self.root), env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8)

    def post(self, base, op, **fields):
        payload = json.dumps(dict(fields, version=1, op=op)).encode("utf8")
        req = Request(base + "/__ngb/workbench", data=payload,
                      headers={"Content-Type": "application/json", "Origin": base})
        with urlopen(req, timeout=5) as response:
            return json.load(response)

    def start(self, *args):
        child = subprocess.Popen([str(self.binary), "start", "--port", "0", "--no-open",
                                  "--state-file", str(self.state)] + list(args),
                                 cwd=str(self.root), env=self.env, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE)
        self.children.append(child)
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(5), "no ready output")
        line = child.stdout.readline()
        self.assertTrue(line, child.stderr.read().decode() if child.poll() is not None else "no ready")
        ready = json.loads(line)
        self.assertEqual(ready["event"], "ready")
        self.assertGreater(ready["port"], 0)
        return child, ready

    def test_single_file_assets_manifest_http_and_stop(self):
        netlist = self.root / "net list.v"
        netlist.write_text("// private-source\nmodule top(input a, output z); assign z=a; endmodule", encoding="utf8")
        child, ready = self.start("--netlist", str(netlist), "--module", "top", "--fanin-depth", "0")
        base = "http://127.0.0.1:%s" % ready["port"]
        assets = ["index.html", "styles.css", "vendor/elkjs-0.11.1/lib/elk.bundled.js",
                  "src/infer/builtin_cell_catalog_notice.txt"]
        assets += [path.relative_to(SOURCE).as_posix() for path in sorted((SOURCE / "vendor/graphviz").iterdir()) if path.is_file()]
        assets += [path.relative_to(SOURCE).as_posix() for path in sorted((SOURCE / "src").rglob("*.js"))]
        assets += [path.relative_to(SOURCE).as_posix() for path in sorted((SOURCE / "src").rglob("*.css"))]
        for source in assets:
            route = "/" if source == "index.html" else "/" + source
            with urlopen(base + route, timeout=3) as response:
                self.assertEqual(response.read(), (SOURCE / source).read_bytes())
                if route.endswith(".js"):
                    self.assertIn("javascript", response.headers["Content-Type"])
                if route.endswith(".css"):
                    self.assertIn("text/css", response.headers["Content-Type"])
        request = Request(base + "/", headers={"Accept-Encoding": "gzip, identity;q=0"})
        with urlopen(request, timeout=3) as response:
            self.assertEqual(response.headers["Content-Encoding"], "gzip")
            self.assertEqual(gzip.decompress(response.read()), (SOURCE / "index.html").read_bytes())
        with urlopen(base + "/__ngb_startup__.json", timeout=3) as response:
            self.assertEqual(json.load(response), {"version": 2})
            self.assertEqual(response.headers["Cache-Control"], "no-store")
        token = parse_qs(urlsplit(ready["url"]).fragment)["startupIr"][0]
        pair = parse_qs(urlsplit(ready["pairUrl"]).fragment)
        self.assertEqual(pair["startupIr"], [token])
        self.assertNotIn(token, self.state.read_text())
        with self.assertRaises(HTTPError) as denied:
            self.post(base, "startup-open", token=pair["ngb"][0], startupIr=1)
        self.assertEqual(denied.exception.code, 403)
        denied.exception.close()
        manifest = self.post(base, "startup-open", token=token, startupIr=1)
        self.assertEqual(manifest["target"], {"module": "top", "faninDepth": 0})
        self.assertEqual(manifest["version"], 2)
        source = manifest["inputs"]["netlist"]["source"]
        self.assertEqual(source["kind"], "netlist")
        self.assertEqual(source["size"], netlist.stat().st_size)
        netlist.unlink()
        frame = self.post(base, "startup-ir", access=manifest["access"], inputId=source["id"], index=0)["frame"]
        self.assertEqual((frame["kind"], frame["id"], frame["done"]), ("netlist", source["id"], True))
        self.assertIn("top", frame["tokens"])
        self.assertNotIn("private-source", json.dumps([manifest, frame]))
        self.assertEqual(self.post(base, "startup-close", access=manifest["access"]), {})
        for log in (self.root / "logs").glob("*.jsonl"):
            self.assertNotIn(token, log.read_text())
        self.assertNotIn("assign", json.dumps(ready))
        self.assertEqual(stat.S_IMODE(self.state.stat().st_mode), 0o600)
        for path, expected in [("/%2e%2e/CMakeLists.txt", 403), ("/%00", 400), ("/absent", 404)]:
            self.assertEqual(self.raw(ready["port"], "GET %s HTTP/1.1\r\nHost: localhost\r\n\r\n" % path)[0], expected)
        self.assertEqual(self.raw(ready["port"], "POST / HTTP/1.1\r\nHost: localhost\r\n\r\n")[0], 405)
        self.assertEqual(self.raw(ready["port"], "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n", fragment=True)[0], 200)
        self.assertEqual(self.raw(ready["port"], "HEAD / HTTP/1.1\r\nHost: localhost\r\n\r\n")[1], b"")
        status = self.command("status", "--state-file", str(self.state))
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertIn(b"status=running", status.stdout)
        self.assertNotIn(token.encode("ascii"), status.stdout)
        pages = self.command("cmd", "--state-file", str(self.state), "--json", "pages")
        self.assertEqual(pages.returncode, 0, pages.stderr)
        self.assertEqual(json.loads(pages.stdout)["status"], "committed")
        stopped = self.command("stop", "--state-file", str(self.state))
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        record, status_line = stopped.stdout.splitlines()
        self.assertRegex(json.loads(record)["owner"], "^[0-9a-f]{32}$")
        self.assertEqual(status_line, b"status=stopped")
        child.wait(timeout=4)
        self.assertFalse(self.state.exists())
        for operation in ("status", "stop"):
            absent = self.command(operation, "--state-file", str(self.state))
            self.assertEqual(absent.returncode, 0)
            self.assertEqual(absent.stdout.strip(), b"status=stopped")

    def test_parser_runs_in_copied_executable_and_preserves_kinds(self):
        self.env["NGB_EXPERIMENTAL_LIBERTY_IR"] = "0"  # An old environment cannot downgrade the protocol.
        _, ready = self.start("--no-interactive", "--browse-root", str(self.root))
        base = "http://127.0.0.1:%s" % ready["port"]
        token = parse_qs(urlsplit(ready["pairUrl"]).fragment)["ngb"][0]
        page = self.post(base, "join", token=token, fileIr=1)
        self.assertEqual(page["fileInput"], "ir-v1")
        cases = [("probe.blif", "# private-source\n.model top\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end\n", "aig"),
                 ("ci.level", "ci,newCiLv\na,0\n", "level"), ("other.csv", "ci,newCiLv\nb,1\n", "auto"),
                 ("tiny.lib", "library(demo) { cell (BUF) { pin(A) { direction : input; } } }", "liberty")]
        for name, text, _ in cases:
            (self.root / name).write_text(text)
        args = ["files", "import"] + [item[0] for item in cases]
        receipt = self.post(base, "import", argv=args, **page)
        job = self.post(base, "poll", **page)["job"]
        self.assertEqual(job["id"], receipt["requestId"])
        self.assertEqual(job["args"], [])
        files = self.post(base, "inputs", id=job["id"], **page)["files"]
        self.assertEqual(len(files), len(cases))
        self.post(base, "grant", id=job["id"], **page)
        for file, (name, _, kind) in zip(files, cases):
            source = file["source"]
            self.assertEqual((file["name"], source["kind"]), (name, kind))
            self.assertEqual("serverRef" in source, kind != "liberty")
            self.assertNotIn("text", file)
            for _ in range(10):
                response = self.post(base, "input-ir", id=job["id"], inputId=source["id"], index=0, **page)
                if "frame" in response:
                    break
            frame = response["frame"]
            self.assertEqual((frame["kind"], frame["id"], frame["done"]), (kind, source["id"], True))
            self.assertNotIn("private-source", json.dumps(frame))
            if kind == "auto":
                self.assertIn("level", frame["tokens"])
        self.post(base, "ack", id=job["id"], result={}, **page)

    def raw(self, port, request, fragment=False):
        with socket.create_connection(("127.0.0.1", port), timeout=4) as connection:
            data = request.encode("ascii")
            if fragment:
                connection.sendall(data[:5])
                time.sleep(0.03)
                data = data[5:]
            connection.sendall(data)
            response = b""
            while True:
                part = connection.recv(65536)
                if not part:
                    break
                response += part
        header, body = response.split(b"\r\n\r\n", 1)
        return int(header.split()[1]), body

    def test_interrupted_poll_writes_only_to_a_connected_client(self):
        _, ready = self.start("--no-interactive")
        port = ready["port"]
        token = parse_qs(urlsplit(ready["pairUrl"]).fragment)["ngb"][0]

        def request(op, **fields):
            body = json.dumps(dict(fields, version=1, op=op))
            return ("POST /__ngb/workbench HTTP/1.1\r\nHost: 127.0.0.1:{0}\r\nOrigin: http://127.0.0.1:{0}\r\n"
                    "Content-Type: application/json\r\nContent-Length: {1}\r\n\r\n{2}").format(port, len(body), body)

        for closed in (True, False):
            status, body = self.raw(port, request("join", token=token))
            self.assertEqual(status, 200)
            identity = {key: json.loads(body)[key] for key in ("connection", "page")}
            with socket.create_connection(("127.0.0.1", port), timeout=4) as connection:
                poll = request("poll", waitMs=5000, context={"documentVersion": 7}, **identity)
                connection.sendall(poll.encode("ascii"))
                if closed:
                    # Send FIN but retain a read handle to detect any attempted response.
                    connection.shutdown(socket.SHUT_WR)
                deadline = time.monotonic() + 3
                while True:
                    pages = self.command("cmd", "--state-file", str(self.state), "--json", "pages")
                    if any(row.get("documentVersion") == 7 for row in json.loads(pages.stdout)["result"]):
                        break
                    self.assertLess(time.monotonic(), deadline, "poll did not reach the broker")
                    time.sleep(0.01)
                self.assertEqual(self.raw(port, request("leave", **identity))[0], 200)
                with connection.makefile("rb") as stream:
                    response = stream.read()
                if closed:
                    self.assertEqual(response, b"")
                else:
                    header, body = response.split(b"\r\n\r\n", 1)
                    self.assertEqual(header.split()[1], b"400")
                    self.assertEqual(json.loads(body)["error"]["code"], "PAGE_UNAVAILABLE")

    def test_duplicate_replace_and_invalid_input_preserve_running_session(self):
        child, ready = self.start()
        original = self.state.read_bytes()
        duplicate = self.command("start", "--state-file", str(self.state), "--no-open")
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertEqual(self.state.read_bytes(), original)
        invalid = self.command("start", "--state-file", str(self.state), "--replace", "--netlist", str(self.root / "missing.v"))
        self.assertNotEqual(invalid.returncode, 0)
        self.assertIsNone(child.poll())
        netlist = self.root / "valid.v"
        netlist.write_text("module top(input a,output z); assign z=a; endmodule")
        for arg, code in [("--module", "startup.module-not-found"), ("--focus", "startup.focus-not-found")]:
            failed = self.command("start", "--state-file", str(self.state), "--replace", "--netlist", str(netlist),
                                  arg, "missing", "--no-open")
            self.assertEqual(failed.returncode, 2)
            self.assertEqual(failed.stdout, b"")
            self.assertIn(code.encode("ascii"), failed.stderr)
            self.assertIn(b"parse_text.js", failed.stderr)
            self.assertEqual(self.state.read_bytes(), original)
            self.assertIsNone(child.poll())
        replacement, new_ready = self.start("--replace")
        child.wait(timeout=4)
        self.assertIsNone(replacement.poll())
        self.assertNotEqual(json.loads(original)["pid"], json.loads(self.state.read_bytes())["pid"])

    def test_forged_state_never_signals_another_process(self):
        sentinel = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)",
                                     "start", "--state-file", str(self.state)])
        self.children.append(sentinel)
        self.state.write_text(json.dumps(dict(version=1, pid=sentinel.pid, port=12345,
            url="http://127.0.0.1:12345/", stateFile=str(self.state), owner="fake"), separators=(",", ":")))
        self.assertNotEqual(self.command("stop", "--state-file", str(self.state), "--force").returncode, 0)
        self.assertIsNone(sentinel.poll())
        self.assertNotEqual(self.command("start", "--state-file", str(self.state), "--no-open").returncode, 0)

    def test_process_start_identity_and_state_path_are_verified(self):
        child, ready = self.start()
        original = self.state.read_text()
        record = json.loads(original)
        record["processStartTicks"] = "0"
        self.state.write_text(json.dumps(record, separators=(",", ":")))
        self.assertNotEqual(self.command("stop", "--state-file", str(self.state), "--force").returncode, 0)
        self.assertIsNone(child.poll())
        record["stateFile"] = str(self.root / "different" / "session.json")
        self.state.write_text(json.dumps(record, separators=(",", ":")))
        self.assertNotEqual(self.command("stop", "--state-file", str(self.state)).returncode, 0)
        self.state.write_text(original)

    def test_invalid_cli_and_license(self):
        for args in [("--port", "65536"), ("--fanin-depth", "100"), ("--replace",), ("--unknown",)]:
            self.assertNotEqual(self.command(*args).returncode, 0)
        license_output = self.command("--licenses")
        self.assertEqual(license_output.returncode, 0)
        self.assertIn(b"Eclipse Public License", license_output.stdout)
        self.assertIn(b"QUICKJS-NG-LICENSE.txt", license_output.stdout)
        self.assertIn(b"ZLIB-LICENSE.txt", license_output.stdout)
        self.assertIn(b"Viz.js 3.31.0 (MIT)", license_output.stdout)
        self.assertIn(b"Graphviz 16.1.0 (EPL-2.0)", license_output.stdout)
        self.assertIn(b"Expat 2.8.5 (MIT)", license_output.stdout)
        self.assertIn(b"Built-in cell interface catalogue (source attribution and notices)", license_output.stdout)
        self.assertIn((SOURCE / "src/infer/builtin_cell_catalog_notice.txt").read_bytes(), license_output.stdout)

    def test_initialization_failure_keeps_original_diagnostic(self):
        browse_root = self.root / "regular-file"
        browse_root.touch()
        result = self.command("start", "--port", "0", "--no-open", "--state-file",
                              str(self.state), "--browse-root", str(browse_root))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, b"")
        self.assertFalse(self.state.exists())
        error_log, = (self.root / "logs").glob("*.error.jsonl")
        entries = [json.loads(line) for line in error_log.read_text().splitlines()]
        failure, = (entry for entry in entries if entry["event"] == "server.start_failed")
        self.assertEqual(failure["details"], {
            "operation": "server.start", "stage": "initialize", "code": "NOT_DIRECTORY",
            "error": {"code": "NOT_DIRECTORY", "message": "Invalid browse root"},
        })

    def test_invalid_state_and_symlink_lock_fail_closed(self):
        self.state.write_text('{"version":1,"pid":0}')
        self.assertNotEqual(self.command("stop", "--state-file", str(self.state)).returncode, 0)
        self.state.unlink()
        protected = self.root / "protected.txt"
        protected.write_text("unchanged")
        Path(str(self.state) + ".lock").symlink_to(protected)
        self.assertNotEqual(self.command("start", "--no-open", "--state-file", str(self.state)).returncode, 0)
        self.assertEqual(protected.read_text(), "unchanged")

    def test_formatted_state_unicode_and_default_start(self):
        child, ready = self.start()
        self.state.write_text(json.dumps(json.loads(self.state.read_text()), indent=2))
        self.assertIn(b"status=running", self.command("status", "--state-file", str(self.state)).stdout)
        self.assertEqual(self.command("stop", "--state-file", str(self.state)).returncode, 0)
        child.wait(timeout=4)
        # Optional subcommand must still be recognized as the same owner.
        child = subprocess.Popen([str(self.binary), "--state-file", str(self.state), "--port", "0", "--no-open"],
                                 cwd=str(self.root), env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(child)
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(4))
        self.assertEqual(json.loads(child.stdout.readline())["event"], "ready")
        self.assertEqual(self.command("stop", "--state-file", str(self.state)).returncode, 0)

    def test_concurrent_start_has_exactly_one_owner(self):
        command = [str(self.binary), "start", "--state-file", str(self.state), "--port", "0", "--no-open"]
        contenders = [subprocess.Popen(command, cwd=str(self.root), env=self.env,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(2)]
        self.children.extend(contenders)
        deadline = time.monotonic() + 4
        while all(p.poll() is None for p in contenders) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(sum(p.poll() is None for p in contenders), 1)
        owner = json.loads(self.state.read_text())["pid"]
        self.assertIn(owner, [p.pid for p in contenders if p.poll() is None])
        self.assertEqual(self.command("stop", "--state-file", str(self.state)).returncode, 0)

    def test_parent_death_removes_state_and_closes_listener(self):
        script = '''import subprocess, sys
p = subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
print(p.stdout.readline().decode().strip(), flush=True)
sys.stdin.read(1)
'''
        parent = subprocess.Popen([sys.executable, "-c", script, str(self.binary), "start", "--no-open",
                                   "--parent-death", "--state-file", str(self.state)],
                                  cwd=str(self.root), env=self.env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(parent)
        with selectors.DefaultSelector() as selector:
            selector.register(parent.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(4))
        ready = json.loads(parent.stdout.readline())
        parent.communicate(b"x", timeout=4)
        deadline = time.monotonic() + 4
        while self.state.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertFalse(self.state.exists())
        with self.assertRaises(OSError):
            socket.create_connection(("127.0.0.1", ready["port"]), timeout=1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
