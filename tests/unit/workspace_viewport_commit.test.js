import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createWorkspaceViewportCommit } from "../../src/app/workspace_viewport_commit.js";
import { prepareWorkspaceCandidate } from "../../src/app/workspace_candidate_render.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createStateCommandsController } from "../../src/app/state_commands_controller.js";
import { createCompareCanvasController } from "../../src/app/compare_canvas_controller.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";

test("workspace camera wiring resolves bridges after composition has initialized", () => {
  const updates = [];
  const commit = createWorkspaceViewportCommit({ readSingleViewSession: () => bridge,
    readCompareViewSessions: () => assert.fail("Single must not resolve the Compare bridge"), sideOf: () => null });
  const bridge = { dispatch: command => updates.push(command) };
  const viewport = { x: 0, y: 0, scale: 1 };
  commit({}, viewport, null);
  assert.deepEqual(updates, [{ type: "viewport.set", viewport, viewportFrame: null, recordHistory: false }]);
});

for (const frameIntent of ["saved", "legacy", "fit"]) test(`Compare camera transaction rollback restores real sessions with ${frameIntent} frame intent`, async () => {
  const state = createAppState(), sessions = createViewSessionStore(), dispatches = [];
  state.document = { documentId: "camera-rollback" }; state.currentModule = { name: "single" };
  Object.assign(state.compare, { active: true, leftModuleName: "left-unit", rightModuleName: "right-unit" });
  const options = { state, sessions, getDocumentId: () => state.document.documentId,
    onDispatch: (command) => dispatches.push(command) };
  const singleViewSession = createSingleViewSessionBridge(options), compareViewSessions = createCompareViewSessionBridge(options);
  const frame = createViewportFrame({ x: -40, y: -80, width: 800, height: 600 }, { width: 1000, height: 700 });
  const before = {};
  for (const [index, side] of ["left", "right"].entries()) {
    const viewport = { x: 10 + index, y: -20, scale: 0.00064 };
    if (frameIntent === "legacy") compareViewSessions.importViewport(side, { transform: viewport });
    else compareViewSessions.dispatch(side, { type: "viewport.set", viewport,
      viewportFrame: frameIntent === "saved" ? frame : null });
    before[side] = compareViewSessions.readState(side);
  }
  const singleBefore = singleViewSession.readState();
  dispatches.length = 0;
  const targets = Object.fromEntries(["left", "right"].map(side => [side, {
    childNodes: [`old-${side}`], replaceChildren(...children) { this.childNodes = children; }
  }]));
  const commit = createWorkspaceViewportCommit({ readSingleViewSession: () => singleViewSession, readCompareViewSessions: () => compareViewSessions,
    sideOf: target => target === targets.left ? "left" : target === targets.right ? "right" : null });
  const error = new Error("Second camera commit failed", { cause: new Error("drawing context unavailable") });
  const failures = [];
  const candidate = await prepareWorkspaceCandidate(["left", "right"].map(side => ({ target: targets[side], side })),
    () => true, failure => failures.push(failure), { prepare: async ({ side }) => ({ nodes: [`new-${side}`],
      commit() {
        commit(targets[side], { x: 500, y: 600, scale: 2 }, frame);
        if (side === "right") throw error;
      },
      rollback() { commit(targets[side], before[side].viewport, before[side].viewportFrame, { restore: true }); }
    }) });
  assert.throws(() => candidate.install(), actual => actual === error);
  assert.deepEqual(failures, [error], "the owning transaction receives the original failure once");
  for (const side of ["left", "right"]) {
    const result = compareViewSessions.readState(side);
    assert.deepEqual(result.viewport, before[side].viewport);
    assert.deepEqual(result.viewportFrame, before[side].viewportFrame);
    assert.equal(result.computationRevision, before[side].computationRevision);
    assert.deepEqual(targets[side].childNodes, [`old-${side}`]);
  }
  assert.deepEqual(Object.keys(state.compare.transforms).sort(), ["left", "right"]);
  assert.deepEqual(Object.keys(state.compare.viewportFrames).sort(), ["left", "right"]);
  assert.equal(singleViewSession.readState(), singleBefore, "Compare rollback cannot overwrite hidden Single");
  assert.equal(dispatches.length, 2);
  assert.ok(dispatches.every(command => command.recordHistory === false));
});

