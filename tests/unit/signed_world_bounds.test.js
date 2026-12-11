import assert from "node:assert/strict";
import test from "node:test";
import { getGraphBounds, normalizeWorldBounds } from "../../src/foundation/world_bounds.js";
import { computeBoundsWithRoutes, computeWorldBoundsWithRoutes } from "../../src/layout/nodeGeometry.js";
import { finalizeLayoutGraph, validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { addWorkspaceHeadroom } from "../../src/app/layoutWorkspace.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";

function signedGraph(dx = 0, dy = 0) {
  const shift = point => ({ x: point.x + dx, y: point.y + dy });
  const points = [shift({ x: -100, y: -70 }), shift({ x: -40, y: -70 })];
  return {
    nodes: [
      { id: "a", kind: "input", x: -120 + dx, y: -80 + dy, width: 20, height: 20 },
      { id: "b", kind: "output", x: -40 + dx, y: -80 + dy, width: 20, height: 20 }
    ],
    edges: [{ id: "ab", source: "a", target: "b", net: "ab", points }],
    wireRoutes: [{ id: "wire:ab", segments: [{ start: points[0], end: points[1] }] }],
    bounds: { x: -120 + dx, y: -80 + dy, width: 100, height: 20 },
    width: 100, height: 20
  };
}

test("world rectangles preserve signed origins, zero spans and the legacy origin", () => {
  assert.deepEqual(normalizeWorldBounds({ x: -1.5, y: -3, width: 0, height: 4 }),
    { x: -1.5, y: -3, width: 0, height: 4 });
  assert.deepEqual(normalizeWorldBounds({ width: 0, height: 0 }), { x: 0, y: 0, width: 0, height: 0 });
  assert.deepEqual(getGraphBounds({ width: "40", height: 30 }), { x: 0, y: 0, width: 40, height: 30 });
  const graph = signedGraph();
  assert.deepEqual(getGraphBounds({ ...graph, width: 999, height: 999 }), graph.bounds,
    "explicit bounds, not legacy projections, own the world rectangle");
});

test("world rectangles reject malformed explicit values and coordinate overflow", () => {
  for (const invalid of [null, [], {}, { width: 1 }, { x: null, y: 0, width: 1, height: 1 },
    { x: "-10", y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: -1, height: 1 },
    { x: 0, y: 0, width: Infinity, height: 1 }, { x: 0, y: NaN, width: 1, height: 1 },
    { x: Number.MAX_VALUE, y: 0, width: Number.MAX_VALUE, height: 1 }]) {
    assert.throws(() => normalizeWorldBounds(invalid), { name: "RangeError", code: "geometry.bounds-invalid" });
  }
  assert.throws(() => getGraphBounds({ bounds: null, width: 40, height: 30 }), { code: "geometry.bounds-invalid" },
    "a malformed explicit rectangle cannot silently use a legacy extent");
  assert.throws(() => normalizeWorldBounds(null, { code: "viewport.frame-invalid" }), { code: "viewport.frame-invalid" });
});

test("signed graph bounds validate logical routes and physical wire trees in every quadrant", () => {
  for (const [dx, dy] of [[0, 0], [1000, 1000], [-1000, 1000], [1000, -1000], [-1000, -1000]]) {
    const graph = signedGraph(dx, dy), original = structuredClone(graph);
    assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
    assert.equal(finalizeLayoutGraph(graph).layoutStatus, "routed");
    assert.deepEqual(graph, original);
    const outside = { ...graph, bounds: { ...graph.bounds, x: graph.bounds.x + 21 } };
    const codes = validateLayoutGraph(outside, { checkBounds: true }).map(item => item.code);
    assert.ok(codes.includes("out-of-bounds"));
    assert.ok(codes.includes("wire-route-out-of-bounds"));
  }
});

test("legacy graph extents remain zero-origin while malformed explicit bounds fail with context", () => {
  const { bounds, ...legacy } = signedGraph();
  assert.ok(validateLayoutGraph(legacy, { checkBounds: true }).some(item => item.code === "out-of-bounds"));
  const graph = signedGraph(200, 200);
  const { bounds: ignored, ...positive } = graph;
  positive.width = 300; positive.height = 300;
  assert.deepEqual(validateLayoutGraph(positive, { checkBounds: true }), []);
  assert.throws(() => finalizeLayoutGraph({ ...graph, bounds: { ...bounds, width: NaN } }),
    { code: "geometry.bounds-invalid" });
});

test("finalized signed graphs project their authoritative spans without modifying source data", () => {
  const graph = { ...signedGraph(), width: 999, height: 999 }, original = structuredClone(graph);
  const result = finalizeLayoutGraph(graph);
  assert.equal(result.width, graph.bounds.width);
  assert.equal(result.height, graph.bounds.height);
  assert.deepEqual(result.bounds, graph.bounds);
  assert.equal(result.layoutStatus, "routed");
  assert.deepEqual(graph, original);
  assert.throws(() => finalizeLayoutGraph({ ...graph, bounds: null }, { checkBounds: false }),
    { code: "geometry.bounds-invalid" }, "route-audit options cannot disable the rectangle contract");
});

test("cached override validation cannot bypass the explicit bounds contract", () => {
  const graph = { ...signedGraph(), layoutStatus: "routed" }, original = structuredClone(graph);
  assert.equal(applyPositionedOverrides(graph, { validate: false }), graph, "valid unchanged graphs keep their identity");
  const staleProjection = { ...graph, width: 999, height: 999 };
  const result = applyPositionedOverrides(staleProjection, { validate: false });
  assert.equal(result.width, graph.bounds.width); assert.equal(result.height, graph.bounds.height);
  assert.equal(staleProjection.width, 999);
  for (const bounds of [null, { ...graph.bounds, width: NaN }]) {
    for (const nodePositions of [undefined, new Map([["a", { x: -120, y: -80 }]]), new Map([["a", { x: -150, y: -80 }]])]) {
      assert.throws(() => applyPositionedOverrides({ ...graph, bounds }, { validate: false, nodePositions }),
        { code: "geometry.bounds-invalid" });
    }
  }
  assert.deepEqual(graph, original);
});

test("world geometry bounds cover negative routes, junctions and labels without including the origin", () => {
  const graph = signedGraph(-1000, -1000);
  assert.deepEqual(computeWorldBoundsWithRoutes(graph.nodes, graph.edges, graph.wireRoutes), graph.bounds);
  assert.deepEqual(computeWorldBoundsWithRoutes(), { x: 0, y: 0, width: 0, height: 0 });
  const wireRoutes = [{ segments: [], junctions: [{ x: -1300, y: -1200 }] }];
  const bounds = computeWorldBoundsWithRoutes(graph.nodes, graph.edges, wireRoutes);
  assert.equal(bounds.x, -1300); assert.equal(bounds.y, -1200);
  assert.equal(bounds.width, 280); assert.equal(bounds.height, 140);
});

test("strict world envelopes reject invalid geometry in the existing traversal", () => {
  const validNode = { x: -20, y: -30, width: 40, height: 60 };
  const cases = [
    [[{ ...validNode, x: NaN }], [], []],
    [[{ ...validNode, y: null }], [], []],
    [[{ ...validNode, width: -1 }], [], []],
    [[{ ...validNode, width: "40" }], [], []],
    [[{ ...validNode, x: Number.MAX_VALUE, width: Number.MAX_VALUE }], [], []],
    [[], [{ points: [{ x: Infinity, y: 1 }] }], []],
    [[], [{ points: [null] }], []],
    [[], [{ label: "shown", labelPoint: { x: "-10", y: -30 } }], []],
    [[], [], [{ segments: [{ start: { x: NaN, y: 1 }, end: { x: 1, y: 1 } }] }]],
    [[], [], [{ segments: [null] }]],
    [[], [], [{ junctions: [{ x: 0, y: NaN }] }]],
    [[{ x: -Number.MAX_VALUE, y: 0, width: 0, height: 0 },
      { x: Number.MAX_VALUE, y: 0, width: 0, height: 0 }], [], []]
  ];
  for (const args of cases) assert.throws(() => computeWorldBoundsWithRoutes(...args), { code: "geometry.bounds-invalid" });
  assert.deepEqual(computeWorldBoundsWithRoutes([validNode], [{ label: "hidden", showLabel: false,
    labelPoint: { x: NaN, y: Infinity } }]), { x: -20, y: -30, width: 40, height: 60 });
});

test("strict and legacy collectors agree on finite numeric geometry including visible labels", () => {
  let seed = 1207;
  const coordinate = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % 2001 - 1000; };
  for (let trial = 0; trial < 50; trial++) {
    const nodes = Array.from({ length: 10 }, () => ({ x: coordinate(), y: coordinate(),
      width: Math.abs(coordinate()), height: Math.abs(coordinate()) }));
    const edges = Array.from({ length: 10 }, (_, index) => ({
      points: [{ x: coordinate(), y: coordinate() }, { x: coordinate(), y: coordinate() }],
      label: `net${index}`, showLabel: index % 3 !== 0, labelPoint: { x: coordinate(), y: coordinate() },
      labelAnchor: ["start", "middle", "end"][index % 3]
    }));
    const routes = edges.map(edge => ({ ...edge, segments: [{ start: edge.points[0], end: edge.points[1] }],
      junctions: [{ x: coordinate(), y: coordinate() }] }));
    const legacy = computeBoundsWithRoutes(nodes, edges, routes);
    const expected = { x: legacy.left, y: legacy.top, width: legacy.width, height: legacy.height };
    assert.deepEqual(computeWorldBoundsWithRoutes(nodes, edges, routes), expected);
    assert.deepEqual(computeWorldBoundsWithRoutes([...nodes].reverse(), [...edges].reverse(), [...routes].reverse()), expected);
  }
});

test("legacy headroom shifts tight signed bounds and separately retains the old camera extent", () => {
  for (const topPadding of [160, 800]) {
    const graph = signedGraph(), original = structuredClone(graph);
    const result = addWorkspaceHeadroom(graph, { spacing: { topPadding } });
    assert.deepEqual(result.bounds, { ...graph.bounds, y: graph.bounds.y + topPadding });
    assert.deepEqual(result.legacyViewportBounds, { x: 0, y: 0, width: graph.width, height: graph.height + topPadding });
    assert.equal(result.width, result.bounds.width); assert.equal(result.height, result.bounds.height);
    assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []);
    assert.deepEqual(graph, original);
  }
  const graph = signedGraph();
  const unshifted = addWorkspaceHeadroom(graph, { spacing: { topPadding: 0 } });
  assert.deepEqual(unshifted.bounds, graph.bounds);
  assert.deepEqual(unshifted.nodes, graph.nodes);
});
