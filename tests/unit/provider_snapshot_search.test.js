import test from "node:test";
import assert from "node:assert/strict";
import { snapshotFixture } from "../helpers/provider_snapshot_fixture.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";
import { createCompareSearchNavigation } from "../../src/app/compare_search_navigation.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { buildDesignSearchIndex, designSearchWindow, searchDesignIndex } from "../../src/search/designSearch.js";
import { createProcessLog } from "../../src/app/processLog.js";

function fixture({ visible = true } = {}) {
  const f = snapshotFixture(), documents = { left: f.left.document, right: f.right.document }, logs = [], builds = [], selected = [], failures = {};
  const processLog = createProcessLog(), log = (level, phase, message, details) => { logs.push({ level, phase, message, details }); processLog.append({ level, phase, message, details }); };
  for (const side of ["left", "right"]) {
    f.state.compare[side + "ModuleName"] = "child";
    f.state.compare.occurrenceContexts[side] = { rootModuleName: "top", occurrencePath: ["u/0"] };
    const graph = buildWorkspaceGraph(f[side].child, { moduleLibrary: f[side].modules, occurrenceRootModuleName: "top", occurrencePath: ["u/0"] });
    f.state.compare.fullGraphs[side] = graph;
    f.state.compare.graphs[side] = visible ? graph : { ...graph, nodes: [], edges: [] };
  }
  f.state.compare.workspaceIdentity = "ready"; f.state.compare.focusedRootsSynchronized = false;
  const bridge = createCompareViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  const readContext = () => ({ active: true, document: f.state.document, documents,
    modules: { left: "child", right: "child" }, occurrences: f.state.compare.occurrenceContexts,
    graphs: f.state.compare.graphs, fullGraphs: f.state.compare.fullGraphs, syncRoots: false });
  const scope = createWorkbenchSearchScope({ readContext,
    readSideIndex(side) { if (failures[side]) throw failures[side]; return buildDesignSearchIndex(documents[side].model); }, logProcess: log });
  const navigation = createCompareSearchNavigation({ scope, readBridge: () => bridge,
    select(kind, name, focus, side) { selected.push({ side, name }); bridge.dispatch(side, { type: "selection.set", objectRef: bridge.objectRef(side, kind, name) }); },
    clearSelection() {}, rebuild: options => builds.push(options), commitFocus() {}, updateControls() {}, setStatus() {}, hideResults() {}, logProcess: log });
  const rows = () => scope.scopeSearchIndex(buildDesignSearchIndex(f.state.design));
  return { ...f, documents, scope, bridge, navigation, rows, logs, builds, selected, failures, processLog, readContext };
}

test("same-name snapshot modules search their own document index and preserve exact side revision/root/escaped path", () => {
  const f = fixture(), rows = f.rows(), hits = searchDesignIndex(rows, "tail");
  assert.deepEqual(hits.map(hit => [hit.side, hit.target.name]), [["left", "tail_left"], ["right", "tail_right"]]);
  assert.ok(!rows.some(row => row.target.name === "tail"), "the global Single index is not borrowed");
  for (const hit of hits) {
    assert.equal(hit.documentId, "snapshot:" + hit.side); assert.equal(hit.objectRef.documentId, hit.documentId);
    assert.equal(hit.sourceRevision, hit.side === "left" ? 1 : 2); assert.equal(hit.rootModuleName, "top");
    assert.deepEqual(hit.objectRef.occurrencePath, ["u/0"]); assert.ok(f.scope.accepts(hit));
    assert.equal(f.scope.readSearchGraph("child", hit.side), f.state.compare.graphs[hit.side]);
  }
  assert.equal(f.scope.readSearchGraph("child"), undefined, "an ambiguous canonical name requires a side");
  f.state.document = { documentId: "unrelated-hidden-Single", sourceRevision: 90 };
  assert.ok(f.scope.accepts(hits[0]), "hidden Single changes cannot rewrite pinned snapshot search scope"); f.dispose();
});

test("side document, revision, root, path and typed identity tampering are rejected and same-ID replacement invalidates old results", () => {
  const f = fixture(), hit = searchDesignIndex(f.rows(), "tail").find(hit => hit.side === "left");
  for (const extra of [{ documentId: "snapshot:right" }, { sourceRevision: 2 }, { rootModuleName: "child" },
    { occurrencePath: ["u", "0"] }, { objectRef: { ...hit.objectRef, documentId: "snapshot:right" } },
    { objectRef: { ...hit.objectRef, kind: "net" } }, { objectRef: { ...hit.objectRef, occurrencePath: ["u1"] } }])
    assert.equal(f.scope.accepts({ ...hit, ...extra }), false);
  f.documents.left = Object.freeze({ ...f.documents.left });
  assert.equal(f.scope.accepts(hit), false, "document identity changes invalidate an equal ID/revision snapshot"); f.dispose();
});

