import assert from "node:assert/strict";
import test from "node:test";
import { createPathIndex } from "../../src/analysis/path_query.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { bindShowPath } from "../../src/ui/show_path_controller.js";
import { createPathDraftSession } from "../../src/application/path_draft_session.js";
import { createProcessLog } from "../../src/app/processLog.js";

const query = (starts = [], ends = ["output:z"]) => ({ enabled: true, starts, ends });
const pin = (cell, name) => JSON.stringify(["pin", "cell:" + cell, name]);
const feedbackSource = `module top(input a,output z); wire q,n;
  BUF loop(.A(q),.Y(q)); OR2 merge(.A(a),.B(q),.Y(n)); BUF tail(.A(n),.Y(z)); endmodule`;

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function feedbackFixture() {
  const design = freeze(parseVerilog(feedbackSource)), before = structuredClone(design);
  const graph = freeze(buildSchematicGraph(design.modules[0]));
  assert.deepEqual(design, before);
  return { graph, index: netlistPathIndex(graph) };
}

test("an unreachable feedback component does not block levels from the actual automatic start", () => {
  const { graph, index } = feedbackFixture(), before = structuredClone(graph);
  const path = index.query(query());
  assert.equal(path.status, "partial");
  assert.deepEqual(path.reasons, ["structural-cycle"]);
  assert.deepEqual(path.starts.map((row) => row.id), ["input:a"]);
  assert.deepEqual(path.starts[0].toTarget, { min: 2, max: 2 });
  assert.deepEqual([path.ends[0].min, path.ends[0].max, path.ends[0].partial], [2, 2, false]);
  const fromA = path.fromStart("input:a");
  for (const [id, level] of fromA) if (path.levels.has(id)) {
    const row = path.levels.get(id);
    assert.deepEqual({ min: row.min, max: row.max }, level);
  }
  const loop = path.levels.get(pin("loop", "Y"));
  assert.equal(loop.partial, true);
  assert.equal(loop.max, null);
  assert.equal(loop.distanceUnknown, true);
  assert.equal(fromA.has(loop.id), false);
  assert.equal(path.nodeIds.has("cell:loop"), true, "the feedback component remains in the selected end's structural cone");
  assert.deepEqual(graph, before);
});

test("explicit starts retain cycle scope and distinguish known and cyclic source distances", () => {
  const { index } = feedbackFixture();
  const direct = index.query(query(["input:a"]));
  assert.equal(direct.status, "complete");
  assert.equal(direct.nodeIds.has("cell:loop"), false);
  assert.deepEqual([direct.ends[0].min, direct.ends[0].max], [2, 2]);
  const loopOutput = pin("loop", "Y");
  for (const starts of [[loopOutput], ["input:a", loopOutput]]) {
    const path = index.query(query(starts));
    assert.equal(path.status, "partial");
    assert.deepEqual(path.reasons, ["structural-cycle"]);
    assert.equal(path.ends[0].max, null);
    assert.equal(path.fromStart(loopOutput).get("output:z"), null);
    assert.equal(path.levels.get(loopOutput).max, null);
    if (starts.length === 2) assert.deepEqual(path.fromStart("input:a").get("output:z"), { min: 2, max: 2 });
  }
  const same = index.query(query([loopOutput], [loopOutput]));
  assert.equal(same.status, "partial");
  assert.equal(same.ends[0].max, null, "a selected cyclic endpoint must not turn its unbounded routes into a precise zero");
  assert.equal(same.fromStart(loopOutput).get(loopOutput), null);
});

function plainIndex(vertices, arcs) {
  return createPathIndex(vertices, arcs, new Map(vertices.map(({ id }) => [id, { label: id, starts: [id], ends: [id] }])));
}

