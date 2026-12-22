import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { assertEquivalentInput } from "../support/server_input_baseline.js";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createAigSourceActions } from "../../src/app/aig_source_actions.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { readAigCiLevelRows } from "../../src/domains/aig/aig_ci_level_text.js";
import { readAigLevelRows } from "../../src/domains/aig/aig_level_text.js";
import { importAigDocument, readAigSearchIndex, validateAigSource } from "../../src/domains/aig/parse_runtime.js";
import { prepareRemoteAig } from "../../src/domains/aig/remote_aig.js";
import { createFileIrReader, encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { aigSourceCharacters, collectionLimits, createAigCollectionStorage } from "../../src/persistence/aig_collection_storage.js";
import { decodeDomainWorkspace, encodeDomainWorkspace } from "../../src/persistence/domain_workspace_storage.js";
import { createSourceIdentity } from "../../src/persistence/source_identity.js";

const sample = name => ({ name, text: readFileSync(new URL("../fixtures/aig/" + name, import.meta.url), "utf8") });
const graph = sample("ci_metadata.blif"), level = sample("ci_metadata.csv");
const dot = sample("shared_cone.dot"), blif = sample("shared_cone.blif");
const serverId = name => "server-input-" + name.replaceAll(".", "-");
function decoded(kind, file) {
  const parsed = kind === "aig" ? importAigSource(file.text, { name: file.name })
    : file.name.endsWith(".csv") ? { format: "ci", rows: [...readAigCiLevelRows(file)] }
      : { format: "level", rows: [...readAigLevelRows(file)] };
  const input = { name: file.name, size: file.text.length, identity: createSourceIdentity(file.name, file.text), parsed };
  const descriptor = { kind, id: "input" };
  const read = createFileIrReader(descriptor);
  for (const frame of encodeFileIrFrames(input, descriptor)) {
    const value = read(JSON.parse(JSON.stringify(frame)));
    if (frame.done) return value;
  }
}

const remote = (kind, file, model = decoded(kind, file), options = {}) => prepareRemoteAig(kind, model, {
  name: file.name, size: Buffer.byteLength(file.text), serverRef: serverId(file.name), execute: runCooperativeTask, ...options
});

test("server DOT and BLIF enter the actual Worker as IR, preserving mappings, queries and selection aliases", async () => {
  const entry = new URL("../../src/domains/aig/parse_worker.js", import.meta.url);
  for (const file of [dot, blif, graph]) {
    const input = await remote("aig", file);
    const messages = [], phases = [];
    const result = await importAigDocument(input, { workerFactory: () => createModuleWorker(entry, messages),
      onProgress: update => phases.push(update.phase) });
    assert.equal(messages.length, 1);
    assert.equal(Object.hasOwn(messages[0], "text"), false);
    assert.equal(Object.hasOwn(messages[0], "serverRef"), false);
    assert.deepEqual(phases, ["index"]);
    assertEquivalentInput(result.model, importAigDocument(file).model);
    assert.equal(result.source.size, file.text.length);
    const query = createAigQuery(result.model.model, result.model.analysis);
    const index = readAigSearchIndex(result);
    for (const node of result.model.model.nodes) {
      assert.equal(query.getObject(node.id), node);
      assert.equal(index.find(item => item.id === node.id).sourceRefs, node.sourceRefs);
      assert.ok(Object.isFrozen(node.sourceRefs));
      for (const binding of node.nameMappings || []) {
        assert.equal(result.model.model.nameMappings[query.mappingIndex(node.id, binding)], binding);
        assert.ok(searchAigIndex(index, binding.name).length);
      }
    }
  }
});

test("CI and Level row binding works with local or server graphs, replacement and removal retain the base model", async () => {
  const base = await remote("aig", graph), ci = await remote("level", level);
  const file = { name: "report.level", text: '"point","at_level","rt_level"\nn10,8,6' };
  const report = await remote("level", file);
  const document = importAigDocument({ ...base, levelFile: ci });
  const node = (doc, name) => doc.model.model.nodes.find(item => item.sourceRefs.some(ref => ref.id === name));
  assert.equal(document.model.levelFile.pointCount, 4);
  assert.deepEqual(["n10", "x20", "node_30", "clk", "gate40", "output50"].map(id => node(document, id).level), [5, 3, 2, 0, 6, 7]);
  assert.equal(node(document, "x20").ciInputData.fields[3].value, "1.20");
  assert.equal(document.model.analysis.depth, 7);
  assertEquivalentInput(document.model, importAigDocument({ ...graph, levelFile: ci }).model);
  assertEquivalentInput(document.model, importAigDocument({ ...base, levelFile: level }).model);
  const replacement = importAigDocument({ ...base, levelFile: report }, { previousDocument: document });
  assert.equal(node(replacement, "n10").levelReport.slack, -2);
  assert.equal(node(replacement, "x20").ciInputData, undefined);
  assert.equal(node(document, "n10").level, 5);
  const removed = importAigDocument(base, { previousDocument: replacement });
  assert.equal(node(removed, "n10").level, 0);
  assert.equal(removed.model.levelFile, undefined);
  assertEquivalentInput(removed.model, importAigDocument(graph).model);
  const wrong = await remote("aig", dot);
  assert.throws(() => importAigDocument({ ...wrong, levelFile: ci }), { code: "aig.level-ci-domain" });
  const bad = await remote("level", { name: "unknown.level", text: "# note\n  unknown 3" });
  assert.throws(() => importAigDocument({ ...base, levelFile: bad }), error =>
    error.code === "aig.level-unknown-point" && error.diagnostic.file === bad.name &&
    error.diagnostic.line === 2 && error.diagnostic.column === 3);
});

test("server graph provenance retains repeated slots, escaped labels, folded aliases, XOR helpers and mapping warnings", async () => {
  for (const file of [sample("duplicate_and.blif"), sample("duplicate_and.dot"), sample("escaped_labels.blif"),
    sample("whitespace_labels.dot"), sample("structure_analysis.blif"), {
      name: "xor.blif", text: "# n1 a\n# n1 b\n# n2 missing\n.model x\n.inputs n1 y\n.outputs z\n.names n1 y z\n10 1\n01 1\n.end"
    }]) {
    const prepared = await remote("aig", file);
    assertEquivalentInput(importAigDocument(prepared).model, importAigDocument(file).model);
    const archive = decodeDomainWorkspace(encodeDomainWorkspace({ domainId: "aig", source: prepared }));
    assert.equal(archive.normalizationVersion, prepared.parsed.model.normalizationVersion);
  }
});

test("damaged source identity, graph references, mappings, CI fields and cancellations never enter a graph", async () => {
  for (const damage of [m => { m.identity.size = 0; }, m => { m.text = "unexpected"; },
    m => { m.parsed.source.declarations[0].text = graph.text; }, m => { m.parsed.model.nodes[0].ciInputData = {}; },
    m => { m.parsed.analysis.counts.and++; }, m => { m.parsed.analysis.criticalNodes.push("other"); },
    m => { m.parsed.model.provenance[0].nodeId = "lost"; }, m => { m.parsed.model.mappingWarnings = { text: graph.text }; },
    m => { m.parsed.model.edges[0].inverted = !m.parsed.model.edges[0].inverted; },
    m => { m.parsed.model.edges[0].source = "missing"; }, m => { m.parsed.analysis.depth++; },
    m => { m.parsed.model.nameMappings[0] = { ...m.parsed.model.nameMappings[0] }; }]) {
    const model = decoded("aig", graph);
    damage(model);
    await assert.rejects(remote("aig", graph, model), { code: "aig.invalid-source" });
  }
  for (const damage of [row => { row.newCiLv++; }, row => { row.line = 0; }, row => { row.fields[0].value = "other"; }]) {
    const model = decoded("level", level);
    damage(model.parsed.rows[0]);
    await assert.rejects(remote("level", level, model), { code: "aig.invalid-source" });
  }
  await assert.rejects(remote("aig", graph, undefined, { signal: AbortSignal.abort() }), { name: "AbortError" });
  const prepared = await remote("aig", graph);
  assert.throws(() => importAigDocument({ ...prepared, name: "other" }), { code: "aig.invalid-source" });
});

function archive() {
  const storage = {
    getItem(key) { return this[key] ?? null; }, removeItem(key) { delete this[key]; },
    setItem(key, value) { if (this.failure) throw this.failure; this[key] = value; }
  };
  return { storage, store: createAigCollectionStorage(() => storage) };
}

function workspace() {
  const requests = createImportRequests();
  let document;
  const collection = createAigCollection({
    validate: validateAigSource, render() {},
    activate(source, view, request) {
      document = importAigDocument(source);
      collection.commit({ ...source, format: document.model.format }, view?.graphId, request);
      return document;
    }
  });
  const open = (_domain, source, view, request) => {
    document = importAigDocument(source);
    collection.commit({ ...source, format: document.model.format }, view?.graphId, request);
    return document;
  };
  return { collection, requests, open, read: () => document };
}

test("graph append validates every dormant attachment, charges both files and saves only server references", async () => {
  const { collection, requests } = workspace(), { storage, store } = archive();
  const base = await remote("aig", graph), report = await remote("level", level);
  const paired = { ...base, levelFile: report };
  await assert.rejects(collection.add([base, { ...await remote("aig", dot), levelFile: report }], requests.begin()),
    error => error.code === "aig.level-ci-domain" && error.files[0].status === "uncommitted" && error.files[1].status === "failed");
  assert.equal(collection.list().length, 0);
  await collection.add([paired, blif], requests.begin());
  assert.equal(collection.summary().characters, graph.text.length + level.text.length + blif.text.length);
  assert.equal(collection.summary().graphs[0].serverLevel, true);
  assert.equal(collection.summary().graphs[1].serverGraph, false);
  collection.save({ selectedId: "n2", source: paired }, store);
  const record = JSON.parse(storage["ngb.aig-source.g1"]);
  assert.deepEqual(Object.keys(record).sort(), ["format", "identity", "levelFile", "name", "serverRef"]);
  assert.deepEqual(Object.keys(record.levelFile).sort(), ["identity", "name", "serverRef"]);
  assert.doesNotMatch(JSON.stringify(storage), /mapped_ci|critical input|parsed/);
  assert.equal(JSON.parse(storage["ngb.aig-source.g2"]).text, blif.text);
  assert.equal(aigSourceCharacters(record), graph.text.length + level.text.length);
  const single = decodeDomainWorkspace(encodeDomainWorkspace({ domainId: "aig", source: paired }));
  assert.deepEqual(single.source, record);
  const huge = file => ({ ...file, size: collectionLimits.characters / 2,
    identity: { ...file.identity, size: collectionLimits.characters / 2 } });
  assert.throws(() => collection.checkReplacement({ ...huge(base), levelFile: huge(report) }), { code: "COLLECTION_LIMIT" });
  await assert.rejects(collection.add(Array(63).fill(base), requests.begin()), { code: "COLLECTION_LIMIT" });
  storage.failure = new Error("quota");
  assert.throws(() => collection.save({}, store), error => error === storage.failure);
  assert.equal(collection.save({}, store), false);
  assert.equal(collection.list().length, 2);
  storage.failure = null;
  assert.equal(collection.save({}, store, { retry: true }), true);
});

test("source actions accept prepared graphs, append and independent rows, and cancel a superseded restore", async () => {
  const base = await remote("aig", graph), ci = await remote("level", level);
  const other = await remote("aig", dot);
  const { collection, requests, read, open } = workspace();
  const { store } = archive();
  const { imports, initialize } = createAigSourceActions({
    windowTarget: { location: { search: "" } }, storage: store, collection, open,
    isActive: () => !!read(), readSource: () => collection.file(collection.active()), currentView: () => ({}),
    addGraphs: collection.add, beginImport: requests.begin,
    restoreAigSources() {
      requests.begin();
      return [other];
    }
  });
  imports.openAigText(undefined, { label: base.name, preparedAig: base });
  const target = imports.levelTarget();
  await imports.loadLevelText(undefined, { label: ci.name, preparedLevel: ci, levelTarget: target });
  assert.equal(read().model.analysis.depth, 7);
  await imports.openAigText(undefined, { label: other.name, append: true, preparedAig: other, request: requests.begin() });
  assert.equal(collection.active(), target);
  assert.equal(collection.list().length, 2);
  store.save([{ id: "g3", source: other }], "g3");
  await initialize(() => assert.fail("cancelled restore invoked the fallback"));
  assert.equal(collection.active(), target);
  assert.equal(read().model.analysis.depth, 7);
  await collection.switchTo("g2", requests.begin());
  await assert.rejects(imports.loadLevelText(undefined, { label: ci.name, preparedLevel: ci, levelTarget: target }),
    { code: "aig.level.graph-changed" });
  assert.equal(read().model.format, "abc-dot");
});

test("restore hydrates inactive graphs once, isolates a changed Level and never re-fetches on switch", async () => {
  const { store } = archive();
  const first = await remote("aig", graph), other = await remote("aig", dot), report = await remote("level", level);
  const source = { ...first, levelFile: report };
  const records = [{ id: "g1", source }, { id: "g2", source: other }, { id: "g3", source: blif }];
  const log = createProcessLog();
  const diagnostics = { emit(level, phase, message, details) { log.append({ level, phase, message, details }); },
    failure(error) { throw error; } };
  for (const failure of ["none", "level", "graph"]) {
    store.save(records, "g2");
    const { collection, requests, read, open } = workspace();
    let fetches = 0;
    const lost = new Error("saved file unavailable");
    const actions = createAigSourceActions({
      windowTarget: { location: { search: "?debug=1" } }, storage: store, collection, beginImport: requests.begin,
      open, diagnostics, showRecovery() {},
      async restoreAigSources(refs) {
        fetches++;
        assert.deepEqual(refs.map(file => file.kind), ["aig", "level", "aig"]);
        if (failure === "level") return [first, { error: lost }, other];
        if (failure === "graph") return [first, report, first];
        return [first, report, other];
      }
    });
    await actions.initialize(() => assert.fail("unexpected fallback"));
    if (failure === "graph") {
      assert.deepEqual(collection.list().map(item => item.id), ["g1", "g3"]);
      assert.equal(read(), undefined);
      await collection.recover("g3", requests.begin(), false);
      assert.equal(read().model.format, "blif");
    } else {
      assert.equal(read().model.format, "abc-dot");
      if (failure === "level") {
        await assert.rejects(collection.switchTo("g1", requests.begin()), { code: "aig.level-mismatch" });
        await collection.recover("g1", requests.begin(), true, true);
        assert.equal(read().model.levelFile, undefined);
      } else {
        await collection.switchTo("g1", requests.begin());
        assert.equal(read().model.analysis.depth, 7);
      }
    }
    assert.equal(fetches, 1);
  }
  const rows = log.toJsonLines().split("\n").map(line => JSON.parse(line).details);
  assert.equal(rows[0].error.message, "saved file unavailable");
  assert.equal(rows[0].graphId, "g1");
  assert.equal(rows[1].error.code, "aig.source-mismatch");
  assert.equal(rows[1].graphId, "g2");
});
