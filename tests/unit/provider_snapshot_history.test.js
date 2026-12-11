import assert from "node:assert/strict";
import test from "node:test";
import { snapshotFixture } from "../helpers/provider_snapshot_fixture.js";
import { createViewHistoryEntry, createViewHistory, pushViewHistory } from "../../src/app/viewHistory.js";
import { createCompareWorkspaceIdentity } from "../../src/app/workspace_identity.js";
import { saveCompareWorkspace, createCompareState } from "../../src/app/appState.js";

test("snapshot history stores only immutable source scopes and detached view state, without documents or clients", t => {
  const f = snapshotFixture(); t.after(f.dispose);
  const entry = createViewHistoryEntry(f.state, { kind: "compare" });
  assert.deepEqual(entry.compare.snapshotScopes.left, f.left.scope);
  assert.deepEqual(entry.compare.snapshotScopes.right, f.right.scope);
  assert.ok(Object.isFrozen(entry.compare.snapshotScopes.left.occurrencePath));
  assert.equal(entry.compare.sourceBindings, undefined); assert.equal(entry.compare.document, undefined);
  assert.equal(entry.compare.graphs, undefined);
  const history = pushViewHistory(createViewHistory(), entry);
  assert.deepEqual(history.entries[0].compare.snapshotScopes, entry.compare.snapshotScopes);
  assert.equal(JSON.stringify(history).includes('"providerGraphOverrides"'), false);
});
test("snapshot identity includes both real sources while independent snapshots ignore unrelated Single timing", t => {
  const f = snapshotFixture(); t.after(f.dispose);
  const original = createCompareWorkspaceIdentity(f.state);
  f.state.timing = { unrelatedSingleSta: true };
  assert.equal(createCompareWorkspaceIdentity(f.state), original);
  f.state.compare.sourceBindings = Object.freeze({ left: f.right.binding, right: f.left.binding });
  assert.notEqual(createCompareWorkspaceIdentity(f.state), original);
});
test("historical same-name overrides cannot pollute the ordinary module-pair cache", t => {
  const f = snapshotFixture(); t.after(f.dispose);
  f.state.compareWorkspaces ||= new Map();
  saveCompareWorkspace(f.state); assert.equal(f.state.compareWorkspaces.size, 0);
  f.state.compare = Object.assign(createCompareState(), { leftModuleName: "top", rightModuleName: "top" });
  saveCompareWorkspace(f.state); assert.equal(f.state.compareWorkspaces.size, 1);
});
