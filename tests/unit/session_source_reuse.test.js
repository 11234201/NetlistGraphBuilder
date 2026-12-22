import test from "node:test";
import assert from "node:assert/strict";
import { FILE_SESSION_STATE_KEY, SESSION_STATE_KEY, UNSAVED_SESSION_KEY, loadSessionStateResult, saveSessionStateResult } from "../../src/persistence/session_storage.js";
import { createSessionPersistenceController } from "../../src/app/session_persistence_controller.js";
import { createAppState } from "../../src/app/appState.js";
import { restoreWorkbenchStorage } from "../../src/app/workbench_storage.js";
import { createDesignSourceIdentity, createSourceIdentity, legacyDesignSourcePayload, sourceIdentitiesMatch }
  from "../../src/persistence/source_identity.js";
import { decodeSessionSnapshot, encodeSessionSnapshot } from "../../src/persistence/session_codec.js";

const viewKey = "netlistGraphBuilder.session.view.v2";
const filesViewKey = "netlistGraphBuilder.session.view.v3";
const text = "/*" + "x".repeat(1024 * 96) + "*/ module top(); endmodule";
const first = { moduleName: "top", source: text, sourceLabel: "same.v", searchQuery: "first" };
const quota = new DOMException("storage full", "QuotaExceededError");

function storage() {
  const data = new Map(), writes = [];
  return {
    data, writes, fail: null,
    getItem(key) { return data.get(key) ?? null; },
    setItem(key, value) {
      writes.push([key, value.length]);
      if (this.fail === key) throw quota;
      data.set(key, value);
    },
    removeItem(key) { data.delete(key); }
  };
}

function useTab(t, tab) {
  for (const [name, value] of [["sessionStorage", tab], ["localStorage", storage()]]) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
}

test("large v2 sources stay self-contained, then only the latest view is serialized, even across reload", () => {
  const tab = storage();
  tab.setItem(SESSION_STATE_KEY, JSON.stringify({ ...first, version: 2 }));
  assert.equal(loadSessionStateResult(tab).value.source, text);
  assert.ok(saveSessionStateResult(first, tab).ok);
  const base = tab.getItem(SESSION_STATE_KEY);
  assert.equal(JSON.parse(base).source, text);
  for (const searchQuery of ["second", "third"]) {
    assert.ok(saveSessionStateResult({ ...first, searchQuery }, tab).ok);
    assert.equal(tab.getItem(SESSION_STATE_KEY), base);
    assert.ok(tab.getItem(viewKey).length < 1000);
    assert.equal(loadSessionStateResult(tab).value.searchQuery, searchQuery);
  }
  // Browser storage can be cleared while the tab and its in-memory cache survive.
  tab.data.clear();
  assert.ok(saveSessionStateResult(first, tab).ok);
  assert.equal(loadSessionStateResult(tab).value.source, text);
});

test("failed view and replacement writes retain the complete previous copy; orphan views cannot attach", () => {
  const tab = storage();
  const replacement = { ...first, source: text + " ", searchQuery: "replacement" };
  saveSessionStateResult(first, tab);
  saveSessionStateResult({ ...first, searchQuery: "latest" }, tab);
  const old = tab.getItem(viewKey);
  assert.ok(old);
  for (const [key, snapshot] of [[viewKey, first], [SESSION_STATE_KEY, replacement]]) {
    tab.fail = key;
    assert.equal(saveSessionStateResult(snapshot, tab).error, quota);
    const { previous, value } = loadSessionStateResult(tab);
    assert.equal(value, null);
    assert.equal(previous.source, text);
    assert.equal(previous.searchQuery, "latest");
  }
  tab.fail = null;
  assert.ok(saveSessionStateResult(replacement, tab).ok);
  assert.equal(tab.getItem(UNSAVED_SESSION_KEY), null);
  tab.setItem(viewKey, old);
  assert.equal(loadSessionStateResult(tab).value.searchQuery, "replacement");
  assert.equal(loadSessionStateResult(tab).value.source, replacement.source);
});

test("multi-file order, name and content changes invalidate source reuse", () => {
  const tab = storage(), a = { name: "a.v", text }, b = { name: "b.v", text: "module aux(); endmodule" };
  for (const files of [[a, b], [b, a], [{ ...b, name: "c.v" }, a], [{ ...b, name: "c.v", text: b.text + " " }, a]]) {
    const snapshot = { ...first, source: null, sourceFiles: files };
    assert.ok(saveSessionStateResult(snapshot, tab).ok);
    assert.equal(tab.writes.at(-1)[0], FILE_SESSION_STATE_KEY);
    assert.ok(saveSessionStateResult(structuredClone(snapshot), tab).ok);
    assert.equal(tab.writes.at(-1)[0], filesViewKey);
    assert.deepEqual(loadSessionStateResult(tab).value.sourceFiles, files);
  }
});

