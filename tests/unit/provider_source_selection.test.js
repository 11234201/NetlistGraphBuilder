import { fixture } from "../helpers/provider_source_fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createProviderSourceSnapshotQuery } from "../../src/app/provider_source_snapshot.js";
import { createViewSessionStore, createViewSession } from "../../src/application/view_session_store.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { createProviderSourceInspector } from "../../src/app/provider_source_inspector.js";
import { openPathObjectInModule } from "../../src/app/show_path_navigation.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { registerProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";

test("Single preserves unique ROI display IDs while selecting typed source module/occurrence and keeping original fullGraph", () => {
  const f = fixture(), before = JSON.stringify(f.fullGraph), bridge = createSingleViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  for (const [index, node] of f.nodes.entries()) {
    const ref = bridge.objectRefForNode(node);
    assert.equal(ref.unitId, "child"); assert.equal(ref.localId, "buf/0"); assert.deepEqual(ref.occurrencePath, [index ? "u1" : "u/0"]);
    const result = bridge.dispatch({ type: "selection.set", objectRef: ref });
    assert.equal(result.effects.layout, false); assert.equal(result.session.unitId, "top"); assert.equal(f.state.selectedNodeId, node.id);
    assert.deepEqual(result.session.selectedObjectRef, ref);
  }
  assert.equal(f.state.fullGraph, f.fullGraph); assert.equal(JSON.stringify(f.fullGraph), before);
  const ref = bridge.objectRefForNode(f.nodes[0]);
  assert.equal(bridge.dispatch({ type: "selection.reveal", objectRef: ref, visibleObjectKeys: bridge.visibleObjectKeys() }).effects.layout, false);
  assert.throws(() => bridge.dispatch({ type: "focus.set", objectRef: ref }), /another unit/);
  assert.throws(() => bridge.dispatch({ type: "selection.set", objectRef: { ...ref, occurrencePath: ["not-present"] } }), /provenance/);
  assert.equal(f.state.selectedNodeId, f.nodes[0].id); f.dispose();
});

test("Compare projects source selections through the corresponding visible pane without conflating equal leaf names", () => {
  const f = fixture(), sessions = createViewSessionStore(), bridge = createCompareViewSessionBridge({ state: f.state, sessions, getDocumentId: () => "doc" });
  for (const [index, side] of ["left", "right"].entries()) {
    const ref = bridge.objectRef(side, "cell", f.nodes[index].id);
    const result = bridge.dispatch(side, { type: "selection.set", objectRef: ref });
    assert.equal(result.session.unitId, "top"); assert.equal(ref.unitId, "child"); assert.equal(f.state.compare.selectedName, f.nodes[index].id);
    assert.equal(f.state.compare.selectedSide, side); assert.equal(result.effects.layout, false);
  }
  assert.deepEqual(bridge.readState("left").selectedObjectRef.occurrencePath, ["u/0"]);
  assert.deepEqual(bridge.readState("right").selectedObjectRef.occurrencePath, ["u1"]);
  f.state.compare.graphs.left = f.fullGraph; bridge.refreshNavigation("left");
  assert.equal(bridge.readState("left").selectedObjectRef, null);
  assert.equal(bridge.readState("right").selectedObjectRef.localId, "buf/0"); f.dispose();
});

test("leaving ROI, changing source and later viewport/layout publications clear transient selection without relaxing default Session validation", () => {
  const f = fixture(), bridge = createSingleViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  const ref = bridge.objectRefForNode(f.nodes[0]); bridge.dispatch({ type: "selection.set", objectRef: ref });
  f.state.graph = f.fullGraph; bridge.refreshNavigation(); assert.equal(bridge.readState().selectedObjectRef, null);
  f.state.graph = f.roi; bridge.dispatch({ type: "selection.set", objectRef: ref });
  f.controller.abort();
  assert.doesNotThrow(() => bridge.dispatch({ type: "viewport.set", viewport: { x: 2, y: 3, scale: 1 } }));
  assert.equal(bridge.readState().selectedObjectRef, null);
  assert.throws(() => createViewSession({ sessionId: "arbitrary", documentId: "doc", unitId: "top", domainId: "netlist", selectedObjectRef: ref }), /another document or unit/);
  f.dispose();
});

test("source snapshots inspect complete child connectivity rather than flatten ROI or original parent graph", () => {
  const f = fixture(), before = JSON.stringify(f.modules);
  const query = createProviderSourceSnapshotQuery({ readModules: () => f.modules, readDisplayGraph: () => f.state.graph,
    readScope: () => ({ documentId: "doc", unitId: "top", rootModuleName: "top", occurrencePath: [] }) });
  for (const [index, display] of f.nodes.entries()) {
    const result = query.snapshot(display);
    assert.equal(result.module, f.child); assert.equal(result.node.ref.instance, "buf/0"); assert.equal(result.graph.moduleName, "child");
    assert.deepEqual(result.node.ref.occurrencePath, [index ? "u1" : "u/0"]);
    const inspection = inspectGraphNode(result.graph, result.node, { hierarchyContext: result.hierarchyContext });
    assert.ok(inspection.connections.some(row => row.peerTargets.some(target => target.id === "cell:tail")), "omitted ROI peers still belong to source connectivity");
    assert.equal(query.snapshot(display).graph, result.graph, "source graph derivative is reused within its immutable library");
  }
  assert.equal(JSON.stringify(f.modules), before); assert.equal(f.state.fullGraph, f.fullGraph); f.dispose();
});

