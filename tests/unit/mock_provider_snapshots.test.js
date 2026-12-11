import assert from "node:assert/strict";
import test from "node:test";
import { createMockEdaProvider } from "../../tools/mock_eda_provider.mjs";
import { createProviderClient, wasProviderRequestReported } from "../../src/platform/provider_client.js";
import { PROVIDER_SNAPSHOT_EXTENSION_CODEC, normalizeSnapshotExtensionResult } from "../../src/contracts/provider_snapshot_extension.js";
import { compareMappedModules } from "../../src/domains/netlist/mapping_compare.js";
import { providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";

const token = "PRIVATE_MOCK_SNAPSHOT_TOKEN", designId = "mock-chip";
const scope = sourceRevision => ({ designId, sourceRevision, moduleName: "mapping_top", rootModuleName: "mapping_top", occurrencePath: [] });
const query = { designId, limit: 1, cursor: null };

test("Mock snapshot extension is opt-in and historical metadata uses each real retained model", async t => {
  const normal = createMockEdaProvider({ token, largeNodeCount: 2 }), provider = createMockEdaProvider({ token, largeNodeCount: 2, mappingFixture: true });
  t.after(() => normal.close()); t.after(() => provider.close());
  assert.equal((await normal.dispatch("design.getInfo", {})).moduleCount, 3);
  assert.equal((await normal.dispatch("provider.getCapabilities", {})).capabilities.includes("revisionSnapshots"), false);
  await assert.rejects(normal.dispatch("design.listRevisions", query), { code: "OBJECT_NOT_FOUND" });
  const initial = await provider.dispatch("design.listRevisions", query);
  assert.deepEqual(initial.snapshots.map(row => row.info.sourceRevision), [1]); assert.equal(initial.truncated, false);
  assert.deepEqual(initial.snapshots[0].info.topModules, ["top", "large", "mapping_top"]);
  assert.equal(initial.snapshots[0].info.moduleCount, 4);
  provider.advanceRevision();
  const first = await provider.dispatch("design.listRevisions", query);
  assert.equal(first.currentRevision, 2); assert.equal(first.truncated, true);
  const second = await provider.dispatch("design.listRevisions", { ...query, cursor: first.nextCursor });
  assert.deepEqual([first.snapshots[0].info.sourceRevision, second.snapshots[0].info.sourceRevision], [1, 2]);
  assert.notEqual(first.snapshots[0].info.updatedAt, second.snapshots[0].info.updatedAt);
  assert.equal(second.truncated, false); assert.ok(Object.isFrozen(second.snapshots[0].info));
});

test("Mock typed mapping RPC feeds real five-class comparison and reverse or same-revision scopes", async t => {
  const provider = createMockEdaProvider({ token, largeNodeCount: 2, mappingFixture: true }); t.after(() => provider.close()); provider.advanceRevision();
  const graphs = await Promise.all([1, 2].map(revision => provider.dispatch("design.getModuleGraph", {
    designId, revision, moduleName: "mapping_top", rootModuleName: "mapping_top", occurrencePath: [], includeLeafCells: true
  })));
  const from = scope(1), to = scope(2), result = await provider.dispatch("design.getRevisionMapping", { from, to });
  const leftModule = providerModuleToIr(graphs[0]), rightModule = providerModuleToIr(graphs[1]);
  const compared = compareMappedModules({ leftModule, rightModule,
    leftGraph: buildWorkspaceGraph(leftModule), rightGraph: buildWorkspaceGraph(rightModule), from, to, cellMapping: result.mapping });
  for (const change of ["added", "removed", "replaced", "rewired", "restructured"]) assert.equal(compared.mapping.changes[change].length, 1, change);
  assert.equal(compared.mapping.source, "provider"); assert.deepEqual(compared.mapping.diagnostics, []);
  const reverse = await provider.dispatch("design.getRevisionMapping", { from: to, to: from });
  assert.equal(reverse.mapping.groups.find(group => group.id === "added").change, "removed");
  const same = await provider.dispatch("design.getRevisionMapping", { from, to: from });
  assert.equal(same.mapping.groups.length, 6);
});

test("Mock catalogue cursors and mapping scopes fail safely for wrong, future or unrelated roots", async t => {
  const provider = createMockEdaProvider({ token, largeNodeCount: 2, mappingFixture: true }); t.after(() => provider.close());
  await assert.rejects(provider.dispatch("design.getRevisionMapping", { from: scope(1), to: scope(2) }), { code: "STALE_REVISION" });
  provider.advanceRevision();
  for (const cursor of ["PRIVATE_NETLIST_SENTINEL", "2.999999", "2.-1", "2.1e0"]) {
    await assert.rejects(provider.dispatch("design.listRevisions", { ...query, cursor }), error => error.code === "OBJECT_NOT_FOUND" && !error.message.includes(cursor));
  }
  await assert.rejects(provider.dispatch("design.listRevisions", { ...query, cursor: "1.1" }), { code: "STALE_REVISION" });
  for (const changed of [{ rootModuleName: "top" }, { occurrencePath: ["missing"] }, { designId: "other" }])
    await assert.rejects(provider.dispatch("design.getRevisionMapping", { from: { ...scope(1), ...changed }, to: { ...scope(2), ...(changed.designId ? changed : {}) } }));
});

test("Mock authenticated HTTP extensions preserve cancellation, warning diagnostics and recovery", async t => {
  const logs = [], provider = createMockEdaProvider({ token, largeNodeCount: 2, mappingFixture: true, testControls: true });
  const address = await provider.listen(); t.after(() => provider.close()); provider.advanceRevision();
  const base = `http://127.0.0.1:${address.port}`, headers = { authorization: `Bearer ${token}` };
  const client = createProviderClient({ endpoint: "/rpc", headers, codecs: [PROVIDER_SNAPSHOT_EXTENSION_CODEC],
    fetch: (url, init) => fetch(base + url, init), logProcess: (...args) => logs.push(args) }); t.after(() => client.close());
  const listing = await client.request("design.listRevisions", query);
  assert.equal(listing.currentRevision, 2); normalizeSnapshotExtensionResult("design.listRevisions", listing);
  const unauthorized = await fetch(base + "/rpc", { method: "POST", body: "{}" }); assert.equal(unauthorized.status, 401);
  const control = value => fetch(base + "/test/control", { method: "POST", headers, body: JSON.stringify(value) });
  await control({ action: "mode", mode: "slow", method: "design.getRevisionMapping", delayMs: 2000 });
  const controller = new AbortController(), pending = client.request("design.getRevisionMapping", { from: scope(1), to: scope(2) }, { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 20)); controller.abort(); await assert.rejects(pending, { code: "CANCELLED" });
  await control({ action: "mode", mode: "busy", method: "design.getRevisionMapping" });
  let original;
  await assert.rejects(client.request("design.getRevisionMapping", { from: scope(1), to: scope(2) }), error => { original = error; return error.code === "provider.busy"; });
  assert.equal(wasProviderRequestReported(original), true); assert.equal(logs.length, 1); assert.equal(logs[0][0], "warning"); assert.equal(logs[0][3].error, original);
  await control({ action: "mode", mode: "normal" });
  assert.equal((await client.request("design.getRevisionMapping", { from: scope(1), to: scope(2) })).mapping.groups.length, 6);
  assert.equal(logs.length, 1);
});
