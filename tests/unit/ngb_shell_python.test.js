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
        if "--async" in args:
            return {"requestId": "r1", "status": "queued"}
        if args[:2] == ("path", "apply"):
            import json
            starts, ends = json.loads(args[3]), json.loads(args[5])
            if "missing" in ends:
                raise ShellError("shell.cmd", "ENDPOINT_NOT_FOUND", "Missing endpoint")
            self.draft = {"starts": starts, "ends": ends}
            return dict(self.draft)
        return {"status": "committed", "page": "p1"}

fixture = Fixture()
assert fixture.gui_get_selection(type="instance") == [r"rack/u\escaped#1"]
assert fixture.gui_get_selection(type="port") == []
assert fixture.gui_get_selection(raw=True)["result"]["selection"] == fixture.selection
assert fixture.calls == [("selection", "get", "--json")] * 3
fixture.selection = None
assert fixture.gui_get_selection() == []
assert fixture.gui_open_module("name with spaces", async_mode=True) == "r1"
assert fixture.gui_focus("instance with spaces", fanin=0, fanout=2, deferred=True, async_mode=True) == "r1"
fixture.gui_load_timing("a timing report.rpt")
assert fixture.calls[-3:-1] == [
    ("module", "open", "name with spaces", "--async", "--supersede"),
    ("focus", "replace", "instance with spaces", "--fanin", "0", "--fanout", "2", "--async", "--supersede", "--deferred"),
]
assert fixture.calls[-1][:2] == ("timing", "open")
assert fixture.calls[-1][2].endswith("a timing report.rpt")
try:
    fixture.gui_show_path(starts=["a"], ends=["missing"], async_mode=False)
except ShellError as error:
    assert error.code == "ENDPOINT_NOT_FOUND"
else:
    raise AssertionError("Invalid endpoint accepted")
assert fixture.draft == {"starts": ["old start"], "ends": ["old end"]}
assert fixture.gui_show_path(starts=["a", "a[7:4]"], ends=["z"], async_mode=False) == {
    "starts": ["a", "a[7:4]"], "ends": ["z"],
}
assert fixture.gui_show_path(starts=["a"], ends=["z"], through=["x"], cross_hier=True, async_mode=True) == "r1"
assert fixture.calls[-1] == ("path", "apply", "--from", '["a"]', "--to", '["z"]',
                             "--through", '["x"]', "--cross-hierarchy", "--async", "--supersede")
calls_before = list(fixture.calls)
try:
    fixture.gui_focus("|bad")
except ShellError as error:
    assert error.code == "UNSAFE_ARGUMENT" and error.operation == "shell.fast-cmd"
else:
    raise AssertionError("Unsafe argument was accepted")
assert fixture.calls == calls_before
`;
  const python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, ["-B", "-c", script, helperDir], { encoding: "utf8", timeout: 5000 });
  if (result.error?.code === "ENOENT") return t.skip("Python integration is optional");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
