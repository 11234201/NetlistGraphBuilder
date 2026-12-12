"""Optional Linux real-host HTTP cancellation acceptance (one graph query, 100 ms)."""
import argparse
import json
import os
from pathlib import Path
import queue
import secrets
import socket
import subprocess
import sys
import threading
import time
import traceback


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--yosys", required=True)
    parser.add_argument("--plugin", required=True)
    args = parser.parse_args()
    token = secrets.token_hex(32)
    source_marker = "NGB_CANCEL_PRIVATE_SOURCE_" + secrets.token_hex(8)
    query_id = "http-cancel-query-" + secrets.token_hex(8)
    count = 2048
    source_fd = None
    child = None
    readers = []
    sockets = []
    query_thread = None
    failure = None
    lines = queue.Queue()
    diagnostic_lock = threading.Lock()
    diagnostics = []
    leaked = threading.Event()
    invalid_diagnostic = threading.Event()
    query_done = threading.Event()
    query_result = {}
    report = dict(status="running", cells=count, graphQueries=0, limitMs=100, cancelAttempts=[],
                  measurement="Immediately before sending accepted cancel HTTP request through complete query response and JSON decode")

    def safe_text(text, limit):
        return str(text).replace(token, "[redacted]").replace(source_marker, "[source-redacted]")[:limit]

    def reader(stream, primary=False):
        tail = ""
        for line in stream:
            if token in tail + line or source_marker in tail + line:
                leaked.set()
            tail = (tail + line)[-max(len(token), len(source_marker)):]
            if line.startswith("NGB_PROVIDER_DIAGNOSTIC "):
                try:
                    record = json.loads(line[len("NGB_PROVIDER_DIAGNOSTIC "):])
                except (ValueError, TypeError):
                    invalid_diagnostic.set()
                else:
                    if not isinstance(record, dict) or not isinstance(record.get("details"), dict):
                        invalid_diagnostic.set()
                    else:
                        with diagnostic_lock:
                            if len(diagnostics) < 64:
                                diagnostics.append(record)
                            else:
                                invalid_diagnostic.set()
            if primary and line.startswith(("NGB_PROVIDER_READY ", "NGB_TEST_COMMAND_DONE ")):
                lines.put(line.rstrip())
        if primary:
            lines.put(None)

    def command(text):
        child.stdin.write(text + "\n")
        child.stdin.flush()
        records = []
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                line = lines.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty as error:
                raise RuntimeError("Cancellation owner command exceeded its deadline") from error
            if line is None:
                raise RuntimeError("Yosys exited during HTTP cancellation acceptance")
            if line.startswith("NGB_PROVIDER_READY "):
                records.append(json.loads(line[len("NGB_PROVIDER_READY "):]))
            if line.startswith("NGB_TEST_COMMAND_DONE "):
                if line != "NGB_TEST_COMMAND_DONE 0":
                    raise RuntimeError("Cancellation owner command failed")
                return records
        raise RuntimeError("Cancellation owner command exceeded its deadline")

    def request(request_id, method, params):
        body = json.dumps(dict(jsonrpc="2.0", id=request_id, method=method, params=params), separators=(",", ":")).encode("utf-8")
        headers = ("POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer " + token +
                   "\r\nContent-Type: application/json\r\nContent-Length: " + str(len(body)) +
                   "\r\nConnection: close\r\n\r\n").encode("ascii")
        return headers + body

    def read_response(connection):
        data = bytearray()
        while b"\r\n\r\n" not in data:
            part = connection.recv(4096)
            if not part:
                raise RuntimeError("Cancellation HTTP response ended before its headers")
            data.extend(part)
            if len(data) > 16384 and b"\r\n\r\n" not in data:
                raise RuntimeError("Cancellation HTTP response headers exceeded their budget")
        head, body = bytes(data).split(b"\r\n\r\n", 1)
        if len(head) + 4 > 16384:
            raise RuntimeError("Cancellation HTTP response headers exceeded their budget")
        header_lines = head.decode("ascii").split("\r\n")
        if not header_lines[0].startswith("HTTP/1.1 "):
            raise RuntimeError("Cancellation HTTP response had an invalid status line")
        status = int(header_lines[0].split(" ")[1])
        headers = {}
        for line in header_lines[1:]:
            key, value = line.split(":", 1)
            key = key.strip().lower()
            if key in headers:
                raise RuntimeError("Cancellation HTTP response had duplicate headers")
            headers[key] = value.strip()
        if "content-length" not in headers or "transfer-encoding" in headers:
            raise RuntimeError("Cancellation HTTP response had unsupported framing")
        if headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise RuntimeError("Cancellation HTTP response did not contain JSON")
        length = int(headers["content-length"])
        if not 0 <= length <= 32 * 1024 * 1024 or len(body) > length:
            raise RuntimeError("Cancellation HTTP response exceeded its body budget")
        data = bytearray(body)
        while len(data) < length:
            part = connection.recv(min(65536, length - len(data)))
            if not part:
                raise RuntimeError("Cancellation HTTP response ended before its complete body")
            data.extend(part)
        value = json.loads(data.decode("utf-8"))
        return status, value, len(data), time.perf_counter_ns()

    def connect(port):
        connection = socket.create_connection(("127.0.0.1", port), timeout=5)
        connection.settimeout(5)
        sockets.append(connection)
        return connection

    def wait_accepted(connection, port):
        # TCP connect alone only proves that the listen backlog accepted a SYN.
        # Require the matching server-side inode to be owned by this Yosys PID
        # before either timed request is sent. No readiness RPC changes the DB
        # or warms a graph query, and no TCP option changes the transport.
        remote_port = connection.getsockname()[1]
        loopback = int.from_bytes(socket.inet_aton("127.0.0.1"), sys.byteorder)
        local_address = f"{loopback:08X}:{port:04X}"
        remote_address = f"{loopback:08X}:{remote_port:04X}"
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            table = Path(f"/proc/{child.pid}/net/tcp").read_text(encoding="ascii")
            inodes = set()
            for line in table.splitlines()[1:]:
                fields = line.split()
                if len(fields) > 9 and fields[1] == local_address and fields[2] == remote_address and fields[3] == "01":
                    inodes.add("socket:[" + fields[9] + "]")
            for entry in Path(f"/proc/{child.pid}/fd").iterdir():
                try:
                    if os.readlink(entry) in inodes:
                        return int(entry.name)
                except FileNotFoundError:
                    pass
            if child.poll() is not None:
                raise RuntimeError("Yosys exited before accepting cancellation sockets")
            time.sleep(0.001)
        raise RuntimeError("Yosys did not accept a preconnected cancellation socket")

    def check_envelope(status, value, request_id):
        if status != 200 or not isinstance(value, dict) or value.get("jsonrpc") != "2.0" or \
                type(value.get("id")) is not type(request_id) or value.get("id") != request_id or \
                (("result" in value) == ("error" in value)):
            raise RuntimeError("Cancellation RPC returned an invalid response envelope")

    def cancel(connection, attempt):
        request_id = "http-cancel-control-" + str(attempt)
        message = request(request_id, "design.cancelRequest", dict(requestId=query_id))
        before_send = time.perf_counter_ns()
        connection.sendall(message)
        status, value, _, _ = read_response(connection)
        check_envelope(status, value, request_id)
        result = value.get("result")
        if not isinstance(result, dict) or type(result.get("cancelled")) is not bool:
            raise RuntimeError("Cancellation RPC did not return its actual boolean result")
        connection.close()
        return result["cancelled"], before_send

    try:
        source = ("// " + source_marker + "\n" + f"module cancel_top(input [{count - 1}:0] a,b, output [{count - 1}:0] y);\n" +
                  "\n".join(f"assign y[{index}] = a[{index}] ^ b[{index}];" for index in range(count)) + "\nendmodule\n")
        source_fd = os.memfd_create("ngb_cancel.v", os.MFD_CLOEXEC)
        encoded = source.encode("utf-8")
        written = 0
        while written < len(encoded):
            written += os.write(source_fd, encoded[written:])
        os.lseek(source_fd, 0, os.SEEK_SET)
        child = subprocess.Popen(["stdbuf", "-oL", args.yosys, "-Q", "-T", "-m", args.plugin,
                                  "-c", str(Path(__file__).with_name("host.tcl"))],
                                 env=dict(os.environ, NGB_PROVIDER_TOKEN=token), pass_fds=(source_fd,),
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        readers = [threading.Thread(target=reader, args=(child.stdout, True), daemon=True),
                   threading.Thread(target=reader, args=(child.stderr,), daemon=True)]
        for thread in readers:
            thread.start()
        ready = command(f"read_verilog /proc/self/fd/{source_fd}; hierarchy -top cancel_top; proc; " +
                        f"select -assert-count {count} t:$xor; ngb_provider_start -retain 1")[0]
        if ready.get("host") != "127.0.0.1" or ready.get("revision") != 1:
            raise RuntimeError("Cancellation host did not publish its actual initial graph")
        port = ready["port"]
        query_socket, cancel_socket = connect(port), connect(port)
        accepted_fds = [wait_accepted(query_socket, port), wait_accepted(cancel_socket, port)]
        if accepted_fds[0] == accepted_fds[1]:
            raise RuntimeError("Cancellation sockets did not have distinct accepted workers")
        report["preconnectedAcceptedSockets"] = 2
        scope = dict(designId="yosys-design", revision=1, moduleName="cancel_top", occurrencePath=[], includeLeafCells=True)
        graph_request = request(query_id, "design.getModuleGraph", scope)

        def receive_query():
            try:
                query_result["response"] = read_response(query_socket)
            except Exception as error:
                query_result["error"] = error
            finally:
                query_done.set()

        query_thread = threading.Thread(target=receive_query, daemon=True)
        query_thread.start()
        report["graphQueries"] += 1
        query_socket.sendall(graph_request)
        accepted_cancel_start = None
        for attempt in range(1, 33):
            cancelled, before_send = cancel(cancel_socket, attempt)
            report["cancelAttempts"].append(dict(attempt=attempt, cancelled=cancelled))
            if cancelled:
                accepted_cancel_start = before_send
                break
            # Only a pre-registration false can be retried. Never rerun the
            # graph query or discard an already completed successful response.
            if query_done.is_set():
                raise RuntimeError("The single graph query completed before cancellation was accepted")
            cancel_socket = connect(port)
            wait_accepted(cancel_socket, port)
        if accepted_cancel_start is None:
            raise RuntimeError("Cancellation was never accepted for the single graph query")
        if not query_done.wait(timeout=5):
            raise RuntimeError("Cancelled graph query did not finish its complete HTTP response")
        if "error" in query_result:
            raise RuntimeError("Cancelled graph response could not be read") from query_result["error"]
        status, value, body_bytes, completed = query_result["response"]
        check_envelope(status, value, query_id)
        error = value.get("error")
        if not isinstance(error, dict) or error.get("code") != -32008 or error.get("data", {}).get("code") != "CANCELLED":
            raise RuntimeError("The original graph query did not return actual CANCELLED")
        elapsed_ns = completed - accepted_cancel_start
        report["acceptedCancelAttempt"] = len(report["cancelAttempts"])
        report["cancelToCompleteResponseMs"] = elapsed_ns / 1_000_000
        report["queryResponse"] = dict(httpStatus=status, errorCode=-32008, code="CANCELLED", bodyBytes=body_bytes)
        if not 0 <= elapsed_ns <= 100_000_000:
            raise RuntimeError("Real HTTP cancellation exceeded the unchanged 100 ms limit")
        query_thread.join(timeout=1)
        query_socket.close()

        cleanup_socket = connect(port)
        wait_accepted(cleanup_socket, port)
        registry_active, _ = cancel(cleanup_socket, "after-complete")
        if registry_active:
            raise RuntimeError("Completed graph request remained in the cancellation registry")
        # Reusing the exact ID proves that it was erased, rather than merely
        # left registered with an already-set cancellation flag.
        info_socket = connect(port)
        wait_accepted(info_socket, port)
        info_socket.sendall(request(query_id, "design.getInfo", {}))
        info_status, info, _, _ = read_response(info_socket)
        check_envelope(info_status, info, query_id)
        if info.get("result", {}).get("sourceRevision") != 1:
            raise RuntimeError("Completed cancellation did not release its request identity")
        info_socket.close()
        report["registryCleared"] = True
        report["requestIdentityReused"] = True
        command("ngb_provider_stop")
        with diagnostic_lock:
            if diagnostics:
                raise RuntimeError("Expected HTTP cancellation emitted an error diagnostic")
        if leaked.is_set() or invalid_diagnostic.is_set():
            raise RuntimeError("Cancellation diagnostic leaked credentials/source or was malformed")
        report["status"] = "passed"
    except Exception as error:
        failure = error
    finally:
        for connection in sockets:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            connection.close()
        if query_thread is not None:
            query_thread.join(timeout=1)
            if query_thread.is_alive():
                failure = failure or RuntimeError("Cancellation response reader did not finish")
        forced = False
        if child is not None:
            try:
                if child.poll() is None:
                    child.stdin.write("quit\n")
                    child.stdin.flush()
            except (BrokenPipeError, OSError):
                pass
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                forced = True
                child.kill()
                child.wait()
                failure = failure or RuntimeError("Cancellation acceptance required forced shutdown")
            for thread in readers:
                thread.join(timeout=1)
                if thread.is_alive():
                    failure = failure or RuntimeError("Cancellation host output reader did not finish")
            report["childExitCode"] = child.returncode
            if child.returncode or leaked.is_set() or invalid_diagnostic.is_set():
                failure = failure or RuntimeError("Cancellation host exit/diagnostic verification failed")
        report["forcedShutdown"] = forced
        report["credentialOrSourceLeaks"] = int(leaked.is_set())
        report["invalidDiagnostics"] = int(invalid_diagnostic.is_set())
        with diagnostic_lock:
            report["unexpectedDiagnostics"] = len(diagnostics)
            if diagnostics:
                failure = failure or RuntimeError("Cancellation emitted an unexpected host diagnostic")
                # Preserve the actual owning classification without exporting
                # raw requests, complete records or netlist-bearing fields.
                report["hostDiagnostics"] = []
                for record in diagnostics[:4]:
                    details = record.get("details", {})
                    original = details.get("error", {})
                    if not isinstance(original, dict):
                        original = {}
                    report["hostDiagnostics"].append(dict(
                        operation=safe_text(details.get("operation", ""), 256),
                        code=safe_text(details.get("code", ""), 256),
                        documentRevision=details.get("documentRevision") if type(details.get("documentRevision")) is int else None,
                        error={key: safe_text(original[key], 1024) for key in ("name", "message", "nativeType")
                               if key in original and isinstance(original[key], str)}))
        if source_fd is not None:
            os.close(source_fd)
        if failure is not None:
            report["status"] = "failed"
            stack = "".join(traceback.format_exception(type(failure), failure, failure.__traceback__))
            report["diagnostic"] = dict(operation="yosys.cancel-http", code="yosys.cancel-http-acceptance-failed",
                                         documentRevision=1, moduleName="cancel_top", requestId=query_id,
                                         error=dict(name=type(failure).__name__, message=safe_text(failure, 1024), stack=safe_text(stack, 4096)))
        print(json.dumps(report))
    if failure is not None:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
