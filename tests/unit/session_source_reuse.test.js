import test from "node:test";
import assert from "node:assert/strict";
import { SESSION_STATE_KEY, UNSAVED_SESSION_KEY, loadSessionStateResult, saveSessionStateResult } from "../../src/persistence/session_storage.js";
import { createSessionPersistenceController } from "../../src/app/session_persistence_controller.js";
import { createAppState } from "../../src/app/appState.js";
import { restoreWorkbenchStorage } from "../../src/app/workbench_storage.js";

const viewKey = "netlistGraphBuilder.session.view.v2";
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
    assert.equal(tab.writes.at(-1)[0], SESSION_STATE_KEY);
    assert.ok(saveSessionStateResult(structuredClone(snapshot), tab).ok);
    assert.equal(tab.writes.at(-1)[0], viewKey);
    assert.deepEqual(loadSessionStateResult(tab).value.sourceFiles, files);
  }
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
