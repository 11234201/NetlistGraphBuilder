import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteSelectionEvents } from "../../src/app/remote_selection_events.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createProcessLog } from "../../src/app/processLog.js";

const ref = name => ({ documentId: "design", unitId: "top", kind: "net", localId: name,
  occurrencePath: ["u[0]"] });
function harness(publish, contextForSide, readSelectionSource) {
  const sessions = createViewSessionStore();
  const session = sessions.create({ sessionId: "single:primary", domainId: "netlist",
    documentId: "design", unitId: "top", viewMode: "whole" });
  const scope = { documentId: "design", sourceRevision: 1, documentVersion: 1, mode: "Single", page: "page:1" };
  const callbacks = new Map(), events = [], logs = [];
  let id = 0;
  const owner = createRemoteSelectionEvents({ subscribe: listener => sessions.subscribe(listener), readSelectionSource,
    context: side => contextForSide ? contextForSide(side, scope) : ({ ...scope }),
    publish: publish || (async event => { events.push(event); }), logProcess: (...args) => logs.push(args),
    windowTarget: { setTimeout(fn, delay) { assert.equal(delay, 80); callbacks.set(++id, fn); return id; },
      clearTimeout(key) { callbacks.delete(key); } } });
  const tick = async () => { await Promise.resolve(); for (const [key, fn] of [...callbacks]) { callbacks.delete(key); fn(); }
    await new Promise(resolve => setImmediate(resolve)); };
  return { owner, scope, events, logs, sessions, session, tick, callbacks,
    select: name => sessions.update(session.sessionId, () => ({ selectedObjectRef: name ? ref(name) : null }), { invalidateComputation: false }) };
}

test("the 80ms debounce starts at each selection commit and includes synchronous projection", async () => {
  let time = 10, change, timer;
  const sent = [], scope = { documentId: "design", moduleName: "top", mode: "Single" };
  const owner = createRemoteSelectionEvents({
    subscribe(fn) { change = fn; },
    context: () => scope, publish: event => sent.push(event),
    windowTarget: { performance: { now: () => time }, setTimeout(fn, delay) {
      return timer = { fn, due: time + delay };
    }, clearTimeout(id) { assert.equal(id, timer); timer = null; } }
  });
  owner.setSubscribed(true);
  const select = name => change({ ...scope, domainId: "netlist", sessionId: "single:primary",
    unitId: "top", selectedObjectRef: ref(name) }, null);
  select("first"); time += 17; await Promise.resolve();
  assert.equal(timer.due, 90);
  select("last"); time += 11; await Promise.resolve();
  assert.equal(timer.due, 107);
  time = timer.due; timer.fn();
  assert.deepEqual(sent.map(e => e.objectRef.localId), ["last"]);
  owner.dispose();
});

test("committed selections publish only for subscribers, debounce to the canonical final range, ignore viewport/hover", async () => {
  const h = harness();
  h.select("a"); await h.tick(); assert.deepEqual(h.events, []);
  h.owner.setSubscribed(true);
  for (const name of ["a[7]", "a[6]", "a[5]", "a[4]", "a[7:4]"]) h.select(name);
  await Promise.resolve(); assert.equal(h.callbacks.size, 1);
  await h.tick();
  assert.equal(h.events.length, 1);
  assert.deepEqual(h.events[0], { topic: "selection", side: null,
    documentRevision: 1, objectRef: ref("a[7:4]"), occurrencePath: ["u[0]"] });
  h.sessions.updateViewport(h.session.sessionId, { scale: 2, x: 10, y: 20 });
  await h.tick(); assert.equal(h.events.length, 1);
  h.select(null); await h.tick(); assert.equal(h.events.at(-1).objectRef, null);
  h.owner.dispose();
});

test("Compare emits the committed active side and isolates hidden Single and AIG sessions", async () => {
  const h = harness(); h.owner.setSubscribed(true); h.scope.mode = "Compare"; h.scope.activeSide = "B";
  for (const [sessionId, domainId] of [["compare:left", "netlist"], ["compare:right", "netlist"], ["domain:aig", "aig"]]) {
    h.sessions.create({ sessionId, domainId, documentId: "design", unitId: "top", selectedObjectRef: ref(sessionId) });
  }
  h.select("hidden"); await h.tick();
  assert.equal(h.events.length, 1); assert.equal(h.events[0].side, "B");
  assert.equal(h.events[0].objectRef.localId, "compare:right");
  h.owner.dispose();
});

test("Provider selection carries its committed root and source identity, and a later root invalidates the queued event", async () => {
  const h = harness(); h.owner.setSubscribed(true);
  h.scope.moduleName = "top";
  h.scope.providerScope = { designId: "chip", sourceRevision: 1, moduleName: "top", rootModuleName: "root", occurrencePath: ["u[0]"] };
  h.select("a"); await h.tick();
  assert.deepEqual(h.events[0].sourceScope, { ...h.scope.providerScope, documentId: "design" });
  h.select("b"); await Promise.resolve();
  h.scope.providerScope = { ...h.scope.providerScope, rootModuleName: "other-root" };
  await h.tick(); assert.equal(h.events.length, 1);
  h.select("before-microtask");
  h.scope.providerScope = { ...h.scope.providerScope, rootModuleName: "third-root" };
  await h.tick(); assert.equal(h.events.length, 1, "same document/unit/path cannot relabel a synchronous old-root selection");
  h.owner.dispose();
});

