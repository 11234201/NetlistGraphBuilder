import test from "node:test";
import assert from "node:assert/strict";
import { createProcessLog } from "../../src/app/processLog.js";
import { bindRemoteWorkbench } from "../../src/app/remote_workbench.js";
import { hasInspectionEndpoint, resolveProviderInspectionTarget, scopeInspectionTargets } from "../../src/app/inspection_targets.js";
import { fixture } from "../helpers/provider_source_fixture.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createRemoteSelectionEvents } from "../../src/app/remote_selection_events.js";
import { createNavigationPort } from "../../src/app/remote_navigation_port.js";
import { readRemoteInspection } from "../../src/app/remote_netlist_inspection.js";
import { snapshotFixture } from "../helpers/provider_snapshot_fixture.js";
import { readNetlistViewSource } from "../../src/app/compare_source_scope.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
function harness(side = null, snapshots = false) {
  const f = snapshots ? snapshotFixture() : fixture(), sessions = createViewSessionStore(), events = [], timers = new Map(), selectors = [];
  Object.assign(f.state, { document: f.state.document || { documentId: "doc", sourceRevision: 7 }, viewHistory: { index: 0, entries: [] }, faninDepth: 3, fanoutDepth: 3 });
  f.state.compare.active = Boolean(side);
  f.state.compare.activeSide = side;
  const single = createSingleViewSessionBridge({ state: f.state, sessions, getDocumentId: () => "doc" });
  const compare = createCompareViewSessionBridge({ state: f.state, sessions, getDocumentId: () => "doc" });
  const clock = { setTimeout(callback) { const id = {}; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); } };
  const context = () => {
    const active = f.state.compare.active ? f.state.compare.activeSide : null, source = readNetlistViewSource(f.state, active);
    return { documentId: source.document.documentId, sourceRevision: source.document.sourceRevision, documentVersion: 1, mode: active ? "Compare" : "Single", moduleName: "top",
      pair: ["top", "top"], activeSide: active === "right" ? "B" : "A", sessionId: active ? "compare:" + active : "single:primary" };
  };
  const owner = createRemoteSelectionEvents({ subscribe: listener => sessions.subscribe(listener), context, publish: async event => events.push(event), windowTarget: clock });
  owner.setSubscribed(true);
  const mount = { querySelector(selector) { selectors.push(selector); return { querySelector: () => ({ textContent: "ROI display tooltip" }) }; } };
  const commands = createNavigationPort({ state: f.state, getElements: () => ({ mount, leftMount: mount, rightMount: mount }),
    readSelection: side => (side ? compare.readState(side) : single.readState()).selectedObjectRef,
    domainWorkbench: { navigation: { read: () => null } }, renderCompletion: { run: callback => callback() },
    actions: {
      setSelectedNode(id, record, selection = {}) { single.dispatch({ type: "selection.set", objectRef: selection.objectRef || single.objectRefForNode(f.state.graph.nodes.find(node => node.id === id)) }); },
      setSelectedNet(name) { single.dispatch({ type: "selection.set", objectRef: single.objectRefForNet(name) }); },
      clearCompareSelection(side) { compare.dispatch(side, { type: "selection.clear" }); },
      selectCompareObject(kind, name, focus, side, record, selection = {}) { compare.dispatch(side, { type: "selection.set", objectRef: selection.objectRef || compare.objectRef(side, kind, name) }); },
      currentHierarchyInspectionContext: () => ({ design: f.state.design, currentModule: f.root, rootModuleName: "top", occurrencePath: [] })
    } });
  const invoke = (name, args = [], overrides = {}) => commands({ name, args, opts: { ...(side ? { side: side === "left" ? "A" : "B" } : {}), ...overrides } });
  return { ...f, sessions, single, compare, events, selectors, commands, invoke,
    select(node) { if (side) compare.dispatch(side, { type: "selection.set", objectRef: compare.objectRef(side, "cell", node.id) });
      else single.dispatch({ type: "selection.set", objectRef: single.objectRefForNode(node) }); },
    async tick() { await flush(); for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } await flush(); },
    dispose() { owner.dispose(); f.dispose(); } };
}

