import assert from "node:assert/strict";
import test from "node:test";
import { compileNetlistSceneData, createNetlistScene, restoreNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { buildPhysicalWireRoute } from "../../src/layout/wireRoutes.js";
import { getDisplayScene } from "../../src/render/display_scene.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";
import { createCanvasSelectionOverlay } from "../../src/render/canvas/canvas_selection_overlay.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";

const point = (x, y) => ({ x, y });
const node = { id: "cell:u", kind: "cell", gateKind: "and", label: 'g<&"', title: "AND",
  hierarchyPath: ['i<&"'], x: -250, y: -50, width: 120, height: 70, ports: [] };
const route = (id, start, end, junctions = []) => ({
  id, netGroupKey: id, topology: "tree", treeFallback: false, net: id, logicalEdgeIds: [id],
  label: id, reachableTargetCount: 1, junctions, segments: [{ start, end }]
});
const graph = { moduleName: "top", moduleDisplayName: "<top>", layoutProvider: "native-layered", nodes: [node],
  view: { mode: "cross-hierarchy-path" }, edges: [{ id: "bus", busWidth: 4 }, { id: "near" }],
  wireRoutes: [route("bus", point(-100, 20), point(100, 20), [point(0, 20)]), route("near", point(5, -20), point(5, 80))] };

function assertParity(input, options) {
  const expected = createNetlistScene(input, options);
  const result = structuredClone({ graph: input, scene: compileNetlistSceneData(input, options) });
  assert.equal(result.scene.nodes, result.graph.nodes, "graph and scene share the positioned nodes");
  assert.equal(Object.hasOwn(result.scene.displayNodes[0], "symbolSpec"), false);
  assert.equal(Object.hasOwn(result.scene.wireItems[0], "paintSpec"), false);
  const scene = restoreNetlistScene(result.scene);
  assert.equal(renderSvgScene(scene), renderSvgScene(expected));
  assert.deepEqual(scene.bounds, expected.bounds);
  const display = getDisplayScene(scene), reference = getDisplayScene(expected);
  assert.deepEqual(display, reference);
  assert.deepEqual(display.nodes[0].symbolSpec, reference.nodes[0].symbolSpec);
  assert.deepEqual(display.wireItems.map(wire => wire.paintSpec), reference.wireItems.map(wire => wire.paintSpec));
  assert.equal(display.indexes.nodeById.get(node.id), display.nodes[0]);
  assert.throws(() => { display.wireItems[0].points[0].x++; }, TypeError);
  const restoredIndex = getSceneSpatialIndex(display), directIndex = getSceneSpatialIndex(reference);
  for (const [x, y] of [[-215, -30], [5, 20], [5, -10], [-60, 20], [400, 400]]) {
    assert.deepEqual(restoredIndex.hitTestPoint(x, y), directIndex.hitTestPoint(x, y));
    const box = { x, y, width: 15, height: 15 };
    assert.deepEqual(restoredIndex.queryViewport(box), directIndex.queryViewport(box));
  }
  return scene;
}

test("Worker scene data needs no DOM and preserves signed hierarchy frames, bus junction gaps and gate policy", () => {
  const before = structuredClone(graph);
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, get() { throw new Error("Unexpected DOM access"); } });
  try {
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const scene = assertParity(graph, { presentationPolicy: { gateSymbolMode } });
      assert.match(renderSvgScene(scene), /class="wire-junction"[^>]+r="4"/);
      assert.equal(scene.displayScene.wireCrossingStyle, "junctions");
      assert.ok(Object.isFrozen(scene.background[0]));
      assert.equal(scene.displayScene.indexes.wireItemsByEdgeId.get("bus")[0].busWidth, 4);
    }
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else delete globalThis.document;
  }
  assert.deepEqual(graph, before);
});

test("legacy bridges and raw edge labels survive a Worker round trip", () => {
  const scene = assertParity({ nodes: [node], edges: [
    { id: "horizontal", net: "h", points: [point(-100, 20), point(100, 20)],
      label: '<bus&>', labelPoint: point(-80, 14) },
    { id: "vertical", net: "v", points: [point(5, -20), point(5, 80)],
      junctionPath: "stale", bridgeArcs: [point(1000, 1000)] }
  ] });
  assert.match(renderSvgScene(scene), /class="wire-bridge"/);
  assert.match(renderSvgScene(scene), /&lt;bus&amp;&gt;/);
});

