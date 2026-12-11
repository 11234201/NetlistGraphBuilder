import test from "node:test";
import assert from "node:assert/strict";
import { readNetlistViewSource } from "../../src/app/compare_source_scope.js";
import { snapshotFixture } from "../helpers/provider_snapshot_fixture.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createProviderSourceSnapshotQuery } from "../../src/app/provider_source_snapshot.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";

test("each Compare side reads its immutable document/library while Single retains its exact source and canonical module names", () => {
  const f = snapshotFixture(), original = JSON.stringify(f.state.document);
  for (const side of ["left", "right"]) {
    const source = readNetlistViewSource(f.state, side);
    assert.equal(source.document, f[side].document); assert.equal(source.modules, f[side].modules); assert.equal(source.pinned, true);
    assert.equal(source.scope.moduleName, "top"); assert.equal(source.scope.sourceRevision, side === "left" ? 1 : 2);
    assert.ok(Object.isFrozen(source.scope)); assert.ok(Object.isFrozen(source.scope.occurrencePath));
  }
  const single = readNetlistViewSource(f.state, null);
  assert.equal(single.document, f.state.document); assert.equal(single.modules, f.modules); assert.equal(single.pinned, false);
  assert.equal(single.sourceIdentity, "single-source"); assert.equal(JSON.stringify(f.state.document), original);
  assert.notEqual(readNetlistViewSource(f.state, "left").sourceIdentity, readNetlistViewSource(f.state, "right").sourceIdentity); f.dispose();
});

test("view occurrence derives from actual navigation without changing the initial snapshot scope or splitting escaped path segments", () => {
  const f = snapshotFixture(), before = JSON.stringify(f.left.binding.scope);
  f.state.compare.leftModuleName = "child"; f.state.compare.occurrenceContexts.left = { rootModuleName: "top", occurrencePath: ["u/0"] };
  const source = readNetlistViewSource(f.state, "left");
  assert.equal(source.scope.moduleName, "child"); assert.deepEqual(source.scope.occurrencePath, ["u/0"]);
  assert.equal(JSON.stringify(f.left.binding.scope), before);
  f.state.compare.occurrenceContexts.left = { rootModuleName: "top", occurrencePath: ["u", "0"] };
  assert.throws(() => readNetlistViewSource(f.state, "left"), { code: "compare.snapshot-invalid", path: "$.view.scope" }); f.dispose();
});

test("mutable, foreign, inaccessible and invalid snapshot bindings fail explicitly rather than borrowing Single source", () => {
  const f = snapshotFixture(); let getter = 0;
  const accessor = Object.freeze(Object.defineProperties({}, { document: { enumerable: true, get() { getter++; return f.left.document; } }, scope: { enumerable: true, value: f.left.scope } }));
  for (const binding of [{ document: f.left.document, scope: f.left.scope }, accessor,
    Object.freeze({ document: f.left.document, scope: { ...f.left.scope } }),
    Object.freeze({ document: f.left.document, scope: { ...f.left.scope, sourceRevision: 8 } }),
    Object.freeze({ document: f.left.document, scope: { ...f.left.scope, designId: "foreign" } }),
    Object.freeze({ document: f.left.document, scope: { ...f.left.scope, occurrencePath: ["missing"] } })]) {
    f.state.compare.sourceBindings = { left: binding };
    let first; try { readNetlistViewSource(f.state, "left"); } catch (error) { first = error; }
    assert.equal(first?.code, "compare.snapshot-invalid");
    assert.throws(() => readNetlistViewSource(f.state, "left"), error => error === first, "immutable validation failures keep one original identity");
  }
  assert.equal(getter, 0); assert.throws(() => readNetlistViewSource(f.state, "A"), { code: "compare.snapshot-invalid" }); f.dispose();
});

test("same-name Compare sessions and typed ROI refs keep distinct documents and source connectivity on both sides", () => {
  const f = snapshotFixture(), sessions = createViewSessionStore();
  const bridge = createCompareViewSessionBridge({ state: f.state, sessions, getDocumentId: () => "doc" });
  const query = createProviderSourceSnapshotQuery({ readModules: side => readNetlistViewSource(f.state, side).modules,
    readDisplayGraph: side => f.state.compare.graphs[side], readScope: side => {
      const source = readNetlistViewSource(f.state, side); return { documentId: source.document.documentId, sourceRevision: source.scope.sourceRevision,
        unitId: source.scope.moduleName, rootModuleName: source.scope.rootModuleName, occurrencePath: source.scope.occurrencePath };
    } });
  for (const side of ["left", "right"]) {
    const node = f[side].graph.nodes[0], ref = bridge.objectRef(side, "cell", node.id);
    bridge.dispatch(side, { type: "selection.set", objectRef: ref });
    assert.equal(bridge.readState(side).documentId, f[side].document.documentId); assert.equal(ref.documentId, f[side].document.documentId);
    assert.equal(ref.unitId, "child"); assert.equal(f.state.compare.selectedName, node.id);
    const source = query.snapshot(node, side); assert.equal(source.modules, f[side].modules);
    assert.ok(source.graph.nodes.some(node => node.ref?.instance === "tail_" + side));
    assert.ok(!source.graph.nodes.some(node => node.ref?.instance === "tail_" + (side === "left" ? "right" : "left")));
    assert.throws(() => bridge.dispatch(side === "left" ? "right" : "left", { type: "selection.set", objectRef: ref }), /another document/);
  }
  assert.equal(f.state.document.documentId, "doc"); assert.equal(f.state.currentModule, f.root); f.dispose();
});

