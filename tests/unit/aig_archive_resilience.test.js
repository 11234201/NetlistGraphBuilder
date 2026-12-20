import assert from "node:assert/strict";
import test from "node:test";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createDomainWorkspaceDiagnostics } from "../../src/app/domain_workspace_diagnostics.js";
import { normalizePanels } from "../../src/app/aig_panel_state.js";
import { createAigCollectionStorage } from "../../src/persistence/aig_collection_storage.js";

const manifest = "ngb.aig-collection.v1";
const first = "ngb.aig-source.g1";
function memory() {
  return {
    getItem(key) { return this[key] ?? null; },
    setItem(key, value) { if (this.blocked === key) throw this.failure; this[key] = value; },
    removeItem(key) { delete this[key]; }
  };
}

test("partial panel damage resets only invalid fields and does not log saved values", () => {
  const warnings = [];
  const options = { onInvalid: warning => warnings.push(warning) };
  const panels = normalizePanels({
    navigator: { tab: "objects", query: { toString: 1 }, nameQuery: "private", sort: "fanout",
      analysisFilter: "unknown", type: ["po"], page: -1, extra: "ignored" },
    inspector: { tab: "source", page: "42", otherPages: { connections: 2, analysis: [] },
      mapping: { signalId: "bad", name: "secret" }, ciExpanded: 1 },
    analysis: { category: "block", selectedId: [], page: 3, type: "mux", detailPage: 0.1,
      detailSection: ["path-a"], detailPages: { union: 3, uses: -1, extra: 0 } }
  }, options);
  assert.deepEqual(panels.navigator, { tab: "objects", type: "ports", sort: "fanout", page: 0, query: "",
    analysisFilter: "all", nameQuery: "private" });
  assert.deepEqual(panels.inspector, { tab: "source", page: 0, otherPages: { connections: 2 } });
  assert.deepEqual(panels.analysis, { category: "block", selectedId: null, page: 3, type: "mux",
    detailPage: 0, detailPages: { union: 3 } });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].invalidCount > 8);
  assert.equal(warnings[0].fields.length, 8);
  assert.doesNotMatch(JSON.stringify(warnings), /private|secret|toString/);
  for (const mapping of [
    { nodeId: "n1", id: "abc", label: "abc", line: 1, column: 2, inverted: true, alias: true },
    { nodeId: "n1", signalId: "abc", name: "abc", usage: "driver", line: 1, inverted: true, conflict: false }
  ]) {
    const legacy = { inspector: { tab: "analysis", page: 3, mapping: { ...mapping, unknown: true } } };
    assert.deepEqual(normalizePanels(legacy, options).inspector, { tab: "analysis", page: 3, ciExpanded: true, mapping });
  }
  assert.equal(warnings.length, 1);
});

const records = () => [
  { id: "g1", source: { name: "same.blif", text: "a", levelFile: { name: "a.level", text: "a 3" } }, view: {} },
  { id: "g2", source: { name: "same.blif", text: "b" }, view: {} }
];

test("old manifests can migrate Level identities and preserve missing, changed and invalid attachment states", () => {
  const storage = memory();
  const archive = createAigCollectionStorage(() => storage);
  archive.save(records(), "g1");
  const before = JSON.parse(storage[manifest]);
  const identity = before.records[0].levelIdentity;
  assert.equal(identity.version, 1);
  assert.equal(before.records[1].levelIdentity, null);
  delete before.records[0].levelIdentity;
  storage[manifest] = JSON.stringify(before);
  const legacy = archive.load();
  assert.equal(legacy.entries[0].levelIssue, undefined);
  archive.save(legacy.entries, "g1");
  assert.deepEqual(JSON.parse(storage[manifest]).records[0].levelIdentity, identity);
  for (const levelFile of [undefined, null, { name: "x" }, { name: "b.level", text: "a 3" }, { name: "a.level", text: "a 9" }]) {
    storage[first] = JSON.stringify({ ...records()[0].source, levelFile });
    const { entries, unavailable } = archive.load();
    assert.equal(unavailable.length, 0);
    assert.ok(entries[0].levelIssue);
    assert.equal(entries[1].levelIssue, undefined);
  }
  storage[first] = JSON.stringify(records()[0].source);
  before.records[0].levelIdentity = { ...identity, version: 20 };
  storage[manifest] = JSON.stringify(before);
  assert.ok(archive.load().entries[0].levelIssue);
});

