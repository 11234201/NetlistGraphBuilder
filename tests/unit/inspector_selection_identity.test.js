import assert from "node:assert/strict";
import test from "node:test";
import { detailsElement, inspectorFixture, projectedInspector } from "../helpers/inspector_fixture.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function identity(details) {
  const [, encoded] = details.innerHTML.match(/data-selection-identity="([^"]+)"/);
  return JSON.parse(encoded.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
}

function fixture(services = {}) {
  const [module] = parseVerilog("module child(input [3:0] a, b, output [3:0] y); assign y=a+b; endmodule").modules;
  const graph = buildSchematicGraph(module);
  const cell = graph.nodes.find(node => node.operatorInfo?.family === "ADD");
  const source = { document: { documentId: "doc" }, modules: [module],
    scope: { sourceRevision: 7, moduleName: "child", rootModuleName: "top", occurrencePath: ["a/b"] } };
  const selection = { kind: "cell", localId: cell.ref.instance, terminalId: "A" };
  const reads = { selection: 0, source: 0 };
  const inspector = inspectorFixture(module, graph, {
    readSelection() { reads.selection++; return selection; },
    readCompareSource() { reads.source++; return source; },
    services: {
      singleViewSession: { readState: () => ({ presentationPolicy: { connectionMode: "bus" } }) },
      compareViewSessions: { readState: side => ({ presentationPolicy: { connectionMode: side === "right" ? "bits" : "bus" } }) },
      ...services
    } });
  return { ...inspector, cell, source, selection, reads };
}

test("Inspector list identity uses the source revision, side policy, occurrence and selected terminal, ignoring label changes", () => {
  const { controller, details, cell, source, selection, reads } = fixture();
  const render = side => {
    reads.selection = reads.source = 0;
    controller.renderSelection(cell, side);
    assert.deepEqual(reads, { selection: 1, source: 1 }, "one source and selection query per ordinary render");
    return identity(details);
  };
  const first = render(null);
  assert.deepEqual(first, ["doc", 7, null, "top", "child", ["a/b"], "bus", cell.kind, cell.id, "A", null, null, null]);
  assert.match(details.innerHTML, /data-inspector-inference-details[\s\S]*data-deferred-list/);
  cell.label = "custom display";
  assert.deepEqual(render(null), first);
  selection.terminalId = "B";
  assert.notDeepEqual(render(null), first);
  selection.terminalId = "A";
  source.scope.occurrencePath = ["a", "b"];
  assert.notDeepEqual(render(null), first);
  source.scope.occurrencePath = ["a/b"];
  source.scope.sourceRevision++;
  assert.notDeepEqual(render(null), first);
  assert.deepEqual(render("left").slice(0, 7), ["doc", 8, "left", "top", "child", ["a/b"], "bus"]);
  assert.deepEqual(render("right").slice(0, 7), ["doc", 8, "right", "top", "child", ["a/b"], "bits"]);
  source.document.documentId = "other";
  assert.equal(render(null)[0], "other");
});

test("net inspection carries the resolved logical signal interval including zero", () => {
  const { controller, details, selection } = fixture();
  Object.assign(selection, { kind: "net", localId: "a[2:0]", terminalId: undefined });
  controller.renderNetSelection(selection.localId);
  assert.deepEqual(identity(details).slice(7), ["net", "a[2:0]", null, "a", 2, 0]);
});

test("shared Timing controls update only the selected side and preserve Single refresh behavior", () => {
  const renders = [], statuses = [], actions = {};
  const { controller, details, state, cell } = fixture({
    getNodeInstance: () => "sum", setSelectedNode() {}, applyTransform() {},
    renderCurrentModuleGraph: () => renders.push("single"),
    renderCompareGraphs: () => renders.push("compare"),
    setStatus: message => statuses.push(message)
  });
  state.timingBadgePositions = {};
  state.compare.timingBadgePositions = { left: {}, right: {} };
  const control = key => ({ addEventListener(type, handler) { actions[key] = handler; } });
  details.querySelector = selector => selector === "#timingBadgePositionSelect" ? control("position")
    : selector === "#resetTimingBadgeButton" ? control("reset") : null;
  details.querySelectorAll = selector => selector === "[data-timing-pin]"
    ? [{ ...control("toggle"), checked: true, dataset: { timingPin: "Y", timingMetric: "at" } }] : [];
  for (const side of [null, "right"]) {
    controller.renderSelection(cell, side);
    actions.position({ target: { value: side ? "bottom-left" : "top-right" } });
    actions.toggle();
    const bucket = side ? state.compare.timingBadgeChoices[side] : state.timingBadgeChoices;
    assert.deepEqual(bucket.sum, [{ pin: "Y", metric: "at" }]);
    actions.reset();
    assert.equal(bucket.sum, undefined);
  }
  assert.equal(state.timingBadgePositions.sum, "top-right");
  assert.deepEqual(state.compare.timingBadgePositions, { left: {}, right: { sum: "bottom-left" } });
  assert.deepEqual(renders, ["single", "single", "single", "compare", "compare", "compare"]);
  assert.equal(statuses.length, 3);
});

