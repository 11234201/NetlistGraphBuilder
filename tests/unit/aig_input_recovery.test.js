import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createAigCollectionFileInput } from "../../src/app/aig_source_actions.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { detectQuickInputKind } from "../../src/app/quickInput.js";
import { createRemoteFileImport } from "../../src/app/remote_file_import.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigCollectionStorage } from "../../src/persistence/aig_collection_storage.js";

const sample = { name: "same.blif", text: ".model test\n.inputs a\n.outputs a\n.end" };
const request = () => createImportRequests().begin();
function fixture() {
  const writes = [], errors = [], activations = [];
  const target = {
    getItem(key) { return this[key] ?? null; },
    setItem(key, value) { writes.push(key); this[key] = value; },
    removeItem(key) { delete this[key]; }
  };
  const storage = createAigCollectionStorage(() => target);
  const collection = createAigCollection({
    validate: () => "blif", render() {},
    activate(source, view, ticket) {
      activations.push(view);
      collection.commit(source, view?.graphId, ticket);
    }
  });
  const ticket = request();
  const load = createAigCollectionFileInput({
    beginImport: () => ticket, addGraphs: collection.add,
    capacity: collection.capacity, initialView: () => ({ focus: { viewMode: "search-first" } }),
    hasWorkspace: () => true, diagnostics: { context: () => ({}), failure: e => errors.push(e) }
  });
  return { collection, storage, target, writes, errors, activations, ticket,
    read: files => load({ target: { files } }) };
}

test("AIGER goes to the unsupported-format diagnostic before Timing, including renamed and pasted content", () => {
  const text = readFileSync(new URL("../fixtures/aig/shared_cone_reference.aag", import.meta.url), "utf8");
  for (const [name, source] of [["graph.aag", text], ["graph.txt", text], [undefined, text], ["net.aig", "aig 4 2 0 1 2\n8\n"]]) {
    assert.equal(detectQuickInputKind(source, { name }), "aig");
    assert.throws(() => importAigSource(source, { name }), error =>
      error.code === "aig.unsupported-aiger" && error.diagnostic.line === 1 && /ABC.*BLIF/.test(error.message));
  }
  for (const text of ["aig 3 4", "aig 1 2 3 4 5", "point at rt\naag 3 4"]) assert.equal(detectQuickInputKind(text), "timing");
});

test("remote AIGER inputs report the original import error and never reach Timing", async () => {
  const text = readFileSync(new URL("../fixtures/aig/shared_cone_reference.aag", import.meta.url), "utf8");
  const kinds = [], failures = [];
  const run = createRemoteFileImport({
    context: () => ({ mode: "Single", documentId: "previous" }), importRequests: createImportRequests(),
    loadText(source, { kind, label }) {
      kinds.push(kind);
      return importAigSource(source, { name: label });
    },
    logFile: (error, command, id, details) => failures.push({ error, command, id, details })
  });
  for (const name of ["files import", "design open", "aig open"]) {
    await assert.rejects(run({ id: "unsupported", name, opts: {}, files: [{ text, name: "renamed.txt" }] }), error =>
      error.files[0].kind === "aig" && error.files[0].error.code === "aig.unsupported-aiger");
  }
  assert.deepEqual(kinds, ["aig", "aig", "aig"]);
  assert.equal(failures.length, 1, "only mixed import owns per-file diagnostics");
  assert.equal(failures[0].error.code, "aig.unsupported-aiger");
  assert.equal(failures[0].details.documentId, "previous");
});

test("explicit Add checks the remaining capacity before reading and snapshots the mode of dormant graphs", async () => {
  const { collection, errors, read, activations } = fixture();
  collection.commit(sample);
  let count = 0;
  const files = Array.from({ length: 64 }, () => ({ name: sample.name, text: async () => { count++; return sample.text; } }));
  await read(files);
  assert.equal(count, 0);
  assert.equal(errors[0].code, "COLLECTION_LIMIT");
  await read(files.slice(1));
  assert.equal(count, 63);
  assert.equal(collection.list().length, 64);
  assert.equal(activations.length, 0);
  await collection.switchTo("g64", request());
  assert.equal(activations[0].focus.viewMode, "search-first");
});