for (const side of ["left", "right"]) test(`snapshot ${side} typed SSE ref keeps its own revision, remote selection and complete child source Inspector`, async () => {
  const h = harness(side, true), document = h.state.document, original = h.state.fullGraph, node = h[side].graph.nodes[0];
  h.select(node); await h.tick();
  const event = h.events.at(-1), revision = side === "left" ? 1 : 2;
  assert.equal(event.documentRevision, revision); assert.equal(event.objectRef.documentId, "snapshot:" + side);
  const selected = await h.invoke("selection set", [JSON.stringify(event)]);
  assert.equal(selected.selection.objectRef.unitId, "child"); assert.equal(selected.selection.id, node.id);
  assert.equal((await h.invoke("selection get")).selection.documentId, "snapshot:" + side);
  const inspection = await h.invoke("inspect show", [JSON.stringify(event.objectRef)]);
  const targets = inspection.connections.flatMap(row => row.peerTargets || []);
  assert.ok(targets.some(target => target.id === "cell:tail_" + side));
  assert.ok(!targets.some(target => target.id === "cell:tail_" + (side === "left" ? "right" : "left")));
  const tail = targets.find(target => target.id === "cell:tail_" + side);
  assert.equal(tail.documentId, "snapshot:" + side); assert.equal(tail.sourceRevision, revision);
  assert.deepEqual(tail.occurrencePath, ["u/0"]); assert.equal(tail.rootModuleName, "top");
  await assert.rejects(h.invoke("selection set", [JSON.stringify({ ...event, documentRevision: revision + 10 })]), { code: "STALE_REFERENCE" });
  await assert.rejects(h.invoke("focus add", [JSON.stringify(event.objectRef)]), { code: "STALE_REFERENCE" });
  assert.equal(h.state.document, document); assert.equal(h.state.fullGraph, original); h.dispose();
});

for (const side of [null, "left", "right"]) {
  test(`real committed SSE source ref round-trips remote selection and source Inspector; side=${side}`, async () => {
    const h = harness(side), before = JSON.stringify(h.fullGraph); h.select(h.nodes[1]); await h.tick();
    const event = h.events.at(-1); assert.ok(event); assert.equal(event.documentRevision, 7);
    assert.equal(event.objectRef.unitId, "child"); assert.equal(event.objectRef.localId, "buf/0"); assert.deepEqual(event.objectRef.occurrencePath, ["u1"]);
    const selected = await h.invoke("selection set", [JSON.stringify(event)]);
    assert.equal(selected.selection.id, h.nodes[1].id); assert.equal(selected.selection.name, "buf/0");
    assert.equal(selected.selection.moduleName, "child"); assert.equal(selected.selection.rootModuleName, "top");
    assert.deepEqual(selected.selection.objectRef, event.objectRef);
    assert.deepEqual((await h.invoke("selection get")).selection, selected.selection);
    assert.deepEqual((await h.invoke("selection set", [JSON.stringify(event.objectRef)])).selection, selected.selection);
    const inspection = await h.invoke("inspect show", [JSON.stringify(selected.selection)]);
    assert.equal(inspection.object.id, h.nodes[1].id); assert.equal(inspection.object.moduleName, "child");
    assert.ok(inspection.connections.some(row => row.peerTargets.some(target => target.id === "cell:tail")));
    const connections = await h.invoke("inspect connections", [JSON.stringify(event.objectRef)]);
    const target = connections.items.flatMap(row => row.peerTargets).find(target => target.id === "cell:tail");
    assert.equal(target.moduleName, "child"); assert.equal(target.rootModuleName, "top"); assert.deepEqual(target.occurrencePath, ["u1"]);
    assert.equal(target.documentId, "doc"); assert.equal(target.sourceRevision, 7);
    const currentInspection = await h.invoke("inspect show"); assert.equal(currentInspection.object.id, h.nodes[1].id);
    await assert.rejects(h.invoke("focus add", [JSON.stringify(event.objectRef)]), { code: "STALE_REFERENCE" });
    assert.equal(h.state.fullGraph, h.fullGraph); assert.equal(JSON.stringify(h.fullGraph), before); h.dispose();
  });
}

