import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("Python shell translates shortcut arguments and preserves typed workbench receipts", t => {
  const helperDir = fileURLToPath(new URL("../../tools/eda", import.meta.url));
  const script = String.raw`
import sys
sys.path.insert(0, sys.argv[1])
from ngb_shell import Shell, ShellError

class Fixture(Shell):
    def __init__(self):
        self.calls = []
        self.draft = {"starts": ["old start"], "ends": ["old end"]}
        self.selection = {"kind": "cell", "name": r"rack/u\escaped#1"}

    def _cmd(self, *args):
        self.calls.append(args)
        if args[:2] == ("--page", "p1"):
            args = args[2:]
        if args[:2] == ("selection", "get"):
            return {"status": "committed", "result": {"selection": self.selection}}
        if args[:2] == ("path", "draft"):
            return {"page": "p1", "result": dict(self.draft)}
        if args[:2] == ("path", "remove"):
            self.draft[args[2] + "s"] = []
        if args[:2] == ("path", "add"):
            if "missing" in args[3:]:
                raise ShellError("shell.cmd", "ENDPOINT_NOT_FOUND", "Missing endpoint")
            self.draft[args[2] + "s"] = list(args[3:])
        if args[:2] == ("path", "apply"):
            return dict(self.draft)
        return {"status": "committed", "page": "p1"}

fixture = Fixture()
assert fixture.gui_get_selection(type="instance") == [r"rack/u\escaped#1"]
assert fixture.gui_get_selection(type="port") == []
assert fixture.gui_get_selection(raw=True)["result"]["selection"] == fixture.selection
assert fixture.calls == [("selection", "get", "--json")] * 3
fixture.selection = None
assert fixture.gui_get_selection() == []
fixture.gui_open_module("name with spaces")
fixture.gui_focus("instance with spaces", fanin=0, fanout=2)
fixture.gui_load_timing("a timing report.rpt")
assert fixture.calls[-4:-1] == [
    ("module", "open", "name with spaces"),
    ("focus", "replace", "instance with spaces"),
    ("--page", "p1", "focus", "depth", "--fanin", "0", "--fanout", "2"),
]
assert fixture.calls[-1][:2] == ("timing", "open")
assert fixture.calls[-1][2].endswith("a timing report.rpt")
try:
    fixture.gui_show_path(starts=["a"], ends=["missing"])
except ShellError as error:
    assert error.code == "ENDPOINT_NOT_FOUND"
else:
    raise AssertionError("Invalid endpoint accepted")
assert fixture.draft == {"starts": ["old start"], "ends": ["old end"]}
assert fixture.gui_show_path(starts=["a", "a[7:4]"], ends=["z"]) == {
    "starts": ["a", "a[7:4]"], "ends": ["z"],
}
calls_before = list(fixture.calls)
try:
    fixture.gui_show_path(starts=["a"], ends=["z"], cross_hier=True)
except ShellError as error:
    assert error.code == "CAPABILITY_UNAVAILABLE"
else:
    raise AssertionError("Cross-hierarchy request silently ran a local query")
assert fixture.calls == calls_before
`;
  const python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, ["-B", "-c", script, helperDir], { encoding: "utf8", timeout: 5000 });
  if (result.error?.code === "ENOENT") return t.skip("Python integration is optional");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
