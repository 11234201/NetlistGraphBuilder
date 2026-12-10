import assert from "node:assert/strict";
import test from "node:test";
import { createViewportFrame, normalizeViewportFrame, reframeViewportFromFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createViewCommandHandlers } from "../../src/application/view_commands.js";
import { createAppState, saveModuleWorkspace, saveCompareWorkspace, restoreCompareWorkspace } from "../../src/app/appState.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { importArchivedViewport, initialViewState } from "../../src/app/view_state_import.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { createViewHistoryEntry } from "../../src/app/viewHistory.js";
import { createSingleWorkspaceIdentity } from "../../src/app/workspace_identity.js";
import { decodeSessionSnapshot, encodeSessionSnapshot } from "../../src/persistence/session_codec.js";

const camera = { x: 23, y: -56, scale: 1.2 };
const frame = () => createViewportFrame({ x: -120, y: -240, width: 900, height: 600 },
  { width: 1200, height: 700, left: 80, top: 45, devicePixelRatio: 2 });
function bridges() {
  const state = createAppState();
  state.document = { documentId: "frame-doc" };
  state.currentModule = { name: "top" };
  state.compare.leftModuleName = "top"; state.compare.rightModuleName = "peer";
  const sessions = createViewSessionStore(), options = { state, sessions, getDocumentId: () => state.document.documentId };
  return { state, sessions, single: createSingleViewSessionBridge(options), compare: createCompareViewSessionBridge(options) };
}

test("viewport frame snapshots store only version, signed viewBox and CSS viewport size", () => {
  const value = frame();
  assert.deepEqual(value, { version: 1, viewBox: { x: -120, y: -240, width: 900, height: 600 },
    viewportSize: { width: 1200, height: 700 } });
  const copy = normalizeViewportFrame(value);
  value.viewBox.x = 999; value.viewportSize.width = 999;
  assert.equal(copy.viewBox.x, -120); assert.equal(copy.viewportSize.width, 1200);
  assert.deepEqual(createViewportFrame({ width: 900, height: 600 }, { width: 1200, height: 700 }).viewBox,
    { x: 0, y: 0, width: 900, height: 600 });
  for (const invalid of [null, {}, { ...frame(), version: 2 }, { ...frame(), version: "1" },
    { ...frame(), viewBox: { width: 900, height: 600 } },
    { ...frame(), viewBox: { ...frame().viewBox, width: 0 } },
    { ...frame(), viewportSize: { width: Infinity, height: 2 } },
    { ...frame(), viewportSize: { width: "1200", height: 700 } }]) {
    assert.throws(() => normalizeViewportFrame(invalid), { code: "viewport.frame-invalid" });
  }
});

test("saved frames restore the same center world point and physical magnification at another CSS size", () => {
  const previous = frame(), next = createViewportFrame({ x: -600, y: -900, width: 1800, height: 1200 },
    { width: 800, height: 1000 });
  const before = createViewportProjection(previous.viewportSize, previous.viewBox, camera);
  const world = before.screenToScene(600, 350);
  const result = reframeViewportFromFrame(camera, previous, next);
  const after = createViewportProjection(next.viewportSize, next.viewBox, result);
  const point = after.sceneToScreen(world.x, world.y);
  assert.ok(Math.abs(point.x - 400) < 1e-8); assert.ok(Math.abs(point.y - 500) < 1e-8);
  assert.ok(Math.abs(after.scale - before.scale) < 1e-12);
});

test("canonical viewport command commits frame atomically and frame-only changes do not invalidate work", () => {
  const sessions = createViewSessionStore([{ sessionId: "s", documentId: "d", domainId: "neutral", unitId: "u" }]);
  const command = createViewCommandHandlers({ sessions })["viewport.set"];
  const initial = sessions.require("s");
  const next = command({ sessionId: "s", viewport: initial.viewport, viewportFrame: frame() });
  assert.equal(next.viewportFrameOnly, true);
  assert.deepEqual(next.effects, { query: false, layout: false, render: false, viewport: false, persist: true });
  assert.equal(next.session.computationRevision, initial.computationRevision);
  assert.equal(next.session.sessionRevision, initial.sessionRevision + 1);
  assert.equal(command({ sessionId: "s", viewport: initial.viewport, viewportFrame: frame() }).session, next.session);
  const changed = command({ sessionId: "s", viewport: camera });
  assert.deepEqual(changed.session.viewportFrame, frame());
  const committed = sessions.require("s");
  assert.throws(() => command({ sessionId: "s", viewport: { ...camera, x: 999 }, viewportFrame: { version: 9 } }),
    { code: "viewport.frame-invalid" });
  assert.equal(sessions.require("s"), committed, "invalid frame cannot partially commit a new transform");
  assert.throws(() => command({ sessionId: "s", viewport: camera, viewportFrame: undefined }), { code: "viewport.frame-invalid" });
  assert.throws(() => committed.viewportFrame.viewBox.x = 999, TypeError);
});