test("expired version/document/side/root/path references cannot change the prior valid selection", async () => {
  const h = harness("left"); h.select(h.nodes[0]); await h.tick();
  const event = h.events.at(-1), before = (await h.invoke("selection get")).selection;
  for (const damaged of [{ ...event, documentRevision: 6 }, { ...event, sourceRevision: 6 }, { ...event, side: "B" },
    { ...event, rootModuleName: "wrong-root" }, { ...event, occurrencePath: ["u1"] },
    { ...event, objectRef: { ...event.objectRef, documentId: "other" } },
    { ...event, objectRef: { ...event.objectRef, occurrencePath: ["missing"] } }]) {
    await assert.rejects(h.invoke("selection set", [JSON.stringify(damaged)]), { code: "STALE_REFERENCE" });
    assert.deepEqual((await h.invoke("selection get")).selection, before);
  }
  h.state.compare.graphs.left = h.fullGraph; h.compare.refreshNavigation("left");
  assert.equal((await h.invoke("selection get")).selection, null);
  await assert.rejects(h.invoke("selection set", [JSON.stringify(event)]), { code: "STALE_REFERENCE" });
  await assert.rejects(h.invoke("inspect show", [JSON.stringify(event)]), { code: "STALE_REFERENCE" }); h.dispose();
});

test("flatten net SSE identities round-trip with the unique display net while inspecting original child connectivity", async () => {
  for (const side of [null, "left"]) {
    const h = harness(side), net = "u/0/mid";
    h.roi.edges = [{ id: "flat-mid", source: h.nodes[0].id, target: h.nodes[1].id, net, label: "Flatten net label",
      providerObjectRef: { kind: "net", canonicalId: "mid", displayName: "Child mid", escaped: false, moduleName: "child", occurrencePath: ["u/0"], signalSpan: null } }];
    if (side) h.compare.dispatch(side, { type: "selection.set", objectRef: h.compare.objectRef(side, "net", net) });
    else h.single.dispatch({ type: "selection.set", objectRef: h.single.objectRefForNet(net) });
    await h.tick(); const event = h.events.at(-1);
    assert.equal(event.objectRef.kind, "net"); assert.equal(event.objectRef.localId, "mid");
    const receipt = await h.invoke("selection set", [JSON.stringify(event)]);
    assert.equal(receipt.selection.id, "net:" + net); assert.equal(receipt.selection.name, "mid");
    assert.deepEqual((await h.invoke("selection get")).selection, receipt.selection);
    const inspection = await h.invoke("inspect show", [JSON.stringify(receipt.selection)]);
    assert.ok(inspection.connections.some(row => row.peerTargets.some(target => target.id === "cell:tail")));
    assert.ok(inspection.connections.every(row => row.peerTargets.every(target => target.moduleName === "child")));
    h.dispose();
  }
});

test("read-only source inspection preserves the original snapshot exception and tooltip uses the ROI display host", async () => {
  const h = harness(); h.select(h.nodes[0]); await h.tick();
  const before = globalThis.CSS; globalThis.CSS = { escape: value => value };
  try {
    const tooltip = await h.invoke("inspect tooltip", [JSON.stringify(h.events[0].objectRef)]);
    assert.equal(tooltip.text, "ROI display tooltip"); assert.ok(h.selectors.some(selector => selector.includes(h.nodes[0].id)));
  } finally { if (before === undefined) delete globalThis.CSS; else globalThis.CSS = before; }
  const original = new Error("snapshot failed", { cause: new Error("original cause") });
  const objectRef = h.events[0].objectRef, node = h.nodes[0];
  assert.throws(() => readRemoteInspection({ name: "inspect show", args: [JSON.stringify(objectRef)], opts: {} }, {
    documentId: "doc", sourceRevision: 7, moduleName: "top", graph: h.roi, full: h.fullGraph,
    acceptsSourceRef: () => true, sourceRefForObject: () => objectRef, readNetlistScope: () => ({ rootModuleName: "top" }),
    readSourceSnapshot() { throw original; }
  }, () => null), error => error === original);
  assert.equal(h.state.graph.nodes.includes(node), true); h.dispose();
});