test("proved selection scope and display ID are reused during viewport updates without rescanning ROI nodes", () => {
  const f = fixture(); let scans = 0;
  const originalFind = f.roi.nodes.find;
  f.roi.nodes.find = function (...args) { scans++; return originalFind.apply(this, args); };
  const bridge = createSingleViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  bridge.dispatch({ type: "selection.set", objectRef: bridge.objectRefForNode(f.nodes[0]) });
  const initial = scans; assert.ok(initial > 0);
  for (let index = 0; index < 40; index++) bridge.dispatch({ type: "viewport.set", viewport: { x: index, y: -index, scale: 1 } });
  assert.equal(scans, initial); assert.equal(f.state.selectedNodeId, f.nodes[0].id); f.dispose();
});

test("an old ROI cannot be proved against a new same-name design revision before its retained drawing is replaced", () => {
  const f = fixture(), bridge = createSingleViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  const ref = bridge.objectRefForNode(f.nodes[0]); bridge.dispatch({ type: "selection.set", objectRef: ref });
  const modules = immutableSnapshot(f.modules.map(module => ({ ...module, providerBinding: { designId: "chip", sourceRevision: 8 } })));
  const release = modules.map(module => registerProviderModuleSource(module, { client: { request() {} }, info: { designId: "chip", sourceRevision: 8 }, documentId: "doc" }));
  f.state.design = { ...f.state.design, modules }; f.state.currentModule = modules.find(module => module.name === "top");
  const query = createProviderSourceSnapshotQuery({ readModules: () => modules, readDisplayGraph: () => f.roi,
    readScope: () => ({ documentId: "doc", sourceRevision: 8, unitId: "top", rootModuleName: "top", occurrencePath: [] }) });
  assert.equal(query.accepts(ref, { documentId: "doc", unitId: "top" }), false);
  assert.equal(query.snapshot(f.nodes[0]), null);
  assert.doesNotThrow(() => bridge.dispatch({ type: "viewport.set", viewport: { x: 30, y: -2, scale: 1 } }));
  assert.equal(bridge.readState().selectedObjectRef, null); assert.equal(f.state.graph, f.roi);
  for (const dispose of release) dispose(); f.dispose();
});

function inspector(f, extra = {}) {
  const logs = [], opens = [], processLog = createProcessLog(), handlers = new Map();
  const button = { addEventListener(name, callback) { handlers.set(name, callback); } };
  const details = { innerHTML: "", querySelector(selector) {
    return selector === '[data-inspector-action="open-in-module"]' && this.innerHTML.includes("open-in-module") ? button : null;
  } };
  const readScope = () => ({ documentId: "doc", sourceRevision: 7, unitId: "top", rootModuleName: "top", occurrencePath: [] });
  const query = createProviderSourceSnapshotQuery({ readModules: () => f.modules, readDisplayGraph: () => f.state.graph, readScope });
  const service = createProviderSourceInspector({ query, readScope, readDisplayGraph: () => f.state.graph, readDetails: () => details,
    reportFailure(error, context) { logs.push({ error, context }); processLog.append({ level: "warning", phase: "navigation", message: "Source inspection unavailable",
      details: { ...context, error } }); }, openInModule: (node, side) => { opens.push({ node, side }); }, ...extra });
  return { service, details, logs, opens, processLog, handlers, query, readScope };
}

test("Inspector renders complete true-source connections and scoped identities for repeated leaves without editing the source or enabling Debug", async () => {
  const f = fixture(), before = JSON.stringify(f.modules), h = inspector(f);
  assert.equal(h.service.renderNode(f.nodes[0], "left"), true);
  const first = h.details.innerHTML; assert.match(first, /cell:tail/); assert.match(first, /data-selection-target-module="child"/);
  assert.match(first, /data-selection-target-root-module="top"/); assert.match(first, /&quot;u\/0&quot;/);
  assert.match(first, /buf\/0/); assert.doesNotMatch(first, /flattened-display|data-adjust/);
  await h.handlers.get("click")(); assert.equal(h.opens[0].node, f.nodes[0]); assert.equal(h.opens[0].side, "left");
  h.service.renderNode(f.nodes[1], "right"); assert.match(h.details.innerHTML, /&quot;u1&quot;/); assert.notEqual(h.details.innerHTML, first);
  assert.equal(JSON.stringify(f.modules), before); assert.equal(f.state.fullGraph, f.fullGraph); assert.deepEqual(h.logs, []); f.dispose();
});

