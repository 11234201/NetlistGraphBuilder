import assert from "node:assert/strict";
import test from "node:test";
import { createNetlistScene, createProgressiveSchematicRenderPlan, renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { createJunctionPathReader } from "../../src/render/wire_junction_display.js";

const p = (x, y) => ({ x, y });
const line = (id, points, busWidth) => ({
  id, source: id, target: `sink:${id}`, net: id, points, busWidth, showLabel: false
});

function graphFor(edges) {
  return { nodes: [], edges, wireRoutes: buildWireRoutes(edges, { measuredRoutes: true }),
    width: 140, height: 180, layoutProvider: "native-layered" };
}

function path(group, className) { return group.children.find(child => child.attributes?.class === className); }

test("thick bends use a continuous painted right angle without growing the hit path", () => {
  const points = [p(0, 40), p(40, 40), p(40, 70), p(90, 70)];
  const graph = graphFor([line("bus", points, 8), line("scalar", points.map(({ x, y }) => p(x, y + 100)))]);
  const before = structuredClone(graph);
  const readByHitPath = value => {
    const scene = createNetlistScene(value);
    return new Map(scene.readEdges(0, scene.edgeCount).map(group => [path(group, "wire-hit-area").attributes.d, path(group, "wire").attributes]));
  };
  const paintByHit = readByHitPath(graph);
  assert.deepEqual(paintByHit.get("M 0 40 L 40 40"), {
    class: "wire", d: "M 0 40 L 40 40 L 40 43", "pointer-events": "none"
  });
  assert.equal(paintByHit.get("M 40 70 L 90 70").d, "M 40 67 L 40 70 L 90 70");
  assert.equal(paintByHit.get("M 0 140 L 40 140").d, "M 0 140 L 40 140");
  const permuted = { ...graph, wireRoutes: graph.wireRoutes.map(route => ({ ...route, segments: route.segments.toReversed() })) };
  assert.deepEqual(readByHitPath(permuted), paintByHit);
  assert.deepEqual(graph, before);
  const svg = renderSchematicSvg(graph);
  const plan = createProgressiveSchematicRenderPlan(graph);
  assert.equal(plan.openSvg + plan.renderEdges(0, plan.edgeCount).join("") + plan.betweenGroups + plan.closeSvg, svg);
  assert.ok(createStandaloneSvg(svg).includes('d="M 0 40 L 40 40 L 40 43"'));
});

test("foreign contact endpoints never become thick elbows", () => {
  const graph = graphFor([line("horizontal", [p(0, 50), p(50, 50)], 8), line("vertical", [p(50, 50), p(50, 100)], 8)]);
  const scene = createNetlistScene(graph);
  for (const group of scene.readEdges(0, scene.edgeCount)) {
    assert.equal(path(group, "wire").attributes.d, path(group, "wire-hit-area").attributes.d);
  }
});

test("foreign junction gaps clip painted elbows and preserve uncut corners", () => {
  const bus = { physicalOwner: "bend", points: [p(0, 50), p(100, 50)],
    paintPoints: [p(0, 50), p(100, 50), p(100, 53)], appearance: { strokeWidth: 3 } };
  const dots = (x) => ({ physicalOwner: "foreign", points: [], junctions: [p(x, 50)] });
  assert.equal(createJunctionPathReader([dots(50)])(bus), "M 0 50 L 44 50 M 56 50 L 100 50 L 100 53");
  assert.equal(createJunctionPathReader([dots(100)])(bus), "M 0 50 L 94 50");
});

test("bus junction size and clearance share the drawn radius while scalar values stay fixed", () => {
  const graph = graphFor([
    { ...line("bus-one", [p(0, 50), p(50, 50)], 8), source: "bus", net: "bus" },
    { ...line("bus-two", [p(0, 50), p(100, 50)], 8), source: "bus", net: "bus" },
    line("scalar", [p(50, 0), p(50, 100)])
  ]);
  const svg = renderSchematicSvg(graph);
  assert.match(svg, /class="wire-junction" cx="50" cy="50" r="4"/);
  assert.match(svg, /class="wire-hit-area" d="M 50 0 L 50 100"/);
  assert.match(svg, /class="wire" d="M 50 0 L 50 42\.8 M 50 57\.2 L 50 100"/);
  const bus = { physicalOwner: "bus", points: [], junctions: [p(0, 0)], appearance: { strokeWidth: 3 } };
  const scalar = (distance) => ({ physicalOwner: "scalar", points: [], junctions: [p(distance, 0)] });
  assert.equal(createJunctionPathReader([bus, scalar(6.84)]), null);
  assert.equal(typeof createJunctionPathReader([bus, scalar(6.9)]), "function");
});
