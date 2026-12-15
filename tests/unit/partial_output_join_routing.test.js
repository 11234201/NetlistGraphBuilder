import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildModuleFullGraph, buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { applyWorkspaceOverrides } from "../../src/app/layoutWorkspace.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { placeNetlistBusJoins } from "../../src/domains/netlist/netlist_bus_adapter_placement.js";
import { analyzeLayoutQuality } from "../../src/layout/layoutQuality.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { computeWorldBoundsWithRoutes } from "../../src/layout/nodeGeometry.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { getRouteLength, preservesRouteQuality } from "../../src/layout/routeScoring.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getProductLayoutProvider } from "../../tools/layout_product_graph.mjs";
import { obstructedJoinFixture } from "../helpers/join_translation_fixture.js";

const fixture = suffix => readFile(new URL(`../fixtures/multibit/partial_output_${suffix}.v`, import.meta.url), "utf8");
const viaWire = await fixture("via_wire");
const sources = {
  direct: await fixture("direct"), concat: await fixture("concat"), viaWire,
  inputs: viaWire.replace("output", "input p,q,r,s,t,u,v,z, output")
    .replace("endmodule", "assign y[15:8]={p,q,r,s,t,u,v,z}; endmodule"),
  constants: viaWire.replace("endmodule", "assign y[15:8]=8'h55; endmodule")
};

function assertLegal(graph) {
  assert.equal(graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
  assert.deepEqual(graph.bounds, computeWorldBoundsWithRoutes(graph.nodes, graph.edges, graph.wireRoutes));
  assert.ok(graph.wireRoutes.every(route => route.topology === "tree" && !route.treeFallback &&
    route.reachableTargetCount === route.logicalEdgeIds.length &&
    route.segments.every(segment => segment.logicalEdgeIds.length)));
}

async function captureWorkspace(provider, source) {
  const { modules } = parseVerilog(source);
  const request = { module: modules[0], moduleLibrary: modules, connectionMode: "bus" };
  // Exercise placement independently of the Whole simplification. A prepared
  // full graph without the optional proof must keep every original contact.
  const preparedFullGraph = { ...buildModuleFullGraph(request), partialOutputLoads: [] };
  let initial, snapshot;
  const layoutProvider = { id: provider.id, measurementContract: provider.measurementContract,
    async layoutMeasured(...args) {
      initial = await provider.layoutMeasured(...args);
      snapshot = structuredClone(initial);
      return initial;
    } };
  const workspace = await buildModuleWorkspace({
    ...request, preparedFullGraph, layoutProvider, presentationPolicy: { connectionMode: "bus" }
  });
  assert.deepEqual(initial, snapshot);
  return { ...workspace, initial };
}

for (const providerId of [DEFAULT_LAYOUT_PROVIDER_ID, "elk-layered"]) {
  const provider = await getProductLayoutProvider(providerId);
  for (const [name, source] of Object.entries(sources)) {
    test(`${providerId} keeps the whole ${name} Join compact without new crossings or detours`, async () => {
      const { fullGraph, sourceGraph, initial, autoGraph, graph } = await captureWorkspace(provider, source);
      const implicit = ["direct", "concat", "viaWire"].includes(name) ? 8 : 0;
      for (const stage of [fullGraph, sourceGraph, initial, autoGraph, graph]) {
        assert.equal(stage.nodes.filter(node => node.kind === "implicit").length, implicit);
      }
      const join = graph.nodes.find(node => node.gateKind === "join");
      assert.ok(join);
      assert.equal(join.busAdapter.taps.length, 9);
      const before = analyzeLayoutQuality(initial), after = analyzeLayoutQuality(graph);
      assert.equal(before.physicalCrossingCount, 0);
      assert.equal(after.physicalCrossingCount, 0);
      assert.equal(after.outerRouteCount, 0);
      assert.equal(after.totalBends, before.totalBends);
      assert.ok(after.hiddenLabelCount <= graph.edges.filter(edge => edge.target === join.id).length);
      assertLegal(graph);
      const previous = new Map(initial.edges.map(edge => [edge.id, edge]));
      for (const edge of graph.edges.filter(edge => edge.target === join.id || edge.source === join.id)) {
        const old = previous.get(edge.id);
        assert.equal(edge.routeStrategy, "terminal-stretch");
        assert.deepEqual(edge.points.slice(1, -1), old.points.slice(1, -1));
        assert.equal(getRouteLength(edge.points), getRouteLength([edge.points[0], edge.points.at(-1)]));
        if (edge.source === join.id) {
          assert.ok(getRouteLength(edge.points) < getRouteLength(old.points));
          assert.ok(getRouteLength(edge.points) <= join.width);
        }
      }
      const permuted = placeNetlistBusJoins({ ...initial, nodes: initial.nodes.toReversed(),
        edges: initial.edges.toReversed(), wireRoutes: initial.wireRoutes.toReversed() }, { initial: true });
      assert.deepEqual(permuted.edges.toReversed(), graph.edges);
      assert.deepEqual(permuted.nodes.toReversed(), graph.nodes);
      assert.deepEqual(permuted.wireRoutes, graph.wireRoutes);
    });
  }

  test(`${providerId} reroutes two Joins sharing repeated branches as one batch`, async () => {
    const { initial, graph } = await captureWorkspace(provider,
      "module top(input a,b,output [2:0] y,z); assign y={a,b,a}; assign z={a,b,a}; endmodule");
    const joins = graph.nodes.filter(node => node.gateKind === "join");
    assert.equal(joins.length, 2);
    const taps = graph.edges.filter(edge => edge.sourcePin === "a");
    for (const join of joins) {
      assert.notEqual(join.x, initial.nodes.find(node => node.id === join.id).x);
      assert.equal(taps.filter(edge => edge.target === join.id).length, 2);
    }
    const wire = graph.wireRoutes.find(route => taps.every(edge => route.logicalEdgeIds.includes(edge.id)));
    assert.equal(wire.logicalEdgeIds.length, 4);
    assert.equal(wire.targetNodeIds.length, 2);
    assert.ok(wire.junctions.length);
    assert.ok(graph.edges.every(edge => edge.routeStrategy !== "terminal-stretch"));
    assert.ok(analyzeLayoutQuality(graph).physicalCrossingCount <= analyzeLayoutQuality(initial).physicalCrossingCount);
    assertLegal(graph);
  });
}

test("the quality guard counts crossings with other physical trees independent of ownership and order", () => {
  const tree = (net, points) => ({ net, netGroupKey: net, segments: points.slice(1).map((end, i) =>
    ({ net, netGroupKey: net, start: points[i], end })) });
  const trunk = tree("shared", [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 60, y: 0 }]);
  const graph = (x, reverse) => {
    const other = tree("other", [{ x, y: -30 }, { x, y: 30 }]);
    return { edges: [], wireRoutes: reverse ? [other, trunk] : [trunk, other] };
  };
  for (const keys of [["shared"], ["other"], ["shared", "other"]]) {
    const clear = graph(90, false), crossed = graph(45, true);
    const accept = (before, after) => preservesRouteQuality(before, after, new Set(), new Set(keys));
    assert.equal(accept(clear, crossed), false);
    assert.equal(accept(crossed, clear), true);
    assert.equal(accept(crossed, graph(45, false)), true);
  }
});

