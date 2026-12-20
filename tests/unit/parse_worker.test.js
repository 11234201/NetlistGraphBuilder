import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createDomainWorkspace } from "../../src/application/domain_workspace.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { importNetlistSources, importTimingText, indexNetlistDocument, parseGoldenInput } from "../../src/domains/netlist/parse_runtime.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";

const netlist = new URL("../../src/domains/netlist/parse_worker.js", import.meta.url);
const aig = new URL("../../src/domains/aig/parse_worker.js", import.meta.url);
const workspace = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
const input = { name: "rtl/top.v", text: "module top(input a,output y); BUF u(.A(a),.Y(y)); endmodule" };
const context = { documentId: "test:design", sourceRevision: 42 };
const worker = entry => () => createModuleWorker(entry);
const source = name => ({ name, text: readFileSync(new URL("../fixtures/aig/" + name, import.meta.url), "utf8") });

test("Verilog import Worker builds one reusable document index, preserving single and merged identities", async () => {
  for (const files of [[input], [input, { ...input, name: "other/top.v" }]]) {
    const phases = [];
    const expected = importNetlistSources(files, { ...context, workerFactory: null });
    const result = await importNetlistSources(files, { ...context, workerFactory: worker(netlist),
      onProgress(step) { phases.push(step.phase); throw new Error("observer"); } });
    assert.deepEqual(phases, ["parse", "index"]);
    assert.deepEqual(result, expected);
    const { documentEnvelope, searchIndex } = result;
    assert.equal(netlistFeature.buildSearchIndex(documentEnvelope), searchIndex);
    assert.equal(immutableSnapshot(documentEnvelope.model), documentEnvelope.model);
    assert.equal(documentEnvelope.sourceRevision, 42);
    assert.throws(() => { searchIndex[0].target.name = "other"; }, TypeError);
    assert.throws(() => { documentEnvelope.model.modules[0].name = "other"; }, TypeError);
    const fresh = await indexNetlistDocument(documentEnvelope, { workerFactory: worker(netlist) });
    assert.deepEqual(fresh, searchIndex);
    assert.equal(fresh[0].objectRef.documentId, context.documentId);
  }
});

test("Timing Worker distinguishes unscoped records from the __default__ module after merging", async () => {
  const first = await importTimingText("other/b/Z 3 1 -2", { name: "base.txt", workerFactory: worker(netlist) });
  const result = await importTimingText("@module __default__\nb/A 2 1 -1", {
    name: "named.txt", existingTiming: first.timing, workerFactory: worker(netlist) });
  assert.equal(result.timing.scopeCount, 2);
  assert.equal(result.timing.scopes[""][0], result.timing.records[0]);
  assert.equal(result.timing.scopes.__default__[0], result.timing.records[1]);
});

test("Timing Worker preserves scope dictionaries, aliases and units through merging and workspace matching", async t => {
  const first = await importTimingText("@module top\npoint at rt slack\nu/Y 1 0 -1", {
    name: "base.txt", workerFactory: worker(netlist) });
  const text = "@module __proto__\n@unit ps\npoint at rt slack\nu/Y 1000 0 -1000";
  const options = { name: "append.txt", existingTiming: first.timing };
  const result = await importTimingText(text, { ...options, workerFactory: worker(netlist) });
  assert.deepEqual(result, importTimingText(text, { ...options, workerFactory: null }));
  assert.equal(result.timing.recordCount, 2);
  assert.equal(result.summary.recordCount, 1);
  assert.equal(result.timing.scopes.__proto__[0], result.timing.records[1]);
  assert.equal(Object.getPrototypeOf(result.timing.scopes), null);
  assert.equal(result.timing.records[1].slack, -1);
  assert.equal(first.timing.records.length, 1);
  const compute = createWorkspaceComputeRuntime(worker(workspace));
  t.after(() => compute.dispose());
  const { documentEnvelope } = await importNetlistSources([input], { workerFactory: worker(netlist) });
  const moduleLibrary = documentEnvelope.model.modules;
  const phases = [];
  const { fullGraph } = await compute.build({ module: moduleLibrary[0], moduleLibrary, onProgress: p => phases.push(p.phase),
    timing: result.timing, layoutProvider: getLayoutProvider(), artifactIdentity: { ...context, sessionId: "test" } });
  assert.ok(phases.includes("timing"));
  assert.equal(fullGraph.timingSummary.matchedRecordCount, 1);
  assert.equal(fullGraph.nodes.find(item => item.id === "cell:u").timing.pins.Y.slack, -1);
});

