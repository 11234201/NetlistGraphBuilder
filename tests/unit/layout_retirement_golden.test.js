import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createPreferencesController } from "../../src/app/preferences_controller.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { finalizeLayoutGraph } from "../../src/layout/layoutValidator.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { prepareGoldenWorkspace } from "../../src/domains/netlist/golden_geometry.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { createStateCommandsController } from "../../src/app/state_commands_controller.js";

function preferencesFixture(logProcess) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  const elements = Object.fromEntries(["coneDepthInput", "faninDepthInput", "fanoutDepthInput", "gateSymbolModeSelect"].map(name => [name, {}]));
  const services = { ...createTestViewBridges(state), logProcess,
    clamp: (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value)),
    layoutSpacingController: { sync() {} }, timingDisplayController: { sync() {} } };
  services.setSingleLayoutPolicy = createStateCommandsController({ state, elements, services }).setSingleLayoutPolicy;
  return { state, controller: createPreferencesController({ state, elements, services }) };
}

test("retired and invalid saved preferences migrate once without changing their snapshot", () => {
  for (const layoutProviderId of ["simple-layered", "unknown-provider"]) {
    for (const layoutProviderPreferenceVersion of [undefined, 1, 2]) {
      const entries = [];
      const { state, controller } = preferencesFixture((...entry) => entries.push(entry));
      const saved = Object.freeze({ layoutProviderId, layoutProviderPreferenceVersion, moduleName: "m", documentId: "saved-document" });
      controller.applySessionPreferences(saved);
      controller.applySessionPreferences(saved);
      assert.equal(state.layoutProviderId, "native-layered");
      assert.equal(state.layoutPolicy.spacing.topPadding, 160, "missing archive policy keeps legacy padding during provider migration");
      assert.equal(saved.layoutProviderId, layoutProviderId);
      assert.equal(Object.hasOwn(saved, "layoutPolicy"), false);
      assert.equal(entries.length, 1);
      assert.equal(entries[0][0], "info");
      assert.equal(entries[0][3].operation, "layout.provider-preference.migrate");
      assert.equal(entries[0][3].code, "layout.provider-preference-migrated");
      assert.equal(entries[0][3].fromProvider, layoutProviderId);
      assert.equal(entries[0][3].toProvider, "native-layered");
      assert.equal(entries[0][3].reason, layoutProviderId === "simple-layered" ? "retired" : "unsupported");
      const next = createSessionSnapshot(state);
      assert.equal(next.layoutProviderId, "native-layered");
      assert.equal(next.layoutProviderPreferenceVersion, 2);
    }
  }
});

test("valid ELK preference survives and a failing migration logger cannot break recovery", () => {
  const entries = [];
  const valid = preferencesFixture((...entry) => entries.push(entry));
  valid.controller.applySessionPreferences({ layoutProviderId: "elk-layered", layoutProviderPreferenceVersion: 1 });
  assert.equal(valid.state.layoutProviderId, "elk-layered");
  assert.equal(valid.state.layoutPolicy.spacing.topPadding, 160);
  assert.equal(entries.length, 0);
  const brokenLog = preferencesFixture(() => { throw new Error("log sink unavailable"); });
  assert.doesNotThrow(() => brokenLog.controller.applySessionPreferences({ layoutProviderId: "simple-layered" }));
  assert.equal(brokenLog.state.layoutProviderId, "native-layered");
});

let layoutFixture;
function workspaceFixture() {
  return layoutFixture ||= (async () => {
    const module = parseVerilog("module m(input a, output y); BUF u (.A(a), .Y(y)); endmodule").modules[0];
    const workspace = await buildModuleWorkspace({ module, layoutProvider: getLayoutProvider(), useFanoutHubs: false });
    assert.equal(workspace.autoGraph.layoutStatus, "routed");
    const graph = finalizeLayoutGraph({ ...workspace.graph, edges: workspace.graph.edges.map(edge => ({ ...edge, points: [] })) });
    assert.equal(graph.layoutStatus, "unroutable");
    return { module, workspace, broken: { ...workspace, graph } };
  })();
}

