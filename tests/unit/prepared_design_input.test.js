import test from "node:test";
import assert from "node:assert/strict";
import { prepareProviderDocument, preparedDesignSources, providerInputIdentity, installInputDocument, prepareProviderView } from "../../src/app/prepared_design_input.js";
import { createModule } from "../../src/netlist/model.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createAppState, hasLoadedDesignSource, hasOpenDesign } from "../../src/app/appState.js";
import { createHistoryController } from "../../src/app/history_controller.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { createInputController } from "../../src/app/input_controller.js";

const document = revision => createDocumentEnvelope({ documentId: "provider:chip", domainId: "netlist", sourceRevision: revision,
  source: { name: "Chip", mediaType: "application/vnd.ngb.provider+json", size: 0 },
  model: { modules: [createModule("top", "Top")], provider: { designId: "chip", sourceRevision: revision } } });

test("explicit Provider refresh preserves the canonical occurrence and camera without restoring debug edits or source timing", () => {
  const top = createModule("top"), child = createModule("child");
  top.cells.push({ instance: "u/a[0]", type: "child", isHinst: true });
  const source = createDocumentEnvelope({ ...document(8), model: { modules: [top, child], provider: { designId: "chip", sourceRevision: 8 } } });
  const view = { moduleName: "child", occurrenceContext: { rootModuleName: "top", occurrencePath: ["u/a[0]"] },
    transform: { x: 12, y: 30, k: 0.8 }, viewMode: "whole", timing: { old: true }, debug: true, nodePositions: { old: true } };
  const restore = prepareProviderView(source, view);
  assert.deepEqual(restore.occurrenceContext, view.occurrenceContext);
  assert.deepEqual(restore.transform, view.transform);
  assert.equal(restore.timing, undefined); assert.equal(restore.nodePositions, undefined); assert.equal(restore.debug, undefined);
  assert.equal(prepareProviderView(source, { moduleName: "removed" }), null);
  assert.equal(prepareProviderView(source, { ...view, occurrenceContext: { rootModuleName: "top", occurrencePath: ["missing"] } }).occurrenceContext, undefined);
  assert.deepEqual(view.occurrenceContext.occurrencePath, ["u/a[0]"]);
});

test("prepared Provider documents preserve IR and revision without creating file/session source", () => {
  const original = document(10);
  const prepared = prepareProviderDocument(original, { source: null });
  assert.equal(prepared.model, original.model); assert.equal(prepared.sourceRevision, 10);
  assert.ok(Object.isFrozen(prepared));
  assert.deepEqual(preparedDesignSources("Chip"), { nextSourceFiles: [], restoreMulti: false, canAppend: false, effectiveLabel: "Chip" });
  assert.notEqual(providerInputIdentity(document(10)), providerInputIdentity(document(11)));
  assert.equal(prepareProviderDocument(null), null);
});

test("prepared import rejects mixed source/merge and wrong documents before installation", () => {
  for (const options of [{ source: "module fake; endmodule" }, { source: null, append: true }, { source: null, compareSide: "left" }])
    assert.throws(() => prepareProviderDocument(document(1), options), { code: "provider.invalid-dto", path: "$.document" });
  for (const value of [{ ...document(1), domainId: "aig" }, { ...document(1), source: { mediaType: "text/plain" } },
    { ...document(1), model: { modules: [] } }])
    assert.throws(() => prepareProviderDocument(value, { source: null }), { code: "provider.invalid-dto" });
});

test("Provider navigation can record history without pretending to have persistable source text", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.document = document(1); state.design = state.document.model; state.currentModule = state.design.modules[0];
  assert.equal(hasLoadedDesignSource(state), false); assert.equal(hasOpenDesign(state), true);
  const services = new Proxy(createTestViewBridges(state), { get: (target, key) => key in target ? target[key] : () => {} });
  const elements = new Proxy({}, { get: (target, key) => target[key] ||= {} });
  createHistoryController({ state, elements, services }).recordViewHistory({ label: "Live design" });
  assert.equal(state.viewHistory.entries.length, 1);
  assert.equal(state.viewHistory.entries[0].moduleName, "top");
});

test("document replacement releases the old source only after the new envelope is accepted", () => {
  const documents = createDocumentStore(), closed = [];
  const old = createDocumentEnvelope({ ...document(1), documentId: "previous" });
  documents.open(old);
  const next = installInputDocument(documents, { closeByDocument: id => closed.push(id) }, old, document(7));
  assert.equal(documents.get("previous"), null); assert.equal(documents.get(next.documentId), next);
  assert.deepEqual(closed, ["previous", "provider:chip"]);
  assert.throws(() => installInputDocument(documents, { closeByDocument: () => assert.fail("must preserve current source") }, next, document(6)));
  assert.equal(documents.get(next.documentId), next);
});

test("ordinary file append and Compare-side merge reject before replacing a live Provider snapshot", () => {
  for (const options of [{ append: true }, { compareSide: "left" }, { compareSide: "right" }]) {
    const state = createAppState(DEFAULT_LAYOUT_POLICY), logs = [];
    state.document = document(7); state.design = state.document.model; state.currentModule = state.design.modules[0];
    state.currentSourceLabel = "Live EDA"; state.graph = { nodes: [], edges: [] };
    const previous = { document: state.document, design: state.design, graph: state.graph, module: state.currentModule };
    const controller = createInputController({ state, elements: {}, services: { setStatus() {}, logProcess: (...args) => logs.push(args) } });
    let caught;
    assert.throws(() => controller.loadDesign("module next; endmodule", "next.v", null, options), error => {
      caught = error; return error.code === "provider.mixed-source-append";
    });
    assert.equal(state.document, previous.document); assert.equal(state.design, previous.design);
    assert.equal(state.graph, previous.graph); assert.equal(state.currentModule, previous.module);
    const failures = logs.filter(([level]) => level === "error");
    assert.equal(failures.length, 1); assert.equal(failures[0][3].error, caught);
    assert.equal(failures[0][3].code, "provider.mixed-source-append");
  }
});
