import assert from "node:assert/strict";
import test from "node:test";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { layoutWorkspaceGraphAutomatically } from "../../src/app/layoutWorkspace.js";
import { createLayoutCommands } from "../../src/app/remote_layout_commands.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { placeNetlistBusJoins } from "../../src/domains/netlist/netlist_bus_adapter_placement.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { computeBoundsWithRoutes, computeSafeLayoutExtent, computeWorldBoundsWithRoutes,
  getConnectionPoint, translateLayoutGeometry } from "../../src/layout/nodeGeometry.js";
import { normalizeNodePosition, normalizeNodePositionOverrides } from "../../src/layout/nodeOverrides.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { finalizeLayoutGraph, validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { getDraggedNodePosition } from "../../src/ui/nodeDrag.js";

test("position normalization accepts signed finite coordinates without changing saved precision or negative zero", () => {
  assert.deepEqual(normalizeNodePosition({ x: "-24", y: "0" }), { x: -24, y: 0 });
  assert.deepEqual(normalizeNodePosition({ x: 1.123456789, y: -3.987654321 }), { x: 1.123456789, y: -3.987654321 });
  assert.equal(Object.is(normalizeNodePosition({ x: -0, y: "-0" }).x, -0), true);
  assert.equal(Object.is(normalizeNodePosition({ x: -0, y: "-0" }).y, -0), true);
  assert.equal(normalizeNodePosition({ x: Number.MAX_VALUE, y: 0 }).x, Number.MAX_VALUE);
  assert.equal(getDraggedNodePosition({ x: Number.MAX_VALUE, y: 0 }, { x: Number.MAX_VALUE, y: 0 },
    { x: Number.MAX_VALUE, y: 0 }).x, Number.MAX_VALUE, "Zero pointer delta cannot overflow a finite position");
});

test("null, empty, missing and non-finite position inputs fail at the shared boundary", () => {
  for (const value of [null, [], {}, "-1,2", { x: 0 }, ...[null, undefined, "", "  ", true, false,
    NaN, Infinity, -Infinity, "NaN", "Infinity", [], {}].map(x => ({ x, y: 0 }))]) {
    assert.throws(() => normalizeNodePosition(value), error => error.code === "layout.invalid-node-position" &&
      error instanceof RangeError && error.diagnostic.reason === "invalid-coordinate");
    assert.throws(() => normalizeNodePosition(value, { code: "INVALID_ARGUMENT" }), { code: "INVALID_ARGUMENT" });
  }
  assert.throws(() => getDraggedNodePosition({ x: 0, y: 0 }, { x: -Number.MAX_VALUE, y: 0 },
    { x: Number.MAX_VALUE, y: 0 }), { code: "layout.invalid-node-position" });
});

test("position maps validate without changing callers or reallocating already canonical maps", () => {
  const numeric = new Map([["n", { x: -24.123456, y: -0 }]]);
  assert.equal(normalizeNodePositionOverrides(numeric), numeric);
  for (const input of [new Map([["n", { x: "-24", y: "0" }]]), [{ id: "n", x: "-24", y: "0" }],
    { n: { x: "-24", y: "0" } }]) {
    const before = structuredClone(input);
    assert.deepEqual([...normalizeNodePositionOverrides(input)], [["n", { x: -24, y: 0 }]]);
    assert.deepEqual(input, before);
  }
  assert.throws(() => normalizeNodePositionOverrides(new Map([["n", null]])), { code: "layout.invalid-node-position" });
});

function withRoutes(graph) {
  const wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  const bounds = computeWorldBoundsWithRoutes(graph.nodes, graph.edges, wireRoutes);
  return finalizeLayoutGraph({ ...graph, wireRoutes, bounds, width: bounds.width, height: bounds.height });
}
function twoComponents() {
  const nodes = [
    { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 40, height: 20 },
    { id: "y", kind: "output", label: "y", x: 180, y: 20, width: 40, height: 20 },
    { id: "b", kind: "input", label: "b", x: 0, y: 220, width: 40, height: 20 },
    { id: "z", kind: "output", label: "z", x: 180, y: 220, width: 40, height: 20 }
  ];
  const edges = [["a", "y", 30], ["b", "z", 230]].map(([source, target, y]) => ({
    id: `${source}${target}`, source, target, sourcePin: source, targetPin: target, net: source, label: source,
    points: [{ x: 40, y }, { x: 180, y }], labelPoint: { x: 110, y: y - 6 }, labelAnchor: "middle"
  }));
  return withRoutes({ nodes, edges, layoutProvider: DEFAULT_LAYOUT_PROVIDER_ID });
}
function translated(graph, dx, dy) {
  const next = structuredClone(graph);
  translateLayoutGeometry(next.nodes, next.edges, next.wireRoutes, { x: dx, y: dy });
  next.bounds = { ...graph.bounds, x: graph.bounds.x + dx, y: graph.bounds.y + dy };
  return next;
}
function geometry(graph) {
  const sorted = rows => rows.toSorted((a, b) => a.id.localeCompare(b.id));
  return { nodes: sorted(graph.nodes), edges: sorted(graph.edges), wireRoutes: sorted(graph.wireRoutes), bounds: graph.bounds,
    width: graph.width, height: graph.height, layoutStatus: graph.layoutStatus, validationMetrics: graph.validationMetrics };
}