test("Golden geometry recovery reuses a validated automatic graph without changing either source graph", async () => {
  const { workspace, broken } = await workspaceFixture();
  const source = immutableSnapshot(broken, { allowFunctions: true });
  assert.equal(prepareGoldenWorkspace(workspace), workspace);
  const result = prepareGoldenWorkspace(source, { gateSymbolMode: "conventional" });
  assert.equal(result.graph, source.autoGraph);
  assert.equal(result.autoGraph, source.autoGraph);
  assert.ok(result.goldenGeometryRecovery.violationCount > 0);
  assert.ok(result.goldenGeometryRecovery.violationCodes.includes("missing-route"));
  assert.equal(source.graph.layoutStatus, "unroutable");
  assert.ok(source.graph.edges.every(edge => edge.points.length === 0));
  assert.ok(renderSvgScene(result.scene).includes("<svg"));
});

test("Golden geometry cannot be reported restored when the automatic graph is also invalid", async () => {
  const { broken } = await workspaceFixture();
  assert.throws(() => prepareGoldenWorkspace({ ...broken, autoGraph: broken.graph }), error => {
    assert.equal(error.code, "GOLDEN_GEOMETRY_INCOMPATIBLE");
    assert.equal(error.diagnostic.provider, "native-layered");
    assert.ok(error.diagnostic.violationCount > 0);
    assert.ok(error.stack.includes("golden_geometry.js"));
    return true;
  });
});

async function goldenControllerFixture(logProcess) {
  const { module, workspace, broken } = await workspaceFixture();
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { design: { modules: [module] }, currentModule: module, graph: workspace.graph, autoGraph: workspace.autoGraph });
  const bridges = createTestViewBridges(state);
  const control = () => ({ classList: { toggle() {} }, setAttribute() {} });
  const elements = Object.fromEntries(["canvas", "adjustLayoutButton", "saveGoldenButton", "exportSvgButton", "resetLayoutButton",
    "coneDepthInput", "faninDepthInput", "fanoutDepthInput"].map(name => [name, control()]));
  let pending;
  const statuses = [];
  const services = { ...bridges, logProcess, setStatus: value => statuses.push(value),
    setSingleTransform: viewport => bridges.singleViewSession.importState({ viewport }),
    setSelectedNode() {}, updateViewControls() {}, renderStats() {}, renderDiagnostics() {}, renderSelection() {},
    countGraphOverrides: () => 1, syncLayoutSpacingControls() {},
    renderCurrentModuleGraph: options => { pending = options; } };
  const imported = getLayoutGoldenState(createLayoutGolden(workspace.graph, { layoutOptions: {
    graphOverrides: { unroutedNets: ["a"], nodeProperties: { "cell:u": { title: "saved" } } }, display: { viewMode: "whole" }
  } }));
  const controller = createGoldenController({ state, elements, services });
  return { state, broken, imported, statuses, controller, pending: () => pending };
}

test("Golden resets rejected coordinates only for the committed candidate and keeps semantic overrides", async () => {
  const entries = [];
  const fixture = await goldenControllerFixture((...entry) => entries.push(entry));
  const completion = fixture.controller.loadLayoutGoldenImpl(fixture.imported, "old.json");
  assert.ok(fixture.state.nodePositions.size > 0);
  const prepared = fixture.pending().prepareWorkspace(fixture.broken, { gateSymbolMode: "rectangle" });
  assert.ok(fixture.state.nodePositions.size > 0, "preparation must not write live view state");
  assert.equal(entries.length, 0);
  fixture.pending().onWorkspaceCommit(prepared, { requestId: 7, jobId: "job:7", sessionId: "single:primary" });
  assert.equal(fixture.state.nodePositions.size, 0);
  assert.equal(fixture.state.nodeSizes.size, 0);
  assert.deepEqual(fixture.state.graphOverrides.unroutedNets, ["a"]);
  assert.equal(fixture.state.graphOverrides.nodeProperties["cell:u"].title, "saved");
  assert.equal(entries.length, 1);
  assert.equal(entries[0][0], "warning");
  assert.equal(entries[0][3].operation, "golden.restore");
  assert.equal(entries[0][3].code, "golden.geometry-reset");
  assert.equal(entries[0][3].requestId, 7);
  fixture.pending().onRendered(prepared.graph);
  await completion;
  assert.match(fixture.statuses.at(-1), /saved coordinates skipped/);
});