test("synchronous Compare origin reads the selected session side before active-side projection finishes", async () => {
  const providerScope = { designId: "chip", sourceRevision: 2, moduleName: "top", rootModuleName: "root-B", occurrencePath: [] };
  const rightSource = { documentId: "snapshot:B", sourceRevision: 2, providerScope };
  const h = harness(null, (side, scope) => ({ ...scope, ...(side === "right" ? rightSource : {}) }));
  Object.assign(h.scope, { mode: "Compare", activeSide: "A", documentId: "snapshot:A", pair: ["top", "top"] });
  h.owner.setSubscribed(true);
  h.sessions.create({ sessionId: "compare:right", domainId: "netlist", documentId: "snapshot:B", unitId: "top",
    selectedObjectRef: { documentId: "snapshot:B", unitId: "top", kind: "cell", localId: "same" } });
  Object.assign(h.scope, rightSource, { activeSide: "B" });
  await h.tick();
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].side, "B");
  assert.equal(h.events[0].sourceScope.rootModuleName, "root-B");
  assert.equal(h.events[0].documentRevision, 2);
  h.owner.dispose();
});

test("document replacement, unsubscribe and page disposal discard pending selections", async () => {
  for (const stop of [h => { h.scope.sourceRevision++; }, h => { h.scope.documentId = "other"; },
    h => h.owner.setSubscribed(false), h => h.owner.dispose()]) {
    const h = harness(); h.owner.setSubscribed(true); h.select("a"); await Promise.resolve();
    stop(h); await h.tick(); assert.deepEqual(h.events, []); assert.deepEqual(h.logs, []); h.owner.dispose();
  }
});

test("resubscribing does not revive selections or failures from the previous subscription", async () => {
  let reject;
  const sent = [];
  const h = harness(event => {
    sent.push(event.objectRef.localId);
    if (sent.length === 1) return new Promise((resolve, fail) => { reject = fail; });
  });
  h.owner.setSubscribed(true); h.select("in-flight"); await h.tick();
  h.select("queued"); h.owner.setSubscribed(false); h.owner.setSubscribed(true);
  reject(new Error("old transport failed")); await h.tick();
  h.select("current"); await h.tick();
  assert.deepEqual(sent, ["in-flight", "current"]);
  assert.deepEqual(h.logs, []);
  h.owner.dispose();
});

test("source resolution failure supersedes a pending selection and preserves diagnostic scope", async () => {
  const failure = new Error("Cannot resolve selection", { cause: new Error("invalid source map") });
  const h = harness(null, null, session => {
    if (session.selectedObjectRef?.localId.startsWith("bad")) throw failure;
  });
  h.owner.setSubscribed(true);
  h.select("old"); await Promise.resolve();
  h.select("bad"); await h.tick();
  assert.deepEqual(h.events, []);
  h.select("bad-again"); await h.tick();
  assert.equal(h.logs.length, 1);
  h.scope.sourceRevision++;
  h.select("bad-new-source"); await h.tick();
  assert.equal(h.logs.length, 2);
  const [level, phase, message, details] = h.logs[1];
  assert.equal(level, "warning"); assert.equal(details.error, failure);
  assert.equal(details.code, "events.selection-source-failed");
  assert.equal(details.documentId, "design"); assert.equal(details.documentRevision, 2);
  const log = createProcessLog(); log.append({ level, phase, message, details });
  assert.match(log.toJsonLines(), /invalid source map/);
  h.select("ok"); await h.tick();
  assert.deepEqual(h.events.map(event => event.objectRef.localId), ["ok"]);
  h.owner.dispose();
});

test("selection source diagnostics keep the original context error and ignore superseded or cancelled reads", async () => {
  const failure = new Error("context unavailable");
  const h = harness(null, (side, scope) => {
    if (side === null) throw failure;
    return { ...scope };
  });
  h.owner.setSubscribed(true);
  h.select("unavailable"); await h.tick();
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0][3].error, failure);
  assert.equal(h.logs[0][3].documentId, "design");
  assert.deepEqual(h.events, []); h.owner.dispose();

  const cancelled = harness(null, null, next => {
    if (next.selectedObjectRef.localId === "cancel") throw Object.assign(new Error("cancel"), { code: "CANCELLED" });
    throw failure;
  });
  cancelled.owner.setSubscribed(true);
  cancelled.select("superseded"); cancelled.select("cancel"); await cancelled.tick();
  assert.deepEqual(cancelled.logs, []); assert.deepEqual(cancelled.events, []);
  cancelled.owner.dispose();
});