test("four-quadrant overrides leave independent nodes, logical routes and physical trees exactly unchanged", () => {
  for (const position of [{ x: 0, y: 0 }, { x: -24, y: 20 }, { x: 20, y: -24 }, { x: -240, y: -180 }]) {
    const graph = twoComponents(), source = structuredClone(graph), positions = new Map([["a", position]]);
    const positionsBefore = structuredClone(positions);
    const result = applyPositionedOverrides(graph, { nodePositions: positions });
    assert.equal(result.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []);
    assert.deepEqual({ x: result.nodes.find(node => node.id === "a").x, y: result.nodes.find(node => node.id === "a").y }, position);
    for (const id of ["b", "z"]) assert.deepEqual(result.nodes.find(node => node.id === id), graph.nodes.find(node => node.id === id));
    const labelState = edge => ({ ...edge, labelAnchor: edge.labelAnchor,
      showLabel: edge.showLabel, labelPlacementHidden: edge.labelPlacementHidden });
    assert.deepEqual(labelState(result.edges.find(edge => edge.id === "bz")), labelState(graph.edges.find(edge => edge.id === "bz")));
    assert.deepEqual(result.wireRoutes.find(route => route.logicalEdgeIds.includes("bz")),
      graph.wireRoutes.find(route => route.logicalEdgeIds.includes("bz")));
    assert.deepEqual(result.bounds, computeWorldBoundsWithRoutes(result.nodes, result.edges, result.wireRoutes));
    assert.equal(result.width, result.bounds.width); assert.equal(result.height, result.bounds.height);
    assert.deepEqual(graph, source); assert.deepEqual(positions, positionsBefore);
  }
});

test("signed routing is translation and node/edge permutation invariant", () => {
  const base = twoComponents(), position = { x: -240, y: -180 };
  const expected = applyPositionedOverrides(base, { nodePositions: new Map([["a", position]]) });
  for (const [dx, dy] of [[1000, 1000], [-1000, 1000], [1000, -1000], [-1000, -1000]]) {
    const source = translated(base, dx, dy);
    const result = applyPositionedOverrides(source, { nodePositions: new Map([["a", { x: position.x + dx, y: position.y + dy }]]) });
    assert.deepEqual(geometry(translated(result, -dx, -dy)), geometry(expected));
    const reversed = applyPositionedOverrides({ ...source, nodes: source.nodes.toReversed(), edges: source.edges.toReversed() },
      { nodePositions: new Map([["a", { x: position.x + dx, y: position.y + dy }]]) });
    assert.deepEqual(geometry(reversed), geometry(result));
  }
});

test("legacy negative-route reference describes the retired rebase without applying it to world geometry", () => {
  const source = twoComponents();
  const result = applyPositionedOverrides(source, { nodePositions: new Map([["a", { x: -240, y: -180 }]]) });
  assert.ok(result.legacyViewportTranslation.x > 0 && result.legacyViewportTranslation.y > 0);
  assert.equal(result.nodes.find(node => node.id === "a").x, -240);
  const oldFrameGeometry = structuredClone(result);
  translateLayoutGeometry(oldFrameGeometry.nodes, oldFrameGeometry.edges, oldFrameGeometry.wireRoutes, result.legacyViewportTranslation);
  const extent = computeSafeLayoutExtent(computeBoundsWithRoutes(oldFrameGeometry.nodes, oldFrameGeometry.edges, oldFrameGeometry.wireRoutes),
    DEFAULT_LAYOUT_POLICY.spacing.margin);
  assert.deepEqual(result.legacyViewportBounds, { x: 0, y: 0, ...extent });
});