test("unverified Level data survives another graph save and a cancelled recovery until explicit successful commit", async () => {
  const storage = memory();
  const archive = createAigCollectionStorage(() => storage);
  archive.save(records(), "g1");
  storage[first] = storage[first].replace("a 3", "a 9");
  const request = { signal: new AbortController().signal };
  let cancel = true;
  const collection = createAigCollection({
    render() {},
    async activate(input, view) {
      if (view.graphId === "g1") {
        assert.equal(input.levelFile, undefined);
        assert.equal(view.focus.viewMode, "search-first");
        if (cancel) throw new DOMException("cancelled", "AbortError");
      }
      collection.commit(input, view.graphId);
    }
  });
  collection.restore(archive.load());
  await collection.recover("g2", request, false);
  collection.save({}, archive);
  assert.ok(archive.load().entries[0].levelIssue);
  await assert.rejects(collection.switchTo("g1", request), { graphId: "g1", code: "aig.level-mismatch" });
  await assert.rejects(collection.recover("g1", request, true), { code: "aig.level-mismatch" });
  await assert.rejects(collection.recover("g1", request, true, true), { name: "AbortError" });
  assert.equal(collection.active(), "g2");
  assert.equal(collection.file("g1", true).text, "a 9");
  collection.save({}, archive);
  assert.ok(archive.load().entries[0].levelIssue);
  cancel = false;
  await collection.recover("g1", request, true, true);
  collection.save({}, archive);
  assert.equal(collection.active(), "g1");
  assert.equal(collection.file("g1", true), undefined);
  assert.equal(archive.load().entries[0].levelIssue, undefined);
  assert.equal(JSON.parse(storage[manifest]).records[0].levelIdentity, null);
});

test("save diagnostics identify the failing record or manifest without parsing text, deduplicate retries and reset after success", () => {
  const storage = memory(), entries = records(), reports = [];
  storage.failure = new DOMException("Quota denied", "QuotaExceededError");
  const archive = createAigCollectionStorage(() => storage);
  const diagnostics = createDomainWorkspaceDiagnostics({
    readWorkspace: () => null, readSession: () => null, readGraphId: () => "g1",
    logProcess: (_level, _scope, _message, details) => reports.push(details)
  });
  const save = retry => {
    let failure;
    try {
      if (archive.save(entries, "g1", { retry, onFailure: value => { failure = value; } }) === false) return false;
      diagnostics.saved();
      return true;
    } catch (error) {
      assert.equal(error, storage.failure);
      diagnostics.saveFailed(error, failure);
    }
  };
  storage.blocked = "ngb.aig-source.g2";
  save();
  assert.equal(save(), false);
  save(true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].stage, "source");
  assert.equal(reports[0].graphId, "g2");
  assert.equal(reports[0].activeGraphId, "g1");
  assert.equal(reports[0].failedRecordId, "g2");
  assert.equal(reports[0].error, storage.failure);
  storage.blocked = manifest;
  save(true);
  assert.equal(reports[1].stage, "manifest");
  assert.equal(reports[1].failedRecordId, undefined);
  assert.equal(archive.load(), null);
  storage.blocked = null;
  assert.equal(save(true), true);
  storage.blocked = manifest;
  save();
  assert.equal(reports.length, 3);
  assert.throws(() => archive.save(entries, "g1", {
    retry: true, onFailure() { throw new Error("Sink unavailable"); }
  }), error => error === storage.failure);
});
