import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteNetlistContext } from "../../src/app/remote_netlist_context.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { snapshotFixture } from "../helpers/provider_snapshot_fixture.js";

function fixture(options = {}) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY), listeners = [], logs = [];
  state.document = { documentId: "provider:chip", sourceRevision: 7 };
  state.design = { modules: [{ name: "top", cells: [] }, { name: "child", cells: [] }] };
  state.currentModule = state.design.modules[1];
  state.occurrenceContext = { rootModuleName: "top", occurrencePath: ["u/a[0]"] };
  const context = createRemoteNetlistContext(state, { subscribe(listener) { listeners.push(listener); return () => {}; } },
    { logProcess: (...args) => logs.push(args), ...options });
  return { state, context, port: context.providerPort, logs, notify: () => { for (const listener of listeners) listener({}); } };
}

test("live source facade projects canonical Single/Compare scope and preserves refresh camera without exposing app state", () => {
  const h = fixture();
  assert.deepEqual(h.port.readView(), { documentId: "provider:chip", sourceRevision: 7, moduleName: "child",
    rootModuleName: "top", occurrencePath: ["u/a[0]"], side: null, sessionId: "single:primary" });
  const view = h.port.readRefreshView(); view.occurrenceContext.occurrencePath.push("changed"); view.transform.x = 100;
  assert.deepEqual(h.state.occurrenceContext.occurrencePath, ["u/a[0]"]);
  assert.notEqual(h.state.transform.x, 100);
  h.state.compare.active = true; h.state.compare.activeSide = "right"; h.state.compare.rightModuleName = "child";
  h.state.compare.occurrenceContexts.right = { rootModuleName: "top", occurrencePath: ["u1"] };
  assert.equal(h.port.readView().side, "right"); assert.deepEqual(h.port.readView().occurrencePath, ["u1"]);
});

test("raw timing lookups isolate live scopes on Compare swap, exit and return to a definition", () => {
  const { context, state, port } = fixture();
  const provider = { designId: "chip", sourceRevision: 7 };
  state.document.model = { provider, modules: state.design.modules };
  const occurrence = path => ({ rootModuleName: "top", occurrencePath: path });
  const east = occurrence(["x/y"]), west = occurrence(["x", "y"]);
  const live = (scope, slack) => ({ records: [{ point: "Q", module: "child", slack }],
    providerBinding: { ...provider, moduleName: "child", ...scope, staRunId: "one", unit: "ns", corner: "tt", mode: "setup" } });
  state.occurrenceContext = east;
  state.timing = live(east, 3);
  Object.assign(state.compare, { active: true, leftModuleName: "child", rightModuleName: "child",
    graphs: { left: { moduleName: "child" }, right: { moduleName: "child" } },
    occurrenceContexts: { left: east, right: west } });
  assert.deepEqual(context.timing("Q", "left"), [], "a shared live report never supplies either pane");
  assert.deepEqual(port.readTimingViews().map(row => row.dataset), [state.timing, null, null]);
  state.compare.sideTiming = { left: live(east, -1), right: live(west, -2) };
  assert.equal(context.timing("Q", "left")[0].slack, -1);
  assert.equal(context.timing("Q", "right")[0].slack, -2);
  state.compare.occurrenceContexts = { left: west, right: east };
  assert.deepEqual(context.timing("Q", "left"), []);
  assert.deepEqual(context.timing("Q", "right"), []);
  state.compare.active = false;
  assert.equal(context.timing("Q")[0].slack, 3);
  state.occurrenceContext = null;
  assert.deepEqual(context.timing("Q"), []);
  state.timing = { records: [{ point: "Q", module: "child", slack: 8 }] };
  assert.equal(context.timing("Q")[0].slack, 8);
});

test("source replacement and foreign document changes dispose only the matching live owner", async () => {
  const h = fixture(); let first = 0, second = 0;
  const old = { documentId: "provider:chip", sourceRevision: 7, hierarchy: { kind: "provider-hierarchy" }, dispose: () => first++ };
  const release = h.port.installSource(old); assert.equal(h.context.readHierarchy(), old.hierarchy);
  const next = { ...old, dispose: () => second++ }; h.port.installSource(next); release();
  assert.equal(first, 1); assert.equal(h.context.readHierarchy(), next.hierarchy);
  h.state.document = { documentId: "file", sourceRevision: 1 }; h.notify(); await Promise.resolve();
  assert.equal(second, 1); assert.notEqual(h.context.readHierarchy(), next.hierarchy);
  assert.deepEqual(h.logs, []);
});

