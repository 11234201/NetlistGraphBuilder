"""Publish a small hierarchy first, then the complete named-pin gate index."""
import argparse
import json
from pathlib import Path
import sqlite3
import sys
import traceback

from index_large_corpus import digest, index_netlist


def build():
    parser = argparse.ArgumentParser()
    parser.add_argument("netlist", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--top", required=True)
    parser.add_argument("--lib", type=Path, action="append", required=True)
    args = parser.parse_args()
    entry = dict(name="hierarchy", path=str(args.netlist), sha256=digest(args.netlist),
                 topModule=args.top, hierarchical=True, expectedMinCells=0)
    for phase in ("directory", "indexed"):
        # A private per-session directory owns both files. The parent opens a
        # file read-only only after receiving its completion record.
        path = args.output / (phase + ".sqlite")
        path.touch(mode=0o600, exist_ok=False)
        db = sqlite3.connect(str(path))
        try:
            result = index_netlist(db, entry, args.lib, directory=phase == "directory")
        finally:
            db.close()
        if digest(args.netlist) != entry["sha256"]:
            raise ValueError("Netlist changed while building the hierarchy")
        print(json.dumps(dict(phase=phase, **result)), flush=True)


if __name__ == "__main__":
    try:
        build()
    except Exception as error:
        frames = [dict(file=Path(frame.filename).name, function=frame.name, line=frame.lineno)
                  for frame in traceback.extract_tb(error.__traceback__)[-5:]]
        # Only the indexer's own validation errors are safe to quote. Native
        # exceptions can echo a path, a SQL value or a fragment of the source.
        message = error.strerror if isinstance(error, OSError) else str(error) if type(error) is ValueError else None
        code = getattr(error, "sqlite_errorname", None) or getattr(error, "errno", None) or "hierarchy.index-failed"
        print(json.dumps(dict(operation="hierarchy.index", code=code, name=type(error).__name__,
                              message=(message or "Index failed")[:512],
                              stack=frames)), file=sys.stderr)
        sys.exit(1)
