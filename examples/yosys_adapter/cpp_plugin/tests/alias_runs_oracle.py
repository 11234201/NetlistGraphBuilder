"""Read-only alias DTO oracle; optional module path pins the reviewed Python converter."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

parser = argparse.ArgumentParser()
parser.add_argument("--yosys", required=True)
parser.add_argument("--rtl", required=True)
parser.add_argument("--dto-module")
args = parser.parse_args()
adapter = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(adapter))
from yosys_session import Quote, YosysSession  # noqa: E402

converter = Path(args.dto_module).resolve() if args.dto_module else adapter / "yosys_dto.py"
spec = importlib.util.spec_from_file_location("ngb_alias_runs_oracle", converter)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
session = YosysSession(args.yosys)
try:
    session.run("read_verilog " + Quote(args.rtl))
    session.run("hierarchy -top adapter_top; proc")
    raw, _ = session.snapshot("adapter_top")
    snapshot = dict(raw=raw, designId="yosys-design", revision=1, rawProcessCount=0, **{"pass": "proc"})
    print(json.dumps(dict(converterSha256=hashlib.sha256(converter.read_bytes()).hexdigest(),
                         modules=[module.module_dto(snapshot, name) for name in sorted(raw["modules"])])))
finally:
    session.close()
