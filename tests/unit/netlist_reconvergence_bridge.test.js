import test from "node:test";
import assert from "node:assert/strict";
import { createNetlistStructureBridge } from "../../src/app/netlist_structure_bridge.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistStructureIndex, analyzeNetlistReconvergence } from "../../src/domains/netlist/reconvergence_analysis.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { readReconvergenceDetail } from "../../src/analysis/reconvergence.js";
import { normalizeStructurePolicy } from "../../src/analysis/structure_policy.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";

async function fixture(t, objectSide, locate) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: class { observe() {} } });
  t.after(() => previous ? Object.defineProperty(globalThis, "MutationObserver", previous) : delete globalThis.MutationObserver);
  const graph = buildWorkspaceGraph(parseVerilog(`module top(input s,output z);
    wire p,q; BUF b1(.A(s),.Y(p)); INV b2(.A(s),.Y(q)); NAND2 m(.A(p),.B(q),.Y(z)); endmodule`).modules[0]);
  const compare = objectSide !== "single";
  const document = { documentId: "doc", domainId: "netlist", sourceRevision: 7 };
  const contexts = {}, highlights = {}, logs = [];
  for (const side of compare ? ["left", "right"] : ["single"]) {
    const mount = { querySelectorAll: () => [] };
    t.after(registerViewportHost(mount, { setHighlights({ groups }) { highlights[side] = groups; } }));
    contexts[side] = { document, mount, graph, fullGraph: graph, unitId: "top", rootModuleName: "root",
      occurrencePath: ["u1"], unitKey: "root/u1", sessionId: side, sessionReady: true,
      selectedNode: () => side === "right" ? "cell:b2" : "cell:b1" };
  }
  function host() {
    return { hidden: false, dataset: {}, ownerDocument: { body: { classList: { contains: () => false } } },
      addEventListener(type, fn) { if (type === "click") this.click = dataset => fn({ target: { closest: () => ({ dataset }) } }); },
      dispatchEvent() {}, replaceChildren() { this.innerHTML = ""; } };
  }
  const panel = host(), detail = host();
  let gate;
  const bridge = createNetlistStructureBridge({ panel, detail, locate, inCompare: () => compare,
    readContext: side => contexts[side], readObjectSide: () => objectSide, logProcess: (...args) => logs.push(args),
    feature: { createAnalysisService(_, { analysisModel }) {
      const index = createNetlistStructureIndex(analysisModel);
      return { run: async () => analyzeNetlistReconvergence(index), dispose() {},
        async detail(item) { await gate; return readReconvergenceDetail(index, item, normalizeStructurePolicy()); } };
    } },
    jobs: { start({ run }) {
      const abort = new AbortController();
      const context = { ...document, signal: abort.signal };
      return { context, cancel: () => abort.abort(),
        promise: run(context).then(value => ({ status: "committed", artifact: { value } })) };
    } }
  });
  const command = (name, args = [], opts = {}) => bridge.command({ name: "analysis " + name, args, opts });
  if (compare) await command("run", [], { side: "B" });
  await command("run", [], compare ? { side: "A" } : {});
  const [{ id }] = (await command("results", ["reconvergence"])).entries;
  function holdDetail() {
    let release;
    gate = new Promise(resolve => { release = resolve; });
    return () => { gate = null; release(); };
  }
  t.after(() => assert.deepEqual(logs, []));
  return { bridge, panel, detail, highlights, contexts, command, id, holdDetail, logs };
}

test("Related queries retain the inspected object and Back keeps the highlighted result", async t => {
  const { bridge, detail, command, id, highlights } = await fixture(t, "single");
  bridge.inspect(null, "cell:b1");
  assert.equal((await command("related", ["cell:b2"])).entries[0].id, id);
  assert.match(detail.innerHTML, /\bb1\b/);
  assert.doesNotMatch(detail.innerHTML, /\bb2\b/);
  await command("select", [id]);
  assert.equal(bridge.target().side, null);
  assert.equal(bridge.target().resultId, id);
  detail.hidden = true;
  assert.equal(bridge.target(), null);
  detail.hidden = false;
  detail.click({ reconAction: "back" });
  assert.equal(bridge.target(), null);
  assert.ok(highlights.single.some(group => group.nodeIds.length));
  assert.match(detail.innerHTML, /\bb1\b/);
});

test("locate failure keeps the selection and reports the owning session and result", async t => {
  const error = new Error("unavailable viewport");
  const { bridge, detail, command, id, logs, contexts } = await fixture(t, "single", () => { throw error; });
  for (const node of contexts.single.graph.nodes) Object.assign(node, { x: 0, y: 0, width: 10, height: 10 });
  await command("select", [id]);
  detail.click({ reconAction: "locate" });
  assert.equal(logs.length, 1);
  const diagnostic = logs.pop()[3];
  assert.equal(diagnostic.error, error);
  assert.equal(diagnostic.operation, "reconvergence.locate");
  assert.equal(diagnostic.sessionId, "single");
  assert.equal(diagnostic.resultId, id);
  assert.equal(diagnostic.viewScopeId, bridge.target().viewScopeId);
});

test("Compare browsing does not mix in the other side's Related list or let a late detail replace an object", async t => {
  const { bridge, panel, detail, id, holdDetail } = await fixture(t, "right");
  bridge.inspect("right", "cell:b2");
  assert.match(detail.innerHTML, /\bb2\b/);
  panel.click({ reconAction: "left" });
  assert.doesNotMatch(detail.innerHTML, /\bb1\b/);
  const release = holdDetail();
  panel.click({ reconResult: id });
  assert.equal(bridge.target().side, "left");
  panel.click({ reconAction: "right" });
  bridge.inspect("right", "cell:b2");
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.target(), null);
  assert.match(detail.innerHTML, /\bb2\b/);
  assert.doesNotMatch(detail.innerHTML, /\bb1\b|data-path-branch/);
});

test("a new occurrence of the same Compare module retires the old detail and result identity", async t => {
  const { bridge, command, id, contexts, holdDetail } = await fixture(t, "left");
  await command("select", [id]);
  const previous = bridge.target().viewScopeId;
  await command("run");
  const release = holdDetail();
  const pending = command("select", [id]);
  contexts.left = { ...contexts.left, occurrencePath: ["u2"], unitKey: "root/u2" };
  bridge.refresh();
  assert.equal(bridge.target(), null);
  await command("run");
  release();
  await assert.rejects(pending, { code: "STALE_DOCUMENT" });
  assert.equal((await command("status")).selected, null);
  await command("select", [id]);
  assert.notEqual(bridge.target().viewScopeId, previous);
  assert.equal(bridge.target().resultId, id);
});