test("scoping preserves parent identity and scopes both exact and summarized bit links without mutating source rows", () => {
  const netTarget = { kind: "net", name: "mid" }, peer = { kind: "node", id: "cell:tail" };
  const originalNetTarget = { kind: "net", name: "original" };
  const sibling = { kind: "net", name: "sibling" };
  const row = { netTarget, originalNetTarget, netTargets: [netTarget, sibling], peerTargets: [peer] };
  const parent = { kind: "net", moduleName: "top", occurrencePath: [], name: "a" };
  const model = { connections: [row], connectionSummaries: [{ ...row, bitDetails: [row] }],
    hierarchyConnections: [{ target: parent }], traversal: [{ immediateTargets: [peer] }],
    busMapping: { rows: [{ netTarget, peerTarget: peer, netTargets: [netTarget], peerTargets: [peer] }] } };
  const before = structuredClone(model);
  const scope = { documentId: "doc", sourceRevision: 7, moduleName: "child", rootModuleName: "top", occurrencePath: ["u/0"] };
  const scoped = scopeInspectionTargets(model, scope);
  for (const item of [scoped.connections[0], scoped.connectionSummaries[0], scoped.connectionSummaries[0].bitDetails[0], scoped.busMapping.rows[0]]) {
    assert.deepEqual(item.netTarget, { ...scope, ...netTarget });
    assert.deepEqual(item.peerTargets[0], { ...scope, ...peer });
  }
  assert.deepEqual(scoped.connections[0].originalNetTarget, { ...scope, ...originalNetTarget });
  assert.deepEqual(scoped.connectionSummaries[0].bitDetails[0].netTargets[1], { ...scope, ...sibling });
  assert.ok(hasInspectionEndpoint(scoped, sibling));
  assert.ok(!hasInspectionEndpoint(scoped, originalNetTarget), "the original folded alias is evidence only");
  assert.deepEqual(scoped.busMapping.rows[0].netTargets[0], { ...scope, ...netTarget });
  assert.deepEqual(scoped.busMapping.rows[0].peerTarget, { ...scope, ...peer });
  assert.deepEqual(scoped.traversal[0].immediateTargets[0], { ...scope, ...peer });
  assert.deepEqual(scoped.hierarchyConnections[0].target, { ...scope, ...parent });
  assert.deepEqual(model, before);
});

for (const side of [null, "left", "right"]) {
  test("Provider follows the exact projected source occurrence and rejects stale or hidden peers; side=" + side, async t => {
    const h = harness(side);
    t.after(() => h.dispose());
    h.roi.edges = ["u/0", "u1"].map((instance, index) => ({
      id: "edge-" + index, source: h.nodes[index].id, target: h.nodes[index].id, net: "flat-mid-" + index,
      providerObjectRef: { kind: "net", canonicalId: "mid", displayName: "Child mid", moduleName: "child",
        escaped: false, occurrencePath: [instance], signalSpan: null }
    }));
    h.select(h.nodes[1]);
    const before = (await h.invoke("selection get")).selection;
    const rows = await h.invoke("inspect connections", [h.nodes[1].id]);
    const tail = rows.items.flatMap(row => row.peerTargets).find(peer => peer.id === "cell:tail");
    const follow = target => h.invoke("inspect follow", [JSON.stringify(target)]);
    await assert.rejects(follow(tail), { code: "OBJECT_NOT_VISIBLE" });
    const mid = rows.items.find(row => row.netTarget.name === "mid").netTarget;
    for (const patch of [{ sourceRevision: 6 }, { documentId: "wrong" }, { occurrencePath: ["u/0"] },
      { side: side === "left" ? "B" : "A" }, { rootModuleName: "wrong" },
      { origin: { ...mid.origin, sourceRevision: 6 } }, { origin: { ...mid.origin, occurrencePath: ["u/0"] } }]) {
      await assert.rejects(follow({ ...mid, ...patch }), { code: "STALE_REFERENCE" });
    }
    const parent = await h.invoke("inspect connections", [h.nodes[1].id], { group: "parent" });
    assert.equal(parent.items[0].target.moduleName, "top");
    await assert.rejects(follow(parent.items[0].target), { code: "UNSUPPORTED_ACTION" });
    assert.deepEqual((await h.invoke("selection get")).selection, before);
    const net = (await follow(mid)).selection;
    assert.equal(net.id, "net:flat-mid-1");
    assert.deepEqual(net.occurrencePath, ["u1"]);
    const drivers = await h.invoke("inspect connections", [], { group: "driver" });
    const driver = drivers.items[0].peerTargets[0];
    assert.equal(driver.terminalId, "Z");
    for (const patch of [{ terminalId: "A" }, { terminalId: "fake" }, { origin: undefined },
      { signalRange: { signalId: "mid", left: 0, right: 0 } }]) {
      await assert.rejects(follow({ ...driver, ...patch }), { code: "STALE_REFERENCE" });
    }
    assert.deepEqual((await h.invoke("selection get")).selection, net);
    const source = (await follow(driver)).selection;
    assert.equal(source.id, h.nodes[1].id);
    assert.deepEqual(source.objectRef, { ...before.objectRef, terminalId: "Z" });
    assert.deepEqual((await h.invoke("selection get")).selection, source);
    await assert.rejects(h.invoke("focus add", [JSON.stringify(source.objectRef)]), { code: "STALE_REFERENCE" });
    h.controller.abort();
    await assert.rejects(follow(mid), { code: "STALE_REFERENCE" });
  });
}

