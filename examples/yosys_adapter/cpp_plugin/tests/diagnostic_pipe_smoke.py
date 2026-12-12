#!/usr/bin/env python3
"""Real Linux host regression for diagnostic backpressure and closed consumers.

No synthesis/export files are created. Fill stderr only after Provider READY;
the parent and child keep their original, shared blocking descriptor flags.
"""

import argparse
import fcntl
import json
import os
from pathlib import Path
import queue
import secrets
import select
import socket
import subprocess
import threading
import time
import traceback
import urllib.request


class Destination:
    def __init__(self, kind):
        self.kind = kind
        self.sockets = None
        if kind == "pipe":
            self.read_fd, self.write_fd = os.pipe2(os.O_CLOEXEC)
        else:
            self.sockets = socket.socketpair()
            self.read_fd, self.write_fd = (item.fileno() for item in self.sockets)
        self.original_flags = fcntl.fcntl(self.write_fd, fcntl.F_GETFL)
        if self.original_flags & os.O_NONBLOCK:
            raise RuntimeError("Regression requires a blocking host stderr")
        os.set_blocking(self.read_fd, False)

    def fill(self):
        # Reopen the FIFO rather than changing the status flags inherited by
        # Yosys. Socket sends use per-call flags for the same reason.
        writer = os.open(f"/proc/self/fd/{self.write_fd}", os.O_WRONLY | os.O_NONBLOCK | os.O_CLOEXEC) if self.kind == "pipe" else None
        written = 0
        try:
            for block in (b"F" * 4095 + b"\n", b"\n"):
                while True:
                    try:
                        size = os.write(writer, block) if writer is not None else self.sockets[1].send(
                            block, socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL)
                    except BlockingIOError:
                        break
                    if size <= 0 or written > 8 * 1024 * 1024:
                        raise RuntimeError("Could not bound the diagnostic destination capacity")
                    written += size
        finally:
            if writer is not None:
                os.close(writer)
        if written == 0:
            raise RuntimeError("Parent did not fill stderr after Provider READY")
        self.assert_flags()
        return written

    def assert_flags(self):
        if fcntl.fcntl(self.write_fd, fcntl.F_GETFL) != self.original_flags:
            raise RuntimeError("Plugin changed the host's shared stderr status flags")

    def drain(self, timeout=0.1):
        if self.read_fd < 0:
            return b""
        output = bytearray()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            ready, _, _ = select.select([self.read_fd], [], [], max(0, deadline - time.monotonic()))
            if not ready:
                break
            try:
                data = os.read(self.read_fd, 65536)
            except BlockingIOError:
                continue
            if not data:
                break
            output.extend(data)
            if len(output) > 9 * 1024 * 1024:
                raise RuntimeError("Diagnostic capture exceeded its bounded test budget")
        return bytes(output)

    def close_reader(self):
        if self.read_fd < 0:
            return
        if self.sockets is None:
            os.close(self.read_fd)
        else:
            self.sockets[0].close()
        self.read_fd = -1

    def close(self):
        self.close_reader()
        if self.write_fd >= 0:
            if self.sockets is None:
                os.close(self.write_fd)
            else:
                self.sockets[1].close()
            self.write_fd = -1