test("failed publication retains original exception, deduplicates until recovery and exports bounded JSONL", async () => {
  const cause = new Error("connection reset"); const failure = new Error("Event stream unavailable", { cause });
  let broken = true;
  const h = harness(async () => { if (broken) throw failure; }); h.owner.setSubscribed(true);
  h.select("a"); await h.tick(); h.select("b"); await h.tick();
  assert.equal(h.logs.length, 1);
  const [level, phase, message, details] = h.logs[0];
  assert.equal(level, "warning"); assert.equal(details.error, failure);
  assert.equal(details.operation, "workbench.events"); assert.equal(details.code, "events.disconnected");
  assert.equal(details.documentRevision, 1); assert.equal(details.page, "page:1");
  const log = createProcessLog(); log.append({level, phase, message, details});
  const json = log.toJsonLines(); assert.match(json, /connection reset/); assert.match(json, /events.disconnected/);
  broken = false; h.select("c"); await h.tick(); broken = true; h.select("d"); await h.tick();
  assert.equal(h.logs.length, 2);
  h.owner.dispose();
});

test("delayed publication preserves delivery order and coalesces the waiting selection", async () => {
  let release;
  const sent = [], gate = new Promise(resolve => { release = resolve; });
  const h = harness(async event => { sent.push(event.objectRef.localId); if (sent.length === 1) await gate; });
  h.owner.setSubscribed(true); h.select("a"); await h.tick();
  h.select("b"); await h.tick(); h.select("c"); await h.tick();
  assert.deepEqual(sent, ["a"]);
  release(); await h.tick(); assert.deepEqual(sent, ["a", "c"]); h.owner.dispose();
});

test("same-document module changes and session closure cannot publish old selections", async () => {
  for (const stop of [h => { h.scope.moduleName = "child"; }, h => h.sessions.close(h.session.sessionId)]) {
    const h = harness(); h.owner.setSubscribed(true); h.select("a"); stop(h); await h.tick();
    assert.deepEqual(h.events, []); assert.deepEqual(h.logs, []); h.owner.dispose();
  }
});

test("a failed document cannot suppress diagnostics in another document revision", async () => {
  const h = harness(async () => { throw new Error("offline"); }); h.owner.setSubscribed(true);
  h.select("a"); await h.tick(); h.scope.sourceRevision++;
  h.select("b"); await h.tick(); assert.equal(h.logs.length, 2);
  assert.equal(h.logs[1][3].documentRevision, 2); h.owner.dispose();
});

test("same-name snapshot side sessions publish only their own active document/revision and drop a queued event after side scope changes", async () => {
  const h = harness(); h.owner.setSubscribed(true); Object.assign(h.scope, { mode: "Compare", pair: ["top", "top"], activeSide: "A", documentId: "snapshot:A", sourceRevision: 1 });
  const select = (side, revision, name) => {
    h.scope.activeSide = side; h.scope.documentId = "snapshot:" + side; h.scope.sourceRevision = revision;
    const id = "compare:" + (side === "A" ? "left" : "right"), objectRef = { ...ref(name), documentId: "snapshot:" + side };
    if (!h.sessions.get(id)) h.sessions.create({ sessionId: id, domainId: "netlist", documentId: objectRef.documentId, unitId: "top", selectedObjectRef: objectRef });
    else h.sessions.update(id, () => ({ selectedObjectRef: objectRef }));
  };
  select("A", 1, "same"); await h.tick(); select("B", 2, "same"); await h.tick();
  assert.deepEqual(h.events.map(event => [event.side, event.documentRevision, event.objectRef.documentId]), [["A", 1, "snapshot:A"], ["B", 2, "snapshot:B"]]);
  select("A", 1, "queued"); await Promise.resolve();
  h.scope.activeSide = "B"; h.scope.documentId = "snapshot:B"; h.scope.sourceRevision = 2;
  await h.tick(); assert.equal(h.events.length, 2);
  select("A", 1, "old-path"); await Promise.resolve(); h.scope.occurrence = { rootModuleName: "top", occurrencePath: ["new/instance"] };
  await h.tick(); assert.equal(h.events.length, 2); assert.deepEqual(h.logs, []); h.owner.dispose();
});

test("an in-place occurrence context change cannot rewrite the captured scope of a queued or failed publication", async () => {
  const h = harness(); h.owner.setSubscribed(true); h.scope.occurrence = { rootModuleName: "top", occurrencePath: ["old/path"] };
  h.select("synchronous"); h.scope.occurrence.occurrencePath[0] = "next/path";
  await h.tick(); assert.deepEqual(h.events, []);
  h.select("queued"); await Promise.resolve(); h.scope.occurrence.occurrencePath[0] = "new/path";
  await h.tick(); assert.deepEqual(h.events, []); assert.deepEqual(h.logs, []); h.owner.dispose();
  let reject; const failed = harness(() => new Promise((resolve, fail) => { reject = fail; }));
  failed.owner.setSubscribed(true); failed.scope.occurrence = { rootModuleName: "top", occurrencePath: ["old"] };
  failed.select("in-flight"); await failed.tick(); failed.scope.occurrence.occurrencePath.push("new");
  reject(new Error("old transport failure")); await failed.tick(); assert.deepEqual(failed.logs, []); failed.owner.dispose();
});
