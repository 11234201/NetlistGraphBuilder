import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { createLayoutCommands } from "../../src/app/remote_layout_commands.js";
import { createNavigationCommands } from "../../src/app/remote_navigation_commands.js";
import { bindRemoteWorkbench } from "../../src/app/remote_workbench.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { catalogue, parseCommand } from "../../tools/workbench_broker.mjs";

test("Golden diagnostics is an explicit flag limited to Golden save in the shared grammar", () => {
  assert.equal(catalogue.optionArity.diagnostics, 0);
  assert.deepEqual(parseCommand(["golden", "save", "result.json"]).opts, {});
  const parsed = parseCommand(["golden", "save", "--diagnostics", "--out", "result.json"]);
  assert.deepEqual(parsed.args, ["result.json"]);
  assert.deepEqual(parsed.opts, { diagnostics: true, out: "result.json" });
  for (const argv of [
    ["golden", "save", "result.json", "--diagnostics", "false"],
    ["golden", "save", "result.json", "--diagnostics=false"],
    ["golden", "save", "result.json", "--diagnostics", "--diagnostics"],
    ["golden", "load", "result.json", "--diagnostics"],
    ["svg", "export", "result.svg", "--diagnostics"]
  ]) assert.throws(() => parseCommand(argv), { code: "INVALID_ARGUMENT" });
});

test("Python grammar accepts the same optional Golden diagnostics flag", t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const script = String.raw`
import os
import sys
sys.path.insert(0, os.path.join(sys.argv[1], "tools"))
from workbench_protocol import CommandError, Grammar
grammar = Grammar(sys.argv[1])
assert grammar.arity["diagnostics"] == 0
assert grammar.parse(["golden", "save", "result.json"])[2] == {}
assert grammar.parse(["golden", "save", "--diagnostics", "--out", "result.json"])[2] == {"diagnostics": True, "out": "result.json"}
for argv in (["golden", "save", "result.json", "--diagnostics", "false"],
             ["golden", "save", "result.json", "--diagnostics=false"],
             ["golden", "save", "result.json", "--diagnostics", "--diagnostics"],
             ["golden", "load", "result.json", "--diagnostics"],
             ["svg", "export", "result.svg", "--diagnostics"]):
    try:
        grammar.parse(argv)
    except CommandError as error:
        assert error.code == "INVALID_ARGUMENT"
    else:
        raise AssertionError("Invalid diagnostics option accepted")
`;
  const python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, ["-B", "-c", script, root], { encoding: "utf8", timeout: 5000 });
  if (result.error?.code === "ENOENT") return t.skip("Python integration is optional");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("ordinary Golden remains available while diagnostics requires Debug independently of Adjust", async () => {
  for (const search of ["", "?debug=0", "?debug=1"]) {
    const calls = [], view = { compare: false, adjust: false };
    const execute = createLayoutCommands({ debugEditing: createDebugEditing(search),
      actions: { saveLayoutGolden: (...args) => { calls.push(args); return { text: "golden" }; } }
    });
    const run = opts => execute({ name: "golden save", args: ["result.json"], opts }, view);
    assert.deepEqual(await run({}), { text: "golden" });
    assert.deepEqual(calls, [[true]]);
    if (search === "?debug=1") {
      assert.deepEqual(await run({ diagnostics: true }), { text: "golden" });
      assert.deepEqual(calls[1], [true, { diagnostics: true }]);
    } else await assert.rejects(run({ diagnostics: true }), { code: "DEBUG_REQUIRED" });
    const count = calls.length;
    for (const diagnostics of [false, null, "true", "false", 1, [], {}])
      await assert.rejects(run({ diagnostics }), { code: "INVALID_ARGUMENT" });
    assert.equal(calls.length, count);
    assert.equal(view.adjust, false);
    await assert.rejects(execute({ name: "golden save", args: [], opts: {} }, { compare: true }), { code: "DOMAIN_MISMATCH" });
  }
});

test("Golden diagnostic export preserves an original failure for the owning remote boundary", async () => {
  const original = new Error("cannot build Golden diagnostics", { cause: new Error("scene is unavailable") });
  const execute = createLayoutCommands({ debugEditing: createDebugEditing("?debug=1"),
    actions: { saveLayoutGolden() { throw original; } }
  });
  await assert.rejects(execute({ name: "golden save", args: [], opts: { diagnostics: true } }, {}), error => error === original);
});

