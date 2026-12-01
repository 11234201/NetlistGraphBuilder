"""Verify source archives preserve Bash, owned text and pinned EPFL bytes on Windows Git."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[2]
SOURCES = ("ngb", "tools/start-preview.sh", "tools/terminal_log.sh")
LF_SAMPLES = ("examples/compare_demo_timing.txt",)
EPFL_DIRECTORY = "tests/fixtures/aig/epfl"
EPFL_NAMES = ("ctrl", "int2float", "router", "cavlc", "dec", "priority", "i2c", "adder", "bar")


def verify_pinned_bytes(name, data, source, context):
    digest = hashlib.sha256(data).hexdigest()
    assert digest == source["originalSha256"], name + ": upstream SHA-256 changed " + context
    assert digest == source["derivedSha256"], name + ": identity transfer SHA-256 changed " + context
    blob = b"blob " + str(len(data)).encode("ascii") + b"\0" + data
    assert hashlib.sha1(blob).hexdigest() == source["gitBlob"], name + ": upstream Git blob changed " + context


def git(directory, *args):
    # Use a tiny isolated repository; never alter the user's index/configuration.
    environment = os.environ.copy()
    for name in tuple(environment):
        if name.startswith("GIT_"):
            environment.pop(name)
    environment["GIT_CONFIG_NOSYSTEM"] = "1"
    environment["GIT_CONFIG_GLOBAL"] = os.devnull
    return subprocess.run(["git", *args], cwd=directory, env=environment,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          check=True, timeout=20).stdout


def verify(directory):
    manifest = json.loads((ROOT / EPFL_DIRECTORY / "manifest.json").read_text(encoding="utf-8"))
    assert sorted(item["path"] for item in manifest["cases"]) == sorted(name + ".blif" for name in EPFL_NAMES)
    pinned = {EPFL_DIRECTORY + "/" + item["path"]: item["source"] for item in manifest["cases"]}
    files = (*SOURCES, *LF_SAMPLES, *pinned)
    expected = {}
    for name in (".gitattributes", *files):
        target = directory / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((ROOT / name).read_bytes())
        if name in files:
            expected[name] = target.read_bytes()
        if name in SOURCES or name in LF_SAMPLES:
            assert b"\r" not in expected[name], name + ": working-tree source contains CR"
        if name in LF_SAMPLES:
            assert expected[name].endswith(b"\n"), name + ": working-tree sample must end with LF"
        if name in SOURCES:
            assert expected[name].startswith(b"#!/usr/bin/env bash\n"), name + ": invalid shebang"
        if name in pinned:
            verify_pinned_bytes(name, expected[name], pinned[name], "in working tree")
    git(directory, "init", "--quiet")
    git(directory, "-c", "core.autocrlf=true", "add", "--", ".gitattributes", *files)
    tree = git(directory, "write-tree").decode("ascii").strip()
    checks = 0
    for autocrlf in ("true", "false"):
        for format_name in ("tar", "zip"):
            for attributes in ([], ["--worktree-attributes"]):
                data = git(directory, "-c", "core.autocrlf=" + autocrlf, "archive",
                           "--format=" + format_name, *attributes, tree, *files)
                context = "(core.autocrlf=%s, format=%s, attributes=%s)" % (autocrlf, format_name, attributes)
                if format_name == "tar":
                    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
                        actual = {name: archive.extractfile(name).read() for name in files}
                else:
                    with zipfile.ZipFile(io.BytesIO(data)) as archive:
                        actual = {name: archive.read(name) for name in files}
                for name in files:
                    if name in pinned:
                        verify_pinned_bytes(name, actual[name], pinned[name], context)
                    assert actual[name] == expected[name], name + ": archive changed source bytes " + context
                checks += 1
    print("PASS: %d Git archive variants preserve all %d Bash sources, %d LF samples and %d pinned EPFL fixtures"
          % (checks, len(SOURCES), len(LF_SAMPLES), len(pinned)))


if __name__ == "__main__":
    scratch = ROOT / "dc_runs"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ngb-source-archive-", dir=scratch) as temporary:
        verify(Path(temporary))