test("cancelling an Add stops further reads and never queues a partial collection", async () => {
  const { collection, errors, ticket, read } = fixture();
  collection.commit(sample);
  let reads = 0;
  await read(Array.from({ length: 8 }, () => ({ name: "a.blif", async text() {
    reads++; ticket.cancel(); return sample.text;
  } })));
  assert.equal(reads, 1);
  assert.equal(collection.list().length, 1);
  assert.deepEqual(errors, []);
});

test("single graph view changes reuse source records and retry only after an explicit request or source change", () => {
  const { collection, storage, target, writes } = fixture();
  collection.commit(sample);
  collection.save({}, storage);
  for (let i = 0; i < 5; i++) collection.save({ selectedId: "n" + i }, storage);
  assert.equal(writes.filter(key => key.startsWith("ngb.aig-source.")).length, 1);
  assert.equal(storage.load().entries[0].view.selectedId, "n4");
  let attempts = 0;
  const set = target.setItem;
  target.setItem = () => { attempts++; throw new DOMException("full", "QuotaExceededError"); };
  assert.throws(() => collection.save({}, storage), { name: "QuotaExceededError" });
  assert.equal(storage.load(), null);
  for (let i = 0; i < 5; i++) assert.equal(collection.save({}, storage), false);
  assert.equal(attempts, 1);
  target.setItem = set;
  collection.save({ selectedId: "n2" }, storage, { retry: true });
  assert.equal(storage.load().entries[0].view.selectedId, "n2");
});

test("the collection isolates missing, mismatched and invalid-version sources without reusing graph IDs", async () => {
  const { collection, storage, target } = fixture();
  const ticket = request(), identity = collection.geometryIdentity(null, ticket);
  collection.commit(sample, null, ticket);
  assert.equal(collection.geometryIdentity("g1"), identity);
  await collection.add([sample, sample, sample, sample], request());
  assert.notEqual(collection.geometryIdentity("g2"), identity);
  await collection.remove("g5", request());
  collection.save({ selectedId: "n1" }, storage);
  const manifestKey = "ngb.aig-collection.v1";
  const manifest = JSON.parse(target[manifestKey]);
  target.removeItem("ngb.aig-source.g2");
  target["ngb.aig-source.g3"] = JSON.stringify({ ...sample, text: "another" });
  manifest.records[3].view.normalizationVersion = 99;
  target[manifestKey] = JSON.stringify(manifest);
  const archive = storage.load();
  assert.deepEqual(archive.entries.map(entry => entry.id), ["g1"]);
  assert.deepEqual(archive.unavailable.map(entry => entry.id), ["g2", "g3", "g4"]);
  const next = fixture().collection;
  next.restore(archive);
  assert.ok(target["ngb.aig-source.g3"], "loading alone never discards source data");
  next.save({}, storage);
  assert.equal(target["ngb.aig-source.g3"], undefined, "committing the repaired manifest frees old source quota");
  assert.equal(target["ngb.aig-source.g4"], undefined);
  await next.add([sample], request());
  assert.deepEqual(next.list().map(entry => entry.id), ["g1", "g6"]);
  manifest.records[1].id = "g1";
  target[manifestKey] = JSON.stringify(manifest);
  assert.throws(() => storage.load(), /graph ID/i);
});

test("active removal switches first, keeps the original on failure and cannot delete the last graph", async () => {
  let fail = true;
  const collection = createAigCollection({
    validate: () => "blif", render() {},
    async activate(source, view, ticket) {
      if (fail) throw new Error("layout failed");
      collection.commit(source, view.graphId, ticket);
    }
  });
  collection.commit(sample);
  await collection.add([sample], request());
  await assert.rejects(collection.remove("g1", request()), /layout failed/);
  assert.equal(collection.list().length, 2);
  assert.equal(collection.active(), "g1");
  fail = false;
  await collection.remove("g1", request());
  assert.deepEqual(collection.list().map(entry => entry.id), ["g2"]);
  assert.equal(collection.active(), "g2");
  await assert.rejects(collection.remove("g2", request()), { code: "LAST_GRAPH" });
});