function serverFile({ name, text }, serverRef = "opaque-reference_01") {
  return { name, serverRef, identity: createSourceIdentity(name, text) };
}

test("ordered fingerprints agree across locations and never use server references as content identity", () => {
  const a = { name: "单元😀.v", text: "module foo(); endmodule // 😀" };
  const b = { name: "b.v", text: "module foo(); endmodule // α" };
  const identity = (...files) => createDesignSourceIdentity("design", files);
  assert.deepEqual(identity(serverFile(a)), createSourceIdentity("design", a.text));
  const local = identity(a, b);
  assert.match(local.fingerprint, /^files-v1:fnv1a32:/);
  assert.equal(local.size, a.text.length + b.text.length);
  assert.deepEqual(identity(serverFile(a), b), local);
  assert.deepEqual(identity({ ...a, name: "other/" + a.name }, b), local);
  assert.deepEqual(identity(a, serverFile(b)), local);
  assert.deepEqual(identity(serverFile(a, "changed-reference-2"), serverFile(b)), local);
  for (const other of [identity(b, a), identity(a, { ...b, name: "c.v" }), identity(a, { ...b, text: b.text + " " })])
    assert.notEqual(local.fingerprint, other.fingerprint);
  const legacy = createSourceIdentity("design", legacyDesignSourcePayload([a, b]));
  assert.ok(sourceIdentitiesMatch(legacy, local));
  assert.equal(sourceIdentitiesMatch(legacy, identity(serverFile(a), b)), false);
  assert.equal(sourceIdentitiesMatch({ name: "design", size: local.size }, local), false);
});

test("a verified legacy list migrates Compare and selection, a mismatched list cannot restore either", () => {
  const sourceFiles = [{ name: "a.v", text: "module a(); endmodule" }, { name: "b.v", text: "module b(); endmodule" }];
  const sourceIdentity = createSourceIdentity("pair", legacyDesignSourcePayload(sourceFiles));
  const saved = { version: 2, sourceLabel: "pair", sourceFiles, sourceIdentity, selectedObjectRef: {},
    comparePair: { version: 1, fingerprint: sourceIdentity.fingerprint } };
  const migrated = decodeSessionSnapshot(saved);
  assert.deepEqual(migrated.sourceIdentity, createDesignSourceIdentity("pair", sourceFiles));
  assert.equal(migrated.comparePair.fingerprint, migrated.sourceIdentity.fingerprint);
  assert.equal(migrated.selectionSourceUnverified, undefined);
  assert.equal(decodeSessionSnapshot(encodeSessionSnapshot(migrated)).version, 3);
  const changed = decodeSessionSnapshot({ ...saved, sourceFiles: [...sourceFiles].reverse() });
  assert.equal(changed.comparePair, null);
  assert.ok(changed.selectionSourceUnverified && changed.pathSourceUnverified);
  assert.equal(saved.comparePair.fingerprint, sourceIdentity.fingerprint);
});

test("server archives reject missing or malformed references, embedded results and source tampering", () => {
  const remote = serverFile({ name: "a.v", text: "module secret(); endmodule" });
  const encoded = encodeSessionSnapshot({ sourceFiles: [{ ...remote, parsed: { secret: "private" }, token: "credential" }] });
  assert.doesNotMatch(encoded, /private|credential|secret|parsed|token/);
  const saved = JSON.parse(encoded);
  assert.deepEqual(decodeSessionSnapshot(saved).sourceFiles, [remote]);
  const invalid = { code: "session.invalid-files" };
  for (const patch of [{ serverRef: "/tmp/private.verilog" }, { serverRef: "short" }, { serverRef: "a".repeat(129) },
    { identity: { ...remote.identity, fingerprint: "fnv1a32:00000000" } }, { identity: null }, { text: "untrusted" },
    { parsed: {} }, { path: "/tmp/a.v" }, { name: "../a.v" }])
    assert.throws(() => decodeSessionSnapshot({ ...saved, sourceFiles: [{ ...remote, ...patch }] }), invalid);
  for (const patch of [{ sourceFiles: [] }, { source: "text" }, { version: 2 }, { sourceFiles: [remote, null] }])
    assert.throws(() => decodeSessionSnapshot({ ...saved, ...patch }), invalid);
});

