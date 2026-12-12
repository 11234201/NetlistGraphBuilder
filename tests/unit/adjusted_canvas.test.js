import test from "node:test";
import assert from "node:assert/strict";
import { createCanvasController } from "../../src/app/canvas_controller.js";
import { createCompareCanvasController } from "../../src/app/compare_canvas_controller.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createStateCommandsController } from "../../src/app/state_commands_controller.js";
import { createInspectorAdjustments } from "../../src/app/inspector_adjustments.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { scheduleAdjustedCommit } from "../../src/app/adjusted_canvas.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";

const position = { x: -18, y: 58 };
const node = { id: "cell:u", label: "u", ref: { instance: "u" } };
const original = { graph: { moduleName: "top", nodes: [node] }, scene: { id: "old" } };
const replacement = { graph: { moduleName: "top", nodes: [{ ...node, ...position }] }, scene: { id: "new" } };

function fixture(side) {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const debugEditing = createDebugEditing("?debug=1");
  const renderGeneration = createRenderGeneration(), remote = createRemoteRenderCompletion();
  const elements = { mount: {}, leftMount: {}, rightMount: {} };
  for (const mount of Object.values(elements)) registerViewportHost(mount, { getPresentationElement: () => null });
  const autoGraph = { ...original.graph, legacyJoinPlacement: true };
  const maps = () => immutableSnapshot(new Map());
  const state = { ...original, calibrationMode: true, autoGraph, nodePositions: maps(), nodeSizes: maps(),
    layoutPolicy: { spacing: {} }, presentationPolicy: { mode: "single" }, compare: {
      active: Boolean(side), graphs: {}, scenes: {}, autoGraphs: {}, nodePositions: {}, nodeSizes: {}
    } };
  for (const key of ["left", "right"]) {
    state.compare.graphs[key] = original.graph;
    state.compare.scenes[key] = original.scene;
    state.compare.autoGraphs[key] = autoGraph;
    state.compare.nodePositions[key] = maps();
    state.compare.nodeSizes[key] = maps();
  }
  const pending = [], installed = [], writes = [];
  const compute = { adjust(input) { return new Promise((resolve, reject) => pending.push({ input, resolve, reject })); } };
  const services = {
    renderGeneration, bindViewHistoryCallbacks: remote.callbacks,
    compareViewSessions: { readState: target => ({ presentationPolicy: { mode: target } }) },
    updateSingleOverrides: edit => save(null, edit), updateCompareOverrides: save,
    setSelectedNode() {}, applyTransform() {}, setStatus() {}, updateCalibrationControls() {}, applyCompareHighlights() {}
  };
  function save(target, edit) {
    const nodePositions = new Map();
    edit({ nodePositions });
    writes.push({ target, nodePositions });
  }
  const presentation = {
    async stage([view], isCurrent) {
      return { install() {
        if (!isCurrent()) return false;
        installed.push(view);
        return true;
      } };
    }
  };
  services.renderGraphMount = createWorkspaceRenderController({ state, elements, services, presentation }).renderGraphMount;
  const context = { state, elements, services, compute, activity, debugEditing };
  const canvas = side ? createCompareCanvasController(context) : createCanvasController(context);
  const move = (isCurrent, signal) => side ? canvas.renderAdjustedCompareSide(side, { position, nodeId: node.id, isCurrent, signal })
    : canvas.commitNodeDrag(node.id, { position, isCurrent, signal });
  return { ...context, move, pending, installed, writes, remote };
}

for (const side of [null, "left", "right"]) {
  test(`${side || "Single"} Adjust stages a worker result and commits only its target`, async () => {
    const { state, pending, installed, writes, activity, move, remote } = fixture(side);
    const first = move();
    const work = remote.run(move);
    assert.ok(pending[0].input.signal.aborted);
    pending[0].resolve({ graph: {}, scene: {} });
    assert.deepEqual(await first, { cancelled: true });
    assert.equal(installed.length, 0);
    assert.equal(writes.length, 0);
    const { input, resolve } = pending[1];
    assert.equal(input.presentationPolicy.mode, side || "single");
    assert.ok(input.autoGraph.legacyJoinPlacement);
    assert.deepEqual(structuredClone(input.nodePositions).get(node.id), position);
    assert.deepEqual(structuredClone(input.nodeSizes), new Map());
    input.onProgress({ phase: "routing", detail: "Updating routes" });
    assert.equal(activity.snapshot().foreground.phase, "routing");
    resolve(replacement);
    assert.deepEqual(await work, { cancelled: false });
    assert.equal(activity.snapshot().foreground, null);
    assert.equal(installed.length, 1);
    assert.equal(installed[0].workspace.scene, replacement.scene);
    assert.deepEqual(writes, [{ target: side, nodePositions: new Map([[node.id, position]]) }]);
    assert.equal(state.graph, side ? original.graph : replacement.graph);
    for (const key of ["left", "right"]) {
      assert.equal(state.compare.graphs[key], key === side ? replacement.graph : original.graph);
    }
  });

  test(`${side || "Single"} cancelled worker settles remote Adjust and cannot publish a late result`, async () => {
    for (const cancel of [f => f.debugEditing.invalidate(), f => f.activity.cancelChannel(),
      f => f.services.renderGeneration.begin()]) {
      const f = fixture(side);
      const work = f.remote.run(f.move);
      cancel(f);
      assert.ok(f.pending[0].input.signal.aborted);
      f.pending[0].resolve(replacement);
      await assert.rejects(work, { name: "AbortError" });
      assert.equal(f.writes.length + f.installed.length, 0);
      assert.equal(f.activity.snapshot().foreground, null);
    }
  });
}

