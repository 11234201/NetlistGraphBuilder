import assert from "node:assert/strict";
import test from "node:test";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { createProviderSourceInspector } from "../../src/app/provider_source_inspector.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function detailsElement() {
  return { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
}

function identity(details) {
  const [, encoded] = details.innerHTML.match(/data-selection-identity="([^"]+)"/);
  return JSON.parse(encoded.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
}

function fixture() {
  const [module] = parseVerilog("module child(input [3:0] a, b, output [3:0] y); assign y=a+b; endmodule").modules;
  const graph = buildSchematicGraph(module);
  const cell = graph.nodes.find(node => node.operatorInfo?.family === "ADD");
  const details = detailsElement();
  const state = { graph, fullGraph: graph, currentModule: module, design: { modules: [module] }, timingBadgeChoices: {},
    compare: { fullGraphs: { left: graph, right: graph }, graphs: { left: graph, right: graph }, timingBadgeChoices: { left: {}, right: {} } } };
  const source = { document: { documentId: "doc" }, modules: [module],
    scope: { sourceRevision: 7, moduleName: "child", rootModuleName: "top", occurrencePath: ["a/b"] } };
  const selection = { kind: "cell", localId: cell.ref.instance, terminalId: "A" };
  const controller = createInspectorController({ state, elements: { details }, readSelection: () => selection,
    readCompareSource: () => source, services: { updateCellDefinitionControls() {}, getNodeInstance() {},
      singleViewSession: { readState: () => ({ presentationPolicy: { connectionMode: "bus" } }) },
      compareViewSessions: { readState: side => ({ presentationPolicy: { connectionMode: side === "right" ? "bits" : "bus" } }) } } });
  return { controller, details, graph, cell, source, selection };
}

test("Inspector list identity uses the source revision, side policy, occurrence and selected terminal, ignoring label changes", () => {
  const { controller, details, cell, source, selection } = fixture();
  const render = side => { controller.renderSelection(cell, side); return identity(details); };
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

test("cross-hierarchy summaries use the projected module, occurrence and terminal within the current revision", () => {
  const { controller, details, graph } = fixture();
  graph.view = { mode: "cross-hierarchy-path" };
  const node = { kind: "cell", id: "cross-path-cell:0", label: "pretty", title: "AND", hierarchyRootModuleName: "root",
    objectRef: { kind: "cell", unitId: "leaf", localId: "u", occurrencePath: ["a", "b"], terminalId: "X" } };
  controller.renderSelection(node, "left");
  assert.deepEqual(identity(details), ["doc", 7, "left", "root", "leaf", ["a", "b"], "bus", "cell", node.id, "X", null, null, null]);
  assert.match(details.innerHTML, /data-inspector-action="open-in-module"/);
  delete node.objectRef.occurrencePath;
  controller.renderSelection(node, "left");
  assert.deepEqual(identity(details)[5], []);
});

test("Provider ignores a superseded connection mode and reports an unavailable mode query once with its source context", () => {
  const details = detailsElement(), reports = [];
  details.innerHTML = "current";
  const scope = { documentId: "source", sourceRevision: 11, rootModuleName: "top", unitId: "top" };
  const node = { id: "n", providerObjectRef: { kind: "cell", moduleName: "top", canonicalId: "c", displayName: "C" } };
  const graph = { nodes: [node], view: { providerTrace: true } };
  const failure = new Error("session mode unavailable");
  let mode = "bus";
  const inspector = createProviderSourceInspector({
    query: { snapshot() { mode = "bits"; return null; } },
    readConnectionMode() { if (!mode) throw failure; return mode; },
    readDetails: () => details, readDisplayGraph: () => graph, readScope: () => scope,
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
});

test("live projected source inspection also defers closed inference details", () => {
  const { graph, cell, details } = fixture();
  const node = { id: "projected", providerObjectRef: {
    kind: "cell", moduleName: "child", canonicalId: cell.ref.instance, displayName: "SUM", occurrencePath: ["u"]
  } };
  const display = { nodes: [node], view: { providerTrace: true } };
  const inspector = createProviderSourceInspector({
    query: { snapshot: () => ({ graph, node: cell, root: "root" }) },
    readScope: () => ({ documentId: "doc", sourceRevision: 7, unitId: "root", rootModuleName: "root" }),
    readDetails: () => details, readDisplayGraph: () => display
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
  const provider = createProviderSourceInspector({ query: { snapshot: () => null }, readDetails: () => details,
    readDisplayGraph: () => graph, readScope: () => scope, readConnectionMode: () => "bits" });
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