test("Golden Worker keeps candidate geometry and badge tables editable and retains syntax errors", async () => {
  const text = JSON.stringify({ kind: "netlist-layout-golden", version: 3, moduleName: "top",
    nodes: [{ id: "cell:u", x: 25, y: -50, width: 60, height: 100 }] });
  const golden = await parseGoldenInput(text, { workerFactory: worker(netlist) });
  assert.deepEqual(golden, parseGoldenInput(text, { workerFactory: null }));
  golden.timingBadgeChoices.u = "choice";
  assert.equal(golden.nodePositions.get("cell:u").y, -50);
  await assert.rejects(parseGoldenInput("{", { workerFactory: worker(netlist) }), error =>
    error.cause?.name === "SyntaxError" && error.cause.stack.includes("parseLayoutGolden"));
});

test("AIG Workers normalize DOT and BLIF, rebind Level files and preserve references to indexed nodes", async () => {
  for (const name of ["shared_cone.dot", "shared_cone.blif"]) {
    const file = source(name);
    const steps = [];
    const document = await aigFeature.importSource(file, { ...context, workerFactory: worker(aig),
      onProgress: step => steps.push(step.phase) });
    assert.deepEqual(steps, ["parse", "normalize", "index"]);
    assert.deepEqual(document, aigFeature.importSource(file, context));
    const index = aigFeature.buildSearchIndex(document);
    assert.equal(index, aigFeature.buildSearchIndex(document));
    assert.equal(index[0].sourceRefs, document.model.model.nodes[0].sourceRefs);
    assert.throws(() => { document.model.model.nodes[0].id = "stale"; }, TypeError);
    assert.equal(await aigFeature.validateSource(file, { workerFactory: worker(aig) }), document.model.format);
    if (name.endsWith(".blif")) {
      const withLevel = { ...file, levelFile: { text: "a 5", name: "inputs.level" } };
      const updated = await aigFeature.importSource(withLevel, { previousDocument: document, workerFactory: worker(aig) });
      assert.deepEqual(updated, aigFeature.importSource(withLevel, { previousDocument: document }));
      assert.equal(document.model.levelFile, undefined);
      assert.equal(updated.model.levelFile.pointCount, 1);
    }
  }
});

test("v1 and v2 BLIF migrations match inline restoration without sending callbacks or source archives", async () => {
  const file = { name: "alias.blif", text: "# alias mapped/inverted\n.model old\n.inputs a b c\n.outputs y\n" +
    ".names a b zname\n11 1\n.names b c aname\n11 1\n.names zname alias\n0 1\n.names zname aname y\n11 1\n.end" };
  for (const normalizationVersion of [1, 2]) {
    const mapping = importAigSource(file.text, { name: file.name, normalizationVersion }).model.nameMappings[0];
    const restore = { normalizationVersion, selectedId: mapping.nodeId, mapping, focus: { focusedRootNodeIds: [mapping.nodeId] },
      source: file, onRendered() {}, panels: { inspector: { mapping }, analysis: { selectedId: "old" } } };
    const inline = aigFeature.importSource(file, { workerFactory: null, restore });
    const messages = [], phases = [];
    const document = await aigFeature.importSource(file, { restore, workerFactory: () => createModuleWorker(aig, messages),
      onProgress: step => phases.push(step.phase) });
    assert.deepEqual(phases, ["parse", "normalize", "index", "restore"]);
    assert.equal(messages[0].legacyView.normalizationVersion, normalizationVersion);
    assert.equal(messages[0].legacyView.source, undefined);
    assert.equal(messages[0].legacyView.onRendered, undefined);
    const migrated = aigFeature.restoreView(document, restore);
    assert.deepEqual(migrated, aigFeature.restoreView(inline, restore));
    assert.equal(migrated.normalizationVersion, 3);
    assert.notEqual(migrated.selectedId, mapping.nodeId);
    assert.deepEqual(migrated.mapping, document.model.model.nameMappings[0]);
    assert.deepEqual(migrated.panels.inspector.mapping, migrated.mapping);
    assert.equal(migrated.onRendered, restore.onRendered);
  }
});

test("current BLIF and ABC DOT Workers skip structural renumbering during restoration", async () => {
  for (const [file, normalizationVersion] of [[source("shared_cone.blif"), 3], [source("shared_cone.dot"), 1]]) {
    const restore = { normalizationVersion, selectedId: "n1" };
    const phases = [];
    const document = await aigFeature.importSource(file, { restore, workerFactory: worker(aig), onProgress: step => phases.push(step.phase) });
    assert.deepEqual(phases, ["parse", "normalize", "index"]);
    assert.strictEqual(aigFeature.restoreView(document, restore), restore);
  }
});

