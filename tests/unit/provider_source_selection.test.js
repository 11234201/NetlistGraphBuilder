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
    if (selector === "[data-object-connections]" || selector === "[data-object-analysis]") {
      return { addEventListener(name, callback, capture) { if (name === "click" && capture) handlers.set(selector, callback); } };
    }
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
  assert.ok(first.includes('data-inspection-origin="[&quot;left&quot;,&quot;doc&quot;,7,&quot;top&quot;,&quot;top&quot;,[]]"'));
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
  for (const side of ["left", "right", "left"]) h.service.renderNode(f.nodes[0], side);
  assert.deepEqual(h.logs.map(item => item.context.sessionId), ["single:primary", "compare:left", "compare:right"]);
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

test("a successful Provider inspection reopens reporting after a scope read failure", t => {
  const f = fixture(), error = new Error("scope unavailable", { cause: new Error("source offline") });
  t.after(() => f.dispose());
  let failing = true;
  const h = inspector(f, { readScope() {
    if (failing) throw error;
    return h.readScope();
  } });
  for (failing of [true, true, false, true]) h.service.renderNode(f.nodes[0], "right");
  assert.deepEqual(h.logs.map(item => item.error), [error, error]);
  assert.ok(h.logs.every(item => item.context.operation === "provider.source.inspect" && item.context.side === "right"));
  assert.match(h.processLog.toJsonLines(), /source offline/);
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

async function clickProviderTarget(h, target, panel = "[data-object-connections]") {
  let stopped = false, prevented = false;
  const dataset = { selectionTargetKind: target.kind, selectionTargetName: target.name, selectionTargetId: target.id,
    selectionTargetModule: target.moduleName ?? "child", selectionTargetRootModule: "top",
    selectionTargetTerminal: target.terminalId, selectionTargetSignalRange: JSON.stringify(target.signalRange),
    selectionTargetOccurrence: JSON.stringify(target.occurrencePath ?? ["u1"]) };
  await h.handlers.get(panel)({ target: { closest: () => ({ dataset }) },
    preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.equal(stopped && prevented, true, "source links cannot bubble to the local module navigator");
}

for (const side of [null, "left", "right"]) {
  test("Provider links only select the visible occurrence and never fall back to a local id; side=" + side, async t => {
    const f = fixture(), selected = [], statuses = [];
    t.after(() => f.dispose());
    // A colliding display id is not provenance for the source peer.
    f.nodes[0].id = "cell:tail";
    f.roi.edges = ["u/0", "u1"].map((instance, index) => ({
      id: "edge-" + index, source: f.nodes[index].id, target: f.nodes[index].id, net: "flat-mid-" + index,
      providerObjectRef: { kind: "net", canonicalId: "mid", displayName: "Child mid", moduleName: "child",
        escaped: false, occurrencePath: [instance], signalSpan: null }
    }));
    const h = inspector(f, { onSelect: (item, actual) => selected.push([item, actual]), setStatus: text => statuses.push(text) });
    assert.equal(h.service.renderNode(f.nodes[1], side), true);
    for (const panel of ["[data-object-connections]", "[data-object-analysis]"]) {
      await clickProviderTarget(h, { kind: "node", id: "cell:tail" }, panel);
      assert.match(statuses.at(-1), /outside the Provider projection/);
    }
    await clickProviderTarget(h, { kind: "net", name: "mid", occurrencePath: ["u/0"] });
    assert.match(statuses.at(-1), /another occurrence/);
    await clickProviderTarget(h, { kind: "net", name: "mid", moduleName: "top", occurrencePath: [] });
    assert.match(statuses.at(-1), /Open the source module/);
    assert.deepEqual(selected, []);
    await clickProviderTarget(h, { kind: "net", name: "mid" });
    assert.equal(selected[0][0].name, "flat-mid-1");
    assert.equal(selected[0][0].objectRef.localId, "mid");
    assert.equal(selected[0][1], side);
    h.service.renderNet("flat-mid-1", side);
    const id = h.query.snapshot(f.nodes[1], side).node.id;
    await clickProviderTarget(h, { kind: "node", id, terminalId: "A" });
    await clickProviderTarget(h, { kind: "node", id, terminalId: "Z", signalRange: { signalId: "mid", left: 0, right: 0 } });
    assert.equal(selected.length, 1);
    assert.match(statuses.at(-1), /no longer connected/);
    await clickProviderTarget(h, { kind: "node", id, terminalId: "Z" });
    assert.equal(selected[1][0].node, f.nodes[1]);
    assert.equal(selected[1][0].objectRef.terminalId, "Z");
    assert.deepEqual(selected[1][0].objectRef.occurrencePath, ["u1"]);
    assert.equal(selected[1][1], side);
    f.controller.abort();
    await clickProviderTarget(h, { kind: "node", id });
    assert.equal(selected.length, 2);
    assert.deepEqual(h.logs, []);
  });
}

test("a failed Provider follow preserves the original error and ignores cancellation and removed views", async t => {
  const f = fixture();
  t.after(() => f.dispose());
  const h = inspector(f);
  h.service.renderNode(f.nodes[1], "right");
  const original = new Error("source lookup failed", { cause: new Error("disconnected source") });
  let failure = original;
  const guarded = inspector(f, { query: { snapshot(...args) {
    if (guarded.details.innerHTML) throw failure;
    return h.query.snapshot(...args);
  } } });
  guarded.service.renderNode(f.nodes[1], "right");
  const target = { kind: "node", id: "cell:tail" };
  await clickProviderTarget(guarded, target);
  assert.equal(guarded.logs[0].error, original);
  assert.equal(guarded.logs[0].context.operation, "provider.source.follow");
  assert.equal(guarded.logs[0].context.side, "right");
  assert.equal(guarded.logs[0].context.documentRevision, 7);
  const entry = JSON.parse(guarded.processLog.toJsonLines());
  assert.equal(entry.details.error.cause.message, original.cause.message);
  failure = new DOMException("cancelled", "AbortError");
  await clickProviderTarget(guarded, target);
  failure = original;
  f.state.graph = f.fullGraph;
  await clickProviderTarget(guarded, target);
  assert.equal(guarded.logs.length, 1);
});
