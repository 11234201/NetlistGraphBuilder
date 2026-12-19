"""Build the read-only benchmark index for named-pin gate Verilog.

Accepted sources are the structural ISPD netcard netlist and Yosys write_verilog
-noattr -noexpr output. Never use this limited index as a product HDL parser.
"""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import traceback


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def statements(path):
    pending = ""
    with path.open(encoding="utf-8") as stream:
        for number, line in enumerate(stream, 1):
            text = line.partition("//")[0].strip()
            if not text or text.startswith("/*") and text.endswith("*/"):
                continue
            if text == "endmodule":
                if pending:
                    raise ValueError("Unfinished statement near line %d" % number)
                yield text, number
                continue
            pending += " " + text
            if len(pending) > 4 * 1024 * 1024:
                raise ValueError("Statement budget exceeded near line %d" % number)
            if ";" in text:
                *items, pending = pending.split(";")
                for item in items:
                    if item.strip():
                        yield item.strip(), number
    if pending.strip():
        raise ValueError("Incomplete netlist")


def library(paths):
    directions = {}
    # Liberty permits several pin declarations on one line. Keep each
    # direction attached to its own declaration, in lexical order.
    field = re.compile(r'\b(cell|pin)\s*\(\s*"?([^")\s]+)|\bdirection\s*:\s*"?(input|output|inout)\b')
    for path in paths:
        cell = pin = None
        with path.open(encoding="utf-8") as stream:
            for line in stream:
                for match in field.finditer(line.partition("//")[0]):
                    if match[1] == "cell":
                        cell, pin = match[2], None
                    elif match[1] == "pin":
                        pin = match[2]
                    elif cell and pin:
                        directions[cell, pin] = match[3]
    return directions


