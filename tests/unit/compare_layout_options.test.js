import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseCompareLayoutPolicy, runCompareEq012Layouts } from "../../tools/compare_eq012_layouts.mjs";

const retiredOptions = [
  "--fanout-x", "--recursive-tree-max-shift", "--carrier-min-fanout",
  "--balanced-placement", "--minimal-span", "--long-edge-dummies",
  "--physical-carriers", "--routing-driven-spacing", "--recursive-tree"
];

test("layout comparison rejects retired options before reading a fixture or running providers", async () => {
  for (const option of retiredOptions) {
    for (const argument of [option, `${option}=1`]) {
      const { exitCode, output } = await runCompareEq012Layouts([
        "--fixture=missing-retired-policy-fixture.v", "--cell-spacing=28", argument
      ]);
      assert.equal(exitCode, 1, argument);
      assert.equal(output.status, "error");
      assert.equal(output.diagnostic.level, "error");
      assert.equal(output.diagnostic.phase, "layout");
      assert.equal(output.diagnostic.details.operation, "layout.compare-eq012");
      assert.equal(output.diagnostic.details.code, "layout.retired-policy-option");
      assert.match(output.diagnostic.details.error.message, new RegExp(option));
      assert.match(output.diagnostic.details.error.stack, /parseCompareLayoutPolicy/);
    }
  }
});

test("layout comparison keeps the active cell-spacing option", () => {
  assert.equal(parseCompareLayoutPolicy(["--compact"]), undefined);
  assert.deepEqual(parseCompareLayoutPolicy(["--cell-spacing=28", "--compact"]), {
    spacing: { cellSpacing: 28 }
  });
  for (const value of ["NaN", "Infinity", "text"]) {
    assert.throws(() => parseCompareLayoutPolicy([`--cell-spacing=${value}`]), {
      code: "layout.invalid-cell-spacing"
    });
  }
});

test("layout comparison failure keeps the original exception once even if the diagnostic sink fails", async () => {
  const cause = Object.assign(new Error("fixture disk failure"), { code: "EIO" });
  const original = Object.assign(new Error("cannot compare fixture", { cause }), { code: "EACCES" });
  const seen = [];
  const { exitCode, output } = await runCompareEq012Layouts([], {
    compare() { throw original; },
    logProcess(level, phase, message, details) {
      seen.push({ level, phase, message, details });
      throw new Error("sink failure");
    }
  });
  assert.equal(exitCode, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].details.error, original);
  assert.equal(seen[0].details.operation, "layout.compare-eq012");
  const jsonl = JSON.parse(JSON.stringify(output.diagnostic));
  assert.equal(jsonl.details.error.stack, original.stack);
  assert.equal(jsonl.details.error.cause.message, cause.message);
  assert.equal(jsonl.details.error.cause.code, "EIO");
  assert.equal(jsonl.details.code, "EACCES");
});

test("layout comparison CLI returns one structured retired-option failure", () => {
  const tool = fileURLToPath(new URL("../../tools/compare_eq012_layouts.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [tool, "--minimal-span"], { encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, "error");
  assert.equal(output.diagnostic.details.code, "layout.retired-policy-option");
});

test("Python grammar removes wire metadata while preserving cell spacing", t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const script = String.raw`
import os
import sys
sys.path.insert(0, os.path.join(sys.argv[1], "tools"))
from workbench_protocol import CommandError, Grammar
grammar = Grammar(sys.argv[1])
assert "wire" not in grammar.arity
assert grammar.parse(["layout", "spacing", "--cell", "28"])[2] == {"cell": "28"}
for argv in (["layout", "spacing", "--wire", "28"], ["layout", "spacing", "--wire", "28", "--cell", "40"]):
    try:
        grammar.parse(argv)
    except CommandError as error:
        assert error.code == "INVALID_ARGUMENT"
    else:
        raise AssertionError("Retired wire option accepted")
`;
  const python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, ["-B", "-c", script, root], { encoding: "utf8", timeout: 5000 });
  if (result.error?.code === "ENOENT") return t.skip("Python integration is optional");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