test("flattened net selection retains its display name while source inspection reads the canonical child net", () => {
  const f = fixture(); f.roi.edges = [{ id: "flat-mid", source: f.nodes[0].id, target: f.nodes[1].id, net: "u/0/mid",
    providerObjectRef: { kind: "net", canonicalId: "mid", displayName: "Child mid", escaped: false, moduleName: "child", occurrencePath: ["u/0"], signalSpan: null } }];
  const bridge = createSingleViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  const ref = bridge.objectRefForNet("u/0/mid"); assert.equal(ref.unitId, "child"); assert.equal(ref.localId, "mid");
  bridge.dispatch({ type: "selection.set", objectRef: ref }); assert.equal(f.state.selectedNet, "u/0/mid");
  const compare = createCompareViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  compare.dispatch("left", { type: "selection.set", objectRef: compare.objectRef("left", "net", "u/0/mid") });
  assert.equal(f.state.compare.selectedName, "u/0/mid"); assert.equal(compare.readState("left").selectedObjectRef.localId, "mid");
  const h = inspector(f); assert.equal(h.service.renderNet("u/0/mid"), true);
  assert.match(h.details.innerHTML, /cell:tail/); assert.match(h.details.innerHTML, /data-selection-target-module="child"/);
  assert.match(h.details.innerHTML, /Child mid/); assert.doesNotMatch(h.details.innerHTML, /net-routing/); assert.deepEqual(h.logs, []); f.dispose();
});

test("source query failures keep the workspace, original error/cause and bounded context once, and stale queries never replace Inspector DOM", () => {
  const f = fixture(), original = new Error("source graph failed", { cause: new Error("original cause") });
  const h = inspector(f, { query: { snapshot() { throw original; } } });
  h.service.renderNode(f.nodes[0]); h.service.renderNode(f.nodes[0]);
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].error, original); assert.equal(h.logs[0].context.documentRevision, 7);
  assert.equal(h.logs[0].context.operation, "provider.source.inspect"); assert.equal(h.logs[0].context.documentId, "doc");
  assert.match(h.processLog.toJsonLines(), /original cause/); assert.match(h.processLog.toJsonLines(), /provider_source_selection\.test\.js/);
  assert.doesNotMatch(h.processLog.toJsonLines(), /"cells"|"providerObjectRef"|"connections"/);
  assert.equal(f.state.fullGraph, f.fullGraph); assert.equal(f.state.graph, f.roi);
  const stale = inspector(f, { query: { snapshot() { f.state.graph = f.fullGraph; throw original; } } });
  stale.details.innerHTML = "previous details"; stale.service.renderNode(f.nodes[0]);
  assert.equal(stale.details.innerHTML, "previous details"); assert.deepEqual(stale.logs, []);
  f.state.graph = f.roi;
  const sink = inspector(f, { query: { snapshot() { throw original; } }, reportFailure() { throw new Error("sink failed"); } });
  assert.doesNotThrow(() => sink.service.renderNode(f.nodes[0])); f.dispose();
});

test("Inspector ignores a detached prior ROI object and fallback UI/graph query errors never replace an owned original exception", () => {
  const f = fixture(), old = f.nodes[0], h = inspector(f);
  h.details.innerHTML = "new workspace details"; f.state.graph = { ...f.roi, nodes: [] };
  h.service.renderNode(old); assert.equal(h.details.innerHTML, "new workspace details"); assert.deepEqual(h.logs, []);
  f.state.graph = f.roi;
  const original = new Error("original source failure"), fallback = inspector(f, {
    query: { snapshot() { throw original; } }, readDetails() { throw new Error("fallback details failure"); }
  });
  assert.doesNotThrow(() => fallback.service.renderNode(old)); assert.equal(fallback.logs.length, 1); assert.equal(fallback.logs[0].error, original);
  const graphFailure = new Error("graph port failed"), graph = inspector(f, { readDisplayGraph() { throw graphFailure; } });
  assert.doesNotThrow(() => graph.service.renderNet("flat-net")); assert.equal(graph.logs.length, 1); assert.equal(graph.logs[0].error, graphFailure);
  assert.equal(graph.logs[0].context.operation, "provider.source.inspect-net"); f.dispose();
});

test("Open in module consumes original ROI provenance, preserves escaped segments and suppresses a late source failure", async () => {
  const f = fixture(), document = { documentId: "doc" }, targets = [], logs = [];
  const options = { readScope: () => ({ document, graph: f.state.graph, rootModuleName: "top" }),
    async openTarget(target, side, current) { assert.equal(current(), true); targets.push({ target, side }); }, log: (...args) => logs.push(args), setStatus() {} };
  await openPathObjectInModule(f.nodes[0], "right", options);
  assert.deepEqual(targets[0], { target: { moduleName: "child", instance: "buf/0", occurrencePath: ["u/0"], rootModuleName: "top", objectKind: "cell" }, side: "right" });
  let reject;
  const pending = openPathObjectInModule(f.nodes[0], null, { ...options, openTarget: () => new Promise((resolve, fail) => { reject = fail; }) });
  f.state.graph = f.fullGraph; reject(new Error("old navigation failed")); await pending;
  assert.deepEqual(logs, []); f.dispose();
});
