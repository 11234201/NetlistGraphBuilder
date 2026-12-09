import { restoreWorkbenchStorage } from "../../src/app/workbench_storage.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createPreferencesController } from "../../src/app/preferences_controller.js";
import { createAppState } from "../../src/app/appState.js";
import assert from "node:assert/strict";
import test from "node:test";
import { decodeSessionSnapshot, encodeSessionSnapshot, SESSION_CODEC_VERSION } from "../../src/persistence/session_codec.js";
import { LEGACY_SESSION_STATE_KEY, SESSION_STATE_KEY, loadSessionState, saveSessionState } from "../../src/app/sessionState.js";

test("session v2 codec preserves domain, unit and source identity", () => {
  const snapshot = {
    domainId: "netlist",
    documentId: "netlist:example",
    unitId: "top",
    sourceIdentity: { name: "top.v", size: 42 },
    source: "module top; endmodule"
  };
  const decoded = decodeSessionSnapshot(encodeSessionSnapshot(snapshot));

  assert.equal(decoded.version, SESSION_CODEC_VERSION);
  assert.equal(decoded.documentId, "netlist:example");
  assert.equal(decoded.unitId, "top");
  assert.deepEqual(decoded.sourceIdentity, { name: "top.v", size: 42, fingerprint: "fnv1a32:d94b1d8a" });
  assert.deepEqual(decoded.presentationPolicy, { gateSymbolMode: "rectangle" });
});

test("session v2 codec preserves an explicit gate symbol mode", () => {
  const decoded = decodeSessionSnapshot(encodeSessionSnapshot({
    presentationPolicy: { gateSymbolMode: "conventional" }
  }));
  assert.deepEqual(decoded.presentationPolicy, { gateSymbolMode: "conventional" });
  const rectangle = decodeSessionSnapshot(encodeSessionSnapshot({
    presentationPolicy: { gateSymbolMode: "rectangle" }
  }));
  assert.deepEqual(rectangle.presentationPolicy, { gateSymbolMode: "rectangle" });
});

test("session v2 codec preserves occurrence-aware focused root refs", () => {
  const decoded = decodeSessionSnapshot(encodeSessionSnapshot({
    focusedRootRefs: [{
      documentId: "netlist:example",
      unitId: "child",
      kind: "cell",
      localId: "leaf",
      occurrencePath: ["u_right"]
    }]
  }));
  assert.deepEqual(decoded.focusedRootRefs, [{
    documentId: "netlist:example",
    unitId: "child",
    kind: "cell",
    localId: "leaf",
    occurrencePath: ["u_right"]
  }]);
});

test("session v2 codec drops malformed focused root refs without breaking old snapshots", () => {
  const decoded = decodeSessionSnapshot({
    version: 2,
    focusedRootRefs: [{ documentId: "doc", unitId: "top", kind: "cell" }, "bad"]
  });
  assert.deepEqual(decoded.focusedRootRefs, []);
});

test("legacy session v1 fixture migrates a single module identity", () => {
  const migrated = decodeSessionSnapshot({
    version: 1,
    source: "module old; endmodule",
    sourceLabel: "old.v",
    moduleName: "old",
    coneRootNodeId: "cell:u0"
  });

  assert.equal(migrated.version, 2);
  assert.equal(migrated.domainId, "netlist");
  assert.equal(migrated.unitId, "old");
  assert.equal(migrated.sourceIdentity.name, "old.v");
  assert.equal(migrated.sourceIdentity.size, 21);
  assert.match(migrated.sourceIdentity.fingerprint, /^fnv1a32:/);
});

test("session storage prefers v2 and falls back to the legacy key", () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) };
  values.set(LEGACY_SESSION_STATE_KEY, JSON.stringify({ version: 1, moduleName: "legacy", source: "x" }));
  assert.equal(loadSessionState(storage).unitId, "legacy");

  assert.equal(saveSessionState({ domainId: "memory-aig", unitId: "top" }, storage), true);
  assert.ok(values.has(SESSION_STATE_KEY));
  assert.equal(loadSessionState(storage).domainId, "memory-aig");
});

test("session codec rejects malformed and unsupported inputs", () => {
  assert.throws(() => decodeSessionSnapshot("{"), /Invalid session JSON/);
  assert.throws(() => decodeSessionSnapshot({ version: 99 }), /Unsupported session version/);
});

test("session storage access errors are contained even when the global getter throws", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("blocked"); } });
  try {
    assert.equal(loadSessionState(), null);
    assert.equal(saveSessionState({ domainId: "netlist" }), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  }
});

test("session storage reports failure when no writable storage is available", () => {
  assert.equal(saveSessionState({ domainId: "netlist" }, null), false);
  assert.equal(saveSessionState({ domainId: "netlist" }, {}), false);
});

test("corrupt multi-source archives report the module and file count without including source text", () => {
  assert.throws(() => decodeSessionSnapshot({
    version: 2, moduleName: "top", sourceFiles: [{ name: "one.v", text: "private source" }, null]
  }), error => {
    assert.equal(error.code, "session.invalid-files");
    assert.equal(error.fileCount, 2);
    assert.equal(error.moduleName, "top");
    assert.doesNotMatch(error.message, /private source/);
    return true;
  });
});

test("legacy collapse requests produce one notice and restore ordinary view preferences", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  const entries = [];
  const sync = () => {};
  const preferences = createPreferencesController({
    state, elements: { coneDepthInput: {}, faninDepthInput: {}, fanoutDepthInput: {}, gateSymbolModeSelect: {} },
    services: { singleViewSession: { importQuery: sync, importState: sync }, clamp: value => value,
      layoutSpacingController: { sync }, timingDisplayController: { sync }, logProcess: (...args) => entries.push(args) }
  });
  preferences.applySessionPreferences(decodeSessionSnapshot({ version: 1, collapseLargeGroups: true, moduleName: "top" }));
  assert.equal(state.collapseLargeGroups, false);
  assert.deepEqual(entries.map(([level, phase, , details]) => [level, phase, details.operation, details.code]),
    [["warning", "persistence", "session.restore", "display.legacy-collapse-ignored"]]);
  preferences.applySessionPreferences(decodeSessionSnapshot({ version: 2 }));
  assert.equal(entries.length, 1);
});

test("a closing workspace retains its snapshot failure when the log sink throws", () => {
  const failure = new Error("snapshot unavailable");
  let close, receivedError;
  restoreWorkbenchStorage({
    windowTarget: { addEventListener(_name, callback) { close = callback; } },
    setCellConfig() {},
    logProcess(_level, _phase, _message, details) { receivedError = details.error; throw new Error("sink unavailable"); },
    getSessionSnapshot() { throw failure; }
  });
  assert.doesNotThrow(() => close());
  assert.equal(receivedError, failure);
});
