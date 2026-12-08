"""Generate three independently reproducible netlist snapshots on the Linux test host.

python3 tools/synthesize_netlist_stages.py --yosys /path/yosys --rtl-root /path/yellow \
    --library /path/nangate45.lib --output dc_runs/netlist_stages
Outputs and synthesis logs remain in a new directory; existing runs are never overwritten.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import traceback


STAGES = ("proc", "coarse", "mapped")


def sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def quoted(path):
    return json.dumps(str(Path(path).resolve()))


def stage_commands(stage, source, library, netlist, design):
    commands = [f"read_verilog -sv {quoted(source)}", "hierarchy -check -top tc"]
    if stage == "proc":
        commands += ["proc", "opt_clean"]
    elif stage == "coarse":
        commands += ["synth -top tc -run coarse"]
    elif stage == "mapped":
        commands += ["synth -top tc", f"dfflibmap -liberty {quoted(library)}",
                     f"abc -liberty {quoted(library)}",
                     f"read_liberty -lib -ignore_miss_func {quoted(library)}", "clean -purge"]
    else:
        raise ValueError(f"Unknown stage: {stage}")
    return commands + ["check -assert", "stat",
                       f"write_verilog -norename -noattr -noexpr -nodec {quoted(netlist)}",
                       f"write_json {quoted(design)}"]


def error_details(error):
    return dict(name=type(error).__name__, message=str(error)[:2048],
                stack="".join(traceback.format_exception(type(error), error, error.__traceback__))[-8192:])


def write_manifest(output, manifest):
    temporary = output / "manifest.tmp"
    temporary.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    temporary.replace(output / "manifest.json")


def run_stage(args, source, stage, source_hash, library_hash, environment):
    directory = args.output / source.parent.name / stage
    directory.mkdir(parents=True, exist_ok=False)
    netlist, design = directory / f"{source.parent.name}_{stage}.v", directory / f"{stage}.json"
    script = directory / "synthesis.ys"
    script.write_text("\n".join(stage_commands(stage, source, args.library, netlist, design)) + "\n", encoding="utf-8")
    result = dict(name=source.parent.name, category=source.parent.parent.name, stage=stage,
                  source=str(source), sourceSha256=source_hash, library="nangate45",
                  netlist=str(netlist), design=str(design), script=str(script), scriptSha256=sha(script),
                  stdoutLog=str(directory / "stdout.log"), yosysLog=str(directory / "yosys.log"),
                  status="failed", exitCode=None)
    started = time.monotonic()
    try:
        with (directory / "stdout.log").open("w", encoding="utf-8") as log:
            child = subprocess.Popen([str(args.yosys), "-Q", "-T", "-l", result["yosysLog"], "-s", str(script)],
                                     cwd=directory, env=environment, stdout=log, stderr=subprocess.STDOUT,
                                     start_new_session=(os.name == "posix"))
            try:
                result["exitCode"] = child.wait(timeout=args.timeout)
            except subprocess.TimeoutExpired:
                if os.name == "posix":
                    os.killpg(child.pid, signal.SIGKILL)
                else:
                    child.kill()
                child.wait()
                result["status"] = "timeout"
                raise
        if result["exitCode"] != 0:
            raise RuntimeError(f"Yosys exited with code {result['exitCode']}; see {result['yosysLog']}")
        if sha(source) != source_hash or sha(args.library) != library_hash:
            raise ValueError("Source RTL or Liberty changed during synthesis")
        oracle = json.loads(design.read_text(encoding="utf-8"))["modules"]["tc"]
        if not netlist.is_file():
            raise FileNotFoundError(netlist)
        widths = [len(port["bits"]) for port in oracle.get("ports", {}).values()]
        widths += [len(bits) for cell in oracle.get("cells", {}).values() for bits in cell.get("connections", {}).values()]
        types = {}
        for cell in oracle.get("cells", {}).values():
            types[cell["type"]] = types.get(cell["type"], 0) + 1
        result.update(status="passed", cells=len(oracle.get("cells", {})),
                      ports=len(oracle.get("ports", {})), cellTypes=types,
                      maximumConnectionWidth=max(widths, default=0),
                      parameterCount=sum(len(cell.get("parameters", {})) for cell in oracle.get("cells", {}).values()))
    except Exception as error:
        result.update(operation="netlist-stages.synthesize",
                      code="netlist-stages.timeout" if result["status"] == "timeout" else "netlist-stages.synthesis-failed",
                      details=dict(error=error_details(error)))
    result.update(elapsedSeconds=round(time.monotonic() - started, 3),
                  netlistSha256=sha(netlist) if netlist.is_file() else None,
                  designSha256=sha(design) if design.is_file() else None)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--yosys", type=Path, required=True)
    parser.add_argument("--rtl-root", type=Path, required=True)
    parser.add_argument("--library", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--expected-cases", type=int, default=47)
    parser.add_argument("--cases", nargs="+")
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    if not 1 <= args.jobs <= 4 or not 0 < args.timeout < float("inf") or args.expected_cases < 1:
        raise ValueError("jobs must be 1..4, timeout finite and positive, expected-cases positive")
    for name in ("yosys", "rtl_root", "library", "output"):
        setattr(args, name, getattr(args, name).resolve())
    inputs = sorted(args.rtl_root.rglob("top.v"))
    if len(inputs) != args.expected_cases or len({source.parent.name for source in inputs}) != len(inputs):
        raise ValueError(f"Expected {args.expected_cases} uniquely named RTL designs, found {len(inputs)}")
    if args.cases:
        if len(set(args.cases)) != len(args.cases) or not set(args.cases).issubset({source.parent.name for source in inputs}):
            raise ValueError("Requested cases must be unique known design names")
        inputs = [source for source in inputs if source.parent.name in args.cases]
    source_hashes = {source: sha(source) for source in inputs}
    library_hash, yosys_hash = sha(args.library), sha(args.yosys)
    environment = dict(os.environ, PATH=str(args.yosys.parent) + os.pathsep + os.environ.get("PATH", ""))
    version = subprocess.check_output([str(args.yosys), "-V"], text=True, env=environment, timeout=15).strip()
    args.output.mkdir(parents=True, exist_ok=False)
    manifest = dict(version=1, top="tc", stages=list(STAGES), yosys=version, yosysPath=str(args.yosys),
                    yosysSha256=yosys_hash, libraries=[dict(name="nangate45", path=str(args.library), sha256=library_hash)],
                    rtlRoot=str(args.rtl_root), expectedFixtureDesigns=args.expected_cases,
                    expectedDesigns=len(inputs), expectedCases=len(inputs) * len(STAGES),
                    completeFixtureSet=len(inputs) == args.expected_cases, jobs=args.jobs,
                    timeoutSeconds=args.timeout, complete=False, cases=[])
    write_manifest(args.output, manifest)
    with ThreadPoolExecutor(max_workers=args.jobs) as executor:
        tasks = [executor.submit(run_stage, args, source, stage, source_hashes[source], library_hash, environment)
                 for source in inputs for stage in STAGES]
        for task in as_completed(tasks):
            result = task.result()
            manifest["cases"].append(result)
            print(json.dumps({key: result[key] for key in ("name", "stage", "status", "elapsedSeconds")}), flush=True)
            write_manifest(args.output, manifest)
    manifest["cases"].sort(key=lambda row: (row["name"], STAGES.index(row["stage"])))
    manifest["complete"] = len(manifest["cases"]) == manifest["expectedCases"]
    manifest["failed"] = sum(row["status"] != "passed" for row in manifest["cases"])
    write_manifest(args.output, manifest)
    print(json.dumps(dict(designs=len(inputs), cases=len(manifest["cases"]), failed=manifest["failed"],
                          manifest=str(args.output / "manifest.json"))))
    return int(bool(manifest["failed"]))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(json.dumps(dict(operation="netlist-stages.generate", code="netlist-stages.generation-failed",
                              details=dict(error=error_details(error)))), file=sys.stderr)
        sys.exit(1)
