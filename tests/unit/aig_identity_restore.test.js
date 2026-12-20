import test from "node:test";
import assert from "node:assert/strict";
import { instance } from "../../vendor/graphviz/viz.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { restoreAigView } from "../../src/domains/aig/aig_restore_view.js";
import { aigPathIndex } from "../../src/domains/aig/show_path.js";
import { freezeAig } from "../../src/domains/aig/aig_diagnostics.js";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { encodeDomainWorkspace, decodeDomainWorkspace } from "../../src/persistence/domain_workspace_storage.js";
import { createAigCollectionStorage } from "../../src/persistence/aig_collection_storage.js";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createSourceIdentity } from "../../src/persistence/source_identity.js";
import { createDomainWorkspace } from "../../src/application/domain_workspace.js";
import { createWorkspaceServices } from "../../src/app/workspace_services.js";
import { createDomainWorkspaceDiagnostics } from "../../src/app/domain_workspace_diagnostics.js";
import { createProcessLog } from "../../src/app/processLog.js";

const tables = [".names a b node10\n11 1", ".names a b node20\n11 1",
  ".names node10 a node30\n11 1", ".names node20 a node40\n11 1", ".names node30 node40 y\n11 1"];
const text = "# node20 mapped/source\n.model symmetric\n.inputs a b\n.outputs y\n" + [...tables].reverse().join("\n") + "\n.end";
const input = { name: "symmetric.blif", format: "blif", text };
const imported = (normalizationVersion) => importAigSource(text, { ...input, normalizationVersion });
const bySource = (model, id, kind = "and") => model.nodes.find(node => node.kind === kind && node.sourceRefs.some(ref => ref.id === id));
const sourceOf = (model, id) => model.nodes.find(node => node.id === id)?.sourceRefs[0].id;
function savedView(model) {
  const root = bySource(model, "node20"), output = bySource(model, "y", "po");
  const mapped = [...aigPathIndex(model).endpoints.values()].find(row => row.key.startsWith("[") && row.label.includes("mapped/source"));
  return { normalizationVersion: model.normalizationVersion, selectedId: root.id, viewport: { x: 10, y: 20, scale: 1.5 },
    focus: { focusedRootNodeIds: [root.id], activeFocusedRootNodeId: root.id, faninDepth: 1, fanoutDepth: 2,
      showPath: { enabled: true, starts: [root.id, mapped.key], ends: [output.id] } },
    panels: { inspector: { tab: "source" }, analysis: { selectedId: "stale-analysis-product" } } };
}
function memory() {
  return { getItem(key) { return this[key] ?? null; }, setItem(key, value) { this[key] = value; }, removeItem(key) { delete this[key]; } };
}

test("v1 reversed symmetric sources restore the same source objects for selection, Focused and Show Path", () => {
  const legacy = imported(1), current = imported(2);
  const view = freezeAig(savedView(legacy.model));
  const before = JSON.stringify(view), original = JSON.stringify(current);
  assert.notEqual(bySource(legacy.model, "node20").id, bySource(current.model, "node20").id);
  const restored = restoreAigView({ model: current }, view);
  assert.equal(restored.normalizationVersion, 2);
  assert.equal(sourceOf(current.model, restored.selectedId), "node20");
  assert.equal(sourceOf(current.model, restored.focus.focusedRootNodeIds[0]), "node20");
  assert.equal(restored.focus.activeFocusedRootNodeId, restored.selectedId);
  assert.equal(restored.focus.showPath.starts[0], restored.selectedId);
  assert.equal(JSON.parse(restored.focus.showPath.starts[1])[0], restored.selectedId);
  assert.ok(aigPathIndex(current.model).endpoints.has(restored.focus.showPath.starts[1]));
  assert.ok(aigPathIndex(current.model).query(restored.focus.showPath).nodeIds.has(restored.selectedId));
  assert.deepEqual(restored.viewport, view.viewport);
  assert.equal(restored.panels.analysis.selectedId, null);
  assert.equal(restored.panels.inspector.tab, "source");
  assert.equal(JSON.stringify(view), before);
  assert.equal(JSON.stringify(current), original);
  assert.strictEqual(restoreAigView({ model: current }, restored), restored, "a migrated view never remaps its new IDs again");
});