test("cancelled Golden candidates do not reset coordinates or emit a recovery warning", async () => {
  const entries = [];
  const fixture = await goldenControllerFixture((...entry) => entries.push(entry));
  const completion = fixture.controller.loadLayoutGoldenImpl(fixture.imported, "cancelled.json");
  const rejected = assert.rejects(completion, { name: "AbortError" });
  fixture.pending().prepareWorkspace(fixture.broken);
  fixture.pending().onCancelled();
  await rejected;
  assert.ok(fixture.state.nodePositions.size > 0);
  assert.equal(entries.length, 0);
});

test("Golden automatic recovery still completes when its warning sink fails", async () => {
  const fixture = await goldenControllerFixture(() => { throw new Error("warning sink unavailable"); });
  const completion = fixture.controller.loadLayoutGoldenImpl(fixture.imported, "sink.json");
  const prepared = fixture.pending().prepareWorkspace(fixture.broken);
  assert.doesNotThrow(() => fixture.pending().onWorkspaceCommit(prepared));
  fixture.pending().onRendered(prepared.graph);
  await completion;
  assert.equal(fixture.state.nodePositions.size, 0);
});

test("projection v1 skips box geometry only for bus adapters and restores known display preferences", async () => {
  const entries = [];
  const fixture = await goldenControllerFixture((...entry) => entries.push(entry));
  const { golden } = fixture.imported;
  const adapterIds = ['bus-split:["cell:u","Y"]', 'bus-join:["output:y","y"]'];
  const oldGolden = { ...golden, version: 5, projection: { version: 1, connectionMode: "bus" },
    nodes: [...golden.nodes, ...adapterIds.map(id => ({ id, kind: "wiring", x: 1, y: 1, width: 200, height: 100 }))],
    layoutOptions: { ...golden.layoutOptions, display: { ...golden.layoutOptions.display,
      presentationPolicy: { gateSymbolMode: "conventional", connectionMode: "bus" } } }
  };
  const imported = getLayoutGoldenState(oldGolden);
  assert.equal(imported.skippedBusAdapterGeometry, 2);
  assert.deepEqual([...imported.nodePositions], [...fixture.imported.nodePositions]);
  assert.deepEqual([...imported.nodeSizes], [...fixture.imported.nodeSizes]);
  const current = getLayoutGoldenState({ ...oldGolden, projection: { version: 2, connectionMode: "bus" } });
  assert.equal(current.skippedBusAdapterGeometry, undefined);
  assert.ok(adapterIds.every(id => current.nodePositions.has(id) && current.nodeSizes.has(id)));

  const completion = fixture.controller.loadLayoutGoldenImpl(imported, "boxes.json");
  assert.equal(fixture.state.presentationPolicy.gateSymbolMode, "conventional");
  assert.equal(fixture.state.presentationPolicy.connectionMode, "bus");
  assert.deepEqual([...fixture.state.nodePositions], [...fixture.imported.nodePositions]);
  assert.deepEqual(fixture.state.graphOverrides.unroutedNets, ["a"]);
  assert.equal(fixture.state.graphOverrides.nodeProperties["cell:u"].title, "saved");
  assert.equal(entries.length, 0);
  fixture.pending().onWorkspaceCommit({ autoGraph: fixture.broken.autoGraph }, { requestId: 13 });
  fixture.pending().onRendered(fixture.broken.autoGraph);
  await completion;
  assert.equal(entries.length, 1);
  assert.equal(entries[0][3].code, "golden.projection-migrated");
  assert.equal(entries[0][3].projectionVersion, 1);
  assert.equal(entries[0][3].skippedBusAdapters, adapterIds.length);
  assert.equal(entries[0][3].requestId, 13);
});