test("invalid override positions fail before changing graph geometry or the cached-validation path", () => {
  const graph = twoComponents(), original = structuredClone(graph);
  for (const validate of [true, false]) for (const position of [null, { x: null, y: 0 }, { x: "", y: 0 }, { x: Infinity, y: 0 }]) {
    assert.throws(() => applyPositionedOverrides(graph, { validate, nodePositions: new Map([["a", position]]) }),
      { code: "layout.invalid-node-position" });
    assert.deepEqual(graph, original);
  }
});

test("automatic workspace geometry gets tight signed bounds while legacy headroom preserves its old camera extent", () => {
  assert.equal(DEFAULT_LAYOUT_POLICY.spacing.topPadding, 0, "New workspaces start without legacy padding");
  for (const topPadding of [0, 160, 800]) {
    const { bounds: ignored, ...providerGraph } = twoComponents();
    providerGraph.width = 700; providerGraph.height = 500;
    const original = structuredClone(providerGraph);
    const result = layoutWorkspaceGraphAutomatically({}, { layoutProvider: { layout: () => providerGraph }, layoutPolicy: { spacing: { topPadding } } });
    assert.deepEqual(result.bounds, computeWorldBoundsWithRoutes(result.nodes, result.edges, result.wireRoutes));
    assert.deepEqual(result.legacyViewportBounds, { x: 0, y: 0, width: 700, height: 500 + topPadding });
    assert.deepEqual(result.legacyViewportTranslation, { x: 0, y: 0 });
    assert.equal(result.nodes[0].y, providerGraph.nodes[0].y + topPadding);
    assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []);
    assert.deepEqual(providerGraph, original);
  }
});

function joinGraph(count = 1, targetSide = "left") {
  const nodes = [], edges = [];
  for (let index = 0; index < count; index++) {
    const prefix = String(index).padStart(2, "0"), id = name => `${prefix}:${name}`;
    const dy = count === 1 ? 0 : -4920 + index * 120;
    const fixed = value => ({ ...value, portLayout: { mode: "fixed" } });
    nodes.push(fixed({ id: id("a"), kind: "input", label: id("a"), x: -500, y: -90 + dy, width: 20, height: 20,
      ports: [{ pin: "a", direction: "output", side: "right", x: 20, y: 10 }] }),
    fixed({ id: id("b"), kind: "input", label: id("b"), x: -500, y: -30 + dy, width: 20, height: 20,
      ports: [{ pin: "b", direction: "output", side: "right", x: 20, y: 10 }] }),
    fixed({ id: id("join"), kind: "wiring", gateKind: "join", label: "join", x: -300, y: -80 + dy, width: 20, height: 30,
      ports: [{ pin: "tap0", direction: "input", side: "left", x: 0, y: 8 },
        { pin: "tap1", direction: "input", side: "left", x: 0, y: 22 }, { pin: "joined", direction: "output", side: "right", x: 20, y: 15 }],
      busAdapter: { nodeId: id("target"), commonPin: "joined", taps: [{ pin: "tap0", net: id("a") }, { pin: "tap1", net: id("b") }] } }),
    fixed({ id: id("target"), kind: "cell", label: "target", x: -100, y: -80 + dy, width: 40, height: 30,
      ports: [{ pin: "A", direction: "input", side: targetSide, x: targetSide === "top" ? 20 : 0, y: targetSide === "top" ? 0 : 15 }] }));
    const edge = (name, source, target, sourcePin, targetPin, net, points) => ({ id: name, source: id(source), target: id(target),
      sourcePin, targetPin, net: id(net), showLabel: false, routeStatus: "routed", points: points.map(point => ({ x: point[0], y: point[1] + dy })) });
    edges.push(edge(`${id("join")}:tap0`, "a", "join", "a", "tap0", "a", [[-480, -80], [-400, -80], [-400, -72], [-300, -72]]),
      edge(`${id("join")}:tap1`, "b", "join", "b", "tap1", "b", [[-480, -20], [-400, -20], [-400, -58], [-300, -58]]),
      edge(`${id("join")}:trunk`, "join", "target", "joined", "A", "joined", targetSide === "top"
        ? [[-280, -65], [-240, -65], [-240, -110], [-80, -110], [-80, -80]] : [[-280, -65], [-100, -65]]));
  }
  return withRoutes({ nodes, edges, busProjection: true, layoutProvider: DEFAULT_LAYOUT_PROVIDER_ID });
}