test("selected edges follow original source slots when symmetric drivers exchange canonical slots", () => {
  const legacy = imported(1), current = imported(2);
  const oldEdge = legacy.model.edges.find(edge => edge.sourceRefs.some(ref => ref.id === "node40" && ref.targetId === "y"));
  const newEdge = current.model.edges.find(edge => edge.sourceRefs.some(ref => ref.id === "node40" && ref.targetId === "y"));
  assert.notEqual(oldEdge.id, newEdge.id, "the fixture exercises canonical slot reassignment");
  const result = restoreAigView({ model: current }, { normalizationVersion: 1, selectedId: oldEdge.id });
  assert.equal(result.selectedId, newEdge.id);
  assert.deepEqual(newEdge.sourceRefs, oldEdge.sourceRefs);
  const duplicate = ".model duplicate\n.inputs a\n.outputs y\n.names a a y\n10 1\n.end";
  const oldDuplicate = importAigSource(duplicate, { format: "blif", normalizationVersion: 1 });
  const newDuplicate = importAigSource(duplicate, { format: "blif" });
  for (const edge of oldDuplicate.model.edges) {
    const mapped = restoreAigView({ model: newDuplicate }, { normalizationVersion: 1, selectedId: edge.id });
    assert.deepEqual(newDuplicate.model.edges.find(item => item.id === mapped.selectedId).sourceRefs, edge.sourceRefs);
  }
});

test("v1 and v2 migrate to v3 by the original definition, phase and source slot", () => {
  const source = "# zname mapped/driver\n# alias mapped/inverted\n.model old\n.inputs a b c\n.outputs y\n" +
    ".names a b zname\n11 1\n.names b c aname\n11 1\n.names zname alias\n0 1\n.names zname aname y\n11 1\n.end";
  const current = importAigSource(source, { format: "blif" });
  const after = bySource(current.model, "zname");
  const edge = model => model.edges.find(e => e.sourceRefs[0].id === "zname");
  const alias = node => node.nameMappings.find(row => row.signalId === "alias");
  const physical = node => ({ ...node.sourceRefs.find(row => row.id === "zname"), nodeId: node.id });
  const endpoint = model => [...aigPathIndex(model).endpoints.values()].find(e => e.mappedName === "mapped/inverted").key;
  for (const normalizationVersion of [1, 2]) {
    const legacy = importAigSource(source, { format: "blif", normalizationVersion }).model;
    const before = bySource(legacy, "zname");
    assert.notEqual(before.id, after.id);
    assert.notEqual(edge(legacy).slot, edge(current.model).slot);
    const view = freezeAig({ normalizationVersion, selectedId: before.id, mapping: physical(before),
      focus: { focusedRootNodeIds: [before.id], activeFocusedRootNodeId: before.id,
        showPath: { enabled: true, starts: [endpoint(legacy)], ends: [bySource(legacy, "y", "po").id],
          through: [before.id, endpoint(legacy)] } },
      panels: { inspector: { mapping: alias(before) }, analysis: { selectedId: "old-result" } } });
    const result = restoreAigView({ model: current }, view);
    assert.equal(result.normalizationVersion, 3);
    assert.equal(result.selectedId, after.id);
    assert.deepEqual(result.mapping, physical(after));
    assert.deepEqual(result.panels.inspector.mapping, alias(after));
    assert.equal(result.panels.inspector.mapping.inverted, true);
    assert.equal(result.panels.analysis.selectedId, null);
    assert.deepEqual(result.focus.focusedRootNodeIds, [after.id]);
    assert.equal(result.focus.activeFocusedRootNodeId, after.id);
    assert.deepEqual(result.focus.showPath.starts, [endpoint(current.model)]);
    assert.deepEqual(result.focus.showPath.through, [after.id, endpoint(current.model)]);
    assert.ok(aigPathIndex(current.model).query(result.focus.showPath).nodeIds.has(after.id));
    const onlyPanel = restoreAigView({ model: current }, { normalizationVersion, panels: { inspector: { mapping: physical(before) } } });
    assert.deepEqual(onlyPanel.panels.inspector.mapping, physical(after));
    const selected = restoreAigView({ model: current }, { normalizationVersion, selectedId: edge(legacy).id });
    assert.equal(selected.selectedId, edge(current.model).id);
    assert.deepEqual(edge(legacy).sourceRefs, edge(current.model).sourceRefs);
  }
});

test("current views, empty old views and ABC DOT skip legacy normalization", () => {
  const current = imported();
  const guarded = { ...current, get source() { assert.fail("legacy source should not be read"); } };
  const view = { normalizationVersion: 3, selectedId: bySource(current.model, "node20").id };
  assert.strictEqual(restoreAigView({ model: guarded }, view), view);
  for (const normalizationVersion of [1, 2]) {
    assert.deepEqual(restoreAigView({ model: guarded }, { normalizationVersion }), { normalizationVersion: 3 });
  }
  const dot = { ...current, format: "abc-dot", get source() { assert.fail("ABC DOT should not read a legacy BLIF source"); } };
  const old = { normalizationVersion: 1, selectedId: "n1" };
  assert.strictEqual(restoreAigView({ model: dot }, old), old);
});