test("invalid sources retain bounded Worker diagnostics through Process Log JSONL", async () => {
  const log = createProcessLog();
  for (const [operation, phase, run] of [
    ["timing.import", "parse", () => importTimingText("{", { name: "bad.json", workerFactory: worker(netlist) })],
    ["aig.import", "normalize", () => aigFeature.importSource({ name: "bad.blif", text: ".model bad\n.gate bad\n.end" },
      { workerFactory: worker(aig) })]
  ]) {
    await assert.rejects(run(), error => {
      assert.equal(error.workerPhase, phase);
      assert.ok(error.stack);
      assert.ok(error.diagnostic);
      log.append({ level: "error", phase: "import", message: error.message,
        details: { operation, code: error.code || "timing.parse-failed", error } });
      return true;
    });
  }
  const rows = log.toJsonLines().trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].details.error.cause.name, "SyntaxError");
  assert.match(rows[0].details.error.cause.stack, /parseTimingJson/);
  assert.equal(rows[1].details.error.name, "AigImportError");
  assert.equal(rows[1].details.error.diagnostic.file, "bad.blif");
});

test("superseding AIG collection validation terminates the active Worker and never publishes a partial batch", async () => {
  const controller = new AbortController();
  let late, terminated = 0, committed = 0;
  const workerFactory = () => ({
    postMessage({ id }) { const receive = this.onmessage; late = () => receive({ data: { id, result: "blif" } }); },
    terminate() { terminated++; }
  });
  const collection = createAigCollection({
    validate: (input, request) => aigFeature.validateSource(input, { workerFactory, signal: request.signal }),
    activate() { committed++; }, render() { committed++; }
  });
  const pending = collection.add([source("shared_cone.blif"), source("shared_cone.dot")], { signal: controller.signal });
  controller.abort();
  late();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(terminated, 1);
  assert.equal(committed, 0);
  assert.deepEqual(collection.list(), []);
});

test("a superseded or cancelled domain import terminates its Worker before a document or session exists", async () => {
  const workers = [];
  function workerFactory() {
    const worker = { postMessage() {}, terminated: 0, terminate() { this.terminated++; } };
    workers.push(worker);
    return worker;
  }
  const feature = { ...aigFeature,
    importSource: (input, context) => aigFeature.importSource(input, { ...context, workerFactory }) };
  const useCase = createDomainWorkspace({ registry: { require: () => feature } });
  const first = useCase.open("aig", source("shared_cone.blif"));
  const next = useCase.open("aig", source("shared_cone.dot"));
  assert.equal(workers[0].terminated, 1);
  useCase.cancel();
  assert.equal(workers[1].terminated, 1);
  assert.deepEqual(await Promise.all([first, next]), [null, null]);
  assert.equal(useCase.read(), null);
});

test("malformed parser responses cannot become a document, an index or a successful validation", async () => {
  const workerFactory = () => ({
    postMessage({ id }) { this.onmessage({ data: { id, result: {} } }); },
    terminate() {}
  });
  for (const run of [() => importNetlistSources([input], { workerFactory }), () => indexNetlistDocument({}, { workerFactory }),
    () => parseGoldenInput("", { workerFactory }), () => importTimingText("", { workerFactory })]) {
    await assert.rejects(run(), { code: "netlist.invalid-import-reply" });
  }
  await assert.rejects(aigFeature.importSource(input, { workerFactory }), { code: "aig.invalid-import-reply" });
  await assert.rejects(aigFeature.validateSource(input, { workerFactory }), { code: "aig.invalid-import-reply" });
});

test("Netlist cancellation before dispatch and after a queued reply never publishes a stale index", async () => {
  const document = netlistFeature.importSource(input);
  const controller = new AbortController();
  let launched = 0;
  const workerFactory = () => {
    launched++;
    return {
      postMessage({ id }) {
        this.onmessage({ data: { id, result: { searchIndex: [] } } });
        controller.abort();
      },
      terminate() {}
    };
  };
  await assert.rejects(indexNetlistDocument(document, { signal: AbortSignal.abort(), workerFactory }), { name: "AbortError" });
  assert.equal(launched, 0);
  await assert.rejects(indexNetlistDocument(document, { signal: controller.signal, workerFactory }), { name: "AbortError" });
  assert.equal(launched, 1);
  assert.ok(netlistFeature.buildSearchIndex(document).length);
});
