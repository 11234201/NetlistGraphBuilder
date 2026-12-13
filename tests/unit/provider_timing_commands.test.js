import test from "node:test";
import assert from "node:assert/strict";
import { createProviderTimingCommands } from "../../src/app/provider_timing_commands.js";
import { timingOverlayToDataset } from "../../src/domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../../src/timing/timing_freshness.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createArtifactStore } from "../../src/application/artifact_store.js";
import { createJobCoordinator } from "../../src/application/job_coordinator.js";
import { createWorkspaceExecution } from "../../src/application/workspace_execution.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";

const binding = { designId: "chip", sourceRevision: 1 };
function dataset(sourceRevision = 1, rootModuleName = "top") {
  return timingOverlayToDataset({ ...binding, sourceRevision, moduleName: "top", rootModuleName, occurrencePath: [],
    staRunId: "sta-" + sourceRevision, corner: "slow", mode: "functional", unit: "ns", paths: [], records: [
      { objectRef: { canonicalId: "y", displayName: "y", escaped: false, kind: "net", moduleName: "top", occurrencePath: [], signalSpan: null }, slack: -0.1 }
    ] });
}
const scope = side => ({ documentId: "doc", sourceRevision: 1, moduleName: "top", rootModuleName: "top", occurrencePath: [], side });
function harness({ realExecution = false, vector = false } = {}) {
  const design = parseVerilog(vector ? "module top(input [7:0] a,output [7:0] y); BUF_X1 u(.A(a),.Z(y)); endmodule" :
    "module top(input a,output y); BUF_X1 u(.A(a),.Z(y)); endmodule");
  const module = { ...design.modules[0], providerBinding: binding };
  const graph = buildWorkspaceGraph(module, { moduleLibrary: design.modules });
  graph.nodes = graph.nodes.map((node, index) => ({ ...node, x: index * 100, y: 30, width: 40, height: 40 }));
  const h = { calls: [], actionCalls: [], logs: [], stages: [], failAfterCommit: null, identityCalls: 0, failIdentityAt: 0,
    beforeInstall: null, processLog: createProcessLog() };
  h.state = { document: { documentId: "doc", sourceRevision: 1, model: { provider: binding } }, design: { ...design, modules: [module] },
    currentModule: module, occurrenceContext: null, fullGraph: graph, autoGraph: graph, graph, scene: {}, timing: null,
    presentationPolicy: {}, singleWorkspaceIdentity: "identity", timingBadgeChoices: {}, timingBadgePositions: {},
    compare: { active: false, leftModuleName: "top", rightModuleName: "top", occurrenceContexts: { left: null, right: null },
      fullGraphs: { left: graph, right: graph }, autoGraphs: { left: graph, right: graph }, graphs: { left: graph, right: graph },
      scenes: { left: {}, right: {} }, sideTiming: { left: null, right: null }, workspaceIdentity: "identity",
      presentationPolicies: {}, timingBadgeChoices: { left: {}, right: {} }, timingBadgePositions: { left: {}, right: {} } } };
  h.services = {
    renderGeneration: { begin() { h.calls.push("renderGeneration"); return { signal: new AbortController().signal }; } },
    singleViewSession: { beginComputation() { h.calls.push("single.begin"); return {}; } },
    compareViewSessions: { beginComputation(side) { h.calls.push(side + ".begin"); return {}; } },
    workspaceJobs: { cancelSession(id) { h.calls.push("cancel:" + id); } },
    workspaceExecution: { async execute(options) {
      try {
        const values = options.tasks.map(task => { task.beginComputation(); return { artifact: { value: task.run() } }; });
        const candidate = await options.preparePresentation(values);
        if (!candidate?.install()) { options.onSettled([{ status: "cancelled" }]); return; }
        options.onCommit(); options.onSettled([{ status: "committed" }]);
      } catch (error) { options.onError(error, "test-execution"); }
    } },
    logProcess(level, phase, message, details) { h.logs.push({ level, phase, message, details }); h.processLog.append({ level, phase, message, details }); }
  };
  if (realExecution) {
    const documents = createDocumentStore(), sessions = createViewSessionStore(), artifacts = createArtifactStore();
    h.state.document = documents.open(createDocumentEnvelope({ documentId: "doc", domainId: "netlist", sourceRevision: 1,
      model: { ...h.state.design, provider: binding } }));
    for (const sessionId of ["single:primary", "compare:left", "compare:right"])
      sessions.create({ sessionId, documentId: "doc", domainId: "netlist", unitId: "top" });
    const jobs = createJobCoordinator({ documents, sessions, artifacts });
    h.services.workspaceJobs = jobs; h.services.workspaceExecution = createWorkspaceExecution({ jobs, artifacts });
    h.services.singleViewSession = { beginComputation: () => sessions.update("single:primary", () => ({})) };
    h.services.compareViewSessions = { beginComputation: side => sessions.update("compare:" + side, () => ({})) };
    h.artifacts = artifacts; h.sessions = sessions; h.documents = documents;
  }
  class HostElement {}
  h.targets = { mount: new HostElement(), leftMount: new HostElement(), rightMount: new HostElement() };
  h.commands = createProviderTimingCommands({ state: h.state, services: h.services,
    getElements: () => h.targets,
    mounted(target) { h.calls.push("mounted"); h.mountedTarget = target; if (h.mountRefreshError) throw h.mountRefreshError; },
    identity() { h.identityCalls++; if (h.identityCalls === h.failIdentityAt) throw h.identityError; return "identity"; },
    actions: Object.fromEntries(["renderStats", "updateViewControls", "applyCompareTransforms", "applyCompareHighlights", "refreshCompareSelection", "applyTransform", "renderSelection", "renderNetSelection"]
      .map(name => [name, (...args) => { h.calls.push(name); h.actionCalls.push({ name, args }); }])),
    presentation: { async stage(sides, current, onError, options) {
      h.stages.push({ sides, current, options });
      return { install() {
        h.beforeInstall?.();
        if (!current() || options.signal.aborted) return false;
        const restore = options.commitState(sides[0]);
        try { if (h.failAfterCommit) throw h.failAfterCommit; }
        catch (error) { restore(); throw error; }
        return true;
      } };
    } }
  });
  return h;
}

