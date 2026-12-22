import assert from "node:assert/strict";
import test from "node:test";
import { loadSessionStateResult, saveSessionStateResult, SESSION_STATE_KEY, LEGACY_SESSION_STATE_KEY,
  UNSAVED_SESSION_KEY } from "../../src/persistence/session_storage.js";
import { loadStoredCellConfigResult, saveStoredCellConfig } from "../../src/persistence/cell_config_storage.js";
import { createEmptyCellConfig } from "../../src/infer/cellConfig.js";
import { restoreWorkbenchStorage } from "../../src/app/workbench_storage.js";
import { initializeWorkbench } from "../../src/app/workbench_startup.js";
import { createProcessLog } from "../../src/app/processLog.js";

function installGlobal(t, name, descriptor) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, ...descriptor });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

test("storage results distinguish empty data, invalid data, and unavailable storage", () => {
  const empty = { getItem: () => null };
  assert.deepEqual(loadSessionStateResult(empty), { ok: true, value: null });
  assert.deepEqual(loadStoredCellConfigResult(empty), { ok: true, value: createEmptyCellConfig() });
  for (const read of [loadSessionStateResult, loadStoredCellConfigResult]) {
    const corrupt = read({ getItem: () => "{" });
    assert.equal(corrupt.ok, false);
    assert.ok(corrupt.error.stack);
    for (const storage of [null, undefined, {}]) {
      const unavailable = read(storage);
      assert.equal(unavailable.ok, false);
      assert.match(unavailable.error.message, /storage is unavailable/);
    }
  }
});

test("storage results preserve the original thrown value, including non-Error exceptions", () => {
  for (const failure of [new Error("quota"), null, "denied"]) {
    const storage = { getItem() { throw failure; }, setItem() { throw failure; } };
    for (const result of [loadSessionStateResult(storage), loadStoredCellConfigResult(storage), saveSessionStateResult({}, storage)]) {
      assert.equal(result.ok, false);
      assert.strictEqual(result.error, failure);
    }
  }
  const result = saveSessionStateResult({ circular: null }, { setItem() {} });
  assert.equal(result.ok, true);
  const circular = {};
  circular.self = circular;
  assert.equal(saveSessionStateResult(circular, { setItem() { assert.fail("encoding must fail first"); } }).ok, false);
});

test("missing Cell Config storage never reports a successful save", () => {
  for (const storage of [null, undefined, {}]) {
    assert.throws(() => saveStoredCellConfig(createEmptyCellConfig(), storage), /storage is unavailable/);
  }
});

test("storage getter failures are returned intact", (t) => {
  const failure = new Error("storage disabled");
  for (const name of ["sessionStorage", "localStorage"]) installGlobal(t, name, { get() { throw failure; } });
  assert.strictEqual(loadSessionStateResult().error, failure);
  assert.strictEqual(saveSessionStateResult({}).error, failure);
  assert.strictEqual(loadStoredCellConfigResult().error, failure);
  assert.throws(() => saveStoredCellConfig(createEmptyCellConfig()), (error) => error === failure);
});

function boot(t, { sessionStorage, localStorage, snapshot = null }) {
  installGlobal(t, "sessionStorage", { value: sessionStorage });
  installGlobal(t, "localStorage", { value: localStorage });
  const log = createProcessLog(), listeners = new Map();
  let cellConfig;
  const restored = restoreWorkbenchStorage({
    windowTarget: { addEventListener: (name, callback) => listeners.set(name, callback) },
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    setCellConfig: (value) => { cellConfig = value; },
    getSessionSnapshot: () => typeof snapshot === "function" ? snapshot() : snapshot
  });
  return { log, restored, cellConfig, unload: () => listeners.get("beforeunload")() };
}

