"""Raw HTTP compression/cache regression across offline hosts; run on Linux.

python3 tests/e2e/http_transport_e2e.py [path/to/native/ngb]
"""
import concurrent.futures
import gzip
import http.client
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile
import uuid
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]
ASSET = "/vendor/elkjs-0.11.1/lib/elk.bundled.js"
EXPECTED = (ROOT / ASSET.lstrip("/")).read_bytes()


def request(port, path=ASSET, method="GET", headers=None, body=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        return response.status, dict((key.lower(), value) for key, value in response.getheaders()), response.read()
    finally:
        connection.close()


def launch(command, scratch, name, netlist):
    stderr = (scratch / (name + ".stderr")).open("wb")
    child = subprocess.Popen(command + ["--port", "0", "--no-open", "--no-interactive", "--netlist", str(netlist)],
        cwd=str(ROOT), env=dict(os.environ, NGB_LOG_DIR=str(scratch / (name + "-logs"))),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr)
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ)
        if not selector.select(10):
            child.kill(); child.wait(); stderr.close()
            raise AssertionError(name + " did not start")
    line = child.stdout.readline()
    if not line:
        child.wait(); stderr.close()
        raise AssertionError((scratch / (name + ".stderr")).read_text())
    return child, stderr, json.loads(line)


def stop(child, stderr):
    child.terminate()
    try:
        child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        child.kill(); child.wait()
    child.stdout.close(); stderr.close()


def startup_transport(port, ready, native):
    secrets = parse_qs(urlsplit(ready["pairUrl"]).fragment)
    headers = {"Origin":"http://127.0.0.1:" + str(port), "Content-Type":"application/json"}

    def call(op, zipped=False, **fields):
        request_headers = dict(headers, **{"Accept-Encoding": "gzip" if zipped else "identity"})
        code, private, data = request(port, "/__ngb/workbench", "POST", request_headers,
                                      json.dumps(dict(version=1, op=op, **fields)))
        assert code == 200 and private["cache-control"] == "no-store" and "etag" not in private
        if zipped and not native:
            assert private["content-encoding"] == "gzip"
        if private.get("content-encoding") == "gzip":
            data = gzip.decompress(data)
        if zipped:
            assert len(data) > 32 * 1024 and b"HTTP compression fixture" not in data and b"module top(" not in data
        return json.loads(data)

    startup = call("startup-open", token=secrets["startupIr"][0], startupIr=1)
    assert startup["version"] == 2
    source = startup["inputs"]["netlist"]["source"]
    args = dict(access=startup["access"], inputId=source["id"], index=0)
    frame = call("startup-ir", zipped=True, **args)["frame"]
    assert frame["kind"] == "netlist" and frame["id"] == source["id"]
    assert call("startup-ir", **args)["frame"] == frame
    assert call("startup-close", access=startup["access"]) == {}
    return secrets["ngb"][0]


