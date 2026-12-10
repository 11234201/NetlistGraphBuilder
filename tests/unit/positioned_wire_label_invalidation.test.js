import assert from "node:assert/strict";
import test from "node:test";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";
import { placeWireLabels } from "../../src/layout/wireLabelPlacement.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";

const port = (id, kind, x, y, height = 20) => ({ id, kind, label: id, x, y, width: 40, height });
const blocker = (id, x, y, width, height) => ({ id, kind: "cell", label: id, x, y, width, height, ref: { pins: [] } });
const mainPorts = [port("a", "input", 0, 70), port("y", "output", 500, 70)];
const wire = (source, target, net, x1, x2, y) => ({
  id: source + target, source, target, sourcePin: source, targetPin: target, net, label: net,
  points: [{ x: x1, y }, { x: x2, y }]
});
const mainWire = wire("a", "y", "data", 40, 500, 80);

function fixture(nodes, rawEdges, layoutProvider = "native-layered") {
  const edges = placeWireLabels(rawEdges, nodes);
  return { nodes, edges, layoutProvider, layoutStatus: "routed", wireRoutes: buildWireRoutes(edges, { measuredRoutes: true }) };
}

const move = (graph, moves, maximumRerouteEdges) =>
  applyPositionedOverrides(graph, { nodePositions: new Map(moves), maximumRerouteEdges });

const expectLabel = (graph, point) => {
  const edge = graph.edges.find(item => item.id === mainWire.id);
  const route = graph.wireRoutes.find(item => item.net === mainWire.net);
  assert.equal(edge.showLabel, Boolean(point));
  assert.equal(route.showLabel, Boolean(point));
  if (point) {
    assert.deepEqual(edge.labelPoint, point);
    assert.deepEqual(route.labelPoint, point);
  }
  return { edge, route };
};

test("moving a node across a label repositions the label, reuses both wire geometries and restores placement on return", () => {
  for (const provider of ["native-layered", "elk-layered"]) {
    const graph = fixture([...mainPorts, blocker("blocker", 255, 200, 30, 16)], [mainWire], provider);
    const original = structuredClone(graph);
    const initial = expectLabel(graph, { x: 270, y: 72 });
    const moved = move(graph, [["blocker", { x: 255, y: 52 }]], 0);
    const relocated = expectLabel(moved, { x: 270, y: 98 });
    assert.equal(relocated.edge.points, initial.edge.points);
    assert.equal(relocated.route.segments, initial.route.segments);

    const returned = move(moved, [["blocker", { x: 255, y: 200 }]], 0);
    expectLabel(returned, { x: 270, y: 72 });
    const direct = move(graph, [["blocker", { x: 265, y: 200 }]], 0);
    const throughObstruction = move(moved, [["blocker", { x: 265, y: 200 }]], 0);
    assert.deepEqual(throughObstruction.edges, direct.edges);
    assert.deepEqual(throughObstruction.wireRoutes, direct.wireRoutes);
    assert.deepEqual(graph, original);
  }
});

test("moving a label obstacle away retries automatically hidden labels while respecting explicit hide", () => {
  const nodes = [...mainPorts, blocker("top", 56, 36, 422, 34), blocker("bottom", 56, 89, 422, 50)];
  const positions = [["top", { x: 56, y: 200 }]];
  const graph = fixture(nodes, [mainWire]);
  assert.equal(expectLabel(graph, null).edge.labelPlacementHidden, true);
  expectLabel(move(graph, positions, 0), { x: 270, y: 72 });
  const explicit = fixture(nodes, [{ ...mainWire, showLabel: false }]);
  assert.equal(expectLabel(move(explicit, positions, 0), null).edge.labelPlacementHidden, undefined);
});

test("a neighboring reroute invalidates the unchanged wire label it crosses", () => {
  const nodes = [...mainPorts, port("b", "input", 100, 201, 8), port("z", "output", 400, 201, 8)];
  const nearby = wire("b", "z", "nearby", 140, 400, 205);
  const positions = [["b", { x: 100, y: 61 }], ["z", { x: 400, y: 61 }]];
  const graph = fixture(nodes, [mainWire, nearby]);
  const initial = expectLabel(graph, { x: 270, y: 72 });
  const moved = move(graph, positions, 1);
  const relocated = expectLabel(moved, { x: 270, y: 98 });
  assert.equal(relocated.edge.points, initial.edge.points);
  assert.equal(relocated.route.segments, initial.route.segments);
  assert.equal(moved.edges.find(edge => edge.id === nearby.id).points[0].y, 65);
  const permuted = move(fixture(nodes.toReversed(), [nearby, mainWire]), positions.toReversed(), 1);
  assert.deepEqual(permuted.wireRoutes, moved.wireRoutes);
});