test("a blocked stretch falls back to local search and declines an unnecessary detour only for automatic moves", () => {
  const clear = obstructedJoinFixture(10);
  const local = placeNetlistBusJoins(clear, { initial: true });
  assertLegal(local);
  assert.notEqual(local, clear);
  assert.ok(local.edges.every(edge => edge.routeStrategy !== "terminal-stretch"));
  const blocked = obstructedJoinFixture(30), before = structuredClone(blocked);
  assert.equal(placeNetlistBusJoins(blocked, { initial: true }), blocked);
  const { x, y } = local.nodes.find(node => node.gateKind === "join");
  const explicit = applyWorkspaceOverrides(blocked, { nodePositions: { "00:join": { x, y } } });
  assert.equal(explicit.nodes.find(node => node.gateKind === "join").x, x);
  assertLegal(explicit);
  assert.ok(analyzeLayoutQuality(explicit).totalBends > analyzeLayoutQuality(blocked).totalBends);
  assert.deepEqual(blocked, before);
});

test("a failed mixed batch retains an independent Join and restores untouched geometry", () => {
  const graph = obstructedJoinFixture(30, 2);
  const placed = placeNetlistBusJoins(graph, { initial: true });
  assertLegal(placed);
  for (const edge of placed.edges) {
    if (edge.id.startsWith("00:")) {
      const before = graph.edges.find(candidate => candidate.id === edge.id);
      assert.deepEqual(edge.points, before.points);
      assert.deepEqual(edge.labelPoint, before.labelPoint);
      assert.equal(edge.routeStrategy, before.routeStrategy);
    } else assert.equal(edge.routeStrategy, "terminal-stretch");
  }
});

test("a failing physical route lookup preserves the original error and workspace at the layout boundary", () => {
  const graph = obstructedJoinFixture(10);
  graph.layoutProvider = "elk-layered";
  const failure = new Error("Cannot read terminal owners", { cause: new Error("Owner table unavailable") });
  Object.defineProperty(graph.wireRoutes[0], "logicalEdgeIds", { get() { throw failure; } });
  const previous = { nodes: [], edges: [] }, log = createProcessLog();
  const state = { layoutProviderId: graph.layoutProvider, graph: previous,
    document: { documentId: "active", sourceRevision: 7 }, currentModule: { name: "top" }, compare: { active: false } };
  const renderer = createWorkspaceRenderController({ state, elements: {}, services: {
    setStatus() {}, logProcess: (level, phase, message, details) => log.append({ level, phase, message, details })
  } });
  assert.throws(() => placeNetlistBusJoins(graph, { initial: true }), error => {
    renderer.handleLayoutFailure(error, { requestId: 31 });
    return error === failure;
  });
  const reason = new DOMException("cancelled", "AbortError");
  assert.throws(() => placeNetlistBusJoins(graph, { initial: true, signal: AbortSignal.abort(reason) }), error => {
    renderer.handleLayoutFailure(error, { requestId: 32 });
    return error === reason;
  });
  assert.equal(state.graph, previous);
  assert.equal(log.size, 1);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.code, "layout.provider-failed");
  assert.equal(details.operation, "layout.provider");
  assert.equal(details.requestId, 31);
  assert.equal(details.moduleName, "top");
  assert.equal(details.error.stack, failure.stack);
  assert.equal(details.error.cause.message, failure.cause.message);
});