test("ordinary identity gestures retain frames while explicit current/next Fit updates them", () => {
  const state = createAppState(), sessions = createViewSessionStore();
  state.document = { documentId: "identity-intent" }; state.currentModule = { name: "single" };
  Object.assign(state.compare, { active: true, leftModuleName: "left-unit", rightModuleName: "right-unit" });
  const options = { state, sessions, getDocumentId: () => state.document.documentId };
  const singleViewSession = createSingleViewSessionBridge(options), compareViewSessions = createCompareViewSessionBridge(options);
  const bounds = { x: -40, y: -80, width: 800, height: 600 }, rect = { width: 1000, height: 700 };
  const frame = createViewportFrame(bounds, rect), identity = { x: 0, y: 0, scale: 1 };
  const elements = { mount: {}, leftMount: {}, rightMount: {} };
  for (const mount of Object.values(elements)) registerViewportHost(mount, { getContentBounds: () => bounds, getViewportRect: () => rect });
  const services = { singleViewSession, compareViewSessions };
  const single = createStateCommandsController({ state, elements, services });
  const compare = createCompareCanvasController({ state, elements, services });
  singleViewSession.dispatch({ type: "viewport.set", viewport: { ...identity, x: 20 }, viewportFrame: frame });
  compareViewSessions.dispatch("left", { type: "viewport.set", viewport: { ...identity, x: 20 }, viewportFrame: frame });
  single.setSingleTransform(identity);
  compare.setCompareTransform("left", identity, false);
  assert.deepEqual(singleViewSession.readState().viewportFrame, frame);
  assert.deepEqual(compareViewSessions.readState("left").viewportFrame, frame);
  single.setSingleTransform(identity, { fitNext: true });
  compare.setCompareTransform("left", identity, false, { fitNext: true });
  assert.equal(singleViewSession.readState().viewportFrame, null);
  assert.equal(compareViewSessions.readState("left").viewportFrame, null);
  single.setSingleTransform(identity, { fitCurrent: true });
  compare.setCompareTransform("left", identity, false, { fitCurrent: true });
  assert.deepEqual(singleViewSession.readState().viewportFrame, frame);
  assert.deepEqual(compareViewSessions.readState("left").viewportFrame, frame);
});

test("Compare rejects an unrepresentable target camera without partially committing its source", () => {
  const state = createAppState(), sessions = createViewSessionStore();
  state.document = { documentId: "pair-preflight" }; state.currentModule = { name: "single" };
  Object.assign(state.compare, { active: true, leftModuleName: "left-unit", rightModuleName: "right-unit" });
  const options = { state, sessions, getDocumentId: () => state.document.documentId };
  const singleViewSession = createSingleViewSessionBridge(options), compareViewSessions = createCompareViewSessionBridge(options);
  const bounds = { x: 0, y: 0, width: 1000, height: 1000 }, rect = { width: 1000, height: 1000 };
  const frame = createViewportFrame(bounds, rect), elements = { leftMount: {}, rightMount: {} };
  for (const mount of Object.values(elements)) registerViewportHost(mount, { getContentBounds: () => bounds, getViewportRect: () => rect });
  compareViewSessions.dispatch("left", { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: frame });
  compareViewSessions.dispatch("right", { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1e-310 }, viewportFrame: frame });
  const before = [compareViewSessions.readState("left"), compareViewSessions.readState("right")];
  const controller = createCompareCanvasController({ state, elements, services: { singleViewSession, compareViewSessions } });
  assert.throws(() => controller.setCompareTransform("left", { x: 1, y: 0, scale: 1 }), { code: "viewport.frame-invalid" });
  assert.equal(compareViewSessions.readState("left"), before[0]);
  assert.equal(compareViewSessions.readState("right"), before[1]);
});
