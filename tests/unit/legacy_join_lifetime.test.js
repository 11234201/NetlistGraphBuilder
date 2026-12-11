import assert from "node:assert/strict";
import test from "node:test";
import { routedLegacyTwoComponentFixture } from "../helpers/legacy_join_fixture.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { layoutWorkspaceGraphAutomatically, applyWorkspaceOverrides } from "../../src/app/layoutWorkspace.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { normalizeLayoutPolicy } from "../../src/layout/layoutPolicy.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { createAppState } from "../../src/app/appState.js";
import { createCanvasController } from "../../src/app/canvas_controller.js";
import { createCompareCanvasController } from "../../src/app/compare_canvas_controller.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { createLayoutGolden } from "../../src/domains/netlist/layout_golden.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";

function firstComponent(graph) {
  const ids = new Set(["a", "b", "join", "target"]);
  const labels = value => ({ ...value, labelPoint: value.labelPoint, labelAnchor: value.labelAnchor,
    labelPlacementHidden: value.labelPlacementHidden });
  const edges = graph.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)).map(labels);
  const edgeIds = new Set(edges.map(edge => edge.id));
  return { nodes: graph.nodes.filter(node => ids.has(node.id)), edges,
    wireRoutes: graph.wireRoutes.filter(route => route.logicalEdgeIds?.some(id => edgeIds.has(id))).map(labels) };
}