test("immutable binding validation and proof caches stay bounded and reusable across alternating side viewport publications", () => {
  const f = snapshotFixture(); let nodeScans = 0;
  // Frozen libraries cannot be patched. Proxy their immutable binding's scope
  // once instead: ownKeys must run only while first validating this binding.
  let scopeReads = 0;
  const scope = new Proxy(f.left.scope, { ownKeys(target) { scopeReads++; return Reflect.ownKeys(target); } });
  f.state.compare.sourceBindings = { left: Object.freeze({ document: f.left.document, scope }), right: f.right.binding };
  for (const side of ["left", "right"]) {
    const graph = f[side].graph, find = graph.nodes.find;
    graph.nodes.find = function (...args) { nodeScans++; return find.apply(this, args); };
  }
  const bridge = createCompareViewSessionBridge({ state: f.state, getDocumentId: () => "doc" });
  for (const side of ["left", "right"]) bridge.dispatch(side, { type: "selection.set", objectRef: bridge.objectRef(side, "cell", f[side].graph.nodes[0].id) });
  const before = { scopeReads, nodeScans };
  for (let index = 0; index < 40; index++) for (const side of ["left", "right"])
    bridge.dispatch(side, { type: "viewport.set", viewport: { x: index, y: -index, scale: 1 } });
  assert.equal(scopeReads, before.scopeReads); assert.equal(nodeScans, before.nodeScans); f.dispose();
});

test("shared Single layout policy still reaches snapshot Compare sessions while each camera and document remains independent", () => {
  const f = snapshotFixture(), sessions = createViewSessionStore();
  const single = createSingleViewSessionBridge({ state: f.state, sessions, getDocumentId: () => "doc" });
  const compare = createCompareViewSessionBridge({ state: f.state, sessions, getDocumentId: () => "doc" });
  compare.dispatch("left", { type: "viewport.set", viewport: { x: 10, y: 20, scale: 2 } });
  compare.dispatch("right", { type: "viewport.set", viewport: { x: -30, y: 40, scale: 3 } });
  single.dispatch({ type: "layout.policy.set", layoutPolicy: { ...DEFAULT_LAYOUT_POLICY, spacing: { ...DEFAULT_LAYOUT_POLICY.spacing, cellSpacing: 120 } } });
  assert.equal(compare.readState("left").layoutPolicy.spacing.cellSpacing, 120); assert.equal(compare.readState("right").layoutPolicy.spacing.cellSpacing, 120);
  assert.equal(compare.readState("left").documentId, "snapshot:left"); assert.equal(compare.readState("right").documentId, "snapshot:right");
  assert.equal(compare.readState("left").viewport.scale, 2); assert.equal(compare.readState("right").viewport.scale, 3); f.dispose();
});

test("Inspector consumes narrow injected side sources without reading sourceBindings through its restricted legacy state", () => {
  const f = snapshotFixture(), details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] }, errors = [];
  const compare = new Proxy(f.state.compare, { get(target, key) { if (key === "sourceBindings") throw new Error("undeclared legacy capability"); return target[key]; } });
  const source = side => readNetlistViewSource(f.state, side);
  const controller = createInspectorController({ state: { ...f.state, compare }, elements: { details },
    services: { updateCellDefinitionControls() {} }, readSelection: () => null, readCompareSource: source,
    readProviderInspectionScope: side => { const current = source(side); return { documentId: current.document.documentId,
      sourceRevision: current.scope.sourceRevision, unitId: current.scope.moduleName, rootModuleName: current.scope.rootModuleName, occurrencePath: current.scope.occurrencePath }; },
    reportProviderInspectionFailure: error => errors.push(error) });
  for (const side of ["left", "right"]) {
    controller.renderCompareSelection(side, f[side].graph.nodes[0]);
    assert.match(details.innerHTML, new RegExp("cell:tail_" + side));
    assert.doesNotMatch(details.innerHTML, new RegExp("cell:tail_" + (side === "left" ? "right" : "left")));
    assert.equal(controller.currentHierarchyInspectionContext(side).design.modules, f[side].modules);
  }
  assert.deepEqual(errors, []); f.dispose();
});