function tabStorage() {
  const records = new Map([["other", "unrelated preferences"]]);
  const quota = new DOMException("Full", "QuotaExceededError");
  return { quota, records, full: false, markerBudget: Infinity,
    getItem: key => records.get(key) ?? null,
    setItem(key, value) {
      if (this.full && key === SESSION_STATE_KEY || key === UNSAVED_SESSION_KEY && value.length > this.markerBudget) throw quota;
      records.set(key, value);
    },
    removeItem: key => records.delete(key)
  };
}

test("failed saves block both v2 and legacy automatic restore until a successful write, even for same-name replacements", () => {
  for (const legacy of [false, true]) {
    const tab = tabStorage();
    const first = { sourceLabel: "same.v", moduleName: "before", source: "module before; endmodule" };
    const next = { sourceLabel: "same.v", moduleName: "after", source: "module after; endmodule" };
    tab.setItem(LEGACY_SESSION_STATE_KEY, JSON.stringify({ version: 1, ...first }));
    if (!legacy) assert.ok(saveSessionStateResult(first, tab).ok);
    tab.full = true;
    const failed = saveSessionStateResult(next, tab);
    assert.equal(failed.marked, true);
    assert.strictEqual(failed.error, tab.quota);
    const result = loadSessionStateResult(tab);
    assert.equal(result.value, null);
    assert.equal(result.previous.moduleName, "before");
    assert.equal(result.unsavedName, "same.v");
    tab.full = false;
    assert.ok(saveSessionStateResult(next, tab).ok);
    assert.equal(loadSessionStateResult(tab).value.moduleName, "after");
    assert.equal(tab.getItem(UNSAVED_SESSION_KEY), null);
    assert.equal(tab.getItem("other"), "unrelated preferences");
  }
});

test("a tiny marker works when a file name will not fit and a completely blocked marker keeps the original exception", () => {
  const tab = tabStorage();
  saveSessionStateResult({ sourceLabel: "small.v" }, tab);
  tab.full = true;
  tab.markerBudget = 1;
  assert.ok(saveSessionStateResult({ sourceLabel: "large.v" }, tab).marked);
  assert.equal(loadSessionStateResult(tab).unsavedName, "");
  assert.equal(loadSessionStateResult(tab).value, null);
  tab.markerBudget = 0;
  tab.removeItem(UNSAVED_SESSION_KEY);
  const result = saveSessionStateResult({ sourceLabel: "large.v" }, tab);
  assert.equal(result.marked, false);
  assert.strictEqual(result.error, tab.quota);
  assert.equal(loadSessionStateResult(tab).value.sourceLabel, "small.v");
});

test("unload retry clears an earlier failure and a broken snapshot blocks stale restore without leaking its data", t => {
  const tab = tabStorage();
  saveSessionStateResult({ sourceLabel: "small.v" }, tab);
  tab.full = true;
  saveSessionStateResult({ sourceLabel: "large.v" }, tab);
  const original = new Error("snapshot error");
  let broken = false;
  const { restored, unload, log } = boot(t, { sessionStorage: tab, localStorage: { getItem: () => null },
    snapshot() {
      if (broken) throw original;
      return { sourceLabel: "large.v", source: "not-for-log" };
    } });
  assert.equal(restored, null);
  tab.full = false;
  unload();
  assert.equal(loadSessionStateResult(tab).value.sourceLabel, "large.v");
  broken = true;
  unload();
  assert.equal(loadSessionStateResult(tab).value, null);
  assert.equal(log.entries()[0].details.error.stack, original.stack);
  assert.doesNotMatch(log.toJsonLines(), /not-for-log/);
});

test("a failed first save is distinct from an empty tab, including the minimum marker", () => {
  for (const markerBudget of [1, 100]) {
    const tab = tabStorage();
    tab.full = true;
    tab.markerBudget = markerBudget;
    assert.equal(saveSessionStateResult({ sourceLabel: "new.v" }, tab).marked, true);
    assert.deepEqual(loadSessionStateResult(tab), {
      ok: true, value: null, previous: null, unsavedName: markerBudget === 1 ? "" : "new.v"
    });
    tab.full = false;
    assert.ok(saveSessionStateResult({ sourceLabel: "new.v" }, tab).ok);
    assert.equal(loadSessionStateResult(tab).value.sourceLabel, "new.v");
    assert.equal(tab.getItem(UNSAVED_SESSION_KEY), null);
  }
});

