import assert from "node:assert/strict";
import test from "node:test";
import { compileNetlistSceneData, createNetlistScene, restoreNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { getDisplayScene } from "../../src/render/display_scene.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";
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
