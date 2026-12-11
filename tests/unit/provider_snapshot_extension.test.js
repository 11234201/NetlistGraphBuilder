import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDER_METHODS, ProviderDtoError, normalizeProviderParams } from "../../src/contracts/data_provider.js";
import { ProviderSnapshotError } from "../../src/contracts/provider_snapshot.js";
import { PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL as protocol, PROVIDER_SNAPSHOT_EXTENSION_METHODS as methods,
  PROVIDER_SNAPSHOT_EXTENSION_SCHEMAS as schemas, normalizeSnapshotExtensionParams as params,
  normalizeSnapshotExtensionResult as result, normalizeSnapshotExtensionRequest as request,
  normalizeSnapshotExtensionResponse as response, validateSnapshotExtensionScope as validateScope } from "../../src/contracts/provider_snapshot_extension.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";

const scope = revision => ({ designId: "chip", sourceRevision: revision, moduleName: "top", rootModuleName: "top", occurrencePath: [] });
const info = revision => ({ designId: "chip", sourceRevision: revision, topModules: [revision === 1 ? "old_top" : "new_top"], moduleCount: revision + 1,
  updatedAt: `2026-12-11T00:00:0${revision}Z` });
const catalogue = () => ({ protocol, designId: "chip", currentRevision: 2, snapshots: [{ info: info(1), sourcePass: "read" },
  { info: info(2), sourcePass: "opt", derivation: ["hierarchy", "proc"], rawProcessCount: 0 }], truncated: false, nextCursor: null });
const mapping = () => ({ protocol, mapping: { version: 1, from: scope(1), to: scope(2), groups: [] } });

test("snapshot extension has its own version and complete frozen schemas without changing the core method set", () => {
  assert.equal(protocol, "ngb-provider-snapshots/1.0"); assert.equal(methods.length, 2);
  for (const method of methods) {
    assert.ok(schemas.params[method] && schemas.results[method] && schemas.requests[method] && schemas.responses[method]);
    assert.equal(PROVIDER_METHODS.includes(method), false); assert.ok(Object.isFrozen(schemas.responses[method]));
  }
  assert.throws(() => normalizeProviderParams("design.listRevisions", {}), ProviderDtoError);
});

test("historical records preserve their own getInfo metadata and immutable source-pass evidence", () => {
  const input = catalogue(), normalized = result("design.listRevisions", input);
  assert.equal(normalized.snapshots[0].info.topModules[0], "old_top");
  assert.equal(normalized.snapshots[0].info.moduleCount, 2);
  assert.equal(normalized.snapshots[0].info.updatedAt, info(1).updatedAt);
  input.snapshots[0].info.topModules[0] = "mutated";
  assert.equal(normalized.snapshots[0].info.topModules[0], "old_top");
  assert.ok(Object.isFrozen(normalized.snapshots[1].derivation));
});

test("bounded list and explicit mapping scopes roundtrip through independent JSON-RPC envelopes", () => {
  const queries = { "design.listRevisions": { designId: "chip", limit: 2, cursor: null },
    "design.getRevisionMapping": { from: scope(1), to: scope(2) } };
  for (const method of methods) {
    assert.deepEqual(params(method, queries[method]), queries[method]);
    assert.deepEqual(request({ jsonrpc: "2.0", id: "snapshot-1", method, params: queries[method] }).params, queries[method]);
    const body = method === "design.listRevisions" ? catalogue() : mapping();
    const normalized = response(method, { jsonrpc: "2.0", id: "snapshot-1", result: body });
    validateScope(method, queries[method], normalized.result);
    assert.deepEqual(normalized.result, body);
  }
  assert.throws(() => params("design.listRevisions", { designId: "chip", limit: 129, cursor: null }), ProviderSnapshotError);
  assert.throws(() => params("design.getRevisionMapping", { from: scope(1), to: { ...scope(2), designId: "other" } }), ProviderSnapshotError);
});

test("duplicate, future or wrong-design historical metadata and inconsistent paging are rejected", () => {
  for (const damage of [value => { value.snapshots[1].info = info(1); }, value => { value.snapshots[1].info.sourceRevision = 3; },
    value => { value.snapshots[0].info.designId = "other"; }, value => { value.truncated = true; },
    value => { value.protocol = "ngb-provider-snapshots/2.0"; }]) {
    const value = catalogue(); damage(value); assert.throws(() => result("design.listRevisions", value));
  }
  assert.throws(() => validateScope("design.listRevisions", { designId: "chip", limit: 1, cursor: null }, result("design.listRevisions", catalogue())), ProviderDtoError);
  assert.throws(() => validateScope("design.getRevisionMapping", { from: scope(1), to: scope(1) }, result("design.getRevisionMapping", mapping())), ProviderDtoError);
});

test("mapping replies require a real versioned mapping record and common error envelopes stay compatible", () => {
  assert.throws(() => result("design.getRevisionMapping", { protocol, mapping: JSON.stringify(mapping().mapping) }), ProviderSnapshotError);
  assert.throws(() => result("design.getRevisionMapping", { ...mapping(), protocol: "unsupported" }), ProviderSnapshotError);
  assert.deepEqual(response("design.listRevisions", { jsonrpc: "2.0", id: null, error: {
    code: -32005, message: "Snapshot is unavailable", data: { code: "STALE_REVISION" } } }).error.data, { code: "STALE_REVISION" });
  assert.throws(() => response("design.listRevisions", { jsonrpc: "2.0", id: 1, result: catalogue(), error: { code: -32603, message: "bad" } }), ProviderSnapshotError);
});

test("snapshot JSON errors reuse safe original exception snapshots and cannot smuggle forged frames", () => {
  const parse = JSON.parse, original = new SyntaxError("PRIVATE_SNAPSHOT_BODY\n    at PRIVATE_SNAPSHOT_TOKEN");
  original.stack = "SyntaxError: PRIVATE_SNAPSHOT_BODY\n    at PRIVATE_SNAPSHOT_TOKEN";
  let error;
  try { JSON.parse = () => { throw original; }; result("design.listRevisions", "bad JSON"); }
  catch (failure) { error = failure; }
  finally { JSON.parse = parse; }
  assert.equal(error.cause, original);
  const jsonl = JSON.stringify(sanitizeLogDetails({ operation: "provider.snapshot.list", error }));
  assert.doesNotMatch(jsonl, /PRIVATE_SNAPSHOT_BODY|PRIVATE_SNAPSHOT_TOKEN/); assert.match(jsonl, /normalizeSnapshotExtensionResult/);
});

test("snapshot budgets precede enumeration and metadata arrays/accessors remain closed data", () => {
  let enumerated = 0, getters = 0;
  const value = catalogue(); value.snapshots = new Proxy(new Array(129), { ownKeys() { enumerated++; throw new Error("must not enumerate"); } });
  assert.throws(() => result("design.listRevisions", value), ProviderSnapshotError); assert.equal(enumerated, 0);
  const other = catalogue(); Object.defineProperty(other.snapshots[0], "info", { get() { getters++; return info(1); }, enumerable: true });
  assert.throws(() => result("design.listRevisions", other), ProviderSnapshotError); assert.equal(getters, 0);
  assert.throws(() => result("design.listRevisions", catalogue(), { limits: { maxTotalCharacters: 5 } }), ProviderSnapshotError);
  assert.throws(() => params("design.listRevisions", " ".repeat(4), { limits: { maxJsonBytes: 3 } }), /JSON byte budget/);
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  assert.throws(() => result("design.getRevisionMapping", { protocol, mapping: revoked.proxy }),
    error => error instanceof ProviderSnapshotError && error.cause instanceof TypeError);
});
