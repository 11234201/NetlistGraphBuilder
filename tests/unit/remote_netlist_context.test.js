import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteNetlistContext } from "../../src/app/remote_netlist_context.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";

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
