import test from "node:test";
import assert from "node:assert/strict";
import { createNetlistStructureBridge } from "../../src/app/netlist_structure_bridge.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistStructureIndex, analyzeNetlistReconvergence } from "../../src/domains/netlist/reconvergence_analysis.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { readReconvergenceDetail } from "../../src/analysis/reconvergence.js";
import { normalizeStructurePolicy } from "../../src/analysis/structure_policy.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";

async function fixture(t, objectSide, locate, source) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: class { observe() {} } });
  t.after(() => previous ? Object.defineProperty(globalThis, "MutationObserver", previous) : delete globalThis.MutationObserver);
  const graph = buildWorkspaceGraph(parseVerilog(source || `module top(input s,output z);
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
      contains(target) { return target.host === this; },
      addEventListener(type, fn) { if (type === "click") this.click = dataset => fn({ target: { closest: () => ({ dataset, host: this }) } }); },
      dispatchEvent() {}, replaceChildren() { this.innerHTML = ""; } };
  }
  const panel = host(), detail = host();
  let gate, detailRequests = 0;
  const bridge = createNetlistStructureBridge({ panel, detail, locate, inCompare: () => compare,
    readContext: side => contexts[side], readObjectSide: () => objectSide, logProcess: (...args) => logs.push(args),
    feature: { createAnalysisService(_, { analysisModel }) {
      const index = createNetlistStructureIndex(analysisModel);
      return { run: async () => analyzeNetlistReconvergence(index), dispose() {},
        async detail(item) {
          detailRequests++;
          await gate;
          return readReconvergenceDetail(index, item, normalizeStructurePolicy());
        } };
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
  return { bridge, panel, detail, highlights, contexts, command, id, holdDetail, logs, requests: () => detailRequests };
}

const currentPage = (host, group) =>
  host.innerHTML.match(new RegExp('data-recon-page="' + group + '" data-current-page="(\\d+)"'))?.[1];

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

test("addressing side B or requesting an invalid witness page cannot replace side A's visible target", async t => {
  const { bridge, command, detail, id, contexts, panel } = await fixture(t, "left");
  await command("select", [id], { side: "B" });
  await command("select", [id], { side: "A" });
  await command("clear", [], { side: "B" });
  assert.equal((await command("status", [], { side: "B" })).selected, null);
  await assert.rejects(command("detail", [id], { side: "B", section: "path-a", "page-number": "2" }),
    { code: "PAGE_OUT_OF_RANGE" });
  assert.equal(bridge.target().side, "left");
  assert.equal((await command("status", [], { side: "B" })).selected, null);
  bridge.inspect("left", "cell:b1");
  contexts.right.sessionReady = false;
  bridge.refresh();
  panel.click({ reconAction: "right" });
  assert.match(detail.innerHTML, /Related reconvergence · b1/);
});

test("Compare pages Related on the object side and clears only the addressed side", async t => {
  const branches = Array.from({ length: 13 }, (_, i) =>
    `wire q${i}, y${i}; INV inv${i}(.A(s),.Y(q${i})); NAND2 m${i}(.A(s),.B(q${i}),.Y(y${i}));`).join("\n");
  const { bridge, panel, detail, command, id, highlights } = await fixture(t, "right", null,
    `module top(input s); ${branches} endmodule`);
  const last = await command("related", ["input:s"], { side: "B", "page-number": "2" });
  assert.equal(last.total, 13);
  await command("select", [id], { side: "A" });
  bridge.inspect("right", "input:s");
  panel.click({ reconAction: "left" });
  detail.click({ reconAction: "related+" });
  assert.equal(currentPage(detail, "related"), "2");
  detail.click({ reconAction: "related-" });
  assert.equal(currentPage(detail, "related"), "1");
  await bridge.command({ name: "ui page", args: ["analysis-related", "2"], opts: {} });
  assert.equal(currentPage(detail, "related"), "2");
  assert.equal(currentPage(panel, "list"), "1");
  assert.match(panel.innerHTML, /Side A · top/);
  detail.click({ reconResult: last.entries[0].id });
  assert.equal(bridge.target().side, "right");
  assert.equal(currentPage(panel, "list"), "2");
  assert.match(panel.innerHTML, /aria-pressed="true"/);
  await command("clear", [], { side: "A" });
  assert.equal(bridge.target().resultId, last.entries[0].id);
  assert.deepEqual(highlights.left, []);
  assert.ok(highlights.right.some(group => group.nodeIds.length));
  await command("clear", [], { side: "B" });
  assert.equal(bridge.target(), null);
  assert.deepEqual(highlights.right, []);
  assert.equal(currentPage(detail, "related"), "2");
});

function longWitness(t) {
  const chain = Array.from({ length: 14 }, (_, i) =>
    `wire q${i}; BUF b${i}(.A(${i ? "q" + (i - 1) : "s"}),.Y(q${i}));`).join("\n");
  return fixture(t, "single", null,
    `module top(input s,output z); ${chain} NAND2 m(.A(s),.B(q13),.Y(z)); endmodule`);
}

test("witness paging is available while its original union request is still in flight", async t => {
  const { panel, detail, id, command, holdDetail, requests } = await longWitness(t);
  const release = holdDetail();
  panel.click({ reconResult: id });
  const group = currentPage(detail, "path0") ? "path0" : "path1";
  const section = group === "path0" ? "path-a" : "path-b";
  try {
    const response = command("detail", [id], { section, "page-number": "2" });
    const result = await Promise.race([response, new Promise(resolve => setImmediate(resolve))]);
    assert.equal(requests(), 1);
    assert.equal(result?.entries.length, 3);
    assert.equal(currentPage(detail, group), "2");
    assert.equal((await command("status")).detailStatus, "running");
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await command("status")).detailStatus, "complete");
  assert.equal(currentPage(detail, group), "2");
});

test("remote union paging expands the matching group without advancing either witness or re-running detail", async t => {
  const { bridge, command, id, detail, requests } = await longWitness(t);
  const result = await command("detail", [id], { section: "union", "page-number": "2" });
  assert.equal(result.pages, 2);
  assert.equal(result.entries.length, 4);
  const page = group => currentPage(detail, group);
  assert.equal(page("detail"), "2");
  assert.equal(page("path[01]"), "1");
  detail.click({ reconAction: "toggle-union" });
  assert.equal(page("detail"), undefined);
  detail.click({ reconAction: "toggle-union" });
  assert.equal(page("detail"), "2");
  await bridge.command({ name: "ui page", args: ["analysis-detail", "1"], opts: {} });
  assert.equal(page("detail"), "1");
  assert.equal(bridge.target().resultId, id);
  assert.equal(requests(), 1);
});