test("hierarchy UI refresh failure cannot prevent source installation, removal or original diagnostic capture", () => {
  const original = new Error("tree refresh failed", { cause: new Error("DOM failure") });
  const h = fixture({ refreshHierarchy() { throw original; } });
  const source = { documentId: "provider:chip", sourceRevision: 7, hierarchy: { kind: "provider-hierarchy" }, dispose() {} };
  const remove = h.port.installSource(source); assert.equal(h.context.readHierarchy(), source.hierarchy);
  assert.equal(h.logs[0][3].error, original); assert.equal(h.logs[0][3].operation, "provider.hierarchy.ui");
  assert.equal(h.logs[0][3].documentId, "provider:chip");
  assert.doesNotThrow(remove); assert.notEqual(h.context.readHierarchy(), source.hierarchy);
});

test("snapshot side scopes and timing remain independent while live revision invalidation only sees its original Single source", () => {
  const f = snapshotFixture(); f.state.timing = { records: [{ point: "x", slack: -7 }] };
  f.state.compare.sideTiming.left = { records: [{ point: "x", slack: -1 }] };
  f.state.compare.sideTiming.right = { records: [{ point: "x", slack: 2 }] };
  const context = createRemoteNetlistContext(f.state, { subscribe() {} });
  assert.equal(context.providerPort.readSource(), f.state.document);
  for (const [side, revision] of [["left", 1], ["right", 2]]) {
    f.state.compare.activeSide = side;
    const view = context.providerPort.readView(), remote = context.readNetlist();
    assert.equal(view.documentId, "snapshot:" + side); assert.equal(view.sourceRevision, revision); assert.equal(view.moduleName, "top");
    assert.equal(remote.documentId, view.documentId); assert.equal(remote.sourceRevision, revision); assert.equal(remote.activeSide, side === "left" ? "A" : "B");
    assert.equal(context.timing("x", side)[0].slack, side === "left" ? -1 : 2);
    assert.equal(context.readHierarchy(), context.readHierarchy(), "immutable snapshot hierarchy stays stable across view notifications");
  }
  assert.deepEqual(context.providerPort.readTimingViews().map(view => view.documentId), ["doc"]);
  f.state.compare.sideTiming.left = null;
  assert.deepEqual(context.timing("x", "left"), [], "missing historical timing cannot borrow Single metrics");
  f.state.transform = { x: 11, y: 12, scale: 2 }; f.state.compare.transforms = { left: { x: 90, y: 80, scale: 4 }, right: { x: 70, y: 60, scale: 3 } };
  f.state.compare.activeSide = "left";
  assert.deepEqual(context.providerPort.readRefreshView().transform, f.state.transform, "live refresh retains the original Single camera");
  f.state.compare.active = false;
  assert.equal(context.readNetlist().documentId, "doc"); assert.equal(context.providerPort.readView().sourceRevision, 7); f.dispose();
});

test("snapshot attachment passes only its explicit arguments and preserves an original callback failure", () => {
  const error = new Error("snapshot UI failed", { cause: new Error("original attachment cause") }), calls = [];
  const h = fixture({ attachSnapshots(...args) { calls.push(args); throw error; } });
  const inputs = { capabilities: { revisionSnapshots: true } };
  assert.throws(() => h.port.attachSnapshots(inputs), value => value === error);
  assert.deepEqual(calls, [[inputs]]); assert.deepEqual(h.logs, []);
});

test("managed Provider source scope is exact for an explicitly queried inactive Compare side", () => {
  const f = snapshotFixture();
  const context = createRemoteNetlistContext(f.state, { subscribe() {} });
  f.state.compare.activeSide = "right";
  const left = context.readNetlist("left"), right = context.readNetlist("right");
  assert.equal(left.activeSide, "A"); assert.equal(right.activeSide, "B");
  assert.deepEqual(left.providerScope, { designId: "chip", sourceRevision: 1,
    moduleName: "top", rootModuleName: "top", occurrencePath: [] });
  assert.equal(left.documentId, "snapshot:left");
  assert.equal(right.providerScope.sourceRevision, 2);
  const selectedObjectRef = { documentId: "snapshot:left", unitId: "top", kind: "cell", localId: f.left.module.cells[0].instance };
  const session = { sessionId: "compare:left", documentId: "snapshot:left", unitId: "top", selectedObjectRef };
  const reference = context.providerPort.readSelectionSource(session);
  assert.equal(reference.canonicalId, selectedObjectRef.localId);
  assert.equal(reference.kind, "cell");
  assert.equal(context.providerPort.readSelectionSource({ ...session, selectedObjectRef: { ...selectedObjectRef, kind: "wiring" } }), null);
  left.providerScope.occurrencePath.push("foreign");
  assert.deepEqual(context.readNetlist("left").providerScope.occurrencePath, []);
  const ordinary = fixture();
  assert.equal(ordinary.context.readNetlist().providerScope, null, "documentId spelling is never used as Provider proof");
  f.dispose();
});
