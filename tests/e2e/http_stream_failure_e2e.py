"""A source stream failure owns its diagnostic before the response closes."""
import http.client
import json
import os
from pathlib import Path
import selectors
import socket
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
NODE = """
import {open} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {httpResponses, createHttpResponses} from './tools/http_responses.mjs';
httpResponses.sendFile = createHttpResponses({maximumFileBytes:1}).sendFile;
const file = await open('index.html', 'r');
const prototype = Object.getPrototypeOf(file), original = prototype.createReadStream;
let count = 0;
prototype.createReadStream = function(...args) {
  if (count++ < 2) return new Readable({read() {
    this.destroy(Object.assign(new Error('injected stream IO failure', {cause:new Error('original source cause')}), {code:'EIO'}));
  }});
  if (count === 3) {
    let timer;
    return new Readable({read() { timer = setTimeout(() => this.push(Buffer.alloc(8192)), 30); },
      destroy(error, done) { clearTimeout(timer); done(error); }});
  }
  return original.apply(this, args);
};
await file.close();
process.argv.splice(1, 0, 'tools/serve.mjs');
await import('./tools/serve.mjs');
"""

(ROOT / "dc_runs").mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(prefix="http-stream-failure-", dir=str(ROOT / "dc_runs")) as temporary:
    directory = Path(temporary)
    with (directory / "stderr").open("wb") as errors:
        child = subprocess.Popen(["node", "--input-type=module", "-e", NODE, "--", "--port", "0", "--no-open", "--no-interactive"],
            cwd=str(ROOT), env=dict(os.environ, NGB_LOG_DIR=str(directory / "logs")),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors)
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                assert selector.select(10), "Node launcher failed to start"
            ready = json.loads(child.stdout.readline())
            port = ready["port"]
            for path, encoding in (("/styles.css", "identity"), ("/src/app/main.js", "gzip")):
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    connection.request("GET", path, headers={"Accept-Encoding":encoding})
                    response = connection.getresponse()
                    response.read()
                    raise AssertionError("source failure must interrupt the response")
                except (http.client.RemoteDisconnected, http.client.IncompleteRead, ConnectionResetError):
                    pass
                finally:
                    connection.close()

            # A real client disconnect remains one warning, without an error.
            with socket.create_connection(("127.0.0.1", port), timeout=5) as client:
                client.sendall(b"GET /index.html HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: identity\r\n\r\n")
                assert client.recv(16384).startswith(b"HTTP/1.1 200")
                client.shutdown(socket.SHUT_RDWR)
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                connection.request("GET", "/styles.css", headers={"Accept-Encoding":"identity"})
                response = connection.getresponse()
                assert response.status == 200 and response.read() == (ROOT / "styles.css").read_bytes()
            finally:
                connection.close()
        finally:
            child.terminate()
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            child.stdout.close()
    records = [json.loads(line) for path in (directory / "logs").glob("*.run.jsonl") for line in path.read_text().splitlines()]
    owned = [record for record in records if record["event"] == "http.failed"]
    assert len(owned) == 2, records
    assert {record["details"]["path"] for record in owned} == {"/styles.css", "/src/app/main.js"}
    for record in owned:
        details = record["details"]
        assert record["level"] == "error" and details["operation"] == "http.response" and details["code"] == "EIO"
        assert details["error"]["message"] == "injected stream IO failure" and details["error"]["stack"]
        assert details["error"]["cause"]["message"] == "original source cause"
    disconnects = [record for record in records if record["event"] == "http.disconnected"]
    assert len(disconnects) == 1 and disconnects[0]["level"] == "warning", disconnects
    assert disconnects[0]["details"]["path"] == "/index.html"
    assert not [record for record in records if record["event"] in ("process.rejection", "process.uncaught")]
print("Node identity/gzip stream I/O errors retain original cause once; client abort warning and recovery passed")
