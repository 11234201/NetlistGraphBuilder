import assert from "node:assert/strict";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { projectNetlistPath } from "../../src/domains/netlist/netlist_bus_projection.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { getNetGroupKey } from "../../src/layout/layoutTopology.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";

const bus = { connectionMode: "bus" };
const cases = [
  { name: "shift feedback", fanout: 10,
    source: "module top(output [7:0] y); assign y = {y[6:0], y[7] ^ y[0]}; endmodule" },
  { name: "scalar replication with another load", fanout: 9,
    source: "module top(input a, output [7:0] y, output z); assign y = {8{a}}; assign z = ~a; endmodule" }
];

function routes(graph, includeGeometry) {
  return graph.edges.map(({ id, source, sourcePin, target, targetPin, routingNet, points }) =>
    ({ id, source, sourcePin, target, targetPin, routingNet, ...(includeGeometry && { points }) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

for (const layoutProvider of [getLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
  for (const { name, source, fanout } of cases) {
    test(`${layoutProvider.id} keeps one physical signal for ${name} with and without hubs`, async () => {
      const module = parseVerilog(source).modules[0];
      for (const useFanoutHubs of [false, true]) {
        const options = { module, layoutProvider, useFanoutHubs, presentationPolicy: bus };
        const { graph, fullGraph, scene } = await buildModuleWorkspace(options);
        assert.equal(graph.layoutStatus, "routed");
        assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
        assert.equal(graph.nodes.some(node => node.kind === "hub"), useFanoutHubs);
        const join = graph.nodes.find(node => node.gateKind === "join");
        assert.ok(join);
        const branches = graph.edges.filter(edge => edge.target === join.id);
        assert.equal(branches.length, 8);
        assert.equal(new Set(branches.map(edge => edge.targetPin)).size, 8);
        assert.deepEqual(branches.map(edge => edge.targetSequencePosition).sort((a, b) => a - b),
          [0, 1, 2, 3, 4, 5, 6, 7]);
        const loads = graph.edges.filter(edge => edge.source === branches[0].source);
        assert.equal(loads.length, fanout);
        assert.equal(new Set(loads.map(getNetGroupKey)).size, 1);
        const trunk = graph.edges.find(edge => edge.source === join.id);
        assert.equal(trunk.busWidth, 8);
        assert.match(renderSvgScene(scene), /data-bus-width="8"/);
        for (const branch of branches) {
          const path = projectNetlistPath(graph, { nodeIds: new Set(), edgeIds: new Set(branch.logicalEdgeIds) });
          assert.deepEqual(path.edgeIds, new Set([branch.id, trunk.id]));
          assert.ok(path.nodeIds.has(join.id));
        }

        const before = structuredClone(fullGraph);
        const reversed = await buildModuleWorkspace({ ...options, preparedFullGraph: { ...fullGraph,
          nodes: [...fullGraph.nodes].reverse(), edges: [...fullGraph.edges].reverse() } });
        assert.deepEqual(validateLayoutGraph(reversed.graph, { checkBounds: true }), []);
        const checkGeometry = layoutProvider.id === getLayoutProvider().id;
        assert.deepEqual(routes(reversed.graph, checkGeometry), routes(graph, checkGeometry));
        assert.deepEqual(fullGraph, before);
      }
    });
  }
}

test("a real vector stays bundled when one bit also feeds a scalar load", async () => {
  const module = parseVerilog("module top(input [7:0] a, output [7:0] y, output z); assign y = a; assign z = ~a[0]; endmodule").modules[0];
  for (const useFanoutHubs of [false, true]) {
    const { graph } = await buildModuleWorkspace({ module, layoutProvider: getLayoutProvider(),
      useFanoutHubs, presentationPolicy: bus });
    assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
    assert.ok(!graph.nodes.some(node => node.gateKind === "join"));
    const split = graph.nodes.find(node => node.gateKind === "split");
    assert.ok(split);
    assert.deepEqual(graph.edges.filter(edge => edge.source === split.id).map(edge => edge.busWidth), [1]);
    const output = graph.nodes.find(node => node.kind === "output" && node.busWidth === 8);
    const vector = graph.edges.find(edge => edge.target === output.id);
    assert.equal(vector.busWidth, 8);
    assert.equal(vector.logicalEdgeIds.length, 8);
  }
});