def index_netlist(db, entry, libs, *, directory=False):
    path = Path(entry["path"])
    if digest(path) != entry["sha256"]:
        raise ValueError("Netlist hash mismatch")
    directions = {} if directory else library(libs)
    flat = entry["name"] == "netcard"
    if not flat and not directory and not directions:
        raise ValueError("Specify the matching Nangate Liberty files with --lib")
    db.executescript("""
        CREATE TABLE modules(name TEXT PRIMARY KEY, leaf_count INTEGER, child_count INTEGER);
        CREATE TABLE cells(module TEXT, name TEXT, type TEXT, child TEXT, PRIMARY KEY(module,name)) WITHOUT ROWID;
        CREATE TABLE pins(module TEXT, cell TEXT, pin TEXT, direction TEXT, net TEXT);
        CREATE TABLE metadata(sha256 TEXT, top TEXT, expanded_cells INTEGER);
    """)
    names = set()
    # Yosys writes one port declaration per line. Record module directions
    # before visiting instances, even when the child is declared later.
    module_port = re.compile(r"\s*(input|output|inout)\s+(?:(?:wire|reg|signed|unsigned)\s+)*(?:\[[^]]+\]\s*)?([^\s,;]+)\s*;\s*$")
    owner = None
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if not line.lstrip().startswith(("module", "endmodule", "input", "output", "inout")):
                continue
            match = re.match(r"\s*module\s+([^\s(]+)", line)
            if match:
                owner = match[1].lstrip("\\")
                names.add(owner)
            elif line.strip() == "endmodule":
                owner = None
            elif owner and not flat:
                port = module_port.match(line.partition("//")[0])
                if port:
                    directions[owner, port[2].lstrip("\\")] = port[1]
    if entry["topModule"] not in names:
        raise ValueError("Missing declared top module")
    children = collections.defaultdict(collections.Counter)
    leaves = collections.Counter()
    modules = set()
    module = None
    skipped = collections.Counter()
    instance = re.compile(r"(\S+)\s+([^\s(]+)\s*\((.*)\)$")
    terminal = re.compile(r"\.([^\s(]+)\s*\(([^()]*)\)")
    scalar = re.compile(r"(?:[a-zA-Z_$][a-zA-Z_0-9$]*|\\\S+)(?:\s*\[\s*\d+\s*\])?")
    cell_rows, pin_rows = [], []

    def flush():
        db.executemany("INSERT INTO cells VALUES (?,?,?,?)", cell_rows)
        db.executemany("INSERT INTO pins VALUES (?,?,?,?,?)", pin_rows)
        cell_rows.clear()
        pin_rows.clear()

    for stmt, number in statements(path):
        keyword = stmt.split(None, 1)[0]
        if keyword == "module":
            if module:
                raise ValueError("Nested module near line %d" % number)
            module = re.match(r"module\s+([^\s(]+)", stmt)[1].lstrip("\\")
            if module in modules:
                raise ValueError("Duplicate module definition")
            modules.add(module)
        elif keyword == "endmodule":
            if not module:
                raise ValueError("Unexpected endmodule near line %d" % number)
            module = None
        elif keyword in ("input", "output", "wire", "inout", "parameter", "localparam"):
            continue
        elif keyword == "assign":
            skipped["assigns"] += 1
        elif directory and module and keyword.lstrip("\\") not in names:
            # Only publish hierarchy cells here. The full pass parses every
            # leaf and validates its terminals before enabling gate queries.
            leaves[module] += 1
        else:
            match = instance.fullmatch(stmt)
            if not match or not module:
                raise ValueError("Unsupported gate statement near line %d" % number)
            kind, name = (item.lstrip("\\") for item in match.groups()[:2])
            child = kind if kind in names else None
            if child:
                children[module][child] += 1
            else:
                leaves[module] += 1
            cell_rows.append((module, name, kind, child))
            if terminal.sub("", match[3]).strip(" ,"):
                raise ValueError("Expected named pin bindings near line %d" % number)
            seen_pins = set()
            for pin, value in terminal.findall(match[3]):
                pin, value = pin.lstrip("\\"), value.strip()
                if pin in seen_pins:
                    raise ValueError("Duplicate named pin near line %d" % number)
                seen_pins.add(pin)
                direction = ("output" if pin == "o" else "input") if flat else directions.get((kind, pin), "unknown")
                if direction == "unknown":
                    skipped["unknownDirections"] += 1
                net = value.lstrip("\\") if scalar.fullmatch(value) else None
                if not net:
                    skipped["nonScalarOrConstant"] += 1
                pin_rows.append((module, name, pin, direction, net))
            if len(cell_rows) >= 4096:
                flush()
    flush()
    if module or names != modules:
        raise ValueError("Incomplete module definitions")
    totals = {}
    visiting = set()

    def count(name):
        if name in visiting:
            raise ValueError("Recursive hierarchy")
        if name not in totals:
            visiting.add(name)
            totals[name] = leaves[name] + sum(mult * count(child) for child, mult in children[name].items())
            visiting.remove(name)
        return totals[name]

    top = entry["topModule"]
    size = count(top)
    if size < entry["expectedMinCells"] or bool(children[top]) != entry["hierarchical"]:
        raise ValueError("Unexpected size or hierarchy, measured %d leaves" % size)
    db.executemany("INSERT INTO modules VALUES (?,?,?)",
                   ((name, leaves[name], sum(children[name].values())) for name in sorted(modules)))
    db.execute("INSERT INTO metadata VALUES (?,?,?)", (entry["sha256"], top, size))
    db.execute("CREATE INDEX cell_child ON cells(module,child)")
    db.execute("CREATE INDEX cell_pin ON pins(module,cell)")
    db.execute("CREATE INDEX net_pin ON pins(module,net,direction)")
    db.commit()
    return dict(name=entry["name"], sha256=entry["sha256"], topModule=top, expandedCells=size,
                modules=len(modules), reachableModules=len(totals), boundaries=dict(skipped))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("name", choices=("netcard", "bp_quad"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--lib", type=Path, action="append", default=[])
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    entry, = [item for item in manifest["cases"] if item["name"] == args.name]
    entry["path"] = str(args.manifest.parent / entry["path"])
    if args.output.exists():
        raise FileExistsError("Output index already exists")
    # Publish only a closed, complete database. A failed parse must leave
    # the output available for retry and never overwrite another writer.
    with tempfile.TemporaryDirectory(dir=args.output.parent, prefix=".ngb-index-") as work:
        staged = Path(work) / "index.sqlite"
        db = sqlite3.connect(str(staged))
        try:
            result = index_netlist(db, entry, args.lib)
        finally:
            db.close()
        os.link(staged, args.output)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        message = str(error)
        if isinstance(error, OSError):
            message = error.strerror or "Index file operation failed"
        stack = [dict(file=Path(frame.filename).name, function=frame.name, line=frame.lineno)
                 for frame in traceback.extract_tb(error.__traceback__)[-5:]]
        print(json.dumps(dict(operation="corpus.index", code="corpus.index-failed",
                              error=dict(name=type(error).__name__, message=message[:512], stack=stack))), file=sys.stderr)
        sys.exit(1)
