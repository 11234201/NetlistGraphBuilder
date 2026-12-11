"""Optional first-tier oracle: only the baseline uses write_json's stdout pipe."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from yosys_session import YosysSession, Quote  # noqa: E402
from yosys_dto import module_dto  # noqa: E402

session = YosysSession(sys.argv[1])
try:
    session.run("read_verilog " + Quote(sys.argv[2]))
    session.run("hierarchy -top adapter_top; proc")
    raw, stats = session.snapshot("adapter_top")
    snapshot = dict(raw=raw, designId="yosys-design", revision=1,
                    rawProcessCount=0, **{"pass": "proc"})
    print(json.dumps([module_dto(snapshot, name) for name in sorted(raw["modules"])]))
finally:
    session.close()
