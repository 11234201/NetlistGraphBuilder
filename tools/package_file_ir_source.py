"""Build and verify the Linux x86-64 offline source distribution from clean HEAD."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tempfile
import traceback


ROOT = Path(__file__).resolve().parents[1]
TARGET = "x86_64-linux-gnu.2.17"
PROTOCOL = "ngb-file-ir/2"
PARSER = "ngb-file-ir"
MANIFEST = "ngb-file-ir.build.json"
ELK = "vendor/elkjs-0.11.1/LICENSE.md"
NOTICES = ("QUICKJS-NG-LICENSE.txt", "ZLIB-LICENSE.txt")
BUILD_INPUTS = {"native/file_ir/file_ir_runtime.c", "tools/build_file_ir_runtime.mjs", "tools/module_graph.mjs"}
REQUIRED = BUILD_INPUTS | {
    "ngb", "index.html", "styles.css", "package.json", "tools/serve.py", "tools/serve.mjs",
    "tools/workbench_service.py", "tools/workbench_startup_ir.py", "tools/liberty_ir_job.py",
    "native/file_ir/parse_input.js", "native/file_ir/parse_text.js", "src/foundation/file_ir_frames.js",
    "src/app/main.js", "vendor/elkjs-0.11.1/lib/elk.bundled.js", ELK, "vendor/graphviz/manifest.json",
    "tools/package_file_ir_source.py", "docs/guide/server_file_ir_distribution.md"
}


def require(valid, message):
    if not valid:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def run(*args, env=None):
    result = subprocess.run(args, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env=env, timeout=60)
    if result.returncode:
        label = Path(args[0]).name
        if label == "node":
            label = Path(args[1]).name
        raise ValueError("{} exited with status {}".format(label, result.returncode))
    return result.stdout


def git(*args):
    return run("git", "--no-replace-objects", "-c", "core.autocrlf=false", "-c", "core.eol=lf", *args)


def snapshot(report, scratch):
    require(Path(git("rev-parse", "--show-toplevel").decode().strip()).resolve() == ROOT, "Expected repository root")
    require(not git("status", "--porcelain", "--untracked-files=normal") and
            not re.search(rb"^[a-zS] ", git("ls-files", "-v"), re.M), "Use a clean checkout without hidden edits")
    commit = git("rev-parse", "--verify", "HEAD").decode().strip()
    if report:
        verified = run("node", "tools/release_acceptance.mjs", "verify", str(report.resolve())).decode().strip()
        require(verified == commit, "Release report does not identify HEAD")
    raw = scratch / "snapshot.tar"
    git("archive", "--format=tar", "--output=" + str(raw), commit)
    files = {}
    with tarfile.open(str(raw), "r:") as archive:
        require(archive.pax_headers.get("comment") == commit, "Unexpected Git snapshot")
        for item in archive:
            if item.isdir():
                continue
            name = item.name
            path = PurePosixPath(name)
            require(item.isfile() and name == str(path) and not path.is_absolute() and ".." not in path.parts
                    and not any(ch in name for ch in "\\\r\n:") and name not in files
                    and not {"dc_runs", ".git", "node_modules", "__pycache__"}.intersection(path.parts)
                    and path.parts[0] not in ("runtime", "dist", "build"), "Unsafe Git archive entry")
            files[name] = (archive.extractfile(item).read(), 0o755 if item.mode & 0o111 else 0o644)
    require(REQUIRED.issubset(files), "Missing required source, guide or vendored license")
    require(files["ngb"][1] == 0o755 and files["ngb"][0].startswith(b"#!/usr/bin/env bash\n")
            and b"\r" not in files["ngb"][0], "ngb must be executable LF Bash")
    require(sha(files[ELK][0]) == "89591d4578fb1ebd91501312a3d25f021bd865a2e436641c1cf7b1bc7e3c1617",
            "ELK license differs from vendored 0.11.1")
    for asset in json.loads(files["vendor/graphviz/manifest.json"][0])["files"]:
        require(sha(files["vendor/graphviz/" + asset["path"]][0]) == asset["sha256"], "Graphviz asset mismatch")
    version = json.loads(files["package.json"][0])["version"]
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "Invalid package version")
    return files, commit, version


def check_elf(path):
    report = run("readelf", "--wide", "-h", "-d", "-V", str(path), env=dict(os.environ, LC_ALL="C")).decode()
    require(re.search(r"Class:\s+ELF64", report) and re.search(r"Machine:\s+Advanced Micro Devices X86-64", report),
            "Expected Linux x86-64 ELF")
    required = set(re.findall(r"\(NEEDED\).*?\[([^]]+)\]", report))
    require("libc.so.6" in required and required <= {
        "libc.so.6", "libm.so.6", "libpthread.so.0", "libdl.so.2", "librt.so.1", "ld-linux-x86-64.so.2"
    }, "Unexpected shared library dependency")
    symbols = re.findall(r"Name:\s+(\S+)", report)
    require(symbols and all(re.fullmatch(r"GLIBC_\d+\.\d+(\.\d+)?", s) for s in symbols), "Unexpected ABI version")
    maximum = max(tuple(map(int, s[6:].split("."))) for s in symbols)
    require(maximum <= (2, 17, 0), "Parser requires glibc newer than 2.17")
    return ".".join(map(str, maximum))


def check_runtime(files, extras, scratch, execute):
    binary = extras["runtime/" + PARSER][0]
    meta = json.loads(extras["runtime/" + MANIFEST][0])
    require(meta.get("version") == 1 and meta.get("target") == TARGET and meta.get("protocol") == PROTOCOL,
            "Incompatible build target or parser protocol")
    require(meta.get("binarySha256") == sha(binary), "Parser digest mismatch")
    notices = {name: sha(extras[name][0]) for name in NOTICES}
    require(meta.get("notices") == notices and all(extras[n][0].strip() for n in NOTICES), "Parser notice mismatch")
    # Check the archived bytes, then ask the build tool to independently
    # derive the entire dependency closure and inspect the embedded modules.
    inputs = meta.get("inputs", {})
    require(BUILD_INPUTS <= inputs.keys() and all(name in files and sha(files[name][0]) == digest
                                                 for name, digest in inputs.items()),
            "Parser inputs do not match the Git snapshot")
    licenses = b"\n".join(name.encode() + b"\n" + extras[name][0] for name in NOTICES)
    for name, (data, _) in extras.items():
        (scratch / PurePosixPath(name).name).write_bytes(data)
    parser = scratch / PARSER
    maximum = check_elf(parser)
    run("node", "tools/build_file_ir_runtime.mjs", str(scratch), "--check-build", TARGET)
    if execute:
        # Only the explicitly supplied trusted build is run, never a parser
        # received in an archive being verified.
        parser.chmod(0o700)
        require(run(str(parser), "--version", env={"PATH":""}).strip() == PROTOCOL.encode(), "Parser version mismatch")
        require(run(str(parser), "--licenses", env={"PATH":""}).strip() == licenses.strip(), "Parser licenses mismatch")
    return maximum


def runtime_files(directory):
    result = {}
    for name in (PARSER, MANIFEST, *NOTICES):
        path = directory / name
        require(path.is_file() and not path.is_symlink(), "Missing regular build input: " + name)
        key = name if name in NOTICES else "runtime/" + name
        result[key] = (path.read_bytes(), 0o755 if name == PARSER else 0o644)
    return result


def verify_archive(path, prefix, expected):
    remaining = set(expected)
    required = set(NOTICES) | {"runtime/" + PARSER, "runtime/" + MANIFEST}
    extras = {}
    with tarfile.open(str(path), "r:gz") as archive:
        for item in archive:
            name = item.name[len(prefix) + 1:]
            require(item.isfile() and item.name == prefix + "/" + name, "Unsafe package entry")
            if name in required:
                require(name not in extras and item.mode == (0o755 if name == "runtime/" + PARSER else 0o644),
                        "Duplicate or non-executable runtime entry")
                extras[name] = (archive.extractfile(item).read(), item.mode)
            else:
                require(name in remaining, "Unexpected or duplicate source entry")
                remaining.remove(name)
                data, mode = expected[name]
                require(item.mode == mode and item.size == len(data) and archive.extractfile(item).read() == data,
                        "Package differs from Git snapshot")
    require(not remaining and required == set(extras), "Package is incomplete")
    return extras


def pack(path, prefix, files):
    with path.open("xb") as output, gzip.GzipFile(fileobj=output, filename="", mode="wb", mtime=0) as stream:
        with tarfile.open(fileobj=stream, mode="w|", format=tarfile.PAX_FORMAT) as archive:
            for name, (data, mode) in sorted(files.items()):
                entry = tarfile.TarInfo(prefix + "/" + name)
                entry.size, entry.mode = len(data), mode
                archive.addfile(entry, io.BytesIO(data))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--runtime-dir", type=Path, help="trusted Linux parser build output")
    action.add_argument("--verify", type=Path, help="check a package against this clean checkout")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--acceptance-report", type=Path)
    mode.add_argument("--development", action="store_true")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        scratch = Path(temp).resolve()
        files, commit, version = snapshot(args.acceptance_report, scratch)
        prefix = "NetlistGraphBuilder-v{}-linux-x86_64-source".format(version)
        if args.development:
            prefix += "-dev-" + commit[:12]
        marker = "SOURCE-COMMIT" if args.development else "RELEASE-COMMIT"
        require(not ({marker, "ELKJS-LICENSE.md", *NOTICES} & files.keys()), "Conflicting distribution metadata")
        files[marker] = ((commit + "\n").encode(), 0o644)
        files["ELKJS-LICENSE.md"] = files[ELK]
        path = args.verify or args.output_dir / (prefix + ".tar.gz")
        checksum = Path(str(path) + ".sha256")
        if args.verify:
            extras = verify_archive(path, prefix, files)
            maximum = check_runtime(files, extras, scratch, False)
        else:
            extras = runtime_files(args.runtime_dir)
            maximum = check_runtime(files, extras, scratch, True)
            path.parent.mkdir(parents=True, exist_ok=True)
            require(not path.exists() and not checksum.exists(), "Output already exists. Use a fresh directory")
            with tempfile.TemporaryDirectory(dir=str(path.parent)) as staging:
                candidate = Path(staging) / path.name
                pack(candidate, prefix, {**files, **extras})
                os.link(str(candidate), str(path))  # Publish only a complete archive, without replacing older releases.
        digest = sha(path.read_bytes())
        line = "{}  {}\n".format(digest, path.name)
        if args.verify:
            require(checksum.read_text(encoding="ascii") == line, "Package digest mismatch")
        else:
            with checksum.open("x", encoding="ascii") as output:
                output.write(line)
        print(json.dumps(dict(package=path.name, commit=commit, version=version, development=args.development,
                              target=TARGET, glibc=maximum, protocol=PROTOCOL, sha256=digest)))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        stack = ["{}:{} in {}".format(Path(f.filename).name, f.lineno, f.name)
                 for f in traceback.extract_tb(error.__traceback__)[-8:]]
        details = dict(name=type(error).__name__, stack="\n".join(stack),
                       message=str(error)[:500] if type(error) is ValueError else "Packaging failed")
        print(json.dumps(dict(operation="release.file-ir-source", code="source-package.failed",
                              details=dict(error=details))), file=sys.stderr)
        sys.exit(1)