test("DAG multi-source and multi-target ranges keep their existing costs and zero-length choices", () => {
  const vertices = ["a", "b", "c", "d", "t", "u"].map((id) => ({ id, label: id, displayId: id,
    cost: ["c", "d"].includes(id) ? 1 : 0 }));
  const arcs = ["ac", "cd", "dt", "bd", "cu"].map((wire) => ({ source: wire[0], target: wire[1], wire }));
  const path = plainIndex(vertices, arcs).query(query(["a", "b"], ["d", "t", "u"]));
  assert.equal(path.status, "complete");
  assert.deepEqual(path.starts.map((row) => [row.id, row.toTarget]), [
    ["a", { min: 1, max: 2 }], ["b", { min: 1, max: 1 }]
  ]);
  assert.deepEqual(path.ends.map((row) => [row.id, row.min, row.max]), [["d", 1, 2], ["t", 1, 2], ["u", 1, 1]]);
  assert.deepEqual(path.fromStart("a").get("t"), { min: 2, max: 2 });
  assert.deepEqual(path.fromStart("b").get("t"), { min: 1, max: 1 });
  assert.equal(path.fromStart("b").has("u"), false);
  assert.deepEqual(path.levels.get("d").toTarget, { min: 0, max: 0 });
});

test("automatic source distances remain linear and independent of vertex and arc order", () => {
  const sources = Array.from({ length: 512 }, (_, i) => "s" + i);
  const vertices = freeze([...sources, "merge", "end", "x", "y"].map((id) => ({ id, label: id, displayId: id, cost: id === "end" ? 0 : 1 })));
  const arcs = freeze(sources.map((source) => ({ source, target: "merge" })).concat([
    { source: "merge", target: "end" }, { source: "x", target: "y" }, { source: "y", target: "x" }, { source: "y", target: "merge" }
  ]));
  const before = structuredClone({ vertices, arcs });
  const index = plainIndex(vertices, arcs), path = index.query(query([], ["end"]));
  assert.equal(path.startCount, sources.length);
  assert.deepEqual([path.ends[0].min, path.ends[0].max], [1, 1]);
  assert.ok(path.work.reachableNodes <= vertices.length * 2);
  assert.ok(path.work.reachableArcs <= arcs.length * 2);
  assert.equal(index.query(query([], ["end"])), path);
  const reversed = plainIndex(vertices.toReversed(), arcs.toReversed()).query(query([], ["end"]));
  assert.deepEqual(reversed.starts, path.starts);
  assert.deepEqual(reversed.ends, path.ends);
  assert.deepEqual([...reversed.levels], [...path.levels]);
  assert.deepEqual({ vertices, arcs }, before);
});

test("the actual cyclic query reports the same default and single-source levels and preserves its scoped warning", async () => {
  const { graph, index } = feedbackFixture(), elements = new Map(), log = createProcessLog();
  const get = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, { value: "", innerHTML: "", textContent: "", hidden: false, querySelector: get,
        addEventListener(type, handler) { listeners.set(type, handler); },
        dispatch(type, event) { return listeners.get(type)?.(event); },
        replaceChildren() {}, toggleAttribute() {}, setAttribute() {} });
    }
    return elements.get(id);
  };
  const panel = get("panel");
  panel.ownerDocument = { getElementById: get, addEventListener() {}, dispatchEvent() {},
    defaultView: { MutationObserver: class { observe() {} } } };
  let state = { scope: "cycle-doc:right", side: "right", query: null, graph, path: null, boundaries: [],
    diagnostic: { documentId: "cycle-doc", sessionId: "view:right", moduleName: "top", side: "right" },
    index: () => index, visible: () => true, async apply(value) {
      state = { ...state, query: value, path: index.query(value) };
      return true;
    } };
  const run = bindShowPath(panel, { createPathDraftSession, read: () => state, subscribe() {},
    log: (level, phase, message, details) => log.append({ level, phase, message, details }) });
  const command = (name, args = []) => run({ name, args, opts: {} });
  await command("path add", ["end", "output:z"]);
  await command("path apply");
  await command("path report", ["ends"]);
  const expected = /<dt>From start<\/dt><dd>2 levels<\/dd>/;
  assert.match(get("pathReportBody").innerHTML, expected);
  await command("path report", ["starts"]);
  await panel.dispatch("click", { target: { closest: () => ({ dataset: { pathAction: "from", index: "0" } }) } });
  assert.match(get("pathReportBody").innerHTML, expected);
  assert.match(get("pathReportBody").innerHTML, /From a<\/span>/);
  const entries = log.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].level, "warning");
  assert.equal(entries[0].details.operation, "show-path.apply");
  assert.equal(entries[0].details.code, "show-path.partial");
  assert.deepEqual(entries[0].details.reasons, ["structural-cycle"]);
  assert.equal(entries[0].details.documentId, "cycle-doc");
  assert.equal(entries[0].details.side, "right");
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, entries[0].details);
});