test("real remote navigation rejects Golden diagnostics in AIG without exporting the retained Netlist", async () => {
  for (const search of ["", "?debug=1"]) {
    const execute = createNavigationCommands({
      debugEditing: createDebugEditing(search),
      read() { assert.fail("AIG commands must not read the retained Netlist workspace"); },
      domainWorkbench: { navigation: { read: () => ({ documentId: "aig-doc", graphId: "aig-current" }) } },
      actions: { saveLayoutGolden() { assert.fail("AIG must not export the retained Netlist Golden"); } }
    });
    await assert.rejects(execute({ name: "golden save", args: ["result.json"], opts: { diagnostics: true } }), {
      code: "DOMAIN_MISMATCH"
    });
  }
});

test("real remote navigation rejects Debug Golden diagnostics in Compare before export", async () => {
  const view = { compare: true, adjust: false, documentId: "compare-doc", selectedSide: "left" };
  const execute = createNavigationCommands({
    debugEditing: createDebugEditing("?debug=1"), read: () => view,
    domainWorkbench: { navigation: { read: () => null } },
    actions: { saveLayoutGolden() { assert.fail("Compare must not export the hidden Single Golden"); } }
  });
  await assert.rejects(execute({ name: "golden save", args: ["result.json"], opts: { diagnostics: true } }), {
    code: "DOMAIN_MISMATCH"
  });
  assert.equal(view.adjust, false);
});

test("remote Golden denial is logged once with command scope and survives an acknowledgement retry", async () => {
  const log = createProcessLog(), receipts = [], errors = [];
  let delivered = false, retried = false;
  const response = (body, ok = true) => ({ ok, json: async () => body });
  const layout = createLayoutCommands({ actions: { saveLayoutGolden() { assert.fail("Debug denial must precede export"); } } });
  const element = { append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => element };
  const document = { body: element, createElement: () => element, getElementById: () => element };
  const windowTarget = {
    sessionStorage: { getItem: () => null, setItem() {} },
    location: { hash: "#ngb=token", search: "", pathname: "/" },
    history: { replaceState() {} }, performance: { getEntriesByType: () => [] },
    setTimeout(fn) { queueMicrotask(fn); return 0; }, setInterval: () => 0, clearInterval() {}, addEventListener() {},
    async fetch(_path, options) {
      const body = JSON.parse(options.body);
      if (body.op === "join") return response({ page: "p1", connection: "c1" });
      if (body.op === "poll") {
        if (delivered) return response({ error: { code: "PAGE_UNAVAILABLE", message: "Closed" } }, false);
        delivered = true;
        return response({ job: { id: "golden-denied", name: "golden save", args: ["result.json"], opts: { diagnostics: true } } });
      }
      if (body.op === "grant") return response({ granted: true });
      if (body.op === "ack") {
        receipts.push(body);
        if (!retried) { retried = true; throw new Error("Lost acknowledgement"); }
        return response({ status: "committed" });
      }
      throw new Error("Unexpected request " + body.op);
    }
  };
  await bindRemoteWorkbench({ document, windowTarget,
    domainWorkbench: { context: () => ({}), graphs: {} },
    readNetlist: () => ({ mode: "Single", documentId: "doc-current", moduleName: "top" }),
    navigation: job => layout(job, { compare: false }),
    logProcess(level, phase, message, details) {
      errors.push(details.error);
      log.append({ level, phase, message, details });
    }, setStatus() {}
  });
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0].error, receipts[1].error);
  assert.equal(receipts[0].error.code, "DEBUG_REQUIRED");
  const [entry] = log.entries().filter(row => row.details.operation === "golden save");
  assert.ok(entry);
  assert.equal(log.entries().filter(row => row.details.operation === "golden save").length, 1);
  assert.equal(entry.phase, "export");
  assert.equal(entry.details.code, "DEBUG_REQUIRED");
  assert.equal(entry.details.requestId, "golden-denied");
  assert.equal(entry.details.page, "p1");
  assert.equal(entry.details.documentId, "doc-current");
  assert.equal(entry.details.moduleName, "top");
  assert.equal(errors[0].code, "DEBUG_REQUIRED");
  assert.equal(entry.details.error.stack, errors[0].stack);
  const jsonl = log.toJsonLines().split("\n").map(line => JSON.parse(line)).find(row => row.details.operation === "golden save");
  assert.deepEqual(jsonl.details, entry.details);
});
