"""Run from a fresh Linux handoff extraction or an approved NGB checkout."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
CPP = Path("examples/yosys_adapter/cpp_plugin")
NATIVE = Path("dc_runs/ngb_native")
PLUGIN = Path("dc_runs/yosys_cpp_build")
CONTRACT = ("data_provider_contract provider_ir_adapter provider_lazy_loader provider_snapshot_extension "
            "provider_source_selection timing_freshness")
WORKSPACE = ("live_provider_input live_provider_session provider_workspace provider_hierarchy "
             "provider_snapshot_view provider_snapshot_compare")


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def check_package():
    manifest = Path("SHA256SUMS")
    if not manifest.exists():
        require((ROOT / ".git").exists() and not Path("AI_TASK.txt").exists(), "Missing handoff manifest")
        return
    seen = set()
    for line in manifest.read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        path = Path(name)
        require(not path.is_absolute() and ".." not in path.parts and ROOT in path.resolve().parents
                and not path.is_symlink() and name not in seen, "Invalid manifest path")
        require(hashlib.sha256(path.read_bytes()).hexdigest() == digest, "Hash mismatch: " + name)
        seen.add(name)
    require({"START_HERE.md", "AI_TASK.txt", "tools/eda/ngb.tcl", "tools/verify_ngb_handoff.py",
             "tests/e2e/yosys_cpp_tcl_e2e.mjs"} <= seen, "Incomplete handoff manifest")


def check_counts(text, kind, expected):
    if kind == "node":
        rows = re.findall(r"^# (tests|pass|fail|skipped|cancelled|todo) (\d+)$", text, re.M)
        expected_totals = {"tests": str(expected), "pass": str(expected), "fail": "0", "skipped": "0",
                           "cancelled": "0", "todo": "0"}
        require(len(rows) == len(expected_totals) and dict(rows) == expected_totals, "Incomplete Node run")
    elif kind == "python":
        require(re.search(r"^Ran %d tests in " % expected, text, re.M) and re.search(r"^OK$", text, re.M),
                "Python test count mismatch or skipped test")
    elif kind == "ctest":
        require(f"100% tests passed, 0 tests failed out of {expected}\n" in text
                and "Not Run" not in text and "Skipped" not in text, "CTest omitted a required case")
    else:
        raise ValueError("Unknown test runner")


def verify(out, env, results):
    def run(label, *args, kind=None, count=None, marker=None):
        row = dict(step=label, status="failed", log=label + ".log")
        results.append(row)
        print("RUN", label, flush=True)
        started = time.monotonic()
        path = out / row["log"]
        with path.open("xb") as log:
            proc = subprocess.run(args, stdout=log, stderr=subprocess.STDOUT, env=env, stdin=subprocess.DEVNULL)
        row.update(exit=proc.returncode, seconds=round(time.monotonic() - started, 3))
        require(proc.returncode == 0, "Command failed")
        if kind or marker:
            text = path.read_text(encoding="utf-8", errors="replace")
            if kind:
                check_counts(text, kind, count)
                row["passed"] = count
            if marker:
                require(marker in text, "Missing end-to-end receipt")
        row["status"] = "passed"

    def node(label, count, *files):
        run(label, "node", "--test", "--test-reporter=tap", "--test-concurrency=1", *files,
            kind="node", count=count)

    def e2e(label, count, *names):
        node(label, count, *["tests/e2e/yosys_" + name + "_e2e.mjs" for name in names])

    def build(label, src, dest, mode, count, *options):
        run(label + "-configure", "cmake", "-S", src, "-B", dest, "-DCMAKE_BUILD_TYPE=" + mode, *options)
        run(label + "-build", "cmake", "--build", dest, "-j2")
        run(label + "-test", "ctest", "--test-dir", dest, "--output-on-failure", "--no-tests=error",
            kind="ctest", count=count)

    build("native", "native", NATIVE, "Release", 10, "-DNGB_BUILD_TESTS=ON")
    build("plugin", CPP, PLUGIN, "RelWithDebInfo", 6, "-DNGB_BUILD_YOSYS_PLUGIN=ON",
          "-DNGB_PROVIDER_BUILD_TESTS=ON", "-DYOSYS_CONFIG=" + env["YOSYS_CONFIG"],
          "-DYOSYS_INCLUDE_DIR=" + env["YOSYS_INCLUDE_DIR"])
    for label, count, names in (("contract", 88, CONTRACT), ("workspace", 132, WORKSPACE)):
        node(label, count, *["tests/unit/" + name + ".test.js" for name in names.split()])
    node("hierarchy", 19, "tests/unit/hierarchy_provider.test.js", "tests/unit/hierarchy_timing.test.js",
         "tests/unit/hierarchy_instance_compare.test.js")
    node("plugin-unit", 45, *sorted((CPP / "tests").glob("*.test.mjs")))
    run("selection-stream", "python3", "-B", "tests/e2e/selection_events_tcl_e2e.py", kind="python", count=4)
    run("owner-lifecycle", "python3", "-B", "tests/e2e/yosys_qa_helpers_e2e.py", kind="python", count=9)
    run("file-shell", "node", "tests/e2e/ngb_tcl_shell_browser_e2e.mjs", env["NGB_NATIVE_BINARY"],
        marker="draft recovery and Process Log passed")
    run("embedded-shell", "node", "tests/e2e/yosys_cpp_tcl_e2e.mjs", env["NGB_NATIVE_BINARY"],
        marker="native readback, scope rejection, stale, refresh and stop passed")
    run("plugin-browser", "node", CPP / "tests/plugin_e2e.mjs", marker='"browser":{"stages":[')
    e2e("source-identity", 2, "adapter")
    e2e("history-pages", 2, "qa_history_pages", "qa_read_selection")
    e2e("workflows", 5, "workflow_regressions")
    e2e("real-graphs", 3, "qa_helpers_large", "qa_scenario")
    e2e("online", 1, "qa_online_large")


def environment():
    env = os.environ.copy()
    for tool in ("tclsh", "node", "python3", "cmake", "ctest", "gzip", "stdbuf", "bash"):
        require(shutil.which(tool), "Missing " + tool)
    for name in ("NGB_YOSYS_BINARY", "YOSYS_CONFIG", "YOSYS_INCLUDE_DIR", "NGB_CHROME", "NGB_PLAYWRIGHT_MODULE"):
        path = Path(env.get(name, ""))
        require(path.is_absolute() and path.exists(), "Set an absolute path for " + name)
        if name in ("NGB_YOSYS_BINARY", "YOSYS_CONFIG", "NGB_CHROME"):
            require(path.is_file() and os.access(path, os.X_OK), "Executable required for " + name)
    require((Path(env["YOSYS_INCLUDE_DIR"]) / "kernel/yosys.h").is_file(), "Missing Yosys SDK")
    for name in ("ngb", "examples/yosys_adapter/start_provider_gui.sh"):
        require(os.access(name, os.X_OK), "Restore execute permission for " + name)
    for key in ("NGB_YOSYS_CORE_ONLY", "NGB_QA_ONLY_CAPTION", "NGB_PROVIDER_TOKEN", "NGB_SHELL_WAIT", "NGB_RELEASE_AUDIT",
                "NGB_RELEASE_EVIDENCE", "NGB_LAUNCHER_BIN", "NGB_PROVIDER_URL", "PYTHONOPTIMIZE"):
        env.pop(key, None)
    env.update(NGB_NATIVE_BINARY=str(ROOT / NATIVE / "ngb"), NGB_YOSYS_PLUGIN=str(ROOT / PLUGIN / "ngb_provider.so"),
               NGB_YOSYS_BROWSER="1", NGB_YOSYS_WORKFLOW_LANE="all", NGB_RUNTIME="node",
               NGB_TCLSH=shutil.which("tclsh"), NGB_PYTHON=shutil.which("python3"), CTEST_OUTPUT_ON_FAILURE="1")
    return env


def main():
    os.chdir(ROOT)
    os.umask(0o077)
    Path("dc_runs").mkdir(exist_ok=True)
    out = Path(tempfile.mkdtemp(prefix="handoff-check-", dir="dc_runs"))
    report = {"operation": "ngb.handoff.verify", "status": "failed", "steps": []}
    print("Evidence", out, flush=True)
    try:
        check_package()
        if Path("SHA256SUMS").is_file():
            report["manifestSha256"] = hashlib.sha256(Path("SHA256SUMS").read_bytes()).hexdigest()
        verify(out, environment(), report["steps"])
        report["status"] = "passed"
    except Exception as error:
        # Keep raw output private. Portable errors contain no browser URL, RPC or command arguments.
        report.update(code="verification.failed", step=report["steps"][-1]["step"] if report["steps"] else "preflight",
                      error={"type": type(error).__name__, "message": str(error) if isinstance(error, RuntimeError)
                             else "Check input files and tools"})
    finally:
        (out / "result.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(report["status"], report.get("step", ""), report.get("error", {}).get("message", ""))
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