for (const compare of [false, true]) for (const snapshot of [false, true]) {
  test(`${compare ? "Compare" : "Single"} independent move retains legacy automatic geometry${snapshot ? " after artifact snapshot" : ""}`, async () => {
    const provider = routedLegacyTwoComponentFixture(), providerBefore = structuredClone(provider);
    const layoutPolicy = normalizeLayoutPolicy({ spacing: { topPadding: 0 } });
    let providerCalls = 0;
    let autoGraph = layoutWorkspaceGraphAutomatically({}, { layoutPolicy, legacyJoinPlacement: true,
      layoutProvider: { layout() { providerCalls++; return provider; } } });
    assert.equal(autoGraph.legacyJoinPlacement, true);
    if (snapshot) autoGraph = immutableSnapshot(autoGraph);
    const autoBefore = JSON.stringify(autoGraph), nodePositions = new Map([["target", { x: 400, y: 32 }]]);
    const restored = applyWorkspaceOverrides(autoGraph, { layoutPolicy, nodePositions, legacyJoinPlacement: true });
    assert.equal(restored.layoutStatus, "routed");
    const state = createAppState(layoutPolicy), module = { name: provider.moduleName, cells: [], ports: [] };
    Object.assign(state, { document: { documentId: "join-lifetime" }, currentModule: module, design: { modules: [module] },
      calibrationMode: true, autoGraph, graph: restored, scene: createNetlistScene(restored) });
    Object.assign(state.compare, { active: compare, leftModuleName: module.name, rightModuleName: "peer" });
    state.compare.autoGraphs.left = autoGraph; state.compare.graphs.left = restored;
    const bridges = createTestViewBridges(state);
    const read = () => compare ? bridges.compareViewSessions.readState("left") : bridges.singleViewSession.readState();
    const importState = value => compare ? bridges.compareViewSessions.importState("left", value) : bridges.singleViewSession.importState(value);
    const dispatch = command => compare ? bridges.compareViewSessions.dispatch("left", command) : bridges.singleViewSession.dispatch(command);
    importState({ nodePositions });
    const rect = { width: 900, height: 600 }, viewport = { x: 80, y: -45, scale: 1.25 };
    const frame = createViewportFrame(createNetlistScene(restored).bounds, rect);
    dispatch({ type: "viewport.set", viewport, viewportFrame: frame, recordHistory: false });
    const before = createViewportProjection(rect, frame.viewBox, viewport), component = firstComponent(restored), logs = [];
    const updateOverrides = change => {
      const current = read().overrides;
      const next = { ...current, nodePositions: new Map(current.nodePositions), nodeSizes: new Map(current.nodeSizes) };
      change(next); importState({ overrides: next });
    };
    const services = new Proxy({ ...bridges, updateSingleOverrides: updateOverrides,
      updateCompareOverrides(side, change) { assert.equal(side, "left"); updateOverrides(change); },
      async renderGraphMount(_mount, graph, options) {
        assert.equal(options.isCurrent(), true);
        const camera = read(), next = prepareWorkspaceViewport({ transform: camera.viewport, viewportFrame: camera.viewportFrame },
          { graph, scene: options.scene }, rect);
        dispatch({ type: "viewport.set", viewport: next.viewport, viewportFrame: next.viewportFrame, recordHistory: false });
        options.onMounted(); return {};
      }, logProcess: (...args) => logs.push(args)
    }, { get: (target, key) => key in target ? target[key] : () => {} });
    const mount = () => ({ querySelector: () => null });
    const context = { state, elements: { mount: mount(), leftMount: mount(), rightMount: mount(), canvas: {} },
      services, debugEditing: createDebugEditing("?debug=1") };
    const position = { x: 960, y: 480 };
    if (compare) await createCompareCanvasController(context).renderAdjustedCompareSide("left", { nodeId: "island:a", position });
    else await createCanvasController(context).commitNodeDrag("island:a", { position });
    const actual = compare ? state.compare.graphs.left : state.graph;
    assert.deepEqual(firstComponent(actual), component);
    assert.deepEqual(read().overrides.nodePositions.get("island:a"), position);
    assert.deepEqual(validateLayoutGraph(actual, { checkBounds: true }), []);
    const camera = read(), after = createViewportProjection(rect, camera.viewportFrame.viewBox, camera.viewport);
    for (const node of component.nodes) {
      const a = before.sceneToScreen(node.x + node.width / 2, node.y + node.height / 2);
      const b = after.sceneToScreen(node.x + node.width / 2, node.y + node.height / 2);
      assert.ok(Math.abs(a.x - b.x) < 1e-8 && Math.abs(a.y - b.y) < 1e-8);
    }
    assert.equal(providerCalls, 1); assert.deepEqual(provider, providerBefore); assert.equal(JSON.stringify(autoGraph), autoBefore);
    assert.deepEqual(logs, []);
    assert.equal(Object.hasOwn(createLayoutGolden(actual), "legacyJoinPlacement"), false);
    assert.equal(Object.hasOwn(createSessionSnapshot(state), "legacyJoinPlacement"), false);
  });
}

test("fresh automatic requests discard provider markers and explicit strategy remains authoritative", () => {
  const provider = { ...routedLegacyTwoComponentFixture(), legacyJoinPlacement: true }, before = structuredClone(provider);
  const layoutPolicy = normalizeLayoutPolicy({ spacing: { topPadding: 0 } }), layoutProvider = { layout: () => provider };
  for (const legacyJoinPlacement of [false, undefined]) {
    const graph = layoutWorkspaceGraphAutomatically({}, { layoutPolicy, layoutProvider, legacyJoinPlacement });
    assert.equal(Object.hasOwn(graph, "legacyJoinPlacement"), false);
    assert.equal(graph.nodes.find(node => node.id === "join").y, -18);
  }
  const legacy = layoutWorkspaceGraphAutomatically({}, { layoutPolicy, layoutProvider, legacyJoinPlacement: true });
  const nodePositions = new Map([["target", { x: 400, y: 32 }]]);
  assert.equal(applyWorkspaceOverrides(legacy, { layoutPolicy, nodePositions }).nodes.find(node => node.id === "join").y, 30);
  assert.equal(applyWorkspaceOverrides(legacy, { layoutPolicy, nodePositions, legacyJoinPlacement: false })
    .nodes.find(node => node.id === "join").y, -16);
  assert.deepEqual(provider, before);
});
