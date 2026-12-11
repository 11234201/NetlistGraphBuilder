import assert from "node:assert/strict";
import test from "node:test";
import { loadProviderSnapshot } from "../../src/application/provider_snapshot_loader.js";
import { providerDesignToDocument } from "../../src/domains/netlist/provider_ir_adapter.js";
import { createMockDesign } from "../../tools/mock_eda_provider.mjs";

const scope = { designId: "mock-chip", sourceRevision: 1, moduleName: "leaf", rootModuleName: "top", occurrencePath: ["u0", "nested/u[0]"] };
const info = { designId: "mock-chip", sourceRevision: 1, topModules: ["top", "large"], moduleCount: 4,
  updatedAt: "2026-12-11T00:00:00Z" };
function fixture() {
  const modules = createMockDesign(1, 2, { nestedHierarchy: true }), before = JSON.stringify([...modules]);
  const calls = [];
  return { calls, modules, before, options: { info, scope, documentId: "snapshot:pair:A", toDocument: providerDesignToDocument,
    client: { async request(method, params) { calls.push({ method, params }); return modules.get(params.moduleName); } } } };
}
test("historical root closure preserves real metadata, canonical slash occurrence and independent document identity", async () => {
  const f = fixture(), result = await loadProviderSnapshot(f.options);
  assert.equal(result.document.documentId, "snapshot:pair:A"); assert.equal(result.document.sourceRevision, 1);
  assert.equal(result.document.model.provider.updatedAt, info.updatedAt);
  assert.deepEqual(result.document.model.modules.map(module => module.name), ["top", "child", "leaf"]);
  assert.deepEqual(result.scope, scope); assert.deepEqual(f.calls.map(row => row.params.revision), [1, 1, 1]);
  assert.ok(f.calls.every(row => row.method === "design.getModuleGraph"));
  assert.equal(JSON.stringify([...f.modules]), f.before);
});
test("mismatched metadata, unresolved occurrence and missing independent ID cannot produce a document", async () => {
  for (const change of [{ info: { ...info, sourceRevision: 2 } }, { info: { ...info, moduleCount: NaN } },
    { info: { ...info, moduleCount: undefined } }, { documentId: undefined },
    { scope: { ...scope, occurrencePath: ["u0", "nested", "u[0]"] } }, { scope: { ...scope, moduleName: "child" } }]) {
    const f = fixture(); let converted = 0;
    await assert.rejects(loadProviderSnapshot({ ...f.options, ...change, toDocument() { converted++; } }), { code: "provider.invalid-dto" });
    assert.equal(converted, 0);
  }
});
test("late cancellation and cumulative module budget retain source and never expose partial IR", async () => {
  const f = fixture(), controller = new AbortController(); let converted = 0;
  await assert.rejects(loadProviderSnapshot({ ...f.options, signal: controller.signal,
    client: { async request() { controller.abort(); return f.modules.get("top"); } }, toDocument() { converted++; } }), { name: "AbortError" });
  await assert.rejects(loadProviderSnapshot({ ...f.options, info: { ...info, moduleCount: 1 }, toDocument() { converted++; } }), { code: "provider.invalid-dto" });
  assert.equal(converted, 0); assert.equal(JSON.stringify([...f.modules]), f.before);
});
test("cancellation raised during conversion never resolves a late document", async () => {
  const f = fixture(), controller = new AbortController();
  await assert.rejects(loadProviderSnapshot({ ...f.options, signal: controller.signal,
    toDocument(...args) { const result = providerDesignToDocument(...args); controller.abort(); return result; } }), { name: "AbortError" });
});
