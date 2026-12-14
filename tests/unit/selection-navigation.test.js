import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createSelectionNavigationController } from "../../src/app/selection_navigation_controller.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { selectWorkspaceGraphView } from "../../src/domains/netlist/netlist_graph_projection.js";

function setup({ source = "module top(input a, output y,z); BUF u(.A(a),.Y(y)); BUF v(.A(a),.Y(z)); endmodule module peer(input a, output y); BUF w(.A(a),.Y(y)); endmodule",
  currentModuleName = "top", occurrenceContext = null, hiddenNodeId = "cell:v", focusedRootNodeIds = ["cell:u"],
  cancelRender = false, logSink = null } = {}) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.design = parseVerilog(source);
  state.currentModule = state.design.modules.find((module) => module.name === currentModuleName);
  state.occurrenceContext = occurrenceContext;
  state.document = { documentId: "navigation" };
  state.fullGraph = buildWorkspaceGraph(state.currentModule, {
    moduleLibrary: state.design.modules, occurrencePath: occurrenceContext?.occurrencePath
  });
  state.graph = hiddenNodeId
    ? { ...state.fullGraph, nodes: state.fullGraph.nodes.filter((node) => node.id !== hiddenNodeId) }
    : state.fullGraph;
  state.singleWorkspaceIdentity = "committed";
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => state.document.documentId });
  if (focusedRootNodeIds.length) bridge.importNavigation({ viewMode: "focused", focusedRootNodeIds });
  const events = [], logs = [], centers = [];
  let controller;
  const services = {
    singleViewSession: bridge,
    runViewHistoryTransaction(metadata, operation) { events.push(["history", metadata.label]); return operation(); },
    selectModule(name, options) {
      events.push(["module", name, options]);
      state.currentModule = state.design.modules.find((module) => module.name === name);
      state.occurrenceContext = { rootModuleName: options.rootModuleName, occurrencePath: options.occurrencePath };
      state.fullGraph = buildWorkspaceGraph(state.currentModule, {
        moduleLibrary: state.design.modules, occurrencePath: options.occurrencePath
      });
    },
    renderCurrentModuleGraph(options) {
      events.push(["render", state.currentModule.name, structuredClone(bridge.readState().focusedRootRefs)]);
      if (cancelRender) { options.onCancelled?.(); return; }
      state.graph = selectWorkspaceGraphView(state.fullGraph, {
        viewMode: state.viewMode,
        rootNodeIds: state.focusedRootNodeIds.filter((id) => !id.startsWith("net:")),
        rootNetIds: state.focusedRootNodeIds.filter((id) => id.startsWith("net:")).map((id) => id.slice(4)),
        faninDepth: state.faninDepth, fanoutDepth: state.fanoutDepth
      });
      options.onWorkspaceCommit?.(state.graph, { requestId: "request:parent", jobId: "job:parent" });
      options.onRendered(state.graph);
    },
    setSingleTransform: (viewport) => bridge.dispatch({ type: "viewport.set", viewport }),
    schematicSelectionController: {
      selectNode: (id, { selection }) => controller.handleSingleNodeSelection(id, selection),
      selectNet: (name) => controller.handleSingleNetSelection(name)
    },
    renderSelection() {}, renderNetSelection() {}, updateViewControls() {},
    centerGraphPoint: (point) => centers.push(point), getEdgeCenter: () => ({ x: 0, y: 0 }),
    commitViewHistory() {}, setStatus() {},
    logProcess(...entry) { if (logSink) return logSink(...entry); logs.push(entry); }
  };
  controller = createSelectionNavigationController({ state, elements: {}, services });
  return { state, bridge, controller, events, logs, centers, services };
}

test("connected cell navigation preserves terminal identity on visible, Focused reveal and Compare paths", () => {
  const h = setup();
  const target = { kind: "node", id: "cell:v", terminalId: "A" };
  h.controller.navigateSingleSelectionTarget(target);
  assert.equal(h.bridge.readState().selectedObjectRef.terminalId, "A");
  assert.deepEqual(h.state.focusedRootNodeIds, ["cell:u", "cell:v"]);
  h.controller.navigateSingleSelectionTarget({ ...target, terminalId: "Y" });
  assert.equal(h.bridge.readState().selectedObjectRef.terminalId, "Y");
  h.controller.navigateSingleSelectionTarget({ ...target, terminalId: "no longer visible" });
  assert.equal(h.bridge.readState().selectedObjectRef.terminalId, "Y");
  h.controller.navigateSingleSelectionTarget({ kind: "node", id: target.id });
  assert.equal(h.bridge.readState().selectedObjectRef.terminalId, undefined);
  const selected = [];
  h.services.selectCompareObject = (...args) => selected.push(args);
  h.state.compare.active = true;
  h.state.compare.graphs.right = h.state.graph;
  h.state.compare.selectedSide = "right";
  const dataset = { selectionTargetKind: "node", selectionTargetId: target.id, selectionTargetTerminal: "A" };
  h.controller.handleSelectionNavigationClick({ target: { closest: () => ({ dataset }) }, preventDefault() {} });
  h.controller.navigateCompareSelectionTarget({ ...target, terminalId: "forged" });
  assert.deepEqual(selected, [["cell", "v", true, "right", true, { terminalId: "A" }]]);
});