def run_case(args, kind, token):
    destination = Destination(kind)
    source_fd = os.memfd_create("ngb_diagnostic.v", os.MFD_CLOEXEC)
    os.write(source_fd, b"module diagnostic_top(input a,output y); assign y=a; endmodule\n")
    os.lseek(source_fd, 0, os.SEEK_SET)
    child = None
    reader = None
    failure = None
    lines = queue.Queue()
    leaked = threading.Event()
    report = dict(destination=kind, status="running", forcedShutdown=False)

    def stdout_reader():
        tail = ""
        for line in child.stdout:
            if token in tail + line:
                leaked.set()
            tail = (tail + line)[-(len(token) - 1):]
            lines.put(line.rstrip())
        lines.put(None)

    def command(text, timeout=5):
        child.stdin.write(text + "\n")
        child.stdin.flush()
        captured = []
        deadline = time.monotonic() + timeout
        while True:
            try:
                line = lines.get(timeout=max(0.001, deadline - time.monotonic()))
            except queue.Empty as error:
                raise RuntimeError("Owner command did not finish while stderr was blocked") from error
            if line is None:
                raise RuntimeError("Yosys exited before the owner command completed")
            captured.append(line)
            if line.startswith("NGB_TEST_COMMAND_DONE "):
                if line != "NGB_TEST_COMMAND_DONE 0":
                    raise RuntimeError("Owner command failed during diagnostic regression")
                return captured
            if time.monotonic() >= deadline:
                raise RuntimeError("Owner output exceeded its command deadline")

    def diagnostics(expected_id):
        output = destination.drain()
        if token.encode() in output:
            raise RuntimeError("Credential appeared in stderr diagnostics")
        records = [json.loads(line[len(b"NGB_PROVIDER_DIAGNOSTIC "):]) for line in output.splitlines()
                   if line.startswith(b"NGB_PROVIDER_DIAGNOSTIC ")]
        if len(records) != 1:
            raise RuntimeError("Expected exactly one complete owning diagnostic")
        record = records[0]
        details = record["details"]
        if (record.get("level") != "warning" or record.get("phase") != "provider" or not record.get("timestamp") or
                details.get("operation") != "provider.request" or details.get("code") != "provider.invalid-params" or
                details.get("requestId") != expected_id.replace(token, "[redacted]") or
                details.get("method") != "design.getModuleGraph" or details.get("documentRevision") != 1 or
                details.get("preservedSnapshot") is not True or
                details.get("error", {}).get("message") != "Invalid provider request parameters" or
                not details.get("error", {}).get("nativeType")):
            raise RuntimeError("Diagnostic lost its scope, original exception type or redaction")

    try:
        child = subprocess.Popen(["stdbuf", "-oL", args.yosys, "-Q", "-T", "-m", args.plugin,
                                  "-c", str(Path(__file__).with_name("host.tcl"))],
                                 env=dict(os.environ, NGB_PROVIDER_TOKEN=token), pass_fds=(source_fd,),
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=destination.write_fd,
                                 text=True, bufsize=1)
        reader = threading.Thread(target=stdout_reader, name="ngb-diagnostic-stdout")
        reader.start()
        started = command(f"read_verilog /proc/self/fd/{source_fd}; hierarchy -top diagnostic_top; proc; ngb_provider_start")
        ready = json.loads(next(line[len("NGB_PROVIDER_READY "):] for line in started if line.startswith("NGB_PROVIDER_READY ")))
        url = f"http://127.0.0.1:{ready['port']}/rpc"
        child_flags = Path(f"/proc/{child.pid}/fdinfo/2").read_text()

        def rpc(request_id, invalid=False):
            request = urllib.request.Request(url, data=json.dumps(dict(jsonrpc="2.0", id=request_id,
                method="design.getModuleGraph" if invalid else "design.getInfo", params=dict(revision=1) if invalid else {})).encode(),
                headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=3) as response:
                value = json.load(response)
            if value.get("id") != request_id or (invalid and value.get("error", {}).get("code") != -32602) or (
                    not invalid and ("error" in value or value.get("result", {}).get("sourceRevision") != 1)):
                raise RuntimeError("Log destination failure changed the original RPC outcome")
            return value

        baseline_id = "normal-" + token
        rpc(baseline_id, invalid=True)
        diagnostics(baseline_id)
        report["firstFillBytes"] = destination.fill()
        rpc("full", invalid=True)
        rpc("still-readable")
        destination.assert_flags()
        if Path(f"/proc/{child.pid}/fdinfo/2").read_text() != child_flags:
            raise RuntimeError("Host stderr descriptor flags or file position changed")
        destination.drain()
        recovered_id = "recovered-" + token
        rpc(recovered_id, invalid=True)
        diagnostics(recovered_id)
        report["recoveredDiagnostics"] = True

        report["secondFillBytes"] = destination.fill()
        rpc("full-before-stop", invalid=True)
        stop_started = time.monotonic()
        command("ngb_provider_stop")
        report["stopWhileFullMs"] = round((time.monotonic() - stop_started) * 1000)
        destination.assert_flags()
        destination.drain()

        restarted = command("ngb_provider_start")
        ready = json.loads(next(line[len("NGB_PROVIDER_READY "):] for line in restarted if line.startswith("NGB_PROVIDER_READY ")))
        url = f"http://127.0.0.1:{ready['port']}/rpc"
        destination.close_reader()
        rpc("closed-reader", invalid=True)
        rpc("alive-after-closed-reader")
        destination.assert_flags()
        command("ngb_provider_stop")
        report["closedReaderPreservesRpcAndStop"] = True
        report["sharedFlagsPreserved"] = True
        report["normalDiagnostics"] = 2
        report["status"] = "passed"
    except Exception as error:
        failure = error
        report["status"] = "failed"
        report["diagnostic"] = dict(operation="yosys.diagnostic-output", code="yosys.diagnostic-output-regression-failed",
            error=dict(name=type(error).__name__, message=str(error).replace(token, "[redacted]"),
                       stack=traceback.format_exc().replace(token, "[redacted]")))
    finally:
        if child is not None:
            # Unblock the old buggy implementation during failure cleanup; retain
            # the original deadline failure even when subsequent cleanup works.
            destination.drain()
            try:
                if child.poll() is None:
                    child.stdin.write("quit\n")
                    child.stdin.flush()
            except (BrokenPipeError, OSError):
                pass
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                report["forcedShutdown"] = True
                child.kill()
                child.wait()
                failure = failure or RuntimeError("Diagnostic host required forced shutdown")
            if reader is not None:
                reader.join(timeout=2)
                if reader.is_alive():
                    failure = failure or RuntimeError("Diagnostic stdout reader did not finish")
            report["childExitCode"] = child.returncode
            report["stdoutReaderJoined"] = reader is not None and not reader.is_alive()
            if child.returncode or leaked.is_set():
                failure = failure or RuntimeError("Diagnostic host exit/credential verification failed")
            for stream in (child.stdin, child.stdout):
                if stream is not None:
                    stream.close()
        destination.close()
        os.close(source_fd)
        if failure is not None:
            report["status"] = "failed"
            if "diagnostic" not in report:
                report["diagnostic"] = dict(operation="yosys.diagnostic-output", code="yosys.diagnostic-output-cleanup-failed",
                    error=dict(name=type(failure).__name__, message=str(failure).replace(token, "[redacted]"),
                               stack="".join(traceback.format_exception(type(failure), failure, failure.__traceback__)).replace(token, "[redacted]")))
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--yosys", required=True)
    parser.add_argument("--plugin", required=True)
    args = parser.parse_args()
    token = secrets.token_hex(32)
    results = [run_case(args, kind, token) for kind in ("pipe", "socket")]
    passed = all(result["status"] == "passed" for result in results)
    print(json.dumps(dict(status="passed" if passed else "failed", results=results)))
    if not passed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