test("first Canvas selection uses route candidates and keeps exact shared segment ownership after transfer", () => {
  const ids = Array.from({ length: 128 }, (_, i) => "e" + i);
  const tree = { ...route("clock", point(0, 0), point(1, 0)), logicalEdgeIds: ids,
    segmentHitMembership: true, reachableTargetCount: ids.length,
    segments: ids.map((_, i) => ({ id: "s" + i, start: point(i, 0), end: point(i + 1, 0),
      logicalEdgeIds: ids.slice(i) })) };
  const legacy = { ...route("legacy", point(0, 5), point(1, 5)), logicalEdgeIds: ["x", "y"],
    segments: [0, 1].map(i => ({ id: "legacy" + i, start: point(i, 5), end: point(i + 1, 5) })) };
  const input = { nodes: [], edges: [], wireRoutes: [tree, legacy, route("other", point(0, 10), point(10, 10))] };
  const scene = restoreNetlistScene(structuredClone(compileNetlistSceneData(input, { wireBridges: false })));
  const prepare = scene.prepareDisplayScene();
  assert.equal(prepare.next().done, false);
  prepare.return();
  const retry = scene.prepareDisplayScene();
  let step = retry.next();
  while (!step.done) step = retry.next();
  const display = step.value, indexes = display.indexes;
  const context = { canvas: { width: 640, height: 420 }, setTransform() {}, clearRect() {} };
  const view = { width: 640, height: 420, dpr: 1, projection: { scale: 0.1, x: 0, y: 0 } };
  let painted;
  const overlay = createCanvasSelectionOverlay({
    ...display, indexes: Object.create(indexes, {
      wireItemsByEdgeId: { get() { assert.fail("cold selection expanded the complete segment index"); } }
    })
  }, { drawOverviewHighlights(_context, wires) { painted = wires; } }, context);
  function select(selection) {
    overlay.setSelection(selection);
    overlay.draw(view, "overview");
    return painted.map(wire => wire.id);
  }
  assert.deepEqual(select({ netName: "other", edgeIds: ["other"] }), [display.wireItems.at(-1).id]);
  assert.deepEqual(select({ edgeIds: ["e2", "e1", "unknown"] }), ["s0", "s1", "s2"]);
  assert.deepEqual(select({ netName: "clock", edgeIds: ids }), tree.segments.map(segment => segment.id));
  overlay.draw({ ...view, wireIndexes: [1, 42, 128] }, "overview");
  assert.deepEqual(painted.map(wire => wire.id), ["s1", "s42"]);
  overlay.draw(view, "overview");
  assert.equal(painted.length, ids.length, "returning to Fit preserves the entire selection");
  assert.deepEqual(select({ edgeIds: ["y", "x"] }), ["legacy0", "legacy1"]);
  assert.deepEqual(select({ edgeIds: ["e0"] }), ["s0"]);
  assert.deepEqual(indexes.wireItemsByEdgeId.get("e2"), display.wireItems.slice(0, 3));
});

test("Canvas pin selection agrees with exact membership for sparse, shuffled and duplicate owners", () => {
  const ids = Array.from({ length: 60 }, (_, i) => "pin" + i);
  const even = ids.filter((_, i) => i % 2 === 0);
  const lists = [even, ids.slice(5, 49), [...even].reverse(), even, ["extra", "pin5", "pin5"], ["pin1"]];
  const tree = { ...route("clock", point(0, 0), point(1, 0)), segmentHitMembership: true,
    logicalEdgeIds: [ids[0], ids[0], ...ids.slice(1)],
    segments: lists.map((logicalEdgeIds, i) => ({ id: "s" + i, start: point(i, 0), end: point(i + 1, 0), logicalEdgeIds })) };
  const input = { nodes: [], edges: [], wireRoutes: [tree] };
  const display = getDisplayScene(restoreNetlistScene(structuredClone(compileNetlistSceneData(input))));
  for (const selection of [...ids.map(id => [id]), ["extra"], ["pin1", "pin3"], ["pin2", "pin58"],
    ["pin3", "extra", "pin3"], ids.slice(0, 25), ids]) {
    const found = new Set();
    display.indexes.addEdgeWires(found, selection);
    const expected = new Set(selection.flatMap(id => display.indexes.wireItemsByEdgeId.get(id) || []));
    assert.deepEqual(found, expected);
  }
});

test("Canvas highlights implicit edge IDs missing from a measured route's declared owners", () => {
  const edges = [
    { id: "A", source: "p", target: "a", net: "n", points: [point(0, 0), point(20, 0)] },
    { source: "p", target: "b", net: "n", points: [point(0, 0), point(0, 20)] }
  ];
  const wireRoutes = [buildPhysicalWireRoute("n", edges, { measuredRoutes: true })];
  const input = { nodes: [], edges, wireRoutes };
  for (const scene of [createNetlistScene(input), restoreNetlistScene(structuredClone(compileNetlistSceneData(input)))]) {
    const display = getDisplayScene(scene);
    const wires = new Set();
    display.indexes.addEdgeWires(wires, ["p:b"]);
    assert.equal(wires.size, 1);
    assert.deepEqual([...wires], display.indexes.wireItemsByEdgeId.get("p:b"));
  }
});

test("unroutable legacy edges preserve the SVG fallback before Canvas geometry validation", () => {
  const graph = { nodes: [], edges: ["a", "b", "c"].map(id => ({ id, net: id, points: [] })) };
  const scene = restoreNetlistScene(structuredClone(compileNetlistSceneData(graph)));
  assert.equal(renderSvgScene(scene), renderSvgScene(createNetlistScene(graph)));
  assert.throws(() => getDisplayScene(scene), { code: "render.display-scene-invalid" });
});

test("cancelled DisplayScene hydration leaves no partial snapshots or indexes", () => {
  const nodes = Array.from({ length: 170 }, (_, i) => ({ ...node, id: "n" + i, x: i * 200 }));
  const scene = restoreNetlistScene(structuredClone(compileNetlistSceneData({ nodes, edges: [] })));
  const first = scene.prepareDisplayScene();
  const { completed, total } = first.next().value;
  assert.ok(completed > 0 && completed < total);
  first.return();
  const second = scene.prepareDisplayScene();
  let step = second.next();
  assert.equal(step.value.completed, completed);
  while (!step.done) step = second.next();
  assert.equal(step.value, getDisplayScene(scene));
  assert.equal(step.value.nodes.length, nodes.length);
  assert.equal(getSceneSpatialIndex(step.value).hitTestPoint(169 * 200, -30).nodeId, "n169");
  assert.equal(scene.prepareDisplayScene().next().value, step.value);
});

test("Netlist scene restoration rejects a foreign domain or mismatched geometry", () => {
  const data = compileNetlistSceneData(graph);
  for (const invalid of [{}, { ...data, domainId: "aig" }, { ...data, nodes: [] }, { ...data, spatialGeometry: null }]) {
    assert.throws(() => restoreNetlistScene(invalid), { code: "render.netlist-scene-data-invalid" });
  }
});