test("Adjust cancellation before or after dispatch clears the preview immediately", async () => {
  for (const dispatched of [true, false]) {
    const f = fixture(null);
    let clearCount = 0, afterPaint;
    scheduleAdjustedCommit({ activity: f.activity, request: f.services.renderGeneration.current(),
      editSignal: f.debugEditing.signal, isCurrent: () => true, preview: { clear() { clearCount++; } },
      commit: f.move, afterPaint: operation => { afterPaint = operation; }, context: {} });
    const pending = dispatched && afterPaint();
    assert.equal(f.activity.snapshot().foreground.operation, "adjust.move");
    f.activity.cancelChannel();
    assert.equal(clearCount, 1);
    if (dispatched) {
      assert.equal(f.pending[0].input.signal.aborted, true);
      f.pending[0].resolve(replacement);
      await pending;
    } else await afterPaint();
    assert.equal(f.pending.length, Number(dispatched));
    assert.equal(f.installed.length + f.writes.length, 0);
    assert.equal(clearCount, 1);
  }
});

test("Adjust worker failures retain the previous graph, clear previews and log the cause once", async () => {
  const f = fixture("right"), entries = [], statuses = [];
  const error = Object.assign(new Error("route failed", { cause: new Error("worker cause") }), { workerPhase: "routing" });
  let cleared = 0, pending;
  scheduleAdjustedCommit({ activity: f.activity, request: f.services.renderGeneration.current(), isCurrent: () => true,
    editSignal: f.debugEditing.signal, preview: { clear() { cleared++; } }, commit: f.move,
    afterPaint: operation => { pending = operation(); },
    context: { documentId: "doc", sessionId: "compare:right", nodeId: node.id },
    logProcess(...args) { entries.push(args); throw new Error("log sink"); }, setStatus: text => statuses.push(text) });
  f.pending[0].reject(error);
  await pending;
  assert.equal(cleared, 1);
  assert.equal(entries.length, 1);
  const details = entries[0][3];
  assert.equal(details.code, "adjust.move-failed");
  assert.equal(details.operation, "adjust.move");
  assert.equal(details.sessionId, "compare:right");
  assert.equal(details.error, error);
  assert.equal(details.phase, "routing");
  assert.match(statuses[0], /route failed/);
  assert.equal(f.writes.length + f.installed.length, 0);
  assert.equal(f.activity.snapshot().foreground, null);
});

for (const side of [null, "left", "right"]) {
  test(`${side || "Single"} Inspector edits hold size, property and pin overrides until publication`, () => {
    const debugEditing = createDebugEditing("?debug=1"), writes = [];
    const state = { document: { documentId: "doc" }, currentModule: { name: "top" } };
    const make = () => ({ overrides: immutableSnapshot({ nodeSizes: new Map(), nodePositions: new Map(),
      graphOverrides: { nodeProperties: {}, cellPinDirections: {} } }) });
    const sessions = { single: make(), left: make(), right: make() };
    const key = side || "single", session = sessions[key];
    const publish = (name, { overrides }) => { sessions[name].overrides = immutableSnapshot(overrides); writes.push(name); };
    let options;
    const services = {
      singleViewSession: { readState: () => sessions.single, dispatch: command => publish("single", command) },
      compareViewSessions: { readState: target => sessions[target], dispatch: publish },
      clamp: Number, getNodeInstance: value => value.ref.instance, isEditableNodeProperty: () => true,
      recordViewHistory() {}, renderCompareGraphs: input => { options = input; }
    };
    Object.assign(services, createStateCommandsController({ state, elements: {}, services }));
    const inspector = createInspectorAdjustments({ services, debugEditing, readMode: () => true,
      readSingleSize: id => session.overrides.nodeSizes.get(id), rerenderPreservingView: (_id, input) => { options = input; } });
    for (const [action, ...args] of [["onSizeChange", { width: 120, height: 75 }],
      ["onPropertyChange", "label", "custom"], ["onPinDirectionChange", "A", "output"]]) {
      const before = session.overrides;
      inspector.editNodeOverride(side, node, action, ...args);
      assert.equal(before, session.overrides);
      const candidate = options.viewCandidate;
      debugEditing.invalidate();
      assert.equal(options.signal.aborted, true);
      assert.equal(candidate.isCurrent(), false);
      assert.equal(before, session.overrides);
      inspector.editNodeOverride(side, node, action, ...args);
      assert.ok(options.viewCandidate.isCurrent());
      if (side) {
        const peer = side === "left" ? "right" : "left";
        assert.equal(options.viewCandidate.compare.graphOverrides[peer], sessions[peer].overrides.graphOverrides);
      }
      options.viewCandidate.commit();
    }
    assert.deepEqual(writes, [key, key, key]);
    assert.equal(session.overrides.nodeSizes.get(node.id).width, 120);
    assert.equal(session.overrides.graphOverrides.nodeProperties[node.id].label, "custom");
    assert.equal(session.overrides.graphOverrides.cellPinDirections.u.A, "output");
  });
}
