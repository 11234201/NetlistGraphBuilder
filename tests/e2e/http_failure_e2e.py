"""Inject compressor failures at the actual launcher request boundary."""
import http.client
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
NODE = """
process.argv.splice(1, 0, 'tools/serve.mjs');
const {httpResponses, createHttpResponses} = await import('./tools/http_responses.mjs');
const failing = createHttpResponses({compressBytes:async () => {
  throw Object.assign(new Error('injected gzip boundary failure', {cause:new Error('compressor original cause')}), {code:'ZIP_INJECTED'});
}});
httpResponses.sendFile = failing.sendFile;
httpResponses.sendJson = failing.sendJson;
await import('./tools/serve.mjs');
"""
PYTHON = """
import sys
sys.path.insert(0, 'tools')
import serve
def fail(body):
    raise RuntimeError('injected gzip boundary failure')
serve.RESPONSES.compress_bytes = fail
sys.exit(serve.main(sys.argv[1:]))
"""

(ROOT / "dc_runs").mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(prefix="http-failure-", dir=str(ROOT / "dc_runs")) as temporary:
    for name, command in (("node", ["node", "--input-type=module", "-e", NODE, "--"]),
                          ("python", [sys.executable, "-c", PYTHON])):
        directory = Path(temporary) / name
        directory.mkdir()
        with (directory / "stderr").open("wb") as errors:
            child = subprocess.Popen(command + ["--port", "0", "--no-open", "--no-interactive"], cwd=str(ROOT),
                env=dict(os.environ, NGB_LOG_DIR=str(directory / "logs")), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=errors)
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(child.stdout, selectors.EVENT_READ)
                    assert selector.select(10), name + " failed to start"
                line = child.stdout.readline()
                assert line, (directory / "stderr").read_text()
                ready = json.loads(line)
                port = ready["port"]
                def get(encoding):
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    try:
                        connection.request("GET", "/vendor/elkjs-0.11.1/lib/elk.bundled.js", headers={"Accept-Encoding":encoding})
                        response = connection.getresponse()
                        return response.status, response.read()
                    finally:
                        connection.close()
                assert get("gzip")[0] == 500
                assert get("identity")[0] == 200, "failure must not poison identity or the server"
                def post(body, encoding):
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    try:
                        connection.request("POST", "/__ngb/workbench", json.dumps(body), headers={
                            "Origin":"http://127.0.0.1:" + str(port), "Content-Type":"application/json", "Accept-Encoding":encoding})
                        response = connection.getresponse()
                        return response.status, response.read()
                    finally:
                        connection.close()
                status, joined = post({"version":1, "op":"join", "token":ready["pairUrl"].split("#ngb=", 1)[1]}, "identity")
                assert status == 200
                page = json.loads(joined)
                query = dict(version=1, op="list", id="response-probe", path=str(ROOT / "src" / "app"),
                             **{key:page[key] for key in ("page", "connection")})
                assert post(query, "gzip")[0] == 500
                assert post(query, "identity")[0] == 200
            finally:
                child.terminate()
                try: child.wait(timeout=8)
                except subprocess.TimeoutExpired: child.kill(); child.wait()
                child.stdout.close()
        records = [json.loads(line) for path in (directory / "logs").glob("*.error.jsonl") for line in path.read_text().splitlines()]
        owned = [item for item in records if item["event"] == "http.failed"]
        assert len(owned) == 1, records
        details = owned[0]["details"]
        assert details["operation"] == "http.response" and details["code"] in ("ZIP_INJECTED", "HTTP_RESPONSE_FAILED")
        assert details["path"] == "/vendor/elkjs-0.11.1/lib/elk.bundled.js"
        assert details["error"]["message"] == "injected gzip boundary failure" and details["error"]["stack"]
        if name == "node":
            assert details["error"]["cause"]["message"] == "compressor original cause"
        private = [item for item in records if item["event"] == "http.response_failed"]
        assert len(private) == 1
        details = private[0]["details"]
        assert details["operation"] == "list" and details["requestId"] == "response-probe" and details["page"] == page["page"]
        assert details["error"]["message"] == "injected gzip boundary failure" and details["error"]["stack"]
        print(name + ": original compression error, scope, single owner and identity recovery passed")
