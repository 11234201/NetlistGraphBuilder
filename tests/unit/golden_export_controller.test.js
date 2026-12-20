import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";

function fixture(debug = false) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = { name: "top", displayName: "top" };
  state.singleWorkspaceIdentity = {};
  state.document = { documentId: "doc:golden", domainId: "netlist" };
  state.graph = { moduleName: "top", nodes: [{ id: "cell:u", kind: "cell", x: 20, y: 180, width: 60, height: 40 }], edges: [], width: 100, height: 240 };
  state.autoGraph = state.graph;
  state.scene = { kind: "svg-scene.v1", bounds: { width: 100, height: 240 }, edgeCount: 0, nodeCount: 0, readEdges: () => [], readNodes: () => [] };
  const log = createProcessLog(), downloads = [], statuses = [];
  const services = { logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    setStatus: message => statuses.push(message), browserDownload: { json: (value, name) => downloads.push({ value, name }) } };
  const controller = createGoldenController({ state, elements: {}, services, debugEditing: createDebugEditing(debug ? "?debug=1" : "") });
  return { state, log, services, downloads, statuses, controller };
}

for (const debug of [false, true]) test(`ordinary Golden never reads diagnostic inputs (Debug=${debug})`, () => {
  const { state, controller, downloads, log } = fixture(debug);
  for (const key of ["scene", "autoGraph"]) Object.defineProperty(state, key, { get() { assert.fail(`read ${key}`); } });
  Object.defineProperty(state.graph, "edges", { get() { assert.fail("read routes"); } });
  const captured = JSON.parse(controller.saveLayoutGolden(true).text);
  controller.saveLayoutGolden();
  assert.deepEqual(JSON.parse(JSON.stringify(downloads[0].value)), captured);
  for (const key of ["diff", "quality", "edges", "svgSnapshot"]) assert.equal(Object.hasOwn(captured, key), false);
  assert.equal(captured.nodes[0].y, 180);
  assert.equal(captured.layoutOptions.layoutPolicy.spacing.topPadding, 0);
  assert.equal(log.entries({ level: "error" }).length, 0);
});

test("empty modules refuse downloads and command captures without blocking indexed or report views", () => {
  const { controller, state, statuses, downloads, log } = fixture(true);
  state.graph.nodes = [];
  state.graph.view = { mode: "whole" };
  for (const attempt of [capture => controller.saveLayoutGolden(capture),
    capture => controller.saveLayoutGolden(capture, { diagnostics: true }),
    capture => controller.exportCurrentSvg(null, capture)]) {
    attempt(false);
    assert.match(statuses.at(-1), /no nodes/);
    assert.throws(() => attempt(true), { code: "WORKSPACE_UNAVAILABLE", message: statuses.at(-1) });
  }
  assert.deepEqual(downloads, []);
  assert.equal(log.size, 0);
  state.graph.view.mode = state.viewMode = "search-first";
  assert.doesNotThrow(() => getLayoutGoldenState(JSON.parse(controller.saveLayoutGolden(true).text)));
  assert.throws(() => controller.exportCurrentSvg(null, true), /Search-first/);
  state.graph.view.mode = state.viewMode = "whole";
  state.graph.path = { nodeIds: new Set(), edgeIds: new Set() };
  assert.ok(controller.saveLayoutGolden(true).text);
});

test("diagnostic export requires Debug and keeps capture separate from capability", () => {
  const { controller, downloads, log } = fixture();
  assert.throws(() => controller.saveLayoutGolden(true, { diagnostics: true }), { code: "DEBUG_REQUIRED" });
  assert.equal(log.size, 0); // Remote command owns capture failures.
  controller.saveLayoutGolden(false, { diagnostics: true });
  assert.equal(downloads.length, 0);
  const [entry] = log.entries({ level: "error" });
  assert.equal(entry.details.code, "DEBUG_REQUIRED");
  assert.equal(entry.details.operation, "export-golden");
  assert.equal(entry.details.documentId, "doc:golden");
  assert.match(entry.details.error.stack, /requireEnabled/);
});

test("Debug diagnostics export does not require Adjust and capture/download agree", () => {
  const { controller, state, downloads } = fixture(true);
  assert.equal(state.calibrationMode, false);
  const captured = controller.saveLayoutGolden(true, { diagnostics: true });
  controller.saveLayoutGolden(false, { diagnostics: true });
  assert.deepEqual(JSON.parse(JSON.stringify(downloads[0].value)), JSON.parse(captured.text));
  assert.match(captured.name, /-diagnostics.json$/);
  const golden = downloads[0].value;
  assert.deepEqual(golden.edges, []);
  assert.match(golden.svgSnapshot, /<svg/);
  assert.ok(golden.diff.quality.candidate);
  assert.equal(Object.hasOwn(golden, "quality"), false);
  assert.equal(Object.hasOwn(golden.diff, "sameLevelOrderChanges"), false);
});