test("mixed base/view storage counts local UTF-16 units, isolates tabs and never replaces good files on quota failure", () => {
  const a = storage(), b = storage();
  const remote = serverFile({ name: "remote.v", text });
  const snapshot = length => ({ sourceLabel: "pair", sourceFiles: [{ name: "local.v", text: "x".repeat(length) }, remote],
    moduleName: "top", searchQuery: "base" });
  for (const length of [65535, 65536, 65537]) {
    assert.ok(saveSessionStateResult(snapshot(length), a).ok);
    assert.ok(saveSessionStateResult({ ...snapshot(length), searchQuery: "changed" }, a).ok);
    assert.equal(a.writes.at(-1)[0], length < 65536 ? FILE_SESSION_STATE_KEY : filesViewKey);
  }
  assert.ok(saveSessionStateResult(snapshot(65537), b).ok);
  b.setItem(filesViewKey, a.getItem(filesViewKey));
  assert.equal(loadSessionStateResult(b).value.searchQuery, "base");
  const changed = snapshot(65537);
  changed.sourceFiles[1] = { ...remote, serverRef: "opaque-reference_02" };
  for (const [key, candidate] of [[filesViewKey, snapshot(65537)], [FILE_SESSION_STATE_KEY, changed], [SESSION_STATE_KEY, first]]) {
    a.fail = key;
    assert.equal(saveSessionStateResult(candidate, a).error, quota);
    const { previous } = loadSessionStateResult(a);
    assert.equal(previous.searchQuery, "changed");
    assert.deepEqual(previous.sourceFiles[1], remote);
  }
  a.fail = null;
  assert.ok(saveSessionStateResult(changed, a).ok);
  assert.equal(a.writes.at(-1)[0], FILE_SESSION_STATE_KEY);
  assert.equal(loadSessionStateResult(a).value.sourceFiles[1].serverRef, "opaque-reference_02");
  assert.ok(saveSessionStateResult(first, a).ok);
  assert.equal(a.getItem(FILE_SESSION_STATE_KEY), null);
  assert.equal(loadSessionStateResult(a).value.source, text);
  assert.equal(loadSessionStateResult(b).value.sourceFiles[1].serverRef, remote.serverRef);
});

test("damaged view keys recover only the baseline with a scoped warning, not a mixed session", t => {
  const tab = storage();
  useTab(t, tab);
  saveSessionStateResult(first, tab);
  saveSessionStateResult({ ...first, searchQuery: "changed" }, tab);
  const view = JSON.parse(tab.getItem(viewKey));
  for (const bad of ["{", JSON.stringify({ ...view, source: "another source" }), JSON.stringify({ ...view, version: 3 })]) {
    tab.setItem(viewKey, bad);
    const logs = [];
    const value = restoreWorkbenchStorage({ windowTarget: { addEventListener() {} }, setCellConfig() {},
      getSessionSnapshot: () => null, logProcess: (...args) => logs.push(args) });
    assert.equal(value.source, text);
    assert.equal(value.searchQuery, "first");
    assert.equal(logs.length, 1);
    const [level, , , details] = logs[0];
    assert.equal(level, "warning");
    assert.equal(details.code, "session.view-invalid");
    assert.equal(details.moduleName, "top");
    assert.ok(details.error.stack);
    assert.doesNotMatch(JSON.stringify(logs), /x{100}/);
  }
});

test("only quota failures suppress automatic saves in the same document revision; retry and replacement remain live", async t => {
  const tab = storage(), state = createAppState(), logs = [];
  useTab(t, tab);
  Object.assign(state, { currentSource: text, currentSourceLabel: "same.v", currentModule: { name: "top" },
    document: { documentId: "primary", sourceRevision: 1 } });
  let retry, notice;
  const controller = createSessionPersistenceController({ state, services: { setStatus() {}, logProcess: (...args) => logs.push(args) },
    showSaveNotice: (value, attempt) => { notice = value; retry = attempt; } });
  const tick = async (fn = controller.persistSession) => { fn(); await new Promise(resolve => setTimeout(resolve, 200)); };
  tab.fail = SESSION_STATE_KEY;
  await tick();
  assert.ok(notice.marked);
  assert.equal(tab.writes.length, 2);
  await tick();
  assert.equal(tab.writes.length, 2);
  await tick(retry);
  assert.equal(tab.writes.length, 4);
  assert.equal(logs.length, 1);
  state.document.sourceRevision++;
  await tick();
  assert.equal(tab.writes.length, 6);
  assert.equal(logs.length, 2);
  tab.fail = null;
  await tick(retry);
  assert.equal(notice, null);
  assert.equal(logs[2][0], "info");
  assert.equal(loadSessionStateResult(tab).value.source, text);
});
