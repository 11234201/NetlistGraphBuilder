import assert from "node:assert/strict";
import test from "node:test";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createAigSourceActions } from "../../src/app/aig_source_actions.js";
import {
  executeStartupManifest,
  fetchStartupManifest,
  normalizeStartupManifest
} from "../../src/app/startupController.js";

const MANIFEST = {
  version: 1,
  inputs: {
    cellConfig: { name: "cells.json", text: "config" },
    netlist: { name: "design.v", text: "netlist" },
    timing: { name: "timing.txt", text: "timing" }
  },
  target: { module: "top", focus: "u0", faninDepth: 2, fanoutDepth: 1 }
};

test("startup controller executes inputs and target in dependency order", async () => {
  const calls = [];
  const handlers = {
    configureTarget: async () => calls.push("target"),
    loadCellConfig: async () => calls.push("config"),
    loadNetlist: async () => calls.push("netlist"),
    ensureDesign: async () => calls.push("design"),
    loadTiming: async () => calls.push("timing"),
    selectModule: async () => calls.push("module"),
    focusCell: async () => calls.push("focus"),
    ready: async () => calls.push("ready")
  };

  await executeStartupManifest(MANIFEST, handlers);
  assert.deepEqual(calls, ["target", "config", "netlist", "design", "timing", "module", "focus", "ready"]);
});

test("replacing startup during an awaited stage prevents every later handler", async () => {
  const stages = ["configureTarget", "loadCellConfig", "loadNetlist", "ensureDesign", "loadTiming", "selectModule", "focusCell"];
  for (const heldStage of stages) {
    const requests = createImportRequests(), request = requests.begin();
    const calls = [];
    let release, entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const handlers = Object.fromEntries([...stages, "ready"].map((name) => [name, () => {
      calls.push(name);
      if (name === heldStage) {
        entered();
        return new Promise((resolve) => { release = resolve; });
      }
    }]));
    const pending = executeStartupManifest(MANIFEST, handlers, { signal: request.signal });
    await started;
    requests.begin();
    release();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(calls, stages.slice(0, stages.indexOf(heldStage) + 1), heldStage);
  }
});

test("startup manifest normalization rejects malformed data without mutation", () => {
  const normalized = normalizeStartupManifest(MANIFEST);
  normalized.target.module = "changed";
  assert.equal(MANIFEST.target.module, "top");
  assert.throws(() => normalizeStartupManifest({ version: 2 }), /Unsupported/);
  assert.throws(() => normalizeStartupManifest({ version: 1, target: { faninDepth: -1 } }), /0 to 99/);
  assert.throws(() => normalizeStartupManifest({ version: 1, inputs: { netlist: {} } }), /must contain text/);
});

test("startup manifest fetch is opt-in and uses the same-origin endpoint", async () => {
  let requested = null;
  assert.equal(await fetchStartupManifest("", async () => { throw new Error("unused"); }), null);
  const manifest = await fetchStartupManifest("?startup=1", async (url, options) => {
    requested = { url, options };
    return { ok: true, json: async () => ({...MANIFEST,inputs:{}}) };
  });
  await assert.rejects(fetchStartupManifest("?startup=1", async () => ({ok:true,json:async () => MANIFEST})),
    {code:"UNAVAILABLE"});
  assert.equal(requested.url, "./__ngb_startup_target__.json");
  assert.equal(requested.options.cache, "no-store");
  assert.equal(manifest.target.focus, "u0");
});

test("a legacy launcher cannot send a file when the page requests only startup targets", async () => {
  const requests = [];
  for (const status of [403, 404]) {
    await assert.rejects(fetchStartupManifest("?startup=1", async url => {
      requests.push(url);
      if (url === "./__ngb_startup__.json") return { ok: true, json: async () => MANIFEST };
      return { ok: false, status, json: () => assert.fail("must reject before reading") };
    }), { code: "UNAVAILABLE" });
  }
  assert.deepEqual(requests, ["./__ngb_startup_target__.json", "./__ngb_startup_target__.json"]);
});

test("AIG reload ignores the page's Debug option while explicit startup and provider URLs still take precedence", async () => {
  const saved = { id: "g1", source: { name: "test.blif" }, view: { selectedId: "cell" } };
  for (const [search, restore] of [["", true], ["?debug=1", true], ["?debug=0", true],
    ["?startup=1&debug=1", false], ["?debug=1&provider=1", false], ["?renderer=svg", false]]) {
    const calls = [];
    const actions = createAigSourceActions({
      windowTarget: { location: { search } },
      storage: { load() { calls.push("load"); return saved; } },
      collection: { restore: value => value }, beginImport: createImportRequests().begin,
      open(domain, source, view) { calls.push(domain, source.name, view.selectedId); return true; },
      diagnostics: { failure: error => { throw error; } }
    });
    await actions.initialize(() => calls.push("fallback"));
    assert.deepEqual(calls, restore ? ["load", "aig", "test.blif", "cell"] : ["fallback"], search);
  }
  const manifest = await fetchStartupManifest("?debug=1&startup=1", async () => ({ ok: true, json: async () => ({...MANIFEST,inputs:{}}) }));
  assert.equal(manifest.target.module, "top");
});

test("startup focus accepts a stable array and dispatches it as one multi-root action", async () => {
  const focusRoots = [];
  const manifest = { ...MANIFEST, target: { ...MANIFEST.target, focus: ["u1", "u0", "u1"] } };
  const normalized = normalizeStartupManifest(manifest);
  assert.deepEqual(normalized.target.focus, ["u1", "u0"]);
  await executeStartupManifest(manifest, {
    focusCells: async (roots) => focusRoots.push(roots)
  });
  assert.deepEqual(focusRoots, [["u1", "u0"]]);
});

test("startup focus preserves cell/net occurrence targets", () => {
  const manifest = normalizeStartupManifest({
    version: 1,
    target: {
      focus: [
        { kind: "cell", localId: "leaf", occurrencePath: ["u_right"] },
        { kind: "net", localId: "out", occurrencePath: ["u_right"] },
        { kind: "cell", localId: "leaf", occurrencePath: ["u_right"] }
      ]
    }
  });
  assert.deepEqual(manifest.target.focus, [
    { kind: "cell", localId: "leaf", occurrencePath: ["u_right"] },
    { kind: "net", localId: "out", occurrencePath: ["u_right"] }
  ]);
});

test("startup focus rejects malformed occurrence targets", () => {
  assert.throws(() => normalizeStartupManifest({
    version: 1,
    target: { focus: { kind: "net", localId: "out", occurrencePath: [""] } }
  }), /occurrencePath/);
});