test("a lazy search directory retains timing for the first ROI without scheduling an empty graph refresh", async () => {
  const h = harness();
  h.state.document.model.lazy = true;
  h.state.graph = { ...h.state.graph, view: { mode: "search-first" }, nodes: [], edges: [] };
  assert.deepEqual(await h.commands.apply(dataset(), scope(null)), { status: "committed" });
  assert.equal(h.state.timing.freshness.status, "fresh");
  assert.equal(h.stages.length, 0);
  assert.deepEqual(h.calls, []);
  h.commands.dispose();
});

test("shared timing commands commit a derived effective Dataset and reuse geometry without layout calls", async () => {
  const h = harness(), original = h.state.graph, source = JSON.stringify(h.state.design), input = dataset();
  assert.deepEqual(await h.commands.apply(input, scope(null)), { status: "committed" });
  assert.equal(h.state.timing.freshness.status, "fresh"); assert.equal(h.state.timing.records.length, 1);
  assert.equal(h.state.graph.netTiming.y.slack, -0.1); assert.equal(h.state.graph.edges, original.edges);
  assert.deepEqual(h.state.graph.nodes.map(({ x, y, width, height }) => ({ x, y, width, height })),
    original.nodes.map(({ x, y, width, height }) => ({ x, y, width, height })));
  assert.ok(h.calls.includes("single.begin")); assert.equal(h.stages.length, 1);
  assert.equal(JSON.stringify(h.state.design), source); assert.equal(input.records.length, 1); assert.deepEqual(h.logs, []); h.commands.dispose();
});

