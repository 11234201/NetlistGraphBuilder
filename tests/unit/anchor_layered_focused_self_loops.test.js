import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { getConnectionPoint } from "../../src/layout/nodeGeometry.js";
import { layoutGraph } from "../../src/layout/anchor_layered/anchor.js";
import { createCanonicalGraph } from "../../src/layout/anchor_layered/ir.js";
import { orientGraph } from "../../src/layout/anchor_layered/p1_orientation.js";
import { assignLayers } from "../../src/layout/anchor_layered/p2_layering.js";
import { buildProperGraph } from "../../src/layout/anchor_layered/proper_graph.js";
import { orderLayers } from "../../src/layout/anchor_layered/p3_ordering.js";
import { mergeHyperedgeDummies } from "../../src/layout/anchor_layered/hyperedge_merge.js";
import { preparePortGeometry } from "../../src/layout/anchor_layered/port_geometry.js";
import { prepareSelfLoops } from "../../src/layout/anchor_layered/self_loops.js";
import { measureLayerAlignment } from "../../src/layout/anchor_layered/layer_alignment.js";
import { forecastOrderGroupBands } from "../../src/layout/anchor_layered/order_group_bands.js";

const source = `module feedback(input clk, output q);
  DFF r(.D(q),.CLK(clk),.Q(q)); endmodule`;
const roots = ["cell:r"];
const geometry = graph => ({
  nodes: graph.nodes.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  edges: graph.edges.map(({ id, source, target, points, routeStatus }) => ({ id, source, target, points, routeStatus }))
    .sort((a, b) => a.id.localeCompare(b.id))
});

test("Focused register self-feedback routes with the default provider in Single and Compare", async () => {
  const module = parseVerilog(source).modules[0], before = structuredClone(module);
  const options = { module, layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
    viewMode: "focused", focusedRootNodeIds: roots, faninDepth: 4, fanoutDepth: 4, useFanoutHubs: false };
  const single = await buildModuleWorkspace(options);
  const compare = await buildCompareWorkspace({ ...options, leftModule: module, rightModule: module,
    focusedRootNodeIds: { left: roots, right: roots } });
  for (const graph of [single.graph, compare.graphs.left, compare.graphs.right]) {
    assert.equal(graph.layoutProvider, DEFAULT_LAYOUT_PROVIDER_ID);
    assert.equal(graph.layoutStatus, "routed");
    assert.equal(graph.validationMetrics.total, 0);
    const feedback = graph.edges.find(edge => edge.source === "cell:r" && edge.target === "cell:r");
    assert.ok(feedback, "the real Q-to-D feedback edge must remain visible");
    assert.equal(feedback.sourcePin, "Q");
    assert.equal(feedback.targetPin, "D");
    assert.equal(feedback.routeStatus, "routed");
    const node = graph.nodes.find(item => item.id === "cell:r");
    assert.deepEqual(feedback.points[0], getConnectionPoint(node, "Q", "source"));
    assert.deepEqual(feedback.points.at(-1), getConnectionPoint(node, "D", "target"));
    assert.deepEqual(geometry(graph), geometry(single.graph));
  }
  const fullBefore = structuredClone(single.fullGraph);
  const permuted = await buildModuleWorkspace({ ...options, preparedFullGraph: {
    ...single.fullGraph, nodes: single.fullGraph.nodes.toReversed(), edges: single.fullGraph.edges.toReversed()
  } });
  assert.deepEqual(geometry(permuted.graph), geometry(single.graph));
  assert.deepEqual(single.fullGraph, fullBefore);
  assert.deepEqual(module, before);
});

function loopInput(sameSide, multiple) {
  return { nodes: [
    { id: "a", width: 60, height: 60, ports: [
      { id: "to-b", side: "EAST", x: 60, y: 8 },
      { id: "loop-out", side: "EAST", x: 60, y: 20 },
      { id: "loop-in", side: sameSide ? "EAST" : "WEST", x: sameSide ? 60 : 0, y: 45 },
      { id: "nested-in", side: "WEST", x: 0, y: 30 }
    ] },
    { id: "b", width: 40, height: 30, ports: [{ id: "b-in", side: "WEST", x: 0, y: 15 }] }
  ], edges: [
    { id: "ab", physicalNetId: "ab", sourcePortId: "to-b", targetPortId: "b-in" },
    { id: "loop", physicalNetId: "feedback", sourcePortId: "loop-out", targetPortId: "loop-in" },
    ...(multiple ? [{ id: "nested", physicalNetId: "feedback", sourcePortId: "loop-out", targetPortId: "nested-in" }] : [])
  ] };
}

for (const sameSide of [false, true]) for (const multiple of [false, true]) {
  test(`self-loop order-group forecast matches the placement margins, sameSide=${sameSide}, multiple=${multiple}`, async () => {
    const input = loopInput(sameSide, multiple), before = structuredClone(input);
    const ordered = orderLayers(buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input)))));
    const snapshot = structuredClone(ordered);
    const groups = [{ nodeId: "a", membershipKey: "feedback" }, { nodeId: "b", membershipKey: "load" }];
    const forecast = forecastOrderGroupBands(ordered, groups);
    const placementInput = prepareSelfLoops(preparePortGeometry(mergeHyperedgeDummies(ordered)));
    const offsets = measureLayerAlignment(placementInput).offsets;
    assert.deepEqual(forecast.offsets, [...offsets].sort(([a], [b]) => a.localeCompare(b)));
    const node = placementInput.nodes.find(item => item.id === "a");
    assert.ok(node.margins.right > ordered.nodes.find(item => item.id === "a").margins.right);
    const result = await layoutGraph(input, { orderGroups: groups });
    for (const original of input.edges) {
      const restored = result.edges.find(edge => edge.id === original.id);
      assert.equal(restored.sourcePortId, original.sourcePortId);
      assert.equal(restored.targetPortId, original.targetPortId);
      assert.ok(restored.points.length >= 2);
    }
    const permuted = await layoutGraph({ nodes: input.nodes.toReversed().map(item => ({
      ...item, ports: item.ports.toReversed()
    })), edges: input.edges.toReversed() }, { orderGroups: groups.toReversed() });
    assert.deepEqual(permuted, result);
    assert.deepEqual(ordered, snapshot);
    assert.deepEqual(input, before);
  });
}

test("self-loop forecast preserves structured geometry failures and layout cancellation", async () => {
  const input = loopInput(false, true);
  const groups = [{ nodeId: "a", membershipKey: "feedback" }];
  const ordered = orderLayers(buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input)))));
  const invalid = { ...ordered, nodes: ordered.nodes.map(node => ({ ...node,
    ports: node.ports.map(port => port.id === "loop-in" ? { ...port, borderOffset: NaN } : port)
  })) };
  assert.throws(() => forecastOrderGroupBands(invalid, groups), error => {
    assert.equal(error.name, "AnchorLayeredPhaseError");
    assert.equal(error.code, "invalid-border-offset");
    assert.deepEqual(error.diagnostic, { phase: "port_geometry", invariant: "invalid-border-offset",
      entityIds: ["loop-in"], detail: "" });
    assert.match(error.stack, /preparePortGeometry/);
    return true;
  });
  const controller = new AbortController(), phases = [];
  await assert.rejects(layoutGraph(input, { orderGroups: groups, signal: controller.signal,
    onPhase(graph) {
      phases.push(graph.phase);
      if (graph.phase === "p3") controller.abort();
    }
  }), { name: "AbortError" });
  assert.equal(phases.at(-1), "p3");
});
