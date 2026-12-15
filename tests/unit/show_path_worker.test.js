import test from "node:test";
import assert from "node:assert/strict";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createPathLookupRuntime } from "../../src/app/show_path_lookup.js";
import { buildModuleFullGraph } from "../../src/app/moduleWorkspace.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { createPathSearch } from "../../src/ui/show_path_search.js";
import { crossHierarchyEndpointKey } from "../../src/contracts/show_path.js";

const script = new URL("../../src/app/show_path_worker.js", import.meta.url);
function fixture() {
  const design = parseVerilog(`module child(input a,output y); BUF gate(.A(a),.Y(y)); endmodule
    module top(input x,output z); child u(.a(x),.y(z)); endmodule`);
  const full = buildModuleFullGraph({ module: design.modules[0], moduleLibrary: design.modules });
  const path = netlistPathIndex(full).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
  return { full, design, path, documentId: "test", rootModuleName: "top", scope: "doc:A" };
}

test("Show Path Worker resolves current and cross-hierarchy endpoints and reuses resident sources", async t => {
  const messages = [], owner = fixture();
  const runtime = createPathLookupRuntime(() => createModuleWorker(script, messages));
  t.after(() => runtime.release());
  const query = value => runtime.request(owner, value);
  const found = await query({ kind: "find", term: "gate", page: 0 });
  assert.ok(found.some(row => row.key === "cell:gate"));
  assert.ok(found.every(row => !row.starts && !row.ends));
  assert.deepEqual(await query({ kind: "labels", keys: ["cell:gate", "output:y"] }), ["gate", "y"]);
  assert.equal(await query({ kind: "ref", ref: { kind: "cell", localId: "gate" } }), "cell:gate");
  assert.ok(messages[0].source.full);
  assert.deepEqual(messages[1].source, {});
  const endpoint = crossHierarchyEndpointKey({ unitId: "child", occurrencePath: ["u"], kind: "cell", localId: "gate" });
  const across = await query({ kind: "find", term: "top/u/gate", page: 0, acrossHierarchy: true });
  assert.equal(across[0].key, endpoint);
  assert.ok(messages[3].source.design);
  assert.equal(messages[3].source.full, undefined);
  assert.deepEqual(await query({ kind: "resolve", names: ["output:y", "top/u/gate"] }), ["output:y", endpoint]);
  const timing = await query({ kind: "timing", path: { starts: ["top/x"], ends: ["top/z"], through: ["top/u/gate"] } });
  assert.deepEqual(timing.through, [endpoint]);
  assert.equal(timing.acrossHierarchy, true);
  const id = owner.path.starts[0].id;
  assert.deepEqual(await query({ kind: "distances", id }), owner.path.fromStart(id));
  await query({ kind: "distances", id });
  assert.deepEqual(messages.at(-1).source, {});
  const noDistance = { ...owner, path: { fromStart: () => new Map() } };
  assert.deepEqual(await runtime.request(noDistance, { kind: "distances", id }), new Map());
  const unavailable = { ...owner, path: { distancesAvailable: false } };
  const count = messages.length;
  await assert.rejects(runtime.request(unavailable, { kind: "distances", id }), { code: "DISTANCES_UNAVAILABLE" });
  assert.equal(messages.length, count, "never reuse a local reader for a cross-hierarchy report");
  await assert.rejects(query({ kind: "resolve", names: ["missing"] }), error => {
    assert.equal(error.code, "ENDPOINT_NOT_FOUND");
    assert.match(error.stack, /resolvePathEndpoint/);
    assert.equal(error.workerPhase, "query");
    return true;
  });
  assert.equal((await query({ kind: "find", term: "gate", page: 0 })).length, found.length);
  assert.ok(messages.at(-1).source.full);
  await assert.rejects(query({ kind: "resolve", names: ["y"] }), error => {
    assert.equal(error.code, "AMBIGUOUS_ENDPOINT");
    assert.ok(error.candidates.includes("output:y"));
    return true;
  });
});

test("aborting a path lookup terminates its Worker and prevents a late result", async () => {
  let terminations = 0, late;
  const controller = new AbortController();
  const runtime = createPathLookupRuntime(() => ({
    terminate() { terminations++; },
    postMessage({ id }) {
      const receive = this.onmessage;
      late = () => receive({ data: { id, result: [] } });
      controller.abort();
    }
  }));
  await assert.rejects(runtime.request(fixture(), { kind: "find", term: "a" }, { signal: controller.signal }), { name: "AbortError" });
  late();
  assert.equal(terminations, 1);
});

test("an older endpoint search cannot overwrite a newer page or report a stale error", async () => {
  const pending = [], rows = [], errors = [];
  const owner = { scope: "A", graph: {}, lookup: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
  const search = createPathSearch({ context: () => owner, getDraft: () => ({}), fail: error => errors.push(error),
    display: value => { if (value?.length) rows.push(value.at(0)); } });
  search.refresh("first");
  search.refresh("second");
  search.refresh("latest");
  pending[2].resolve(["latest"]);
  pending[1].reject(new Error("superseded"));
  pending[0].resolve(["old"]);
  await new Promise(setImmediate);
  assert.deepEqual(rows, ["latest"]);
  assert.deepEqual(errors, []);
});