test("cross-hierarchy summaries use the projected module, occurrence and terminal within the current revision", () => {
  const { controller, details, graph, reads } = fixture();
  graph.view = { mode: "cross-hierarchy-path" };
  const node = { kind: "cell", id: "cross-path-cell:0", label: "pretty", title: "AND", hierarchyRootModuleName: "root",
    objectRef: { kind: "cell", unitId: "leaf", localId: "u", occurrencePath: ["a", "b"], terminalId: "X" } };
  controller.renderSelection(node, "left");
  assert.deepEqual(identity(details), ["doc", 7, "left", "root", "leaf", ["a", "b"], "bus", "cell", node.id, "X", null, null, null]);
  assert.match(details.innerHTML, /data-inspector-action="open-in-module"/);
  delete node.objectRef.occurrencePath;
  controller.renderSelection(node, "left");
  assert.deepEqual(identity(details)[5], []);
  assert.equal(reads.selection, 0, "projected terminals do not need a fallback selection lookup");
});

test("Provider ignores a superseded connection mode and reports an unavailable mode query once with its source context", () => {
  const details = detailsElement(), reports = [];
  details.innerHTML = "current";
  const scope = { documentId: "source", sourceRevision: 11, rootModuleName: "top", unitId: "top" };
  const node = { id: "n", providerObjectRef: { kind: "cell", moduleName: "top", canonicalId: "c", displayName: "C" } };
  const graph = { nodes: [node], view: { providerTrace: true } };
  const failure = new Error("session mode unavailable");
  let mode = "bus";
  const inspector = projectedInspector(graph, scope, details, {
    snapshot() { mode = "bits"; return null; },
    readConnectionMode() { if (!mode) throw failure; return mode; },
    reportFailure(error, context) { reports.push({ error, context }); }
  });
  inspector.renderNode(node, "left");
  assert.equal(details.innerHTML, "current");
  assert.equal(reports.length, 0);
  mode = null;
  inspector.renderNode(node, "left");
  inspector.renderNode(node, "left");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error, failure);
  assert.equal(reports[0].context.operation, "provider.source.inspect");
  assert.equal(reports[0].context.documentRevision, 11);
  assert.equal(reports[0].context.side, "left");
  inspector.renderNode(node, "right");
  scope.sourceRevision++;
  inspector.renderNode(node, "left");
  assert.deepEqual(reports.map(({ context }) => [context.side, context.documentRevision]), [
    ["left", 11], ["right", 11], ["left", 12]
  ]);
  mode = "bits";
  inspector.renderNode(node, "left");
  mode = null;
  inspector.renderNode(node, "left");
  assert.equal(reports.length, 4, "a successful query clears that scope's warning");
});

test("live projected source inspection also defers closed inference details", () => {
  const { graph, cell, details } = fixture();
  const node = { id: "projected", providerObjectRef: {
    kind: "cell", moduleName: "child", canonicalId: cell.ref.instance, displayName: "SUM", occurrencePath: ["u"]
  } };
  const display = { nodes: [node], view: { providerTrace: true } };
  const scope = { documentId: "doc", sourceRevision: 7, unitId: "root", rootModuleName: "root" };
  const inspector = projectedInspector(display, scope, details, {
    snapshot: () => ({ graph, node: cell, root: "root" })
  });
  inspector.renderNode(node, null);
  assert.match(details.innerHTML, /data-inspector-inference-details[\s\S]*data-deferred-list/);
  assert.doesNotMatch(details.innerHTML, /<dt>Profile<\/dt>/);
});

test("Provider identities keep the canonical source, directed interval and terminal across display projections", () => {
  const details = detailsElement();
  const scope = { documentId: "source", sourceRevision: 9, rootModuleName: "top", unitId: "root", occurrencePath: [] };
  const ref = { kind: "net", moduleName: "leaf", canonicalId: "data", displayName: "D", occurrencePath: ["u0"],
    signalSpan: { signalId: "data", left: -1, right: 0 } };
  const edge = { id: "display", net: "flat", providerObjectRef: ref };
  const graph = { edges: [edge], nodes: [], view: { providerTrace: true } };
  const provider = projectedInspector(graph, scope, details, { readConnectionMode: () => "bits" });
  const render = () => { provider.renderNet("flat", "right"); return identity(details); };
  const first = render();
  assert.deepEqual(first, ["source", 9, "right", "top", "leaf", ["u0"], "bits", "net", "data", null, "data", -1, 0]);
  edge.id = "new-display";
  ref.displayName = "new label";
  assert.deepEqual(render(), first);
  ref.signalSpan = { signalId: "data", left: 0, right: -1 };
  assert.notDeepEqual(render(), first);
  const node = { id: "projected", providerObjectRef: { ...ref, kind: "cell", terminalId: "Y", signalSpan: null } };
  graph.nodes.push(node);
  scope.sourceRevision++;
  provider.renderNode(node, "right");
  assert.deepEqual(identity(details), ["source", 10, "right", "top", "leaf", ["u0"], "bits", "cell", "data", "Y", null, null, null]);
});