test("real scheduler publishes pure timing artifacts while DOM-like capture targets remain outside ArtifactStore", async () => {
  for (const side of [null, "left", "right"]) {
    const h = harness({ realExecution: true }); h.state.compare.active = Boolean(side);
    assert.deepEqual(await h.commands.apply(dataset(), scope(side)), { status: "committed" });
    const artifact = h.artifacts.get(side ? "compare:" + side : "single:primary", "provider-timing");
    assert.ok(artifact); assert.ok(Object.isFrozen(artifact.value));
    assert.deepEqual(Object.keys(artifact.value).sort(), ["autoGraph", "fullGraph", "graph", "scene", "timing"]);
    assert.equal(artifact.value.graph.netTiming.y.slack, -0.1); assert.equal(artifact.value.target, undefined);
    assert.equal(Object.isFrozen(h.targets[side ? side + "Mount" : "mount"]), false);
    assert.deepEqual(h.logs, []); h.commands.dispose();
  }
});

test("timing remount restores vector port and net presentation without clearing the authoritative selection", async () => {
  const h = harness({ realExecution: true, vector: true });
  const bridge = createSingleViewSessionBridge({ state: h.state, sessions: h.sessions, getDocumentId: () => "doc" });
  h.services.singleViewSession = bridge;
  const input = h.state.graph.nodes.find(node => node.kind === "input");
  assert.equal(input.ref.range.width, 8);
  const selected = bridge.objectRefForNode(input);
  bridge.dispatch({ type: "selection.set", objectRef: selected });
  assert.equal((await h.commands.apply(dataset(), scope(null))).status, "committed");
  assert.deepEqual(bridge.readState().selectedObjectRef, selected);
  assert.equal(h.state.selectedNodeId, input.id); assert.equal(h.mountedTarget, h.targets.mount);
  assert.ok(h.calls.indexOf("mounted") < h.calls.indexOf("renderSelection"));
  assert.equal(h.actionCalls.find(call => call.name === "renderSelection").args[0], h.state.graph.nodes.find(node => node.id === input.id));
  bridge.dispatch({ type: "selection.set", objectRef: bridge.objectRefForNet("y") });
  assert.equal((await h.commands.apply(dataset(), scope(null))).status, "committed");
  assert.equal(bridge.readState().selectedObjectRef.kind, "net");
  assert.deepEqual(h.actionCalls.find(call => call.name === "renderNetSelection").args, ["y"]);
  assert.deepEqual(h.logs, []); h.commands.dispose();
});

test("shared mount refresh is invoked for both Compare panes and preserves a committed callback failure", async () => {
  for (const side of ["left", "right"]) {
    const h = harness({ realExecution: true }); h.state.compare.active = true;
    assert.equal((await h.commands.apply(dataset(), scope(side))).status, "committed");
    assert.equal(h.mountedTarget, h.targets[side + "Mount"]); assert.ok(h.calls.includes("refreshCompareSelection"));
    h.commands.dispose();
  }
  const h = harness({ realExecution: true }), error = new Error("mount refresh failed", { cause: new Error("original mounted cause") });
  h.mountRefreshError = error;
  const result = await h.commands.apply(dataset(), scope(null));
  assert.deepEqual(result, { status: "committed", partial: true, error, reported: true });
  assert.equal(h.state.timing.freshness.status, "fresh"); assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].details.error, error); assert.equal(h.logs[0].details.stage, "refresh");
  assert.match(h.processLog.toJsonLines(), /original mounted cause/); h.commands.dispose();
});

test("wrong revision/root effective state is empty as well as the rendered graph; inactive panes use the same policy", async () => {
  for (const input of [dataset(2), dataset(1, "second")]) {
    const h = harness();
    assert.equal((await h.commands.apply(input, scope(null))).status, "committed");
    assert.equal(h.state.timing.records.length, 0); assert.equal(h.state.timing.allowCriticalHighlight, false);
    assert.ok(h.state.graph.nodes.every(node => !node.timing)); assert.equal(h.state.graph.netTiming, undefined); h.commands.dispose();
  }
  const hidden = harness(); assert.equal((await hidden.commands.apply(dataset(2), scope("left"))).status, "committed");
  assert.equal(hidden.state.compare.sideTiming.left.records.length, 0); assert.equal(hidden.stages.length, 0); assert.deepEqual(hidden.calls, []); hidden.commands.dispose();
});