test("an unmappable saved source object fails explicitly instead of selecting the new owner of its ID", () => {
  const legacy = imported(1), current = imported(2), view = freezeAig(savedView(legacy.model));
  const missingId = bySource(current.model, "node20").id;
  const inconsistent = { ...current, model: { ...current.model, nodes: current.model.nodes.filter(node => node.id !== missingId) } };
  assert.throws(() => restoreAigView({ model: inconsistent }, view), error => {
    assert.equal(error.code, "aig.restore-identity");
    assert.equal(error.diagnostic.file, input.name);
    assert.equal(error.diagnostic.severity, "error");
    assert.match(error.stack, /restoreAigView/);
    return true;
  });
});

test("legacy singleton archives keep version 1 until migration and save version 2 afterward", () => {
  const legacy = imported(1), current = imported(2);
  const storage = memory(), archive = createAigCollectionStorage(() => storage);
  storage.setItem("ngb.domain-workspace.v1", encodeDomainWorkspace({ ...savedView(legacy.model), domainId: "aig", source: input, graphId: "g1" }));
  const saved = archive.load();
  assert.equal(saved.entries[0].view.normalizationVersion, 1);
  const restored = restoreAigView({ model: current }, saved.entries[0].view);
  archive.save([{ ...saved.entries[0], view: restored }], "g1");
  assert.equal(archive.load().entries[0].view.normalizationVersion, 2);
  assert.equal(sourceOf(current.model, archive.load().entries[0].view.selectedId), "node20");
  assert.equal(decodeDomainWorkspace(encodeDomainWorkspace({ domainId: "aig", source: input })).normalizationVersion, 3);
  assert.throws(() => decodeDomainWorkspace(JSON.stringify({ kind: "domain-workspace", version: 1, normalizationVersion: 99,
    domainId: "aig", source: input })), /Unsupported/);
});

test("singleton and collection readers accept v2 and reject unknown numbering without discarding healthy graphs", () => {
  const storage = memory(), archive = createAigCollectionStorage(() => storage);
  const current = imported(), legacy = savedView(imported(2).model);
  const encoded = encodeDomainWorkspace({ ...legacy, domainId: "aig", source: input });
  assert.equal(decodeDomainWorkspace(encoded).normalizationVersion, 2);
  const dot = { ...input, format: "abc-dot", name: "example.dot" };
  assert.equal(decodeDomainWorkspace(encodeDomainWorkspace({ domainId: "aig", source: dot })).normalizationVersion, 1);
  archive.save([{ id: "g1", source: input, view: legacy }, { id: "g2", source: input }, { id: "g3", source: dot }], "g2");
  assert.deepEqual(archive.load().entries.map(entry => entry.view.normalizationVersion), [2, 3, 1]);
  const manifest = JSON.parse(storage["ngb.aig-collection.v1"]);
  for (const normalizationVersion of [0, 4, "2", null]) {
    const damaged = { ...legacy, normalizationVersion };
    assert.throws(() => decodeDomainWorkspace(JSON.stringify({ ...JSON.parse(encoded), normalizationVersion })), /Unsupported/);
    assert.throws(() => restoreAigView({ model: current }, damaged), { code: "aig.restore-identity" });
    manifest.records[0].view = damaged;
    storage["ngb.aig-collection.v1"] = JSON.stringify(manifest);
    const recovered = archive.load();
    assert.deepEqual(recovered.entries.map(e => e.id), ["g2", "g3"]);
    assert.deepEqual(recovered.unavailable.map(e => e.id), ["g1"]);
    assert.match(recovered.unavailable[0].error.message, /Unsupported AIG identity version/);
  }
});

