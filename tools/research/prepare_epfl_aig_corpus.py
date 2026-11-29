"""Fetch pinned, small EPFL BLIFs and prepare a research-only AIG corpus.

Run on mfs-remote. No package dependencies, optimization, or production changes.
Existing bytes are verified, never silently replaced. Derived data stays in dc_runs.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from terminal_log import TerminalLog

COMMIT = "82d8cc6910419298e713a46644ed59fd3df53038"
BASE = f"https://raw.githubusercontent.com/lsils/benchmarks/{COMMIT}/"
CASES = [
    ("ctrl", "random_control", "560ceda299c3221d84eb54b4bd0cdbc47cd0aab5"),
    ("int2float", "random_control", "d0f7e0f437ad3d93f64758478d85b62a782d8bba"),
    ("router", "random_control", "857c2c5522501b16fd6c9a9c8e144098e59953f4"),
    ("cavlc", "random_control", "6ea1b85154cc2a5608ceb8c6c1bc6b3eb6bdee8d"),
    ("dec", "random_control", "929bdb7b27a1775943871563a67ed4b750ca9509"),
    ("priority", "random_control", "75b19405e8dfc0258242acef5859abf1f4198b8a"),
    ("i2c", "random_control", "02a22ff3646c8e777316fe99ce021dd6699da113"),
    ("adder", "arithmetic", "6a97edd68f156f90afbf04921a4907dd5a931ee4"),
    ("bar", "arithmetic", "0fc6420219d914a3f3195bb3343fbbcbefb29058"),
]
LICENSE_BLOB = "ab602974d200aa6849e6ad8220951ef9a78d9f08"
ADDER_AIG_BLOB = "08d4902faaaa4f55616d0e5288e4d583a8e219c4"
MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def git_blob(data):
    return hashlib.sha1(b"blob " + str(len(data)).encode("ascii") + b"\0" + data).hexdigest()


def save_once(path, data):
    if path.exists():
        if path.read_bytes() != data:
            raise ValueError(f"Existing file differs; refusing to replace {path}")
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as output:
        output.write(data)


def fetch_pinned(source_dir, relative, blob):
    target = source_dir / relative
    if target.exists():
        data = target.read_bytes()
    else:
        request = urllib.request.Request(BASE + relative, headers={"User-Agent": "ngb-aig-baseline/1"})
        with urllib.request.urlopen(request, timeout=30) as response:
            data = response.read(MAX_DOWNLOAD_BYTES + 1)
        if len(data) > MAX_DOWNLOAD_BYTES:
            raise ValueError(f"Source exceeded download budget: {relative}")
    if git_blob(data) != blob:
        raise ValueError(f"Pinned Git blob mismatch: {relative}")
    save_once(target, data)
    return data


def inspect_blif(data):
    # The EPFL originals are flat .names networks. Join logical lines so fanin
    # inspection also handles continuation before deciding on conversion.
    logical = data.decode("utf8").replace("\\\r\n", " ").replace("\\\n", " ")
    maximum, count, inputs, outputs = 0, 0, 0, 0
    for raw in logical.splitlines():
        words = raw.split("#", 1)[0].split()
        if not words:
            continue
        if words[0] == ".names":
            if len(words) < 2:
                raise ValueError("BLIF .names lacks output")
            maximum = max(maximum, len(words) - 2)
            count += 1
        elif words[0] == ".inputs":
            inputs += len(words) - 1
        elif words[0] == ".outputs":
            outputs += len(words) - 1
        elif words[0].startswith(".") and words[0] not in (".model", ".end"):
            raise ValueError(f"Unsupported source directive {words[0]}")
    if not count:
        raise ValueError("BLIF has no .names definitions")
    return dict(maxFanin=maximum, definitions=count, inputs=inputs, outputs=outputs)


def convert_if_needed(original_path, original, output_path, abc):
    stats = inspect_blif(original)
    if stats["maxFanin"] <= 2:
        save_once(output_path, original)
        return original, stats, "identity: original flat BLIF has at most two inputs per .names"
    if not abc:
        raise ValueError("ABC is required to lower a source with more than two inputs")
    if output_path.exists():
        raise ValueError(f"Conversion target already exists; use a fresh output directory: {output_path}")
    for path in (original_path, output_path):
        if any(char in str(path) for char in ('"', ';', '\n', '\r')):
            raise ValueError("Unsupported ABC command path")
    command = f'read_blif "{original_path}"; strash; write_blif "{output_path}"'
    result = subprocess.run([str(abc), "-c", command], capture_output=True, text=True, timeout=60)
    save_once(output_path.with_suffix(".abc.txt"), (result.stdout + result.stderr).encode("utf8"))
    if result.returncode != 0 or not output_path.is_file():
        raise RuntimeError(f"ABC conversion failed (exit {result.returncode})")
    converted = output_path.read_bytes()
    if inspect_blif(converted)["maxFanin"] > 2:
        raise ValueError("ABC result still has a multi-input .names")
    return converted, stats, "ABC read_blif; strash; write_blif (no rewrite/balance/resyn)"


def prepare(source_dir, output_dir, abc=None, compare_adder=None):
    source_dir = source_dir.resolve()
    output_dir = output_dir.resolve()
    if source_dir == output_dir or source_dir in output_dir.parents or output_dir in source_dir.parents:
        raise ValueError("Original and derived directories must be separate")
    output_dir.mkdir(parents=True, exist_ok=True)
    license_bytes = fetch_pinned(source_dir, "LICENSE", LICENSE_BLOB)
    save_once(output_dir / "LICENSE", license_bytes)
    cases = []
    for name, group, blob in CASES:
        relative = f"{group}/{name}.blif"
        original = fetch_pinned(source_dir, relative, blob)
        converted, original_stats, conversion = convert_if_needed(
            source_dir / relative, original, output_dir / f"{name}.blif", abc)
        source = dict(url=BASE + relative, commit=COMMIT, gitBlob=blob,
                      originalSha256=sha256(original), derivedSha256=sha256(converted),
                      conversion=conversion, license="MIT", originalStats=original_stats,
                      derivedStats=inspect_blif(converted))
        cases.append(dict(id=f"epfl-{name}", path=f"{name}.blif", format="blif", source=source))
    adder = fetch_pinned(source_dir, "arithmetic/adder.aig", ADDER_AIG_BLOB)
    comparison = dict(gitBlob=ADDER_AIG_BLOB, sha256=sha256(adder),
                      header=adder.split(b"\n", 1)[0].decode("ascii"))
    if compare_adder is not None:
        local = compare_adder.read_bytes()
        comparison.update(comparedPath=str(compare_adder.resolve()), comparedSha256=sha256(local),
                          byteIdentical=local == adder)
        if local != adder:
            raise ValueError("Requested existing adder AIG does not match the pinned official source")
    manifest = dict(schema="ngb.aig-external-corpus.v1", repository="https://github.com/lsils/benchmarks",
                    commit=COMMIT, license="MIT", cases=cases, adderAigComparison=comparison)
    save_once(output_dir / "manifest.json", (json.dumps(manifest, indent=2) + "\n").encode("utf8"))
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--abc", type=Path)
    parser.add_argument("--compare-adder", type=Path)
    args = parser.parse_args()
    # Reuse the existing bounded terminal log adapter. Logs stay beside the
    # corpus and do not include source content, credentials, or complete graphs.
    os.environ["NGB_LOG_DIR"] = str(args.output.resolve() / "logs")
    log = TerminalLog("aig-corpus")
    try:
        manifest = prepare(args.source_dir, args.output, args.abc, args.compare_adder)
        log.write("info", "aig.corpus.prepared", "Pinned EPFL corpus prepared", console=False,
                  operation="prepare-epfl-corpus", code="AIG_CORPUS_PREPARED", commit=COMMIT,
                  caseCount=len(manifest["cases"]))
        print(json.dumps(dict(manifest=str(args.output.resolve() / "manifest.json"),
                              cases=len(manifest["cases"]), adder=manifest["adderAigComparison"])))
        return 0
    except Exception as error:
        log.write("error", "aig.corpus.failed", "EPFL corpus preparation failed", error=error,
                  operation="prepare-epfl-corpus", code="AIG_CORPUS_PREPARE_FAILED", commit=COMMIT)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