def verify(command, scratch, name, netlist):
    child, stderr, ready = launch(command, scratch, name, netlist)
    probe = ROOT / "examples" / ("http_probe_" + uuid.uuid4().hex + ".js")
    try:
        port = ready["port"]
        code, raw_headers, raw = request(port, headers={"Accept-Encoding":"identity"})
        assert code == 200 and raw == EXPECTED
        assert raw_headers["cache-control"] == "no-cache"
        code, headers, encoded = request(port, headers={"Accept-Encoding":"gzip"})
        assert code == 200 and headers["content-encoding"] == "gzip"
        assert gzip.decompress(encoded) == EXPECTED
        assert int(headers["content-length"]) == len(encoded)
        assert len(encoded) < len(raw) * 0.4
        assert headers["etag"] != raw_headers["etag"] and headers["vary"].lower() == "accept-encoding"
        for condition in (headers["etag"], "W/" + headers["etag"], '"unrelated", ' + headers["etag"], "*"):
            code, repeated, content = request(port, headers={"Accept-Encoding":"gzip", "If-None-Match":condition})
            assert code == 304 and not content and repeated["etag"] == headers["etag"]
        code, head, content = request(port, method="HEAD", headers={"Accept-Encoding":"gzip"})
        assert code == 200 and not content and head["content-length"] == headers["content-length"]
        code, _, content = request(port, method="HEAD", headers={"Accept-Encoding":"gzip", "If-None-Match":headers["etag"]})
        assert code == 304 and not content
        for accept in ("gzip;q=0, *;q=1", "gzip;q=0.5, identity;q=1", "br", ""):
            code, received, content = request(port, headers={"Accept-Encoding":accept, "If-None-Match":headers["etag"]})
            assert code == 200 and content == EXPECTED and "content-encoding" not in received
        code, spaced, content = request(port, headers={"Accept-Encoding":" GZIP ; Q=1, identity;q=0 "})
        assert code == 200 and spaced["content-encoding"] == "gzip" and gzip.decompress(content) == EXPECTED
        for accept in ("gzip;q=0, identity;q=0", "*;q=0", "gzip;q=bad, identity;q=0"):
            code, _, content = request(port, headers={"Accept-Encoding":accept})
            assert code == 406 and not content
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            copies = list(pool.map(lambda _: request(port, headers={"Accept-Encoding":"gzip"}), range(12)))
        assert all(code == 200 and content == encoded for code, _, content in copies)
        code, dynamic, content = request(port, "/__ngb_startup__.json", headers={"Accept-Encoding":"gzip"})
        assert code == 200 and dynamic["cache-control"] == "no-store" and "etag" not in dynamic
        if dynamic.get("content-encoding") == "gzip":
            content = gzip.decompress(content)
        assert json.loads(content) == {"version":2}
        token = startup_transport(port, ready, name == "native")
        if name != "native":
            probe.write_text("export const value = 'first';\n" * 90)
            path = "/examples/" + probe.name
            code, before, _ = request(port, path, headers={"Accept-Encoding":"gzip"})
            before_stat = probe.stat()
            probe.write_text("export const value = 'other';\n" * 90)  # Same length, different content.
            code, after, content = request(port, path, headers={"Accept-Encoding":"gzip", "If-None-Match":before["etag"]})
            assert code == 200 and before["etag"] != after.get("etag") and gzip.decompress(content) == probe.read_bytes(), (code, before, after, content[:80], before_stat, probe.stat())
            if name == "python":
                code, _, _ = request(port, path, headers={"If-Modified-Since":after["last-modified"]})
                assert code == 304, "legacy conditional date remains supported"
                code, _, _ = request(port, path, headers={"If-Modified-Since":after["last-modified"], "If-None-Match":'"not-current"'})
                assert code == 200, "entity-tag condition takes precedence over date"
            large = b"// large streaming asset\n" * 220000
            probe.write_bytes(large)
            code, streamed, content = request(port, path, headers={"Accept-Encoding":"gzip"})
            assert code == 200 and gzip.decompress(content) == large and streamed["cache-control"] == "no-store"
            assert "content-length" not in streamed and "etag" not in streamed and "last-modified" not in streamed
            code, _, content = request(port, path, method="HEAD", headers={"Accept-Encoding":"gzip"})
            assert code == 200 and not content
            code, _, content = request(port, path, headers={"Accept-Encoding":"gzip", "If-None-Match":after["etag"]})
            assert code == 200 and gzip.decompress(content) == large
            interrupted = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            interrupted.request("GET", path, headers={"Accept-Encoding":"identity"})
            pending = interrupted.getresponse()
            pending.read(4096)
            interrupted.close()
            assert request(port, "/", headers={"Accept-Encoding":"gzip"})[0] == 200
        # Compression applies to private JSON too without granting new access.
        origin = "http://127.0.0.1:" + str(port)
        code, _, content = request(port, "/__ngb/workbench", "POST",
            {"Origin":origin, "Content-Type":"application/json", "Accept-Encoding":"identity"},
            json.dumps({"version":1, "op":"join", "token":token, "fileIr":1}))
        assert code == 200
        page = json.loads(content)
        assert page["fileInput"] == "ir-v1"
        if name != "native":
            # A directory page is naturally large and exercises the real private response boundary.
            query = dict(version=1, op="list", path=str(ROOT / "src" / "app"), **{key:page[key] for key in ("page", "connection")})
            code, private, content = request(port, "/__ngb/workbench", "POST",
                {"Origin":origin, "Content-Type":"application/json", "Accept-Encoding":"gzip"}, json.dumps(query))
            assert code == 200 and private["cache-control"] == "no-store" and private["content-encoding"] == "gzip"
            json.loads(gzip.decompress(content))
        print(name + ": gzip/identity, validators, HEAD/304, negotiation, concurrency, invalidation and private JSON passed")
    finally:
        if probe.exists(): probe.unlink()
        stop(child, stderr)


(ROOT / "dc_runs").mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(prefix="http-transport-", dir=str(ROOT / "dc_runs")) as temporary:
    scratch = Path(temporary)
    netlist = scratch / "test.v"
    gates = "".join("BUF gate_%d(.A(a),.Y(z_%d));\n" % (i, i) for i in range(300))
    netlist.write_text("// HTTP compression fixture\nmodule top(input a, output z);\n" + gates + "assign z=a; endmodule\n")
    verify(["node", "tools/serve.mjs"], scratch, "node", netlist)
    verify([sys.executable, "tools/serve.py"], scratch, "python", netlist)
    if len(sys.argv) > 1:
        verify([str(Path(sys.argv[1]).resolve())], scratch, "native", netlist)
