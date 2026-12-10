import assert from "node:assert/strict";
import test from "node:test";
import { createHierarchyOverviewFocus } from "../../src/app/hierarchy_overview_focus.js";

function fixture(side = null) {
  const graph = { moduleName: "top" };
  const edge = { net: "overview-edge", overviewSummary: { glueCellSampleIds: ["cell:x", "cell:y"] } };
  const scope = {
    graph, selectedName: edge.net, documentId: "doc", documentRevision: 7, unitId: "top",
    sessionId: side ? `compare:${side}` : "single:primary",
    focusedRootNodeIds: { left: [], right: ["cell:peer"] },
    activeFocusedRootNodeId: { left: null, right: "cell:peer" },
    fullGraph: { nodes: ["y", "x"].map(instance => ({ id: `cell:${instance}`, kind: "cell",
      ref: { instance, occurrencePath: ["top_occurrence"] } })) }
  };
  const calls = { dispatch: [], history: [], candidates: [], logs: [], statuses: [] };
  const focus = createHierarchyOverviewFocus({
    readScope: () => scope,
    dispatch: (...args) => { calls.dispatch.push(args); return {}; },
    runHistory: (metadata, run) => { calls.history.push(metadata); return run(); },
    renderSingle: options => calls.candidates.push(options),
    renderCompare: options => calls.candidates.push(options),
    logProcess: (...args) => calls.logs.push(args),
    setStatus: message => calls.statuses.push(message)
  });
  return { calls, scope, open: () => focus(edge, side, graph) };
}

test("glue focus replaces its roots and selection after candidate mount inside one history entry", async () => {
  const { calls, open } = fixture();
  const pending = open();
  assert.deepEqual(calls.history, [{ label: "Focus glue logic", affectedSessionIds: ["single:primary"] }]);
  assert.deepEqual(calls.dispatch, []);
  const [{ navigationCandidate, onRendered }] = calls.candidates;
  assert.deepEqual(navigationCandidate.prepareInput({ showPath: true }), { viewMode: "focused",
    focusedRootNodeIds: ["cell:x", "cell:y"], activeFocusedRootNodeId: "cell:x", showPath: null });
  navigationCandidate.commit();
  onRendered();
  await pending;
  const [[side, focus], [, selection], [, viewport]] = calls.dispatch;
  assert.equal(side, null);
  assert.equal(focus.type, "focus.replace");
  assert.deepEqual(focus.objectRefs.map(ref => ref.localId), ["x", "y"]);
  assert.deepEqual(focus.activeObjectRef.occurrencePath, ["top_occurrence"]);
  assert.deepEqual(selection, { type: "selection.set", objectRef: focus.activeObjectRef });
  assert.deepEqual(viewport, { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null });
});

test("Compare glue focus stages its side and records a failed mount without moving the peer", async () => {
  const { calls, open } = fixture("left");
  const pending = open();
  const [candidate] = calls.candidates;
  assert.deepEqual(candidate.focusCandidate.sides, ["left"]);
  assert.equal(candidate.focusCandidate.retainPeer, true);
  assert.deepEqual(candidate.focusCandidate.focusedRootNodeIds, { left: ["cell:x", "cell:y"], right: ["cell:peer"] });
  const failure = Object.assign(new Error("Mount failed", { cause: new Error("SVG builder failed") }), { code: "test.mount" });
  candidate.onFailed(failure);
  await pending;
  assert.deepEqual(calls.dispatch, []);
  const [[level, phase, , details]] = calls.logs;
  assert.equal(level, "error");
  assert.equal(phase, "navigation");
  assert.deepEqual(details, { operation: "hierarchy.overview.focus-glue", code: "test.mount", error: failure,
    documentId: "doc", documentRevision: 7, moduleName: "top", requestId: 1, sessionId: "compare:left",
    side: "left", view: "compare", outcome: "kept-current-view" });
  assert.match(calls.statuses[0], /Mount failed/);
});

test("superseded glue focus commits nothing and keeps failures out of the new document log", async () => {
  const { calls, scope, open } = fixture("left");
  const first = open();
  const firstCandidate = calls.candidates[0];
  const second = open();
  const secondCandidate = calls.candidates[1];
  firstCandidate.commitPath();
  firstCandidate.onFailed(new Error("Previous layout failed"));
  scope.documentRevision++;
  secondCandidate.commitPath();
  secondCandidate.onCancelled();
  await Promise.all([first, second]);
  assert.deepEqual(calls.dispatch, []);
  assert.deepEqual(calls.logs, []);
  assert.deepEqual(calls.statuses, []);
});