test("stale invalidation stays data-only if a newer presentation wins and does not restore active source metrics", async () => {
  const h = harness(); await h.commands.apply(dataset(), scope(null));
  const previous = h.state.graph, stale = deriveTimingDataset(h.state.timing, { ...binding, sourceRevision: 2 });
  h.beforeInstall = () => { h.state.graph = { ...previous, nextPresentation: true }; };
  const result = await h.commands.apply(stale, scope(null));
  assert.equal(result.status, "cancelled"); assert.equal(h.state.timing.freshness.status, "stale"); assert.equal(h.state.timing.records.length, 0);
  assert.equal(h.state.timing.sourceTiming.records.length, 1); assert.equal(h.state.graph.nextPresentation, true); assert.deepEqual(h.logs, []); h.commands.dispose();
});

test("transaction failure rolls back timing, graphs, scenes and identity while preserving the original cause", async () => {
  for (const mode of ["identity", "mount"]) {
    const h = harness(), state = h.state, original = new Error(mode + " failed", { cause: new Error("original cause") });
    const before = Object.fromEntries(["timing", "fullGraph", "autoGraph", "graph", "scene", "singleWorkspaceIdentity"].map(key => [key, state[key]]));
    if (mode === "identity") { h.failIdentityAt = 2; h.identityError = original; } else h.failAfterCommit = original;
    const result = await h.commands.apply(dataset(), scope(null));
    assert.equal(result.status, "failed"); assert.equal(result.error, original); assert.equal(result.reported, true);
    for (const [key, value] of Object.entries(before)) assert.equal(state[key], value, key);
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, original);
    assert.match(h.processLog.toJsonLines(), /original cause/); assert.equal(h.logs[0].details.documentId, "doc"); h.commands.dispose();
  }
});

test("Compare side rollback keeps its peer state and a later same-revision document cannot receive the old transaction", async () => {
  const h = harness(); h.state.compare.active = true;
  await h.commands.apply(dataset(), scope("left"));
  const left = Object.fromEntries(["sideTiming", "fullGraphs", "autoGraphs", "graphs", "scenes"].map(key => [key, h.state.compare[key].left]));
  const right = Object.fromEntries(["sideTiming", "fullGraphs", "autoGraphs", "graphs", "scenes"].map(key => [key, h.state.compare[key].right]));
  h.failAfterCommit = new Error("right mount failed");
  assert.equal((await h.commands.apply(dataset(), scope("right"))).status, "failed");
  for (const key of Object.keys(left)) { assert.equal(h.state.compare[key].left, left[key], "left " + key); assert.equal(h.state.compare[key].right, right[key], "right " + key); }
  h.commands.dispose();
  const next = harness(); const previous = next.state.graph;
  next.beforeInstall = () => { next.state.document = { ...next.state.document }; };
  assert.deepEqual(await next.commands.apply(dataset(), scope(null)), { status: "cancelled" });
  assert.equal(next.state.graph, previous); assert.equal(next.state.timing, null); assert.deepEqual(next.logs, []); next.commands.dispose();
});

test("wrong document/root/occurrence scopes cancel normally and a wrong-design dataset reports a precise failure", async () => {
  const h = harness();
  for (const extra of [{ documentId: "other" }, { rootModuleName: "second" }, { occurrencePath: ["u"] }])
    assert.deepEqual(await h.commands.apply(dataset(), { ...scope(null), ...extra }), { status: "cancelled" });
  assert.deepEqual(h.logs, []); assert.equal(h.stages.length, 0);
  const bad = { ...dataset(), providerBinding: { ...dataset().providerBinding, designId: "other" } };
  // The hidden-pane boundary must reject another design before changing state.
  const result = await h.commands.apply(bad, scope("left"));
  assert.equal(result.status, "failed"); assert.equal(result.error.code, "provider.invalid-dto"); assert.equal(h.state.compare.sideTiming.left, null);
  assert.equal(h.logs.length, 1); h.commands.dispose();
});