test("snapshot search locates and focuses only its typed side and failed candidates report that historical document once", () => {
  const visible = fixture(), hit = searchDesignIndex(visible.rows(), "tail").find(hit => hit.side === "right");
  assert.equal(visible.navigation.handle(hit), true);
  assert.deepEqual(visible.selected, [{ side: "right", name: "tail_right" }]);
  assert.equal(visible.bridge.readState("right").selectedObjectRef.documentId, "snapshot:right");
  assert.equal(visible.state.document.documentId, "doc"); visible.dispose();
  const f = fixture({ visible: false }), target = searchDesignIndex(f.rows(), "tail").find(hit => hit.side === "right");
  f.navigation.handle(target);
  assert.deepEqual(f.builds[0].focusCandidate.focusedRootNodeIds, { left: [], right: ["cell:tail_right"] });
  const error = new Error("snapshot candidate failed", { cause: new Error("original worker cause") });
  f.builds[0].onFailed(error); f.builds[0].onFailed(error);
  assert.equal(f.logs.length, 1); const details = f.logs[0].details;
  assert.equal(details.error, error); assert.equal(details.documentId, "snapshot:right"); assert.equal(details.documentRevision, 2);
  assert.equal(details.side, "right"); assert.deepEqual(details.occurrencePath, ["u/0"]);
  assert.match(f.processLog.toJsonLines(), /original worker cause/); f.dispose();
});

test("one side's indexing failure preserves peer results and logs its original error only once per document scope", () => {
  const f = fixture(), error = new Error("right snapshot index failed", { cause: new Error("index original cause") }); f.failures.right = error;
  const popup = f.scope.scopeSearchIndex([], { window: true });
  const healthy = designSearchWindow(popup.readIndex(), "tail");
  assert.equal(healthy.at(0).side, "left");
  assert.equal(healthy.length, 1);
  assert.equal(healthy.partial, true);
  assert.match(healthy.status, /Compare B structural index unavailable/);
  const missing = designSearchWindow(popup.readIndex(), "missing");
  assert.equal(missing.length, 0);
  assert.equal(missing.restartable, true);
  for (let count = 0; count < 2; count++) {
    const rows = f.rows(); assert.ok(rows.some(row => row.target.name === "tail_left")); assert.ok(rows.every(row => row.side === "left"));
  }
  assert.equal(f.logs.length, 1); assert.equal(f.logs[0].details.error, error); assert.equal(f.logs[0].details.documentId, "snapshot:right");
  assert.equal(f.logs[0].details.documentRevision, 2); assert.equal(f.logs[0].details.code, "search.compare-index-failed");
  assert.match(f.processLog.toJsonLines(), /index original cause/);
  delete f.failures.right;
  const recovered = designSearchWindow(popup.readIndex(), "tail");
  assert.equal(recovered.at(1).side, "right");
  assert.ok(!recovered.partial && !recovered.restartable);
  f.failures.right = error; f.rows(); assert.equal(f.logs.length, 2, "successful recovery permits the next real failure diagnostic");
  f.documents.right = Object.freeze({ ...f.documents.right, documentId: "snapshot:right:replacement" });
  assert.equal(popup.current(), false);
  f.rows(); assert.equal(f.logs.length, 3); f.dispose();
});

test("late failed search work is isolated from a newer occurrence or document and scope-query failure keeps its original exception", () => {
  const f = fixture({ visible: false }), hit = searchDesignIndex(f.rows(), "tail").find(hit => hit.side === "right");
  f.navigation.handle(hit); f.state.compare.occurrenceContexts.right = { rootModuleName: "top", occurrencePath: ["u1"] };
  f.builds[0].onFailed(new Error("old work failed")); assert.deepEqual(f.logs, []); assert.deepEqual(f.selected, []); f.dispose();
  const original = new Error("current side scope failed", { cause: new Error("scope cause") }), logs = [];
  const navigation = createCompareSearchNavigation({ scope: { snapshot() { throw original; } }, setStatus() {},
    logProcess(...args) { logs.push(args); } });
  navigation.handle(hit); navigation.handle(hit); assert.equal(logs.length, 1); assert.equal(logs[0][3].error, original);
  assert.equal(logs[0][3].documentId, "snapshot:right"); assert.equal(logs[0][3].documentRevision, 2);
});

test("ordinary Compare accepts a fresh legacy document summary with the same ID/revision while keeping typed side scope checks", () => {
  const graph = { moduleName: "same", nodes: [], edges: [] };
  const scope = createWorkbenchSearchScope({ readContext: () => ({ active: true, document: { documentId: "legacy", sourceRevision: 3 },
    modules: { left: "same", right: "same" }, graphs: { left: graph, right: graph } }) });
  const rows = scope.scopeSearchIndex([{ id: "cell:same:u", moduleName: "same", target: { kind: "cell", name: "u" } }]);
  assert.deepEqual(rows.map(row => row.side), ["left", "right"]); assert.ok(rows.every(row => scope.accepts(row)));
  assert.equal(scope.accepts({ ...rows[0], objectRef: { ...rows[0].objectRef, kind: "net" } }), false);
  assert.equal(scope.accepts({ ...rows[0], sourceRevision: 2 }), false);
  assert.equal(scope.accepts({ ...rows[0], rootModuleName: "foreign-root" }), false);
});
