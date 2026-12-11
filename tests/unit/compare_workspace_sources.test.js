import assert from "node:assert/strict";
import test from "node:test";
import { createCompareWorkspaceSources } from "../../src/app/compare_workspace_sources.js";
const left = { document: { documentId: "snapshot:A", sourceRevision: 1 }, modules: [{ name: "top" }], sourceIdentity: "before", pinned: true };
const right = { document: { documentId: "snapshot:B", sourceRevision: 2 }, modules: [{ name: "top" }], sourceIdentity: "after", pinned: true };
test("same-name snapshot computation receives each side's own document, source revision and module library", () => {
  const projection = createCompareWorkspaceSources(side => side === "left" ? left : right), options = projection.options();
  assert.equal(options.sideDocuments.left, left.document); assert.equal(options.sideDocuments.right, right.document);
  assert.equal(options.sideModuleLibraries.right, right.modules); assert.equal(options.independentTiming, true);
  assert.deepEqual(options.sideArtifactIdentities.right, { documentId: "snapshot:B", sourceRevision: 2, sourceIdentity: "after" });
});
test("diagnostics keep independent source context and cannot borrow Single timing for an untimed pinned side", () => {
  const projection = createCompareWorkspaceSources(side => side === "left" ? left : right), calls = [];
  const workspace = { fullGraphs: { left: { id: "A" }, right: { id: "B" } }, graphs: { left: {}, right: {} } };
  projection.report({ workspace, compare: { sideTiming: { left: { id: "old-sta" }, right: null } }, sharedTiming: { id: "single" },
    reportTiming: (_log, graph, timing, context) => calls.push({ graph, timing, context }), reportCells() {}, requestId: 7, provider: "native-layered" });
  assert.equal(calls[0].context.document, left.document); assert.equal(calls[1].context.document, right.document);
  assert.equal(calls[1].timing, null); assert.equal(calls[1].context.side, "right");
  assert.equal(calls[1].context.requestId, 7);
});
test("ordinary Compare retains the existing shared timing fallback", () => {
  const source = { ...left, pinned: false }, shared = { id: "shared-sta" }, values = [];
  const projection = createCompareWorkspaceSources(() => source);
  assert.equal(projection.options().independentTiming, false);
  projection.report({ workspace: { fullGraphs: {}, graphs: {} }, compare: { sideTiming: {} }, sharedTiming: shared,
    reportTiming: (_log, _graph, timing) => values.push(timing), reportCells() {} });
  assert.deepEqual(values, [shared, shared]);
});