test("a hidden Provider peer keeps selection and is reported once at the remote command boundary", async t => {
  const h = harness("right");
  t.after(() => h.dispose());
  h.select(h.nodes[1]);
  const before = (await h.invoke("selection get")).selection;
  const peers = await h.invoke("inspect connections", [h.nodes[1].id]);
  const target = peers.items.flatMap(row => row.peerTargets).find(peer => peer.id === "cell:tail");
  const job = { id: "follow-hidden", name: "inspect follow", args: [JSON.stringify(target)], opts: { side: "B" } };
  const log = createProcessLog(), receipts = [], errors = [];
  const response = (body, ok = true) => ({ ok, json: async () => body });
  const element = { append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => element };
  const document = { body: element, createElement: () => element, getElementById: () => element };
  const windowTarget = {
    sessionStorage: { getItem: () => null, setItem() {} }, location: { hash: "#ngb=token" },
    history: { replaceState() {} }, performance: { getEntriesByType: () => [] },
    setTimeout: queueMicrotask, setInterval: () => 0, clearInterval() {}, addEventListener() {},
    async fetch(_path, options) {
      const body = JSON.parse(options.body);
      if (body.op === "join") return response({ page: "p1", connection: "c1" });
      if (body.op === "poll") return receipts.length
        ? response({ error: { code: "PAGE_UNAVAILABLE", message: "Closed" } }, false) : response({ job });
      if (body.op === "grant") return response({ granted: true });
      if (body.op === "ack") { receipts.push(body); return response({ status: "failed" }); }
      throw new Error("Unexpected request " + body.op);
    }
  };
  await bindRemoteWorkbench({ document, windowTarget, domainWorkbench: { context: () => ({}), graphs: {} },
    readNetlist: () => ({ mode: "Compare", documentId: "doc", sourceRevision: 7, moduleName: "top", activeSide: "B" }),
    navigation: h.commands, setStatus() {},
    logProcess(level, phase, message, details) {
      if (details.operation !== job.name) return;
      errors.push(details.error);
      log.append({ level, phase, message, details });
    }
  });
  assert.equal(receipts[0].error.code, "OBJECT_NOT_VISIBLE");
  assert.deepEqual((await h.invoke("selection get")).selection, before);
  assert.equal(log.entries().length, 1);
  const [entry] = log.entries();
  assert.equal(entry.phase, "navigation");
  assert.equal(entry.details.code, "OBJECT_NOT_VISIBLE");
  assert.equal(entry.details.requestId, job.id);
  assert.equal(entry.details.side, "B");
  assert.equal(entry.details.documentId, "doc");
  assert.equal(entry.details.error.stack, errors[0].stack);
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, entry.details);
});


test("Provider never treats an exact range as a same-spelled scalar or expands it to the whole net", () => {
  const source = { documentId: "doc", moduleName: "child", rootModuleName: "top", occurrencePath: ["u1"] };
  const target = { ...source, kind: "net", name: "a[2]", signalRange: { signalId: "a", left: 2, right: 2 } };
  const inspection = { connections: [{ netTarget: target }] };
  const resolve = candidate => resolveProviderInspectionTarget({ source, target: candidate, inspection });
  assert.equal(resolve(target).code, "UNSUPPORTED_ACTION");
  assert.equal(resolve({ ...target, signalRange: { ...target.signalRange, left: 3 } }).code, "STALE_REFERENCE");
});
