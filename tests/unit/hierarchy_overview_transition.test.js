import assert from "node:assert/strict";
import test from "node:test";
import { createHierarchyOverviewTransition } from "../../src/app/hierarchy_overview_transition.js";
import { resolveCompareWorkspaceInputs } from "../../src/app/compareWorkspace.js";

function setup(compare) {
  const scope = {
    compare, documentId: "document",
    modes: { single: "search-first", left: null, right: null },
    modules: { single: "top", left: "top", right: "peer" }
  };
  const counts = { single: 2, left: 2, right: 2 };
  const calls = [];
  let pending;
  const open = createHierarchyOverviewTransition({
    readScope: () => scope, readCount: side => counts[side || "single"],
    commitSide: (side, viewport) => calls.push({ side, viewport }),
    renderSingle: options => { pending = options; }, renderCompare: options => { pending = options; },
    runHistory: (metadata, run) => { calls.push(metadata.affectedSessionIds); return run(); },
    updateControls: () => calls.push("updated"),
    logProcess: (...args) => calls.push(args)
  });
  return { scope, counts, calls, open, current: () => pending };
}

test("Hierarchy Overview waits for its Single candidate and rejects unsupported modules before a transaction", async () => {
  const model = setup(false);
  model.counts.single = 0;
  assert.throws(() => model.open(), { code: "UNSUPPORTED_FOR_MODULE" });
  assert.deepEqual(model.calls, []);
  model.counts.single = 1;
  const receipt = model.open();
  const { navigationCandidate, onRendered } = model.current();
  assert.deepEqual(navigationCandidate.prepareInput({ viewMode: "search-first", showPath: true }), {
    viewMode: "hierarchy-overview", showPath: null
  });
  assert.deepEqual(model.calls, [["single:primary"]]);
  navigationCandidate.commit();
  onRendered("graph");
  assert.equal(await receipt, "graph");
  assert.deepEqual(model.calls, [["single:primary"], { side: null, viewport: { x: 0, y: 0, scale: 1 } }, "updated"]);
});

test("Compare Overview scopes validation, render failures, and stale candidates", async () => {
  const model = setup(true);
  model.counts.right = 0;
  assert.throws(() => model.open(), { code: "UNSUPPORTED_FOR_MODULE" });
  const receipt = model.open("left");
  const { overviewCandidate, onFailed: staleFailure } = model.current();
  assert.deepEqual(overviewCandidate.sides, ["left"]);
  assert.deepEqual(model.calls, [["compare:left"]]);
  assert.ok(overviewCandidate.isCurrent());
  model.scope.modules = { ...model.scope.modules, left: "different" };
  assert.ok(!overviewCandidate.isCurrent());
  const error = Object.assign(new Error("Cannot mount the candidate"), { code: "test.mount-failed" });
  staleFailure(error);
  await assert.rejects(receipt, { name: "AbortError" });
  assert.deepEqual(model.calls, [["compare:left"]]);
  const failed = model.open("left");
  const { onFailed } = model.current();
  onFailed(error);
  onFailed(error);
  await assert.rejects(failed, candidate => candidate === error);
  const diagnostic = model.calls[2][3];
  assert.equal(diagnostic.error, error);
  assert.equal(diagnostic.operation, "hierarchy.overview");
  assert.equal(diagnostic.code, "test.mount-failed");
  assert.deepEqual(diagnostic.sides, ["left"]);
  assert.deepEqual(diagnostic.modules, ["different"]);
  assert.equal(model.calls.length, 3);
});

test("Compare workspace mode selects Overview ahead of old root and output heuristics", () => {
  const result = resolveCompareWorkspaceInputs({
    leftModule: {}, rightModule: {}, fullGraphs: { left: { nodes: [] }, right: { nodes: [] } },
    focusedRootNodeIds: { left: ["cell:x"], right: ["cell:y"] },
    outputName: "result", viewModes: { left: "hierarchy-overview" }
  });
  assert.deepEqual(result.left, { viewMode: "hierarchy-overview" });
  assert.equal(result.right.viewMode, "focused");
  assert.deepEqual(result.right.focusedRootNodeIds, ["cell:y"]);
});

test("Hierarchy Overview can replace an active path over the same base view without replacing its peer", async () => {
  const model = setup(true);
  model.scope.modes = { left: "hierarchy-overview", right: "hierarchy-overview" };
  assert.equal(model.open(), undefined);
  model.scope.overlaid = { right: true };
  const receipt = model.open();
  const { overviewCandidate, onCommitted } = model.current();
  assert.deepEqual(overviewCandidate.sides, ["right"]);
  overviewCandidate.commit();
  onCommitted();
  await receipt;
  assert.deepEqual(model.calls, [["compare:right"], { side: "right", viewport: { x: 0, y: 0, scale: 1 } }, "updated"]);
});
