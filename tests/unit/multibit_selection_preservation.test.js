import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createObjectRef } from "../../src/contracts/object_ref.js";
import { createAppState } from "../../src/app/appState.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createPresentationController } from "../../src/app/presentation_controller.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { retainedSingleNodeSelection } from "../../src/app/selection_restore.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { createWorkspaceViewportCommit } from "../../src/app/workspace_viewport_commit.js";

const source = "module top(input [3:0] a, output [3:0] y); BUF u(.A(a[0]),.Y(y[0])); endmodule";

function wholePortSelection() {
  const design = parseVerilog(source);
  const currentModule = design.modules[0];
  const fullGraph = buildSchematicGraph(currentModule);
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { design, currentModule, fullGraph, graph: fullGraph,
    currentSource: source, document: { documentId: "d", model: design } });
  const dispatches = [];
  const session = createSingleViewSessionBridge({ state, getDocumentId: () => "d", onDispatch: command => dispatches.push(command) });
  session.dispatch({ type: "selection.set", objectRef: createObjectRef({
    documentId: "d", unitId: "top", kind: "port", localId: "a"
  }) });
  assert.ok(state.selectedNodeId?.startsWith("input:a_"));
  const services = {
    singleViewSession: session,
    setSelectedNode(id, _record, selection = {}) {
      const node = fullGraph.nodes.find((item) => item.id === id);
      session.dispatch(node ? { type: "selection.set", objectRef: selection.objectRef || session.objectRefForNode(node) }
        : { type: "selection.clear" });
    },
    setSingleTransform(transform) { state.transform = transform; },
    setSingleOverrides(overrides) { session.importState({ overrides }); },
    setSingleLayoutPolicy() {}, syncLayoutSpacingControls() {}, persistSession() {},
    renderCurrentModuleGraph() {}, renderStats() {}, renderDiagnostics() {},
    applyTransform() {}, setStatus() {}, countGraphOverrides: () => 0
  };
  return { state, services, session, dispatches };
}

for (const spacing of ["cellSpacing"]) {
  test(`${spacing} retains a whole-port selection represented by one visible bit`, () => {
    const { state, services, session } = wholePortSelection();
    createPresentationController({ state, elements: {}, services }).commitLayoutSpacing(spacing, 12);
    assert.equal(session.readState().selectedObjectRef.localId, "a");
  });
}

test("resetting Adjust overrides retains the whole-port selection", () => {
  const { state, services, session } = wholePortSelection();
  state.nodePositions = new Map([["cell:u", { x: 10, y: 20 }]]);
  createGoldenController({ state, elements: {}, services }).resetLayoutOverridesImpl();
  assert.equal(session.readState().selectedObjectRef.localId, "a");
});

test("Inspector rerender retains the whole-port selection", () => {
  const { state, services, session } = wholePortSelection();
  createInspectorController({ state, elements: { details: {} }, services }).rerenderPreservingView(state.selectedNodeId);
  assert.equal(session.readState().selectedObjectRef.localId, "a");
});

for (const owner of ["spacing", "inspector"]) test(`${owner} leaves synchronous mount frame compensation intact without an extra viewport command`, () => {
  const { state, services, session, dispatches } = wholePortSelection();
  const rect = { width: 1000, height: 600 }, oldBounds = { x: 0, y: 0, width: 640, height: 420 };
  const nextBounds = { x: -4000, y: -3000, width: 5000, height: 3800 };
  session.dispatch({ type: "viewport.set", viewport: { x: 200, y: -120, scale: 2 }, viewportFrame: createViewportFrame(oldBounds, rect) });
  const before = session.readState(), history = state.viewHistory;
  dispatches.length = 0;
  const commit = createWorkspaceViewportCommit({ readSingleViewSession: () => session, sideOf: () => null });
  let mounted;
  services.renderCurrentModuleGraph = () => {
    const camera = prepareWorkspaceViewport({ transform: session.readState().viewport, viewportFrame: session.readState().viewportFrame },
      { graph: state.graph, scene: { bounds: nextBounds } }, rect);
    commit({}, camera.viewport, camera.viewportFrame);
    mounted = session.readState();
  };
  services.setSingleTransform = () => assert.fail("refresh owner cannot restore an incomplete old camera");
  if (owner === "spacing") createPresentationController({ state, elements: {}, services }).commitLayoutSpacing("cellSpacing", 12);
  else createInspectorController({ state, elements: { details: {} }, services }).rerenderPreservingView(state.selectedNodeId);
  assert.notDeepEqual(mounted.viewport, before.viewport);
  assert.equal(session.readState(), mounted);
  assert.deepEqual(mounted.viewportFrame.viewBox, nextBounds);
  assert.equal(session.readState().selectedObjectRef.localId, "a");
  assert.equal(state.viewHistory, history);
  assert.equal(session.readState().computationRevision, before.computationRevision);
  assert.deepEqual(dispatches.filter(command => command.type === "viewport.set").map(command => command.recordHistory), [false]);
});

test("selection restore does not reuse an old ObjectRef for another node", () => {
  const { state, session } = wholePortSelection();
  assert.deepEqual(retainedSingleNodeSelection(session, state.fullGraph, state.graph, "cell:u"), {});
  assert.deepEqual(retainedSingleNodeSelection(session, state.fullGraph, state.graph, null), {});
});
