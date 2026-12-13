import test from "node:test";
import assert from "node:assert/strict";
import { createMock1mProvider } from "../../tools/mock_1m_provider.mjs";
import { createProviderClient } from "../../src/platform/provider_client.js";

const token = "offline-procedural-test", scope = { designId: "soc-1m", revision: 1, rootModuleName: "top" };
const top = { ...scope, moduleName: "top", occurrencePath: [] };
const ref = canonicalId => ({ kind: "cell", canonicalId, escaped: false, displayName: canonicalId, moduleName: "top", occurrencePath: [], signalSpan: null });
const trace = { ...top, queryKind: "cone", roots: [ref("g100")], faninDepth: 3, fanoutDepth: 2, maxNodes: 16,
  crossHierarchy: false, requestId: "read" };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("1M procedural hierarchy counts only unit gates and SRAMs, plus separate hotspot", async t => {
  const mock = createMock1mProvider({ token });
  t.after(() => mock.close());
  const info = await mock.dispatch("design.getInfo", {});
  assert.equal(info.moduleCount, 533);
  const hierarchy = { ...scope, parentOccurrencePath: [], limit: 600, cursor: null };
  const page = await mock.dispatch("design.getHierarchy", { ...hierarchy, depth: 1 });
  assert.equal(page.nodes.length, 4);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 100000);
  const { nodes } = await mock.dispatch("design.getHierarchy", { ...hierarchy, depth: 3 });
  const units = nodes.filter(item => !item.childCount);
  assert.equal(units.length, 512);
  assert.equal(units.filter(item => item.leafCount === 2001).length, 220);
  assert.equal(units.reduce((sum, item) => sum + item.leafCount, 0), 1024000 + 220);
  const overview = await mock.dispatch("design.getModuleGraph", { ...top, includeLeafCells: false });
  assert.equal(overview.cells.length, 4);
  assert.equal(overview.connections[0].signal.kind, "concat");
  const unit = await mock.dispatch("design.getModuleGraph", { ...top, moduleName: "unit0",
    occurrencePath: units[0].canonicalPath, includeLeafCells: true });
  assert.equal(unit.cells.filter(item => item.blackbox).length, 1);
  assert.equal(unit.cells.find(item => item.escaped).displayName, "\\u_pipe[0]/reg#1 ");
  const result = await mock.dispatch("design.traceSubgraph", trace);
  assert.equal(result.module.nets.length, 7);
  assert.deepEqual(result.module.cells.map(cell => cell.canonicalId), ["g97", "g98", "g99", "g100", "g101", "g102"]);
  assert.deepEqual(await mock.dispatch("design.traceSubgraph", trace), result);
  await assert.rejects(mock.dispatch("design.traceSubgraph", { ...trace, roots: [ref("unknown")] }), { code: "OBJECT_NOT_FOUND" });
});

test("1M procedural bounded path, paging, snapshot isolation and write contention", async t => {
  const mock = createMock1mProvider({ token, passHoldMs: 20 });
  t.after(() => mock.close());
  const path = await mock.dispatch("design.traceSubgraph", { ...top, queryKind: "path", starts: [ref("g0")], ends: [ref("g199")],
    through: [ref("g80")], crossHierarchy: false, maxNodes: 256, requestId: "path" });
  assert.equal(path.module.cells.length, 200);
  const occurrencePath = ["u_cluster0", "u_tile0", "u_unit0"];
  const hierarchy = await mock.dispatch("design.traceSubgraph", { ...top, queryKind: "path", requestId: "across",
    starts: [{ ...ref("A"), kind: "port", signalSpan: { signalId: "A", left: 0, right: 0 } }],
    ends: [{ ...ref("g199"), occurrencePath, moduleName: "unit0" }], crossHierarchy: true, maxNodes: 256 });
  assert.equal(hierarchy.module.cells.length, 200);
  assert.deepEqual(hierarchy.module.cells.at(-1).sourceRef.occurrencePath, occurrencePath);
  const query = { ...scope, kinds: ["cell"], query: "g100", limit: 2, cursor: null, requestId: "search" };
  const first = await mock.dispatch("design.searchObjects", query);
  const next = await mock.dispatch("design.searchObjects", { ...query, cursor: first.nextCursor });
  assert.equal(first.truncated, true);
  assert.equal(next.items.length, 2);
  assert.notDeepEqual(first.items, next.items);
  const pass = mock.runPass();
  await assert.rejects(mock.dispatch("design.searchObjects", query), { code: "PROVIDER_BUSY" });
  assert.equal(await pass, 2);
  const start = { ...trace, roots: [ref("g0")] };
  for (const [revision, type] of [[1, "BUF"], [2, "INV"]]) {
    const result = await mock.dispatch("design.traceSubgraph", { ...start, revision });
    assert.equal(result.module.cells[0].type, type);
  }
  await assert.rejects(mock.dispatch("design.searchObjects", { ...query, revision: 3 }), { code: "STALE_REVISION" });
});

test("an aborted 1M trace cancels its actual upstream id and does not report a failure", async t => {
  const mock = createMock1mProvider({ token, traceDelayMs: 3000 });
  const { port } = await mock.listen();
  const logs = [];
  const client = createProviderClient({ fetch: (_, options) => fetch("http://127.0.0.1:" + port + "/rpc", options),
    headers: { authorization: "Bearer " + token }, logProcess: (...args) => logs.push(args) });
  t.after(() => { client.close(); return mock.close(); });
  const controller = new AbortController();
  const result = client.request("design.traceSubgraph", trace, { signal: controller.signal });
  for (let i = 0; i < 100 && !mock.requests().length; i++) await wait(10);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  for (let i = 0; i < 100 && mock.requests().length < 2; i++) await wait(10);
  assert.deepEqual(mock.requests().map(row => [row.method, row.requestId]),
    [["design.traceSubgraph", "read"], ["design.cancelRequest", "read"]]);
  assert.deepEqual(logs, []);
});
