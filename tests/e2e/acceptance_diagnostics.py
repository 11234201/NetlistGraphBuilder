"""Collect Tcl and adapter diagnostics before ephemeral test fixtures are removed."""
import json
import os
from pathlib import Path
import re


def log_dir(test, fallback):
    if not os.environ.get("NGB_RELEASE_AUDIT"):
        return str(fallback)
    return str(Path(os.environ["NGB_RELEASE_EVIDENCE"]) / test / "logs")


def observe_stderr(scope, text):
    audit = os.environ.get("NGB_RELEASE_AUDIT")
    if not audit:
        return
    with open(audit, "a", encoding="utf-8") as out:
        def record(level, code):
            tag = code if isinstance(code, str) and re.fullmatch(r"[\w.-]{1,96}", code) else "unclassified"
            print(json.dumps(dict(source="backend", scope=scope, level=level, code=tag)), file=out)

        record("info", "attached")
        for line in text.splitlines():
            line = line.lstrip()
            if line.startswith("{"):
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    record("error", "malformed-json")
                    continue
                if row.get("level") in ("warning", "error") and (
                        row.get("runtime") not in ("node", "python", "native", "bash") or row.get("event") == "log.write_failed"):
                    record(row["level"], (row.get("details") or {}).get("code") or row.get("event"))
            elif match := re.match(r"ngb\.(warning|error)\b.*?\bcode ([\w.-]+)", line):
                record(*match.groups())
            elif re.search(r"^(?:ngb\.)?(?:warn(?:ing)?|error)\b|\b(?:warn(?:ing)?|error)\s*:", line, re.I):
                record("warning" if "warn" in line.lower() else "error", "unstructured")
        record("info", "closed")
