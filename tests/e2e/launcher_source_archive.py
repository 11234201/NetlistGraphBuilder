"""Verify source archives preserve Bash bytes, including Windows Git settings."""
import io
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[2]
SOURCES = ("ngb", "tools/start-preview.sh", "tools/terminal_log.sh")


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
    expected = {}
    for name in (".gitattributes", *SOURCES):
        target = directory / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((ROOT / name).read_bytes())
        if name in SOURCES:
            expected[name] = target.read_bytes()
            assert b"\r" not in expected[name], name + ": working-tree source contains CR"
            assert expected[name].startswith(b"#!/usr/bin/env bash\n"), name + ": invalid shebang"
    git(directory, "init", "--quiet")
    git(directory, "-c", "core.autocrlf=true", "add", "--", ".gitattributes", *SOURCES)
    tree = git(directory, "write-tree").decode("ascii").strip()
    checks = 0
    for autocrlf in ("true", "false"):
        for format_name in ("tar", "zip"):
            for attributes in ([], ["--worktree-attributes"]):
                data = git(directory, "-c", "core.autocrlf=" + autocrlf, "archive",
                           "--format=" + format_name, *attributes, tree, *SOURCES)
                if format_name == "tar":
                    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
                        actual = {name: archive.extractfile(name).read() for name in SOURCES}
                else:
                    with zipfile.ZipFile(io.BytesIO(data)) as archive:
                        actual = {name: archive.read(name) for name in SOURCES}
                for name in SOURCES:
                    assert actual[name] == expected[name], (
                        "%s: archive changed source bytes (core.autocrlf=%s, format=%s, attributes=%s)"
                        % (name, autocrlf, format_name, attributes))
                checks += 1
    print("PASS: %d Git archive variants preserve all %d Bash sources" % (checks, len(SOURCES)))


if __name__ == "__main__":
    scratch = ROOT / "dc_runs"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ngb-source-archive-", dir=scratch) as temporary:
        verify(Path(temporary))
