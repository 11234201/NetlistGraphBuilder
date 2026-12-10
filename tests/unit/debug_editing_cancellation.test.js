import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createCanvasController } from "../../src/app/canvas_controller.js";
import { createCompareCanvasController } from "../../src/app/compare_canvas_controller.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { cancelCanvasGestures, registerCanvasGesture } from "../../src/ui/canvas_gesture_lifecycle.js";

let layoutFixture;
function workspaceFixture() {
  return layoutFixture ||= (async () => {
    const module = parseVerilog("module m(input a,output y); BUF u(.A(a),.Y(y)); endmodule").modules[0];
    const workspace = await buildModuleWorkspace({ module, layoutProvider: getLayoutProvider(), useFanoutHubs: false });
    assert.equal(workspace.autoGraph.layoutStatus, "routed");
    return { module, workspace };
  })();
}

async function editingFixture(side = null, logProcess = () => {}) {
  const { module, workspace } = await workspaceFixture();
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { design: { modules: [module] }, currentModule: module,
    document: { documentId: "debug-cancellation", sourceRevision: 7 },
    graph: workspace.graph, autoGraph: workspace.autoGraph, scene: workspace.scene,
    singleWorkspaceIdentity: {}, calibrationMode: true });
  state.compare.active = Boolean(side);
  for (const target of ["left", "right"]) {
    state.compare.graphs[target] = workspace.graph;
    state.compare.autoGraphs[target] = workspace.autoGraph;
    state.compare.scenes[target] = workspace.scene;
  }
  const control = () => ({ classList: { toggle() {} }, setAttribute() {} });
  const elements = Object.fromEntries(["canvas", "mount", "leftMount", "rightMount", "adjustLayoutButton",
    "saveGoldenButton", "exportSvgButton", "resetLayoutButton"].map(name => [name, control()]));
  const debugEditing = createDebugEditing("?debug=1");
  const writes = [], statuses = [], selections = [];
  let pendingMount, installed = 0;
  const services = {
    logProcess, setStatus: value => statuses.push(value), countGraphOverrides: () => 0,
    hasCompareLayoutOverrides: () => false, renderSelection: node => selections.push(node),
    compareViewSessions: { readState: () => ({ presentationPolicy: state.presentationPolicy }) },
    renderGraphMount(target, graph, options) {
      return new Promise(resolve => {
        pendingMount = { target, graph, options, complete() {
          if (!options.isCurrent()) return resolve({ cancelled: true });
          installed++;
          options.onMounted();
          resolve({ cancelled: false });
        } };
      });
    },
    updateSingleOverrides(edit) { writes.push("single"); edit(state); },
    updateCompareOverrides(target, edit) {
      writes.push(target);
      edit({ nodePositions: state.compare.nodePositions[target] });
    },
    setSelectedNode() { writes.push("selection"); },
    applyTransform() {}, applyCompareHighlights() {}, updateCalibrationControls() {}
  };
  const golden = createGoldenController({ state, elements, services, debugEditing });
  const canvas = side ? createCompareCanvasController({ state, elements, services, debugEditing })
    : createCanvasController({ state, elements, services, debugEditing });
  return { state, workspace, elements, debugEditing, golden, canvas, writes, statuses, selections,
    pendingMount: () => pendingMount, installed: () => installed };
}