test("only archive import marks missing frame as a legacy camera and new units default to null", () => {
  assert.equal(initialViewState({ transform: camera }).viewportFrame, null);
  const h = bridges();
  h.single.importState({ transform: camera });
  assert.equal(h.single.readState().viewportFrame, null);
  h.single.importViewport({ transform: camera });
  assert.equal(h.single.readState().viewportFrame, undefined);
  h.single.dispatch({ type: "viewport.set", viewport: camera, viewportFrame: frame() });
  h.single.importState({ transform: { ...camera, x: 12 } });
  assert.deepEqual(h.single.readState().viewportFrame, frame());
  h.single.dispatch({ type: "unit.set", unitId: "peer" });
  assert.equal(h.single.readState().viewportFrame, null);
  assert.deepEqual(h.single.readState().viewport, { x: 0, y: 0, scale: 1 });
});

test("bad archived frames only reset the camera and preserve original failure diagnostics", () => {
  const h = bridges(), warnings = [];
  h.single.importState({ layoutPolicy: { spacing: { cellSpacing: 28 } }, nodePositions: new Map([["n", { x: -40, y: -80 }]]) });
  const original = h.single.readState();
  h.single.importViewport({ transform: camera, viewportFrame: { ...frame(), version: 9 } }, { onWarning: warning => warnings.push(warning) });
  const result = h.single.readState();
  assert.deepEqual(result.viewport, { x: 0, y: 0, scale: 1 });
  assert.equal(result.viewportFrame, null); assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "viewport.frame-invalid");
  assert.equal(warnings[0].error.code, "viewport.frame-invalid");
  assert.ok(warnings[0].error.stack); assert.ok(warnings[0].error.diagnostic);
  assert.equal(result.overrides, original.overrides); assert.equal(result.layoutPolicy, original.layoutPolicy);
  assert.doesNotThrow(() => h.single.importViewport({ transform: camera, viewportFrame: null }, { onWarning() { throw new Error("sink"); } }));
  assert.equal(importArchivedViewport({ transform: camera, viewportFrame: null }).warning.error.code, "viewport.frame-invalid");
  assert.equal(importArchivedViewport({ viewportFrame: { version: 99 } }).warning.error.code, "viewport.frame-invalid");
  assert.equal(importArchivedViewport({ viewportFrame: frame() }).warning.error.diagnostic.reason, "missing-camera");
});

test("unrepresentable cameras fail before a command commits and archived cameras recover with one warning", () => {
  const h = bridges();
  h.single.dispatch({ type: "viewport.set", viewport: camera, viewportFrame: frame() });
  const previous = h.single.readState();
  const invalid = { x: 1e308, y: 0, scale: 0.1 };
  assert.throws(() => h.single.dispatch({ type: "viewport.set", viewport: invalid }), { code: "viewport.frame-invalid" });
  assert.equal(h.single.readState(), previous);
  for (const payload of [
    { transform: invalid }, { transform: invalid, viewportFrame: frame() },
    { transform: { x: 0, y: 0, scale: Number.MIN_VALUE }, viewportFrame: frame() }
  ]) {
    const restored = importArchivedViewport(payload);
    assert.deepEqual(restored.viewport, { x: 0, y: 0, scale: 1 });
    assert.equal(restored.viewportFrame, null);
    assert.equal(restored.warning.code, "viewport.frame-invalid");
    assert.ok(restored.warning.error.stack);
  }
});

