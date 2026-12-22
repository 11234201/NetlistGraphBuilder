"""Build the portable reference from a trusted Git snapshot, never a working tree.

Linux: git archive --format=tar HEAD | python3 tools/build_ngb_handoff.py dc_runs/handoff.zip
"""
import hashlib
import json
from pathlib import Path, PurePosixPath
import posixpath
import re
import sys
import tarfile
import zipfile

# Relative to the repository root. No logs, build trees, .git, or internal designs.
DIRECTORIES = ("tools/vendor/acorn/", "native/", "src/", "vendor/", "tools/eda/", "examples/yosys_adapter/",
               "tests/helpers/", "tests/native/")
FILES = """
CMakeLists.txt index.html styles.css package.json ngb
tools/verify_ngb_handoff.py tools/launcher-options.mjs tools/launcher-state.mjs tools/terminal_log.sh
tools/serve.mjs tools/http_responses.mjs tools/log_retention.mjs tools/provider_proxy.mjs tools/terminal_log.mjs
tools/serve.py tools/http_responses.py tools/log_retention.py tools/provider_proxy.py tools/terminal_log.py
tools/build_file_ir_runtime.mjs tools/module_graph.mjs tools/liberty_ir_*.mjs tools/liberty_ir_job.py
tools/workbench_*.mjs tools/workbench_*.py tools/mock_*.mjs
tools/hierarchy_provider.mjs tools/hierarchy_http.mjs tools/hierarchy_index.mjs tools/large_corpus_provider.mjs
tools/index_hierarchy.py tools/index_large_corpus.py tools/hierarchy_timing.mjs tools/hierarchy_timing.tcl
tests/unit/hierarchy_provider.test.js tests/unit/hierarchy_timing.test.js tests/unit/hierarchy_instance_compare.test.js
tests/e2e/acceptance_diagnostics.mjs tests/e2e/acceptance_diagnostics.py tests/e2e/browser_test_session.mjs
tests/e2e/native_cmake_e2e.py tests/e2e/native_launcher_e2e.py tests/e2e/native_launcher_tcl.test.tcl
tests/e2e/ngb_tcl_shell_browser_e2e.mjs tests/e2e/ngb_tcl_shell_e2e.py tests/e2e/selection_events_tcl_e2e.py
tests/e2e/yosys_*.mjs tests/e2e/yosys_*.py tests/e2e/yosys_*.tcl
docs/design/internal_ngb_handoff.md docs/design/internal_ngb_tcl_tutorial.md docs/design/internal_ngb_plugin_tutorial.md
docs/plans/internal_ngb_plugin_ai_implementation.md docs/plans/internal_ngb_tcl_ai_implementation.md
docs/design/live_data_provider_contract_v1.md docs/design/provider_snapshot_extension_v1.md
docs/SKILLS_AND_RULES.md docs/LINUX_SINGLE_FILE_LAUNCHER.md docs/plans/remote_workbench_commands.md
docs/guide/08-remote-workbench-and-eda.md docs/guide/10-live-snapshot-adapter.md docs/guide/11-shell-bidirectional-workflow.md
docs/plans/yosys_cpp_inprocess_plugin_plan_2026_12.md docs/progress/yosys_cpp_plugin_execution_2026_12.md
docs/plans/yosys_ngb_bidirectional_qa_scenario_2026_12.md
""".split()
FILES += ["tests/unit/" + name + ".test.js" for name in """
data_provider_contract provider_ir_adapter provider_lazy_loader provider_snapshot_extension provider_source_selection timing_freshness
live_provider_input live_provider_session provider_workspace provider_hierarchy provider_snapshot_view provider_snapshot_compare
""".split()]
EXECUTABLE = {"ngb", "tools/terminal_log.sh", "examples/yosys_adapter/start_provider_gui.sh"}


def contents(stream):
    files = {}
    pending = set(FILES)
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for entry in archive:
            if entry.isdir():
                continue
            name = entry.name
            path = PurePosixPath(name)
            if not name.startswith(DIRECTORIES):
                matches = {pattern for pattern in FILES if path.match(pattern) and len(path.parts) == pattern.count("/") + 1}
                if not matches:
                    continue
                pending -= matches
            if (not entry.isfile() or path.is_absolute() or name != str(path) or ".." in path.parts
                    or any(ch in name for ch in "\\\r\n:") or name in files or "dc_runs" in path.parts
                    or path.name.startswith(".env") or path.suffix in {".pem", ".key", ".log", ".so", ".o", ".pyc"}):
                raise ValueError("Unsafe handoff entry")
            files[name] = archive.extractfile(entry).read()
        commit = archive.pax_headers.get("comment", "")
    if pending or not re.fullmatch(r"[a-f0-9]{40,64}", commit):
        raise ValueError("Expected complete git archive, missing " + str(sorted(pending)))
    required = EXECUTABLE | {"tests/e2e/yosys_cpp_shell.tcl", "tests/e2e/yosys_cpp_tcl_e2e.mjs",
                             "tools/eda/ngb.tcl", "native/CMakeLists.txt",
                             "examples/yosys_adapter/cpp_plugin/CMakeLists.txt", "vendor/elkjs-0.11.1/LICENSE.md"}
    if not required.issubset(files):
        raise ValueError("Missing required handoff source or license")
    plan = files["docs/plans/internal_ngb_tcl_ai_implementation.md"].decode()
    prompt = plan.split("```text\n", 1)[1].split("\n```", 1)[0]
    if "P0/T0" not in prompt or "双向" not in prompt:
        raise ValueError("Missing joint AI task")
    files["AI_TASK.txt"] = ("内部仓绝对路径 = …\nNGB 参考根目录绝对路径 = …/ngb_handoff\n\n" + prompt + "\n").encode()
    files["START_HERE.md"] = (
        "# NGB 内部仓开发交接\n\n"
        "1. 在 Linux 独立解压目录阅读[联合说明和验证命令](docs/design/internal_ngb_handoff.md)。\n"
        "2. 填写 [AI_TASK.txt](AI_TASK.txt) 开头的两个路径，将全文交给内部 AI。\n"
        "3. 先跑公开参考联调，再在内部仓按计划逐节点交付。禁止外传内部资料。\n\n"
        "参考来源 Git 提交为 `" + commit + "`。保留第三方许可，本包不授予额外使用或分发许可。\n"
    ).encode()
    for name in files:
        if name == "START_HERE.md" or "/internal_ngb_" in name:
            for target in re.findall(r"\]\(([^\s:)#]+)(?:#[^)]+)?\)", files[name].decode()):
                key = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
                if key not in files and not any(item.startswith(key + "/") for item in files):
                    raise ValueError("Missing reference from " + name + " to " + target)
    files["SHA256SUMS"] = "".join(hashlib.sha256(files[n]).hexdigest() + "  " + n + "\n"
                                  for n in sorted(files)).encode()
    return files


def main():
    files = contents(sys.stdin.buffer)
    target = Path(sys.argv[1])
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target, "x") as archive:
        for name in sorted(files):
            info = zipfile.ZipInfo("ngb_handoff/" + name)
            info.create_system = 3
            info.external_attr = (0o100755 if name in EXECUTABLE else 0o100644) << 16
            archive.writestr(info, files[name], compress_type=zipfile.ZIP_DEFLATED)
    print(len(files), hashlib.sha256(target.read_bytes()).hexdigest(), target)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"operation": "ngb.handoff.build", "code": "archive.failed",
                          "error": {"type": type(error).__name__, "message": str(error)[:200]}}), file=sys.stderr)
        sys.exit(1)
