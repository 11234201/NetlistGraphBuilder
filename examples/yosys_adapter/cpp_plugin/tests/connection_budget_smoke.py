"""Optional Linux expanded-connection regression; cap only the real Yosys child."""
import argparse
import json
import os
from pathlib import Path
import queue
import resource
import secrets
import subprocess
import threading
import time
import traceback
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--yosys", required=True)
    parser.add_argument("--plugin", required=True)
    args = parser.parse_args()
    token = secrets.token_hex(32)
    private_marker = "NGB_CONNECTION_PRIVATE_/"
    descriptors = []
    child = None
    readers = []
    failure = None
    diagnostics = []
    diagnostic_lock = threading.Lock()
    lines = queue.Queue()
    leaked = threading.Event()
    diagnostic_leak = threading.Event()
    report = dict(status="running", childAddressSpaceLimitMiB=512, cases=[])

    def identifier(length):
        return private_marker + "n" * (length - len(private_marker))

    def source(top, kind, count, name):
        if kind == "cell-id":
            ports = ["p" + str(index) for index in range(count)]
            text = "(* blackbox *) module target(" + ",".join("input " + pin for pin in ports) + "); endmodule\n"
            text += f"module {top}(input a); target u(" + ",".join("." + pin + "(a)" for pin in ports) + "); endmodule\n"
            return text, "u"
        if kind == "segments":
            text = f"(* blackbox *) module target(input [{count - 1}:0] p); endmodule\n"
            text += f"module {top}(input [1:0] a); target u(.p({{{count // 2}{{a[0],1'b0}}}})); endmodule\n"
            return text, "a"
        if kind == "pin-id":
            # The long formal spelling occurs only twice in the input. Flatten
            # copies its interned port ID, so the frontend does not expand a
            # count * name-length source file before the plugin can inspect it.
            text = "(* blackbox *) module target(input \\" + name + " ); endmodule\n"
            text += "module wrapper(input a); target u(.\\" + name + " (a)); endmodule\n"
            cell_type = "wrapper"
        else:
            text = "(* blackbox *) module target(input p); endmodule\n"
            cell_type = "target"
        port = "a" if kind == "pin-id" else "p"
        text += (f"module {top}(input a); genvar i; generate for(i=0;i<{count};i=i+1) begin:lanes " +
                 f"{cell_type} u(.{port}(a)); end endgenerate endmodule\n")
        return text, None if kind == "pin-id" else "a"

    def memory_source(name, text):
        descriptor = os.memfd_create(name, os.MFD_CLOEXEC)
        descriptors.append(descriptor)
        data = text.encode("utf-8")
        written = 0
        while written < len(data):
            written += os.write(descriptor, data[written:])
        os.lseek(descriptor, 0, os.SEEK_SET)
        return f"/proc/self/fd/{descriptor}"

    def reader(stream, primary=False):
        tail = ""
        for line in stream:
            if token in tail + line:
                leaked.set()
            tail = (tail + line)[-(len(token) - 1):]
            if line.startswith("NGB_PROVIDER_DIAGNOSTIC "):
                payload = line[len("NGB_PROVIDER_DIAGNOSTIC "):]
                if token in payload or private_marker in payload or "module " in payload:
                    diagnostic_leak.set()
                try:
                    record = json.loads(payload)
                except (ValueError, TypeError):
                    diagnostic_leak.set()
                else:
                    with diagnostic_lock:
                        if len(diagnostics) < 64:
                            diagnostics.append(record)
                        else:
                            diagnostic_leak.set()
            if primary and line.startswith(("NGB_PROVIDER_READY ", "NGB_TEST_COMMAND_DONE ")):
                lines.put(line.rstrip())
        if primary:
            lines.put(None)

    def command(text, failed=False):
        child.stdin.write(text + "\n")
        child.stdin.flush()
        records = []
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                line = lines.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty as error:
                raise RuntimeError("Connection owner command exceeded its deadline") from error
            if line is None:
                raise RuntimeError("Yosys exited during connection regression")
            if line.startswith("NGB_PROVIDER_READY "):
                records.append(line)
            if line.startswith("NGB_TEST_COMMAND_DONE "):
                if line != "NGB_TEST_COMMAND_DONE " + ("1" if failed else "0"):
                    raise RuntimeError("Unexpected connection owner command outcome")
                return records
        raise RuntimeError("Connection owner command exceeded its deadline")

    try:
        # All generation uses short signal/cell names, except a pin spelling
        # present once per wrapper definition. Rename/flatten is owner-only.
        shapes = [("target", 1024, 8192), ("cell-id", 1024, 8192),
                  ("pin-id", 512, 8192), ("segments", 1024, 4096)]
        fixtures = []
        for index, (kind, normal_count, oversized_count) in enumerate(shapes):
            pair = []
            for label, count, length in [("normal", normal_count, 1024), ("oversized", oversized_count, 65530)]:
                top = f"connection_{index}_{label}"
                name = identifier(length)
                text, rename = source(top, kind, count, name)
                path = memory_source(top + ".v", text)
                pair.append(dict(top=top, count=count, name=name, path=path, rename=rename))
            fixtures.append((kind, pair))

        def restrict_child():
            resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))

        child = subprocess.Popen(["stdbuf", "-oL", args.yosys, "-Q", "-T", "-m", args.plugin,
                                  "-c", str(Path(__file__).with_name("host.tcl"))],
                                 env=dict(os.environ, NGB_PROVIDER_TOKEN=token), pass_fds=tuple(descriptors),
                                 preexec_fn=restrict_child, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True, bufsize=1)
        readers = [threading.Thread(target=reader, args=(child.stdout, True), daemon=True),
                   threading.Thread(target=reader, args=(child.stderr,), daemon=True)]
        for thread in readers:
            thread.start()
        url = None
        revision = 0

        def rpc(method, params):
            request = urllib.request.Request(url, data=json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)).encode(),
                                             headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=30) as response:
                value = json.load(response)
            if "error" in value:
                raise RuntimeError("Connection regression RPC failed")
            return value["result"]

        for kind, (normal, oversized) in fixtures:
            def prepare(fixture):
                result = f"design -reset; read_verilog {fixture['path']}; hierarchy -top {fixture['top']}; proc"
                if kind == "pin-id":
                    result += "; flatten"
                if fixture["rename"]:
                    result += f"; select -module {fixture['top']}; rename {fixture['rename']} {fixture['name']}; select -clear"
                return result

            action = "ngb_provider_start -retain 1" if url is None else "ngb_provider_publish"
            records = command(prepare(normal) + "; " + action)
            revision += 1
            if url is None:
                ready = json.loads(records[0][len("NGB_PROVIDER_READY "):])
                url = f"http://127.0.0.1:{ready['port']}/rpc"
            info = rpc("design.getInfo", {})
            scope = dict(designId=info["designId"], revision=revision, moduleName=normal["top"],
                         occurrencePath=[], includeLeafCells=True)
            graph = rpc("design.getModuleGraph", scope)
            expected_connections = 1 if kind == "segments" else normal["count"]
            if info["sourceRevision"] != revision or len(graph["connections"]) != expected_connections:
                raise RuntimeError("Normal connection extraction lost records or narrowed the supported budget")
            if kind == "segments":
                signal = graph["connections"][0]["signal"]
                items = signal.get("items", [])
                if signal["kind"] != "concat" or len(items) != normal["count"] or \
                        sum(item.get("canonicalId") == normal["name"] for item in items) != normal["count"] // 2:
                    raise RuntimeError("Normal connection extraction lost repeated signal segments")
            elif kind == "target":
                if any(connection["signal"].get("canonicalId") != normal["name"] for connection in graph["connections"]):
                    raise RuntimeError("Normal fanout did not retain the long signal identity")
            elif any(connection["cellId" if kind == "cell-id" else "pinId"] != normal["name"]
                     for connection in graph["connections"]):
                raise RuntimeError("Normal connection extraction changed a cell/pin identity")
            with diagnostic_lock:
                diagnostic_count = len(diagnostics)
            command(prepare(oversized) + "; ngb_provider_publish", failed=True)
            with diagnostic_lock:
                owned = diagnostics[diagnostic_count:]
            if len(owned) != 1:
                raise RuntimeError("Connection budget failure did not have one owning diagnostic")
            details = owned[0].get("details", {})
            if details.get("operation") != "yosys.provider.publish" or details.get("code") != "YOSYS_EXTRACTION_BUDGET" or \
                    details.get("documentRevision") != revision or details.get("preservedSnapshots") is not True or \
                    details.get("snapshotCommitted") is not False or details.get("error", {}).get("name") != "ExtractionError" or \
                    details["error"].get("message") != "Expanded connection output exceeds JSON budgets":
                raise RuntimeError("Connection failure lost the original diagnostic or revision scope")
            if rpc("design.getInfo", {})["sourceRevision"] != revision or rpc("design.getModuleGraph", scope) != graph:
                raise RuntimeError("Failed connection publication changed the old snapshot or left busy set")
            report["cases"].append(dict(kind=kind, normalIdentifierCharacters=1024, normalCount=normal["count"],
                                        normalConnections=expected_connections, oversizedIdentifierCharacters=65530,
                                        oversizedCount=oversized["count"], originalDiagnostics=1, preservedRevision=revision))
        command("ngb_provider_stop")
        if leaked.is_set() or diagnostic_leak.is_set():
            raise RuntimeError("Connection diagnostic leaked a credential or netlist identity")
        report["status"] = "passed"
    except Exception as error:
        failure = error
        report["status"] = "failed"
    finally:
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
                failure = failure or RuntimeError("Connection regression required forced shutdown")
            for thread in readers:
                thread.join(timeout=1)
                if thread.is_alive():
                    failure = failure or RuntimeError("Connection output reader did not finish")
            report["childExitCode"] = child.returncode
            report["childPeakRssKiB"] = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
            if child.returncode or leaked.is_set() or diagnostic_leak.is_set():
                failure = failure or RuntimeError("Connection exit/diagnostic verification failed")
        report["forcedShutdown"] = forced
        report["credentialLeaks"] = int(leaked.is_set())
        report["diagnosticSourceLeaks"] = int(diagnostic_leak.is_set())
        for descriptor in descriptors:
            os.close(descriptor)
        if failure is not None:
            report["status"] = "failed"
            # Include cleanup failures too. Raw host lines/DTO/source never
            # enter this bounded diagnostic; preserve the original traceback.
            stack = "".join(traceback.format_exception(type(failure), failure, failure.__traceback__))
            report["diagnostic"] = dict(operation="yosys.connection-budget", code="yosys.connection-budget-regression-failed",
                                         error=dict(name=type(failure).__name__, message=str(failure).replace(token, "[redacted]")[:1024],
                                                    stack=stack.replace(token, "[redacted]")[-4096:]))
        print(json.dumps(report))
    if failure is not None:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
