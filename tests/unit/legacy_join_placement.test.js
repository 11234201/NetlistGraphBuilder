import assert from "node:assert/strict";
import test from "node:test";
import { routedLegacyJoinFixture, routedLegacyJoinCollection } from "../helpers/legacy_join_fixture.js";
import { legacyJoinPlacementForSession } from "../../src/app/legacy_join_placement.js";
import { layoutWorkspaceGraph, layoutWorkspaceGraphAutomatically, applyWorkspaceOverrides } from "../../src/app/layoutWorkspace.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { buildCompareSideWorkspace } from "../../src/app/compareWorkspace.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { createSingleWorkspaceIdentity, createCompareWorkspaceIdentity } from "../../src/app/workspace_identity.js";
import { createAppState } from "../../src/app/appState.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createWorkspaceViewportCommit } from "../../src/app/workspace_viewport_commit.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { normalizeLayoutPolicy } from "../../src/layout/layoutPolicy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createCompareWorkspaceController } from "../../src/app/compare_workspace_controller.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { placeNetlistBusJoins } from "../../src/domains/netlist/netlist_bus_adapter_placement.js";
import { getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";

const joinPosition = graph => {
  const { x, y } = graph.nodes.find(node => node.id === "join");
  return { x, y };
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);

function pipeline() {
  const source = routedLegacyJoinFixture();
  assert.equal(source.layoutStatus, "routed");
  const module = parseVerilog("module legacy_join_camera(input a,b); BUF target(.A(a),.B(b)); endmodule").modules[0];
  let calls = 0;
  const layoutProvider = { id: source.layoutProvider, layout() { calls++; return structuredClone(source); } };
  return { source, module, calls: () => calls, options: { module, moduleLibrary: [module], preparedFullGraph: source,
    preserveLegacyProjection: true, useFanoutHubs: false, layoutProvider,
    layoutPolicy: normalizeLayoutPolicy({ spacing: { topPadding: 0 } }), artifactCache: createWorkspaceArtifactCache(),
    artifactIdentity: { documentId: "legacy-join", sourceRevision: 1, sessionId: "single:primary" } } };
}

test("only canonical legacy camera intent requests the original automatic Join decision", () => {
  assert.equal(legacyJoinPlacementForSession({ viewportFrame: undefined }), true);
  for (const session of [null, undefined, { viewportFrame: null },
    { viewportFrame: createViewportFrame({ width: 700, height: 500 }, { width: 900, height: 600 }) }]) {
    assert.equal(legacyJoinPlacementForSession(session), false);
  }
});

test("p0 compatibility retains the verified old extent and core pixel mapping without Fit", () => {
  const { source, options } = pipeline(), before = structuredClone(source);
  const legacy = layoutWorkspaceGraphAutomatically({}, { ...options, legacyJoinPlacement: true });
  const signed = layoutWorkspaceGraphAutomatically({}, { ...options, legacyJoinPlacement: false });
  assert.deepEqual(joinPosition(legacy), { x: 200, y: 30 });
  assert.deepEqual(joinPosition(signed), { x: 391, y: -18 });
  assert.deepEqual(legacy.legacyViewportBounds, { x: 0, y: 0, width: 700, height: 500 });
  assert.deepEqual(legacy.legacyViewportTranslation, { x: 0, y: 0 });
  const rect = { width: 900, height: 600 }, raw = { x: 80, y: -45, scale: 1.25 }, point = { x: 10, y: 30 };
  const scene = createNetlistScene(legacy);
  const camera = prepareWorkspaceViewport({ transform: raw, viewportFrame: undefined }, { graph: legacy, scene }, rect);
  const old = createViewportProjection(rect, { x: 0, y: 0, width: 700, height: 500 }, raw);
  const next = createViewportProjection(rect, camera.viewportFrame.viewBox, camera.viewport);
  const expected = old.sceneToScreen(point.x, point.y), actual = next.sceneToScreen(point.x, point.y);
  close(actual.x, expected.x); close(actual.y, expected.y); close(next.scale, old.scale);
  assert.deepEqual(source, before);
  assert.deepEqual(validateLayoutGraph(legacy, { checkBounds: true }), []);
});

test("positive p160/800 candidates still route and recompute the old extent", () => {
  const { source, options } = pipeline();
  for (const topPadding of [160, 800]) {
    const request = { ...options, layoutPolicy: normalizeLayoutPolicy({ spacing: { topPadding } }) };
    const legacy = layoutWorkspaceGraphAutomatically({}, { ...request, legacyJoinPlacement: true });
    const signed = layoutWorkspaceGraphAutomatically({}, { ...request, legacyJoinPlacement: false });
    const { legacyJoinPlacement, ...legacyGeometry } = legacy;
    assert.equal(legacyJoinPlacement, true);
    assert.deepEqual(legacyGeometry, signed);
    assert.notDeepEqual(joinPosition(legacy), { x: 200, y: 30 + topPadding });
    assert.notDeepEqual(legacy.legacyViewportBounds, { x: 0, y: 0, width: source.width, height: source.height + topPadding },
      "Keeping provider extent would misinterpret old positive-Join cameras");
  }
});

test("a legacy-negative candidate spends no part of the 64-edge budget needed by later positive candidates", () => {
  const source = routedLegacyJoinCollection(22), before = structuredClone(source);
  assert.equal(source.layoutStatus, "routed");
  const result = placeNetlistBusJoins(source, { initial: true, legacyJoinPlacement: true });
  assert.deepEqual({ x: result.nodes.find(node => node.id === "00:join").x,
    y: result.nodes.find(node => node.id === "00:join").y }, { x: 200, y: 30 });
  for (let group = 1; group < 22; group++) {
    const node = result.nodes.find(node => node.id === `${String(group).padStart(2, "0")}:join`);
    assert.equal(node.y, group * 200 - 18, "21 accepted positive Joins use 63 edges after the negative candidate is skipped");
  }
  assert.equal(result.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []); assert.deepEqual(source, before);
});

test("true and false automatic artifacts reuse independently and share the same source stage", async () => {
  const p = pipeline(), values = new Map();
  for (const legacyJoinPlacement of [true, false]) {
    const first = await buildModuleWorkspace({ ...p.options, legacyJoinPlacement });
    const repeat = await buildModuleWorkspace({ ...p.options, legacyJoinPlacement });
    assert.equal(repeat.autoGraph, first.autoGraph);
    values.set(legacyJoinPlacement, first);
  }
  assert.equal(p.calls(), 2);
  assert.equal(values.get(true).fullGraph, values.get(false).fullGraph);
  assert.notEqual(values.get(true).autoGraph, values.get(false).autoGraph);
  assert.deepEqual(joinPosition(values.get(true).autoGraph), { x: 200, y: 30 });
  assert.deepEqual(joinPosition(values.get(false).autoGraph), { x: 391, y: -18 });
  for (const legacyJoinPlacement of [false, true]) assert.equal(
    (await buildModuleWorkspace({ ...p.options, legacyJoinPlacement })).autoGraph, values.get(legacyJoinPlacement).autoGraph);
  assert.equal(p.calls(), 2);
  assert.ok(p.options.artifactCache.keys().every(key => !key.includes("viewportFrame") && !key.includes("viewBox")));
});

test("mixed Compare sides receive only their own legacy request flag", async () => {
  const p = pipeline(), legacyJoinPlacements = { left: true, right: false };
  const results = {};
  for (const side of ["left", "right"]) results[side] = await buildCompareSideWorkspace({ ...p.options,
    side, fullGraph: p.source, legacyJoinPlacements, workspaceInput: { viewMode: "whole", legacyJoinPlacement: !legacyJoinPlacements[side] } });
  assert.deepEqual(joinPosition(results.left.autoGraph), { x: 200, y: 30 });
  assert.deepEqual(joinPosition(results.right.autoGraph), { x: 391, y: -18 });
  assert.deepEqual(legacyJoinPlacements, { left: true, right: false });
});

test("fresh and cached override application retain the initial legacy automatic-candidate strategy", async () => {
  const p = pipeline(), nodePositions = new Map([["target", { x: 400, y: -50 }]]);
  const request = { ...p.options, legacyJoinPlacement: true, nodePositions };
  const fresh = await buildModuleWorkspace(request), cached = await buildModuleWorkspace(request);
  assert.equal(p.calls(), 1);
  assert.deepEqual(joinPosition(fresh.graph), { x: 200, y: 30 });
  assert.deepEqual(joinPosition(cached.graph), joinPosition(fresh.graph));
  for (const graph of [fresh.graph, cached.graph]) {
    assert.equal(graph.nodes.find(node => node.id === "target").y, -50);
    assert.equal(graph.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
  }
});

test("the public workspace wrapper keeps legacy automatic strategy while applying a negative consumer override", () => {
  const p = pipeline(), before = structuredClone(p.source);
  const { autoGraph, graph } = layoutWorkspaceGraph({}, { ...p.options, legacyJoinPlacement: true,
    nodePositions: new Map([["target", { x: 400, y: -50 }]]) });
  assert.deepEqual(joinPosition(autoGraph), { x: 200, y: 30 });
  assert.deepEqual(joinPosition(graph), { x: 200, y: 30 });
  assert.equal(graph.nodes.find(node => node.id === "target").y, -50);
  assert.equal(graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []); assert.deepEqual(p.source, before);
});

test("first frame-only commit keeps mounted workspace identity and never dispatches provider effects", async () => {
  const p = pipeline(), initial = await buildModuleWorkspace({ ...p.options, legacyJoinPlacement: true });
  const state = createAppState(p.options.layoutPolicy);
  state.document = { documentId: "legacy-join", sourceRevision: 1 };
  state.design = { modules: [p.module] }; state.currentModule = p.module;
  state.graph = initial.graph; state.compare.leftModuleName = state.compare.rightModuleName = p.module.name;
  const sessions = createViewSessionStore(), effects = [];
  const bridgeOptions = { state, sessions, getDocumentId: () => state.document.documentId,
    onDispatch(_command, result) { effects.push(result.effects); } };
  const singleViewSession = createSingleViewSessionBridge(bridgeOptions), compareViewSessions = createCompareViewSessionBridge(bridgeOptions);
  singleViewSession.importViewport({ transform: { x: 80, y: -45, scale: 1.25 } });
  const before = singleViewSession.readState(), singleIdentity = createSingleWorkspaceIdentity(state), compareIdentity = createCompareWorkspaceIdentity(state);
  const keys = p.options.artifactCache.keys();
  createWorkspaceViewportCommit({ readSingleViewSession: () => singleViewSession,
    readCompareViewSessions: () => compareViewSessions, sideOf: () => null })(
    {}, before.viewport, createViewportFrame(initial.scene.bounds, { width: 900, height: 600 }));
  assert.equal(singleViewSession.readState().computationRevision, before.computationRevision);
  assert.equal(legacyJoinPlacementForSession(singleViewSession.readState()), false);
  assert.equal(createSingleWorkspaceIdentity(state), singleIdentity); assert.equal(createCompareWorkspaceIdentity(state), compareIdentity);
  assert.deepEqual(p.options.artifactCache.keys(), keys);
  assert.equal(p.calls(), 1);
  assert.equal(effects.length, 1);
  assert.deepEqual(effects[0], { query: false, layout: false, render: false, viewport: false, persist: true });
});

test("legacy strategy never clamps explicit negative overrides, including an explicit Join", () => {
  const { source, options } = pipeline(), before = structuredClone(source);
  for (const id of ["a", "join"]) {
    const position = { x: -120, y: -160 }, nodePositions = new Map([[id, position]]);
    const result = applyWorkspaceOverrides(source, { layoutPolicy: options.layoutPolicy, legacyJoinPlacement: true, nodePositions });
    const node = result.nodes.find(node => node.id === id);
    assert.deepEqual({ x: node.x, y: node.y }, position);
    assert.equal(result.layoutStatus, "routed");
    assert.deepEqual(nodePositions.get(id), position); assert.deepEqual(source, before);
    assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []);
  }
});

test("Golden absolute negative geometry is not replaced by the automatic legacy strategy", () => {
  const { source, options } = pipeline();
  const golden = getLayoutGoldenState({ kind: "netlist-layout-golden", version: 5, moduleName: source.moduleName,
    nodes: source.nodes.map(node => ({ ...node, ...(node.id === "join" ? { x: -120, y: -160 } : {}) })),
    layoutOptions: { layoutPolicy: options.layoutPolicy } });
  for (const legacyJoinPlacement of [false, true]) {
    const graph = applyWorkspaceOverrides(source, { layoutPolicy: options.layoutPolicy,
      nodePositions: golden.nodePositions, nodeSizes: golden.nodeSizes, legacyJoinPlacement });
    assert.deepEqual(joinPosition(graph), { x: -120, y: -160 });
    assert.equal(graph.layoutStatus, "routed");
    for (const [id, position] of golden.nodePositions) {
      const actual = graph.nodes.find(node => node.id === id);
      assert.deepEqual({ x: actual.x, y: actual.y }, position);
    }
  }
});

for (const compare of [false, true]) test(`${compare ? "Compare" : "Single"} request wiring derives compatibility from canonical camera intent`, async () => {
  const p = pipeline(), state = createAppState(p.options.layoutPolicy);
  Object.assign(state, { document: { documentId: "join-controller", sourceRevision: 1 }, design: { modules: [p.module] }, currentModule: p.module });
  Object.assign(state.compare, { active: compare, leftModuleName: p.module.name, rightModuleName: p.module.name });
  const bridges = createTestViewBridges(state), raw = { x: 80, y: -45, scale: 1.25 };
  if (compare) {
    bridges.compareViewSessions.importViewport("left", { transform: raw });
    bridges.compareViewSessions.importState("right", { viewport: raw, viewportFrame: null });
    state.compare.viewportFrames = { left: null, right: undefined }; // Deliberately stale compatibility projection.
  } else {
    bridges.singleViewSession.importViewport({ transform: raw });
    state.viewportFrame = null;
  }
  let request;
  const services = new Proxy({ ...bridges, renderGeneration: createRenderGeneration(),
    getCurrentLayoutProvider: () => p.options.layoutProvider,
    workspaceExecution: { execute(value) { request = value; } }, readCellLibrary: () => null
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  const headers = { left: {}, right: {} };
  const elements = { mount: {}, leftMount: {}, rightMount: {}, compareMount: {
    querySelector(selector) {
      const side = /^\[data-compare-side="(left|right)"\] > header$/.exec(selector)?.[1];
      assert.ok(side, `Unexpected Compare status selector: ${selector}`);
      return headers[side];
    }
  } };
  if (compare) createCompareWorkspaceController({ state, elements, services }).renderCompareGraphs();
  else createWorkspaceRenderController({ state, elements, services }).renderCurrentModuleGraph();
  const run = task => task.run({ signal: new AbortController().signal, jobId: "join-controller" });
  const first = await run(request.tasks[0]);
  assert.deepEqual(joinPosition(first.autoGraph), { x: 200, y: 30 });
  if (compare) {
    const second = await run(request.tasks[1]);
    assert.deepEqual(joinPosition(second.autoGraph), { x: 391, y: -18 });
    assert.match(headers.left.textContent, /^A · legacy_join_camera$/);
    assert.match(headers.right.textContent, /^B · legacy_join_camera$/);
  } else {
    bridges.singleViewSession.importState({ viewportFrame: null });
    state.viewportFrame = undefined;
    createWorkspaceRenderController({ state, elements, services }).renderCurrentModuleGraph();
    const fresh = await run(request.tasks[0]);
    assert.deepEqual(joinPosition(fresh.autoGraph), { x: 391, y: -18 });
  }
});