for (const side of ["left", "top"]) test(`automatic Join accepts a legal negative ${side} candidate`, () => {
  const graph = joinGraph(1, side), original = structuredClone(graph);
  assert.equal(graph.layoutStatus, "routed", "Initial test geometry is authoritative and legal");
  const result = placeNetlistBusJoins(graph, { initial: true });
  const join = result.nodes.find(node => node.gateKind === "join"), target = result.nodes.find(node => node.id === join.busAdapter.nodeId);
  assert.ok(join.x < 0 && join.y < 0);
  assert.notDeepEqual({ x: join.x, y: join.y }, { x: -300, y: -80 });
  const common = getConnectionPoint(join, "joined", "source"), end = getConnectionPoint(target, "A", "target");
  assert.ok(Math.abs(common.x - end.x) + Math.abs(common.y - end.y) <= 64);
  assert.equal(result.layoutStatus, "routed"); assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []);
  assert.deepEqual(graph, original); assert.equal(Object.hasOwn(result, "hasPositionOverrides"), false);
});

test("negative Join placement retains the 64-edge candidate budget and normal empty result", () => {
  const graph = joinGraph(22), original = structuredClone(graph);
  assert.equal(graph.layoutStatus, "routed");
  const result = placeNetlistBusJoins(graph, { initial: true });
  const moved = result.nodes.filter(node => node.gateKind === "join" && node.x !== -300);
  assert.equal(moved.length, 21, "Twenty-one two-input Joins invalidate 63 routes; the next would exceed 64");
  assert.equal(result.nodes.find(node => node.id === "21:join").x, -300);
  assert.deepEqual(validateLayoutGraph(result, { checkBounds: true }), []); assert.deepEqual(graph, original);
  const empty = { nodes: [], edges: [], layoutStatus: "routed", layoutProvider: DEFAULT_LAYOUT_PROVIDER_ID, busProjection: true };
  assert.equal(placeNetlistBusJoins(empty, { initial: true }), empty, "No candidate is a normal unchanged result");
});

test("negative Join candidates still decline collisions without changing the source", () => {
  const graph = joinGraph();
  graph.nodes.push({ id: "blocker", kind: "cell", x: -138, y: -80, width: 20, height: 30, ports: [] });
  graph.edges.find(edge => edge.id === "00:join:trunk").points = [
    { x: -280, y: -65 }, { x: -260, y: -65 }, { x: -260, y: -120 },
    { x: -110, y: -120 }, { x: -110, y: -65 }, { x: -100, y: -65 }
  ];
  const source = withRoutes(graph), original = structuredClone(source);
  assert.equal(source.layoutStatus, "routed");
  assert.equal(placeNetlistBusJoins(source, { initial: true }), source);
  assert.deepEqual(source, original);
});

function remoteHarness({ debug = true, adjust = true, side = null } = {}) {
  const graph = twoComponents(), positions = new Map();
  const view = { full: graph, graph, side, adjust, positions, sizes: new Map(), overrides: { nodeProperties: {}, cellPinDirections: {} } };
  let commits = 0;
  const commit = (_nodeId, adjustment) => { commits++; positions.set(_nodeId, adjustment.position); };
  const execute = createLayoutCommands({ read: () => view, debugEditing: createDebugEditing(debug ? "?debug=1" : ""),
    renderCompletion: createRemoteRenderCompletion(), actions: {
      runViewHistoryTransaction: (_metadata, action) => action(), commitNodeDrag: commit,
      renderAdjustedCompareSide: (_side, adjustment) => commit(adjustment.nodeId, adjustment), getNodeInstance: node => node.id
    } });
  return { positions, count: () => commits, run: (x, y) => execute({ name: "adjust move", args: ["a", x, y], opts: {} }, view) };
}
test("remote moves use the shared signed position contract and keep both existing Debug gates", async () => {
  for (const side of [null, "left", "right"]) {
    const harness = remoteHarness({ side });
    const receipt = await harness.run(-24, -24);
    assert.deepEqual(receipt.position, { x: -24, y: -24 }); assert.equal(harness.count(), 1);
    for (const invalid of [null, "", "  ", true, NaN, Infinity, "Infinity"]) {
      await assert.rejects(harness.run(invalid, -24), { code: "INVALID_ARGUMENT" });
      assert.equal(harness.count(), 1); assert.deepEqual(harness.positions.get("a"), { x: -24, y: -24 });
    }
  }
  await assert.rejects(remoteHarness({ debug: false }).run(-24, -24), { code: "DEBUG_REQUIRED" });
  await assert.rejects(remoteHarness({ adjust: false }).run(-24, -24), { code: "ADJUST_DISABLED" });
});