test("a node id cannot cross a module boundary or fall back to a local namesake", () => {
  const h = setup();
  h.controller.navigateSingleSelectionTarget({ kind: "node", id: "cell:u", moduleName: "peer",
    rootModuleName: "top", occurrencePath: ["child"] });
  assert.deepEqual(h.events, []);
  assert.equal(h.bridge.readState().selectedObjectRef, null);
});

test("an invalid range cannot be interpreted as a full-net link", () => {
  const h = setup();
  for (const encoded of ["not json", "null", '"a"', '{"signalId":"a","left":1}']) {
    const dataset = { selectionTargetKind: "net", selectionTargetName: "a", selectionTargetSignalRange: encoded };
    h.controller.handleSelectionNavigationClick({ target: { closest: () => ({ dataset }) }, preventDefault() {} });
    assert.equal(h.bridge.readState().selectedObjectRef, null);
  }
});

test("connection navigation reveals a hidden cell through Focused and keeps existing roots", () => {
  const h = setup();
  h.controller.navigateSingleSelectionTarget({ kind: "node", id: "cell:v" });
  assert.equal(h.state.viewMode, "focused");
  assert.deepEqual(h.state.focusedRootNodeIds, ["cell:u", "cell:v"]);
  assert.equal(h.state.selectedNodeId, "cell:v");
  assert.equal(h.events.filter(([type]) => type === "render").length, 1);
});

for (const target of [
  { moduleName: "peer", rootModuleName: "top", occurrencePath: ["child"] },
  { moduleName: "top", rootModuleName: "top", occurrencePath: ["recursive"] },
  { moduleName: "top", rootModuleName: "other", occurrencePath: [] }
]) {
  test(`net navigation changes occurrence before its only render: ${JSON.stringify(target)}`, () => {
    const h = setup();
    h.controller.navigateSingleSelectionTarget({ kind: "net", name: "a", ...target });
    assert.deepEqual(h.events.map(([type]) => type), ["history", "module", "render"]);
    assert.deepEqual(h.events[1][2], { rootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath, deferRender: true });
    assert.deepEqual(h.events[2][2].map(({ kind, localId, occurrencePath }) => ({ kind, localId, occurrencePath })),
      [{ kind: "net", localId: "a", occurrencePath: target.occurrencePath.length ? target.occurrencePath : undefined }]);
    assert.equal(h.state.viewMode, "focused");
    assert.equal(h.state.selectedNet, "a");
    assert.equal(h.controller.selectionTargetChangesHierarchyContext(target), false);
  });
}

const orphanSource = `module child(a,y); input a; output y; BUF u0(.A(a),.Y(y)); endmodule
module top(a,y); input a; output y; wire orphan; child u_child(.a(a),.y(orphan)); BUF u_top(.A(a),.Y(y)); endmodule`;
const orphanOptions = { source: orphanSource, currentModuleName: "child",
  occurrenceContext: { rootModuleName: "top", occurrencePath: ["u_child"] },
  hiddenNodeId: null, focusedRootNodeIds: [] };

test("a Parent link to a net with no drawable edge focuses the parent instance", () => {
  const h = setup(orphanOptions);
  h.controller.navigateSingleSelectionTarget({ kind: "net", name: "orphan", moduleName: "top",
    rootModuleName: "top", occurrencePath: [] });
  assert.equal(h.state.currentModule.name, "top");
  assert.ok(h.state.graph.nodes.some((node) => node.id === "cell:u_child" && node.isFocusedNetEndpoint));
  assert.equal(h.state.selectedNodeId, "cell:u_child");
  assert.equal(h.centers.length, 1);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0][0], "warning");
  assert.equal(h.logs[0][1], "navigation");
  assert.deepEqual(h.logs[0][3], {
    operation: "navigation.hierarchy.parent", code: "hierarchy.parent-net-without-edge", view: "single",
    documentId: "navigation", sessionId: "single:primary", sessionRevision: h.bridge.readState().sessionRevision,
    moduleName: "top", occurrencePath: [], netName: "orphan",
    requestId: "request:parent", jobId: "job:parent", outcome: "parent-instance-focused", nodeId: "cell:u_child"
  });
});

test("an unavailable Parent target logs the failure once and a cancelled render stays quiet", () => {
  const target = { kind: "net", name: "missing", moduleName: "top", rootModuleName: "top", occurrencePath: [] };
  const unavailable = setup(orphanOptions);
  unavailable.controller.navigateSingleSelectionTarget(target);
  assert.equal(unavailable.logs.length, 1);
  assert.equal(unavailable.logs[0][0], "error");
  assert.equal(unavailable.logs[0][3].operation, "navigation.hierarchy.parent");
  assert.equal(unavailable.logs[0][3].code, "hierarchy.parent-target-unavailable");
  assert.match(unavailable.logs[0][3].error.stack, /Parent connection has no available endpoint/);
  assert.equal(unavailable.state.selectedNodeId, null);
  const cancelled = setup({ ...orphanOptions, cancelRender: true });
  cancelled.controller.navigateSingleSelectionTarget(target);
  assert.deepEqual(cancelled.logs, []);
  assert.doesNotThrow(() => setup({ ...orphanOptions, logSink: () => { throw new Error("log unavailable"); } })
    .controller.navigateSingleSelectionTarget(target));
});
