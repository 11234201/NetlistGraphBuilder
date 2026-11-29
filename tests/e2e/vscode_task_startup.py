"""Exercise the real VS Code background task in a Linux PTY, including bind failure."""
import errno
import json
import os
from pathlib import Path
import pty
import re
import select
import socket
import subprocess
import tempfile
import time
import urllib.request


ROOT = Path(__file__).resolve().parents[2]
TASK = next(task for task in json.loads((ROOT / ".vscode/tasks.json").read_text())["tasks"]
            if task["label"] == "Netlist Graph Builder: Serve")
READY = re.compile(TASK["problemMatcher"]["background"]["endsPattern"])


def run_task(runtime, scratch, port="0", occupied=False):
    master, slave = pty.openpty()
    logs = scratch / (runtime + ("-occupied" if occupied else "-ready"))
    env = dict(os.environ, **TASK["options"].get("env", {}))
    env.update(NGB_RUNTIME=runtime, PORT=str(port), NGB_LOG_DIR=str(logs), TERM="xterm")
    process = subprocess.Popen([TASK["command"], *TASK["args"]], cwd=ROOT, env=env,
                               stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    output = b""
    ready = None
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if not select.select([master], [], [], 0.1)[0]:
                if process.poll() is not None:
                    break
                continue
            try:
                data = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            output += data
            for line in output.decode("utf8", "replace").splitlines():
                if READY.search(line):
                    ready = json.loads(line)
                    break
            if ready or b"ngb> " in output:
                break
        if occupied:
            assert ready is None, "Occupied port must not report ready"
            assert process.wait(5) != 0, "Bind failure must exit unsuccessfully"
            failures = [json.loads(line) for path in logs.glob("*.error.jsonl")
                        for line in path.read_text().splitlines()]
            failures = [entry for entry in failures if entry["event"] == "server.failed"]
            assert len(failures) == 1, "Exactly one owning server failure is required"
            failure = failures[0]
            assert failure["runtime"] == runtime
            assert failure["details"]["error"]["message"]
            assert failure["details"]["error"]["stack"]
            assert "#ngb=" not in json.dumps(failure)
        else:
            # Never print PTY output: a human prompt may contain a pairing token.
            assert ready is not None, (
                runtime + ": VS Code background matcher did not observe ready; "
                "interactivePrompt=" + str(b"ngb> " in output))
            assert ready["event"] == "ready" and ready["port"] > 0
            assert b"ngb> " not in output, "Automated task must not enter the REPL"
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(ready["url"], timeout=5) as response:
                assert response.status == 200
                assert b"<title>Netlist Graph Builder</title>" in response.read()
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(5)
                raise AssertionError("Owned task did not shut down cleanly")
        os.close(master)


if __name__ == "__main__":
    (ROOT / "dc_runs").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ngb-vscode-", dir=ROOT / "dc_runs") as directory:
        scratch = Path(directory)
        for runtime in ("node", "python"):
            run_task(runtime, scratch)
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                listener.listen()
                run_task(runtime, scratch, listener.getsockname()[1], occupied=True)
            print("PASS VS Code PTY readiness and original bind-failure diagnostics:", runtime)
