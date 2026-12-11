"""Optional Linux alias expansion regression; only the real Yosys child is memory-capped."""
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
    descriptors = []
    child = None
    failure = None
    report = dict(status="running", childAddressSpaceLimitMiB=512)
    lines = queue.Queue()
    diagnostics = []
    readers = []
    leaked = threading.Event()

    def source(top, width, name):
        return (f"module {top}(input [{width - 1}:0] a,output y); wire [{width - 1}:0] \\" + name +
                f" ; genvar i; generate for(i=0;i<{width};i=i+2) begin:lanes assign \\" + name +
                " [i]=a[i]; end endgenerate assign y=a[0]; endmodule\n")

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
            if primary:
                lines.put(line.rstrip())
        if primary:
            lines.put(None)

    def command(text, failed=False):
        child.stdin.write(text + "\n")
        child.stdin.flush()
        captured = []
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            line = lines.get(timeout=max(0.01, deadline - time.monotonic()))
            if line is None:
                raise RuntimeError("Yosys exited during alias regression")
            if line.startswith("NGB_PROVIDER_DIAGNOSTIC "):
                diagnostic = json.loads(line[len("NGB_PROVIDER_DIAGNOSTIC "):])
                diagnostics.append(diagnostic)
            captured.append(line)
            if line.startswith("NGB_TEST_COMMAND_DONE "):
                if line != "NGB_TEST_COMMAND_DONE " + ("1" if failed else "0"):
                    raise RuntimeError("Unexpected alias owner command outcome")
                return captured
        raise RuntimeError("Alias owner command exceeded its deadline")

    try:
        normal_name = "long_" + "n" * 1019
        # Unroll short names in the host, then rename one real DB wire on its
        # owner thread. Otherwise a frontend may copy the long spelling while
        # expanding generate blocks, before the plugin can enforce its budget.
        normal = memory_source("ngb_alias_normal.v", source("normal_top", 4096, "w"))
        oversized = memory_source("ngb_alias_oversized.v", source("huge_top", 65536, "w"))
        oversized_name = "long_" + "n" * 65525

        def restrict_child():
            resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))

        harness = Path(__file__).with_name("host.tcl")
        child = subprocess.Popen(["stdbuf", "-oL", args.yosys, "-Q", "-T", "-m", args.plugin, "-c", str(harness)],
                                 env=dict(os.environ, NGB_PROVIDER_TOKEN=token), pass_fds=tuple(descriptors),
                                 preexec_fn=restrict_child, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True, bufsize=1)
        readers = [threading.Thread(target=reader, args=(child.stdout, True), daemon=True),
                   threading.Thread(target=reader, args=(child.stderr,), daemon=True)]
        for thread in readers:
            thread.start()
        records = command(f"read_verilog {normal}; hierarchy -top normal_top; proc; select -module normal_top; "
                          f"rename w {normal_name}; select -clear; ngb_provider_start")
        ready = json.loads(next(line[len("NGB_PROVIDER_READY "):] for line in records if line.startswith("NGB_PROVIDER_READY ")))
        url = f"http://127.0.0.1:{ready['port']}/rpc"

        def rpc(method, params):
            request = urllib.request.Request(url, data=json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)).encode(),
                                             headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=30) as response:
                value = json.load(response)
            if "error" in value:
                raise RuntimeError("Alias regression RPC failed")
            return value["result"]

        info = rpc("design.getInfo", {})
        scope = dict(designId=info["designId"], revision=1, moduleName="normal_top", occurrencePath=[], includeLeafCells=True)
        graph = rpc("design.getModuleGraph", scope)
        runs = [assign for assign in graph["assigns"] if assign["lhs"]["canonicalId"] == normal_name]
        if len(runs) != 2048 or any(item["lhs"]["signalSpan"]["left"] != index * 2 for index, item in enumerate(runs)):
            raise RuntimeError("Normal large alias extraction lost run order or narrowed the supported budget")
        report["normal"] = dict(identifierCharacters=len(normal_name), width=4096, runs=len(runs), revision=1)
        command(f"design -reset; read_verilog {oversized}; hierarchy -top huge_top; proc; select -module huge_top; "
                f"rename w {oversized_name}; select -clear; ngb_provider_publish", failed=True)
        owned = [record for record in diagnostics if record["details"].get("operation") == "yosys.provider.publish"]
        if len(owned) != 1 or owned[0]["details"].get("code") != "YOSYS_EXTRACTION_BUDGET" or \
                owned[0]["details"]["error"].get("name") != "ExtractionError" or \
                owned[0]["details"]["error"].get("message") != "Expanded alias output exceeds JSON budgets":
            raise RuntimeError("Alias expansion failure did not preserve its original owning diagnostic")
        if rpc("design.getInfo", {})["sourceRevision"] != 1 or rpc("design.getModuleGraph", scope) != graph:
            raise RuntimeError("Failed alias publication changed the old snapshot or left busy set")
        command("ngb_provider_stop")
        report["oversized"] = dict(identifierCharacters=65530, width=65536, rejectedBeforePublication=True,
                                   preservedRevision=1, originalDiagnostics=1)
        report["status"] = "passed"
    except Exception as error:
        failure = error
        report["status"] = "failed"
        report["diagnostic"] = dict(operation="yosys.alias-budget", code="yosys.alias-budget-regression-failed",
                                    error=dict(name=type(error).__name__, message=str(error).replace(token, "[redacted]"),
                                               stack=traceback.format_exc().replace(token, "[redacted]")))
    finally:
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
                child.kill()
                child.wait()
                failure = failure or RuntimeError("Alias regression required forced shutdown")
            for thread in readers:
                thread.join(timeout=1)
                if thread.is_alive():
                    failure = failure or RuntimeError("Alias output reader did not finish")
            report["childExitCode"] = child.returncode
            report["childPeakRssKiB"] = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
            if child.returncode or leaked.is_set():
                failure = failure or RuntimeError("Alias regression exit/credential verification failed")
        for descriptor in descriptors:
            os.close(descriptor)
        if failure is not None:
            report["status"] = "failed"
        print(json.dumps(report))
    if failure is not None:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