for (const hasPrevious of [true, false]) test(`a failed save never supplies preferences or a netlist to explicit startup, Provider or AIG (previous=${hasPrevious})`, async t => {
  const tab = tabStorage();
  if (hasPrevious) saveSessionStateResult({ sourceLabel: "old.v" }, tab);
  tab.full = true;
  saveSessionStateResult({ sourceLabel: "new.v" }, tab);
  installGlobal(t, "sessionStorage", { value: tab });
  installGlobal(t, "localStorage", { value: { getItem: () => null } });
  for (const search of ["?provider=1", "?startup=1", ""]) {
    const started = [], preferences = [];
    await initializeWorkbench({
      windowTarget: { location: { search }, addEventListener() {} }, setCellConfig() {},
      applySessionPreferences: value => preferences.push(value),
      initializeDomain: fallback => search ? fallback() : started.push("aig"),
      initializeApplication: session => started.push(session),
      renderLayoutProviderOptions() {}, updateCalibrationControls() {}
    });
    assert.deepEqual(preferences, [null]);
    assert.deepEqual(started, search ? [null] : ["aig"]);
    assert.equal(loadSessionStateResult(tab).previous?.sourceLabel, hasPrevious ? "old.v" : undefined);
  }
});

test("bootstrap logs corrupt stored data and still starts with safe defaults", (t) => {
  let writes = 0;
  const corrupt = { getItem: () => '{"version":99}', setItem() { writes++; } };
  const { log, restored, cellConfig, unload } = boot(t, { sessionStorage: corrupt, localStorage: corrupt });
  assert.equal(restored, null);
  assert.deepEqual(cellConfig, createEmptyCellConfig());
  const entries = log.entries({ phase: "persistence", level: "error" });
  assert.deepEqual(entries.map((entry) => entry.details.operation), ["load-cell-config", "load-session"]);
  assert.ok(entries.every((entry) => entry.details.error.stack));
  unload();
  assert.equal(writes, 0, "no document means no unload snapshot to save");
  assert.equal(log.size, 2);
});

test("bootstrap restores valid storage without spurious errors and unload saves it", (t) => {
  const saved = [];
  const sessionStorage = { getItem: key => key === SESSION_STATE_KEY ? '{"version":2,"source":"module top; endmodule"}' : null,
    setItem: (...args) => saved.push(args) };
  const { restored, log, unload } = boot(t, { sessionStorage, localStorage: { getItem: () => null }, snapshot: { source: "new text" } });
  assert.equal(restored.source, "module top; endmodule");
  unload();
  assert.equal(JSON.parse(saved[0][1]).source, "new text");
  assert.equal(log.size, 0);
});

for (const failSnapshot of [false, true]) {
  test(`unload failure logs diagnostics without attaching the session; snapshotFailure=${failSnapshot}`, (t) => {
    const failure = new Error("unload failure", { cause: new Error("quota exceeded") });
    const storage = { getItem: () => null, setItem() { throw failure; } };
    const { log, unload } = boot(t, {
      sessionStorage: storage, localStorage: storage,
      snapshot: failSnapshot ? () => { throw failure; } : { source: "must-not-export" }
    });
    unload();
    const [entry] = log.entries({ phase: "persistence", level: "error" });
    assert.equal(log.size, 1);
    assert.equal(entry.details.operation, "save-session-on-unload");
    assert.equal(entry.details.error.stack, failure.stack);
    assert.equal(entry.details.error.cause.message, "quota exceeded");
    assert.doesNotMatch(log.toJsonLines(), /must-not-export/);
  });
}
