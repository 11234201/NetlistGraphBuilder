import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { graphNodeToObjectRef, objectRefToNodeId } from "../../src/domains/netlist/graph_object_refs.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { getDisplayScene } from "../../src/render/display_scene.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";

function fixture(count, reverse) {
  const pins = reverse ? ".Q(n),.P(n)" : ".P(n),.Q(n)";
  const loads = Array.from({ length: count }, (_, i) => "L l" + i + "(.A(n));").join(" ");
  return parseVerilog(`module T; wire n; D d(${pins}); ${loads} endmodule
    module D(output P,output Q); endmodule module L(input A); endmodule`).modules;
}

for (const count of [3, 4, 8]) test(`distinct pins driving the same ${count} loads survive fanout projection`, async () => {
  let expected;
  for (const reverse of [false, true]) {
    const moduleLibrary = fixture(count, reverse), module = moduleLibrary[0];
    const full = buildWorkspaceGraph(module, { moduleLibrary });
    const before = structuredClone(full);
    const display = applyWorkspaceGraphTransforms(reverse ? { ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed() } : full);
    assert.deepEqual(full, before);
    assert.deepEqual([...new Set(display.edges.filter(e => e.source === "cell:d").map(e => e.sourcePin))].sort(), ["P", "Q"]);
    const refs = display.nodes.filter(n => n.kind === "hub").map(hub => {
      const ref = graphNodeToObjectRef(hub, { documentId: "d", unitId: "T" });
      assert.equal(objectRefToNodeId(ref, display), hub.id);
      const [input] = inspectGraphNode(display, hub).connections;
      return [ref.localId, input.peerTargets.map(p => p.label)];
    });
    expected ??= refs;
    assert.deepEqual(refs, expected);
    assert.equal(refs.length, count === 8 ? 2 : 0);
    for (const connectionMode of ["bus", "bits"]) {
      const { graph, fullGraph } = await buildModuleWorkspace({ module, moduleLibrary, viewMode: "whole",
        presentationPolicy: { connectionMode }, layoutProvider: getLayoutProvider() });
      assert.deepEqual([...new Set(graph.edges.filter(e => e.source === "cell:d").map(e => e.sourcePin))].sort(), ["P", "Q"]);
      assert.equal(fullGraph.diagnostics.find(item => item.code === "net-multiple-drivers").driverCount, 2);
      assert.deepEqual(validateLayoutGraph(graph), []);
      const scene = createNetlistScene(graph);
      const wires = getDisplayScene(scene).wireItems;
      const svg = renderSvgScene(scene);
      for (const edge of graph.edges.filter(item => item.source === "cell:d")) {
        const owned = wires.filter(wire => wire.logicalEdgeIds.includes(edge.id));
        assert.ok(owned.length > 0);
        const samePin = new Set(graph.edges.filter(other => other.source === edge.source && other.sourcePin === edge.sourcePin)
          .map(other => other.id));
        assert.ok(owned.every(wire => samePin.has(wire.primaryEdgeId)));
        assert.ok(owned.every(wire => wire.logicalEdgeIds.every(id => samePin.has(id))));
        if (count === 8) assert.ok(svg.includes('data-edge-id="' + edge.id + '"'));
      }
    }
  }
});

test("single-source, fallback and legacy wires retain route-level IDs", () => {
  const segments = ["a", "b"].map((id, index) => ({
    id, logicalEdgeIds: [id], start: { x: 0, y: index }, end: { x: 20, y: index }
  }));
  const route = { id: "physical", net: "n", segments, logicalEdgeIds: ["a", "b"], topology: "forest",
    segmentHitMembership: true, componentCount: 2 };
  for (const variant of [{ componentCount: 1, topology: "tree" }, { treeFallback: true }, { segmentHitMembership: false }]) {
    const scene = createNetlistScene({ nodes: [], edges: [], wireRoutes: [{ ...route, ...variant }] });
    assert.deepEqual(getDisplayScene(scene).wireItems.map(wire => wire.primaryEdgeId), ["a", "a"]);
  }
});

test("turning off hubs keeps both driver leads on independent physical routes", async () => {
  for (const reverse of [true, false]) {
    const moduleLibrary = fixture(8, reverse);
    const { graph } = await buildModuleWorkspace({ module: moduleLibrary[0], moduleLibrary, viewMode: "whole",
      useFanoutHubs: false, layoutProvider: getLayoutProvider() });
    assert.ok(!graph.nodes.some(node => node.kind === "hub"));
    const routes = graph.wireRoutes.filter(route => route.sourceNodeId === "cell:d");
    assert.equal(routes.length, 2);
    for (const pin of ["P", "Q"]) {
      const edge = graph.edges.find(item => item.source === "cell:d" && item.sourcePin === pin);
      const route = routes.find(item => item.logicalEdgeIds.includes(edge.id));
      assert.ok(route.segments.some(segment => [segment.start, segment.end].some(point =>
        point.x === edge.points[0].x && point.y === edge.points[0].y)));
    }
    assert.deepEqual(validateLayoutGraph(graph), []);
  }
});