function independentSources(h) {
  const bindings = {};
  for (const [side, revision] of [["left", 1], ["right", 2]]) {
    const document = createDocumentEnvelope({ documentId: "snapshot:" + side, domainId: "netlist", sourceRevision: revision,
      model: { ...h.state.design, provider: { ...binding, sourceRevision: revision },
        modules: h.state.design.modules.map(module => ({ ...module, providerBinding: { ...binding, sourceRevision: revision } })) } });
    const scope = Object.freeze({ ...binding, sourceRevision: revision, moduleName: "top", rootModuleName: "top", occurrencePath: Object.freeze([]) });
    bindings[side] = Object.freeze({ document, scope });
    const graph = buildWorkspaceGraph(document.model.modules[0], { moduleLibrary: document.model.modules });
    graph.nodes = graph.nodes.map((node, index) => ({ ...node, x: index * 100, y: 30, width: 40, height: 40 }));
    for (const key of ["fullGraphs", "autoGraphs", "graphs"]) h.state.compare[key][side] = graph;
    if (h.documents) {
      h.documents.open(document); h.sessions.close("compare:" + side);
      h.sessions.create({ sessionId: "compare:" + side, documentId: document.documentId, domainId: "netlist", unitId: "top" });
    }
  }
  h.state.compare.sourceBindings = Object.freeze(bindings); h.state.compare.active = true;
  return side => ({ ...scope(side), documentId: "snapshot:" + side, sourceRevision: side === "left" ? 1 : 2 });
}

test("real timing jobs use each same-name snapshot document/library and never borrow or replace Single source metrics", async () => {
  const h = harness({ realExecution: true }), sideScope = independentSources(h), originalDocument = h.state.document, originalGraph = h.state.graph;
  const singleTiming = h.state.timing = dataset();
  for (const [side, revision] of [["left", 1], ["right", 2]]) {
    assert.deepEqual(await h.commands.apply(dataset(revision), sideScope(side)), { status: "committed" });
    assert.equal(h.state.compare.sideTiming[side].freshness.status, "fresh");
    assert.equal(h.state.compare.sideTiming[side].providerBinding.sourceRevision, revision);
    assert.equal(h.artifacts.get("compare:" + side, "provider-timing").context.documentId, "snapshot:" + side);
  }
  assert.equal(h.state.document, originalDocument); assert.equal(h.state.timing, singleTiming); assert.equal(h.state.graph, originalGraph);
  assert.deepEqual(await h.commands.apply(dataset(2), { ...sideScope("right"), documentId: "snapshot:left" }), { status: "cancelled" });
  assert.deepEqual(h.logs, []); h.commands.dispose();
});

test("snapshot source replacement cancels an older timing presentation and bad side bindings retain graph and original scoped diagnostic", async () => {
  const h = harness({ realExecution: true }), sideScope = independentSources(h), graph = h.state.compare.graphs.right;
  h.beforeInstall = () => {
    const previous = h.state.compare.sourceBindings.right;
    const document = createDocumentEnvelope(previous.document);
    h.state.compare.sourceBindings = Object.freeze({ ...h.state.compare.sourceBindings, right: Object.freeze({ document, scope: previous.scope }) });
  };
  assert.deepEqual(await h.commands.apply(dataset(2), sideScope("right")), { status: "cancelled" });
  assert.equal(h.state.compare.graphs.right, graph); assert.deepEqual(h.logs, []); h.beforeInstall = null;
  const previous = h.state.compare.sourceBindings.right;
  h.state.compare.sourceBindings = Object.freeze({ ...h.state.compare.sourceBindings, right: Object.freeze({ document: previous.document,
    scope: { ...previous.scope, designId: "foreign" } }) });
  const result = await h.commands.apply(dataset(2), sideScope("right"));
  assert.equal(result.status, "failed"); assert.equal(result.error.code, "compare.snapshot-invalid");
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, result.error); assert.equal(h.logs[0].details.documentId, "snapshot:right");
  assert.equal(h.logs[0].details.documentRevision, 2); assert.equal(h.state.compare.graphs.right, graph); h.commands.dispose();
});