test("Single and Compare camera frames persist through existing snapshots without entering module workspaces or layout identity", () => {
  const h = bridges();
  h.state.currentSource = "module top; endmodule";
  const identity = createSingleWorkspaceIdentity(h.state);
  h.single.dispatch({ type: "viewport.set", viewport: camera, viewportFrame: frame() });
  assert.equal(createSingleWorkspaceIdentity(h.state), identity);
  h.state.compare.active = true;
  for (const side of ["left", "right"]) h.compare.dispatch(side, { type: "viewport.set", viewport: camera, viewportFrame: frame() });
  h.compare.setShowPath("left", { enabled: true, starts: ["cell:u"], ends: [] });
  const history = createViewHistoryEntry(h.state);
  const snapshot = decodeSessionSnapshot(encodeSessionSnapshot(createSessionSnapshot(h.state)));
  assert.deepEqual(snapshot.viewportFrame, frame());
  assert.deepEqual(history.viewportFrame, frame());
  for (const side of ["left", "right"]) {
    assert.deepEqual(history.compare.viewportFrames[side], frame());
    assert.deepEqual(snapshot.comparePathView.compare.viewportFrames[side], frame());
  }
  saveModuleWorkspace(h.state, "top");
  assert.equal(Object.hasOwn(h.state.moduleWorkspaces.get("top"), "viewportFrame"), false);
  assert.equal(Object.hasOwn(h.state.moduleWorkspaces.get("top"), "transform"), false);
  h.compare.dispatch("left", { type: "viewport.set", viewport: camera, viewportFrame: null });
  assert.equal(h.compare.readState("left").viewportFrame, null);
  assert.deepEqual(h.compare.readState("right").viewportFrame, frame());
  assert.deepEqual(h.single.readState().viewportFrame, frame());
});

test("existing Compare pair camera memory restores each reference beside its transform", () => {
  const h = bridges();
  h.state.compare.active = true;
  for (const side of ["left", "right"]) h.compare.dispatch(side, { type: "viewport.set", viewport: camera, viewportFrame: frame() });
  saveCompareWorkspace(h.state);
  for (const side of ["left", "right"]) h.compare.dispatch(side,
    { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null });
  assert.equal(restoreCompareWorkspace(h.state, "top", "peer", value => h.compare.importNavigation(value)), true);
  for (const side of ["left", "right"]) {
    assert.deepEqual(h.compare.readState(side).viewport, camera);
    assert.deepEqual(h.compare.readState(side).viewportFrame, frame());
  }
});

test("pending Fit references are retained in memory and omitted from Session camera metadata", () => {
  const h = bridges();
  h.state.compare.active = true;
  for (const side of ["left", "right"]) h.compare.dispatch(side,
    { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null });
  h.compare.setShowPath("left", { enabled: true, starts: ["cell:u"], ends: [] });
  const memory = createViewHistoryEntry(h.state), archived = createSessionSnapshot(h.state, memory);
  assert.equal(memory.viewportFrame, null);
  assert.deepEqual(memory.compare.viewportFrames, { left: null, right: null });
  assert.equal(Object.hasOwn(archived, "viewportFrame"), false);
  assert.equal(Object.hasOwn(archived, "transform"), false);
  assert.equal(Object.hasOwn(archived.comparePathView, "viewportFrame"), false);
  assert.equal(Object.hasOwn(archived.comparePathView, "transform"), false);
  assert.equal(Object.hasOwn(archived.comparePathView.compare, "viewportFrames"), false);
  assert.equal(Object.hasOwn(archived.comparePathView.compare, "transforms"), false);
});

test("archive cameras retain legacy transforms and pair saved references independently per Compare side", () => {
  const h = bridges();
  h.state.compare.active = true;
  h.single.importViewport({ transform: camera });
  h.compare.importViewport("left", { transform: camera });
  h.compare.dispatch("right", { type: "viewport.set", viewport: camera, viewportFrame: frame() });
  h.compare.setShowPath("left", { enabled: true, starts: ["cell:u"], ends: [] });
  const snapshot = decodeSessionSnapshot(encodeSessionSnapshot(createSessionSnapshot(h.state)));
  assert.deepEqual(snapshot.transform, camera);
  assert.equal(Object.hasOwn(snapshot, "viewportFrame"), false);
  assert.deepEqual(snapshot.comparePathView.compare.transforms, { left: camera, right: camera });
  assert.deepEqual(snapshot.comparePathView.compare.viewportFrames, { right: frame() });
  h.compare.dispatch("left", { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null });
  const mixed = decodeSessionSnapshot(encodeSessionSnapshot(createSessionSnapshot(h.state)));
  assert.deepEqual(mixed.comparePathView.compare.transforms, { right: camera });
  assert.deepEqual(mixed.comparePathView.compare.viewportFrames, { right: frame() });
  assert.deepEqual(importArchivedViewport({}), { viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null });
});