test("diagnostic serialization failure preserves original cause and leaves workspace intact", () => {
  const { controller, state, downloads, log, statuses } = fixture(true);
  const graph = state.graph;
  const failure = new Error("snapshot unavailable", { cause: new Error("original scene reader") });
  Object.defineProperty(state, "scene", { get() { throw failure; } });
  assert.throws(() => controller.saveLayoutGolden(true, { diagnostics: true }), error => error === failure);
  assert.equal(log.size, 0);
  controller.saveLayoutGolden(false, { diagnostics: true });
  assert.equal(state.graph, graph);
  assert.equal(downloads.length, 0);
  const [entry] = log.entries({ level: "error" });
  assert.equal(entry.details.operation, "export-golden");
  assert.equal(entry.details.code, "golden.export-failed");
  assert.equal(entry.details.diagnostics, true);
  assert.equal(entry.details.error.stack, failure.stack);
  assert.equal(entry.details.error.cause.message, "original scene reader");
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, entry.details);
  assert.match(statuses.at(-1), /export failed/);
});

for (const failure of [null, undefined, { get code() { throw new Error("hostile getter"); } }]) {
  test(`Golden export logs non-Error failures safely (${String(failure)})`, () => {
    const { controller, services, log, statuses } = fixture();
    services.browserDownload.json = () => { throw failure; };
    assert.doesNotThrow(() => controller.saveLayoutGolden());
    assert.equal(log.entries({ level: "error" }).length, 1);
    assert.equal(log.entries()[0].details.code, "golden.export-failed");
    assert.equal(statuses.length, 1);
  });
}

test("Debug Golden cannot export a hidden Single workspace while Compare is active", () => {
  const { controller, state, downloads, log } = fixture(true);
  state.compare.active = true;
  assert.throws(() => controller.saveLayoutGolden(true, { diagnostics: true }), { code: "WORKSPACE_UNAVAILABLE" });
  controller.saveLayoutGolden(false, { diagnostics: true });
  assert.equal(downloads.length, 0);
  assert.equal(log.size, 0);
});

test("Search-first capture and Debug Golden roundtrip without geometry, SVG waits for a visible view", () => {
  const { controller, state, statuses, log } = fixture(true);
  state.viewMode = "search-first";
  Object.assign(state.graph, { nodes: [], view: { mode: state.viewMode } });
  for (const diagnostics of [false, true]) {
    const captured = controller.saveLayoutGolden(true, { diagnostics });
    const restored = getLayoutGoldenState(captured.text);
    assert.equal(restored.display.viewMode, "search-first");
    assert.equal(restored.nodePositions.size, 0);
    assert.equal(restored.moduleName, "top");
    for (const viewMode of ["whole", "focused", null]) {
      const invalid = JSON.parse(captured.text);
      invalid.layoutOptions.display.viewMode = viewMode;
      assert.throws(() => getLayoutGoldenState(invalid), /does not contain layout nodes/);
    }
  }
  assert.throws(() => controller.exportCurrentSvg(null, true), { code: "WORKSPACE_UNAVAILABLE", message: /Focused/ });
  controller.exportCurrentSvg();
  assert.match(statuses.pop(), /Search-first/);
  assert.equal(log.size, 0, "a remote rejection is logged by the command owner");
});

test("cancelled definition loads never clear an active occurrence, including legacy Golden files", async () => {
  const { state, services } = fixture();
  const occurrence = { rootModuleName: "parent", occurrencePath: ["u"] };
  state.occurrenceContext = occurrence;
  state.design = { modules: [state.currentModule] };
  let pending;
  services.renderCurrentModuleGraph = options => { pending = options; };
  services.selectModule = () => assert.fail("must not navigate before commit");
  const controller = createGoldenController({ state, elements: {}, services, activity: {} });
  for (const version of [1, 3, 4, 5]) {
    const imported = getLayoutGoldenState({ kind: "netlist-layout-golden", version,
      moduleName: "top", nodes: [{ id: "cell:u", x: 10, y: 22 }] });
    const result = controller.loadLayoutGoldenImpl(imported, "definition.json");
    assert.equal(pending.viewCandidate.single.occurrencePath, null);
    assert.equal(pending.viewCandidate.single.occurrenceRootModuleName, null);
    pending.onCancelled();
    await assert.rejects(result, { name: "AbortError" });
    assert.equal(state.occurrenceContext, occurrence);
  }
});