test("old collection views migrate independently when switched and unvisited graphs retain their old version", async () => {
  const legacy = imported(1), current = imported();
  const storage = memory(), identity = createSourceIdentity(input.name, input.text);
  const view = savedView(legacy.model);
  delete view.normalizationVersion;
  storage.setItem("ngb.aig-source.g1", JSON.stringify(input));
  storage.setItem("ngb.aig-source.g2", JSON.stringify({ ...input, levelFile: { name: "input.level", text: "a 2" } }));
  storage.setItem("ngb.aig-collection.v1", JSON.stringify({ version: 3, activeId: "g1",
    records: [{ id: "g1", identity, view }, { id: "g2", identity, view: savedView(imported(2).model) }] }));
  const archive = createAigCollectionStorage(() => storage);
  let restored;
  const collection = createAigCollection({ render() {},
    activate(source, value) {
      restored = restoreAigView({ model: importAigSource(source.text, { ...source, levelFile: source.levelFile }) }, value);
      collection.commit(source, value.graphId);
      collection.save(restored, archive);
    }
  });
  const first = collection.restore(archive.load());
  assert.equal(first.view.normalizationVersion, 1);
  collection.save(restoreAigView({ model: current }, first.view), archive);
  assert.deepEqual(archive.load().entries.map(entry => entry.view.normalizationVersion), [3, 2]);
  await collection.switchTo("g2", { signal: new AbortController().signal });
  assert.equal(sourceOf(current.model, restored.selectedId), "node20");
  assert.deepEqual(archive.load().entries.map(entry => entry.view.normalizationVersion), [3, 3]);
  await collection.switchTo("g1", { signal: new AbortController().signal });
  assert.equal(sourceOf(current.model, restored.selectedId), "node20");
});

test("real workspace restoration migrates before Focused layout and before the committed selection", async () => {
  const services = createWorkspaceServices(), viz = await instance();
  let committed;
  const useCase = createDomainWorkspace({ documents: services.documents, sessions: services.viewSessions, jobs: services.workspaceJobs,
    registry: { require: () => aigFeature }, layout: { version: "identity-restore-real-viz", render: async dot => JSON.parse(viz.renderString(dot, { format: "json" })) },
    onCommit(_value, view) { committed = view; return true; } });
  try {
    const old = savedView(imported(1).model);
    const result = await useCase.open("aig", input, old);
    const selected = result.query.getObject(committed.selectedId);
    assert.equal(selected.sourceRefs[0].id, "node20");
    assert.equal(services.viewSessions.require(result.sessionId).activeFocusedRootRef.localId, selected.id);
    assert.ok(result.visibleNodeIds.has(selected.id));
    assert.ok(result.path.nodeIds.has(selected.id));
    assert.equal(committed.normalizationVersion, 3);
  } finally { useCase.leave(); }
});

test("migration failure retains the old workspace and original diagnostic through the existing log boundary", async () => {
  const services = createWorkspaceServices(), log = createProcessLog();
  let breakSource = false, restoredContext;
  const feature = { ...aigFeature, importSource(source, context) {
    const document = aigFeature.importSource(source, context);
    return breakSource ? { ...document, model: { ...document.model, source: { format: "blif", declarations: [], mappingCandidates: [] } } } : document;
  } };
  const useCase = createDomainWorkspace({ documents: services.documents, sessions: services.viewSessions, jobs: services.workspaceJobs,
    registry: { require: () => feature }, layout: { version: "no-layout", render() { assert.fail("Search-first needs no layout"); } }, onCommit() { return true; } });
  const diagnostics = createDomainWorkspaceDiagnostics({ readWorkspace: () => null, readSession: () => null, setStatus() {},
    logProcess(level, phase, message, details) { log.append({ level, phase, message, details }); } });
  try {
    const original = await useCase.open("aig", input, { focus: { viewMode: "search-first" } });
    breakSource = true;
    let failure;
    try { await useCase.open("aig", input, savedView(imported(1).model), context => { restoredContext = context; }); }
    catch (error) { failure = error; diagnostics.failure(error, "persistence", "aig.workspace.restore", { retainedPreviousView: true }, "error", restoredContext); }
    assert.ok(failure);
    assert.equal(useCase.read(), original);
    assert.equal(services.documents.list().length, 1);
    assert.equal(services.viewSessions.list().length, 1);
    const details = log.entries()[0].details;
    assert.equal(details.operation, "aig.workspace.restore");
    assert.equal(details.error.stack, failure.stack);
    assert.equal(details.error.code, failure.code);
    assert.equal(details.retainedPreviousView, true);
    assert.ok(details.sessionId && details.documentId !== original.document.documentId);
    assert.equal(log.entries().length, 1);
    assert.deepEqual(JSON.parse(log.toJsonLines()).details, details);
    const sink = createDomainWorkspaceDiagnostics({ readWorkspace: () => null, readSession: () => null, setStatus() {}, logProcess() { throw new Error("sink"); } });
    assert.doesNotThrow(() => sink.failure(failure, "persistence", "aig.workspace.restore", {}, "error", restoredContext));
  } finally { useCase.leave(); }
});