for (const side of [null, "left", "right"]) {
  for (const reopen of [false, true]) {
    test(`${side || "Single"} in-flight drag stays cancelled after Adjust closes${reopen ? " and reopens" : ""}`, async () => {
      const entries = [];
      const fixture = await editingFixture(side, (...entry) => entries.push(entry));
      const { state, canvas, golden, workspace } = fixture;
      const originalGraph = side ? state.compare.graphs[side] : state.graph;
      const originalScene = side ? state.compare.scenes[side] : state.scene;
      const automatic = structuredClone(workspace.autoGraph);
      const node = originalGraph.nodes.find(candidate => candidate.id === "cell:u");
      const position = { x: node.x + 24, y: node.y + 40 };
      const work = side ? canvas.renderAdjustedCompareSide(side, { position, nodeId: node.id })
        : canvas.commitNodeDrag(node.id, { position });
      const pending = fixture.pendingMount();
      assert.ok(pending, "a real adjusted graph must reach the deferred renderer");
      assert.equal(pending.options.isCurrent(), true);
      assert.notEqual(pending.graph.nodes.find(candidate => candidate.id === node.id).y, node.y);

      golden.toggleCalibrationMode();
      if (reopen) golden.toggleCalibrationMode();
      assert.equal(state.calibrationMode, reopen);
      assert.equal(pending.options.isCurrent(), false, "off/on must not revive the captured edit generation");
      pending.complete();
      assert.deepEqual(await work, { cancelled: true });
      assert.equal(fixture.installed(), 0);
      assert.deepEqual(fixture.writes, []);
      assert.equal(side ? state.compare.graphs[side] : state.graph, originalGraph);
      assert.equal(side ? state.compare.scenes[side] : state.scene, originalScene);
      assert.equal(state.nodePositions.size, 0);
      assert.equal(state.compare.nodePositions.left.size, 0);
      assert.equal(state.compare.nodePositions.right.size, 0);
      assert.deepEqual(workspace.autoGraph, automatic);
      assert.deepEqual(entries, [], "expected cancellation must not emit a failure diagnostic");
    });
  }
}

test("Adjust controls never project the retained Single selection into an empty Compare Inspector", async () => {
  const { golden, state, selections } = await editingFixture("right");
  state.selectedNodeId = "cell:u";
  golden.toggleCalibrationMode();
  golden.toggleCalibrationMode();
  assert.deepEqual(selections, [null, null]);
  state.compare.active = false;
  golden.updateCalibrationControls();
  assert.equal(selections.at(-1)?.id, "cell:u");
});

test("Adjust off/on cancels registered gestures and cannot revive captured Inspector handlers", async () => {
  const { golden, state, elements, debugEditing } = await editingFixture();
  let cancelled = 0, edits = 0;
  const stale = debugEditing.guardHandlers(() => state.calibrationMode, { edit: () => ++edits });
  assert.equal(stale.edit(), 1);
  registerCanvasGesture(elements.canvas, () => { cancelled++; });
  golden.toggleCalibrationMode();
  assert.equal(cancelled, 1);
  assert.equal(stale.edit(), undefined);
  cancelCanvasGestures(elements.canvas);
  assert.equal(cancelled, 1, "cancelled gesture resources must be released once");
  registerCanvasGesture(elements.canvas, () => { cancelled++; });
  golden.toggleCalibrationMode();
  assert.equal(cancelled, 2);
  assert.equal(stale.edit(), undefined);
  assert.equal(edits, 1);
  const fresh = debugEditing.guardHandlers(() => state.calibrationMode, { edit: () => ++edits });
  assert.equal(fresh.edit(), 2, "new handlers must work in the new edit generation");
});

for (const side of [null, "left"]) {
  for (const brokenSink of [false, true]) {
    test(`${side || "Single"} gesture cancellation reports its original failure${brokenSink ? " with a broken log sink" : ""}`, async () => {
      const entries = [], cause = new Error("gesture cancellation failed"), sinkError = new Error("log sink failed");
      const fixture = await editingFixture(side, (...entry) => {
        entries.push(entry);
        if (brokenSink) throw sinkError;
      });
      registerCanvasGesture(fixture.elements.canvas, () => { throw cause; });
      let original;
      assert.throws(() => fixture.golden.toggleCalibrationMode(), error => {
        original = error;
        return error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === cause;
      });
      assert.notEqual(original, sinkError);
      assert.equal(entries.length, 1);
      assert.deepEqual(entries[0].slice(0, 2), ["error", "layout"]);
      const details = entries[0][3];
      assert.equal(details.error, original);
      assert.equal(details.operation, "adjust.mode");
      assert.equal(details.code, "adjust.gesture-cancel-failed");
      assert.equal(details.documentId, "debug-cancellation");
      assert.equal(details.moduleName, "m");
      assert.equal(details.view, side ? "compare" : "single");
      assert.equal(fixture.state.calibrationMode, false);
      assert.doesNotThrow(() => cancelCanvasGestures(fixture.elements.canvas));
      assert.equal(entries.length, 1, "released failures must not produce duplicate diagnostics");
    });
  }
}
