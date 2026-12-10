import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createCellConfigController, cellConfigPorts } from "../../src/app/cell_config_controller.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { createWorkspaceViewportCommit } from "../../src/app/workspace_viewport_commit.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { createCellConfigUseCases } from "../../src/domains/netlist/cell_config_use_cases.js";
import { createProcessLog } from "../../src/app/processLog.js";

const viewportSize = { width: 1000, height: 600, left: 0, top: 0 };
const oldBounds = { x: 0, y: 0, width: 640, height: 420 };
const nextBounds = { x: -4000, y: -3000, width: 5000, height: 3800 };
const config = { kind: "netlist-cell-config", version: 1, cells: { X: { gateKind: "BUF", pins: {} } } };

function harness({ failure } = {}) {
  const state = createAppState();
  const module = { name: "top", cells: [{ name: "u", type: "X" }] };
  const node = { id: "cell:u", kind: "cell", label: "u", ref: { type: "X", instance: "u" } };
  Object.assign(state, { document: { documentId: "cell-config-camera" }, design: { modules: [module] },
    currentModule: module, selectedNodeId: node.id, fullGraph: { nodes: [node], edges: [] }, viewMode: "whole" });
  state.graph = state.fullGraph;
  const dispatches = [], log = createProcessLog(), selected = [], applied = [];
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => state.document.documentId,
    onDispatch: command => dispatches.push(command) });
  bridge.dispatch({ type: "viewport.set", viewport: { x: 200, y: -120, scale: 2 }, viewportFrame: createViewportFrame(oldBounds, viewportSize) });
  dispatches.length = 0;
  const commit = createWorkspaceViewportCommit({ readSingleViewSession: () => bridge, sideOf: () => null });
  let renderOptions;
  const controller = createCellConfigController({ state, elements: {
    editCellDefinitionButton: {}, exportCellConfigButton: {}, resetCellConfigButton: {}
  }, services: {
    singleViewSession: bridge, SEARCH_FIRST_NODE_THRESHOLD: 500,
    renderCurrentModuleGraph(options) { if (failure) throw failure; renderOptions = options; },
    setSingleTransform() { assert.fail("Cell Config must leave camera ownership at the mount boundary"); },
    setSelectedNode(id) { selected.push(id); },
    applyTransform() { applied.push(bridge.readState()); }, setStatus() {},
    cellConfigUseCases: createCellConfigUseCases({ save: value => value }),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details })
  } });
  return { state, bridge, dispatches, selected, applied, log, controller,
    finish(graph = state.graph) {
      const current = bridge.readState();
      const camera = prepareWorkspaceViewport({ transform: current.viewport, viewportFrame: current.viewportFrame },
        { graph, scene: { bounds: nextBounds } }, viewportSize);
      commit({}, camera.viewport, camera.viewportFrame);
      const committed = bridge.readState();
      renderOptions.onRendered(graph);
      return committed;
    }
  };
}

for (const retainedSelection of [true, false]) test(`Cell Config keeps the mounted reframed camera when selection is ${retainedSelection ? "retained" : "removed"}`, () => {
  const h = harness(), before = h.bridge.readState();
  const history = h.state.viewHistory;
  h.controller.rebuildAfterCellConfigChange("Cell Config saved");
  assert.equal(h.bridge.readState().viewport, before.viewport, "starting refresh does not reset the existing camera");
  const graph = retainedSelection ? h.state.graph : { nodes: [], edges: [] };
  const mounted = h.finish(graph), after = h.bridge.readState();
  assert.notDeepEqual(after.viewport, before.viewport, "fixture requires actual frame compensation");
  assert.equal(after, mounted, "post-render selection restoration must not rewrite the mounted camera");
  assert.deepEqual(after.viewportFrame.viewBox, nextBounds);
  const point = { x: 20, y: 30 };
  const previous = createViewportProjection(viewportSize, oldBounds, before.viewport);
  const next = createViewportProjection(viewportSize, nextBounds, after.viewport);
  const a = previous.sceneToScreen(point.x, point.y), b = next.sceneToScreen(point.x, point.y);
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= 1e-8);
  assert.ok(Math.abs(next.scale / previous.scale - 1) <= 1e-8);
  assert.deepEqual(h.selected, [retainedSelection ? "cell:u" : null]);
  assert.equal(h.applied.length, 1);
  assert.equal(h.state.viewHistory, history);
  assert.deepEqual(h.dispatches.filter(command => command.type === "viewport.set").map(command => command.recordHistory), [false]);
  assert.equal(after.computationRevision, before.computationRevision, "camera commit and unchanged focus do not add layout work");
});

test("Cell Config refresh failure retains the old graph/camera and logs its original error once", async () => {
  const failure = Object.assign(new Error("refresh failed", { cause: new Error("symbol data unavailable") }), { code: "test.cell-config-refresh" });
  const h = harness({ failure }), before = h.bridge.readState();
  const oldGraph = h.state.graph, history = h.state.viewHistory;
  await h.controller.handleCellConfigImport({ target: { value: "cells.json", files: [
    { name: "cells.json", text: async () => JSON.stringify(config) }
  ] } });
  assert.equal(h.bridge.readState().viewport, before.viewport);
  assert.equal(h.bridge.readState().viewportFrame, before.viewportFrame);
  assert.equal(h.state.graph, oldGraph);
  assert.equal(h.state.viewHistory, history);
  assert.deepEqual(h.dispatches.filter(command => command.type === "viewport.set"), []);
  assert.deepEqual(h.selected, []);
  assert.deepEqual(h.applied, []);
  assert.equal(h.state.cellConfig.cells.X.gateKind, "BUF", "a successful definition save remains separate from its failed refresh");
  const entries = h.log.entries({ phase: "render", level: "error" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].details.operation, "import-cell-config");
  assert.equal(entries[0].details.code, failure.code);
  assert.equal(entries[0].details.view, "single");
  assert.equal(entries[0].details.moduleName, "top");
  assert.equal(entries[0].details.error.stack, failure.stack);
  assert.equal(entries[0].details.error.cause.message, failure.cause.message);
  const exported = h.log.toJsonLines().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(exported.find(entry => entry.phase === "render").details, entries[0].details);
  assert.equal(cellConfigPorts.state.includes("transform"), false);
  assert.equal(cellConfigPorts.services.includes("setSingleTransform"), false);
});
