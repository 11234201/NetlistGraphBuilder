import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { getConnectionPoint } from "../../src/layout/nodeGeometry.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const fixtureUrl = new URL("../fixtures/mapped/equal/eq_012_mapped.v", import.meta.url);
const spacingMatrix = [4, 8, 16, 32, 64, 84, 88, 160, 320];
let designPromise;
async function workspace(roots, spacing) {
  const design = await (designPromise ??= readFile(fixtureUrl, "utf8").then(parseVerilog));
  const module = design.modules.find((item) => item.name === "tc") || design.modules[0];
  return buildModuleWorkspace({ module, moduleLibrary: design.modules, layoutProvider: getLayoutProvider(),
    viewMode: "focused", focusedRootNodeIds: roots, faninDepth: 3, fanoutDepth: 3,
    useFanoutHubs: false, layoutPolicy: { spacing: { cellSpacing: spacing } } });
}
function assertRouted(graph) {
  assert.equal(graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    assert.equal(edge.routeStatus, "routed", edge.id);
    assert.deepEqual(edge.points[0], getConnectionPoint(nodes.get(edge.source), edge.sourcePin, "source"));
    assert.deepEqual(edge.points.at(-1), getConnectionPoint(nodes.get(edge.target), edge.targetPin, "target"));
  }
}

test("eq012 terminal DFF outputs retain complete endpoint geometry with the active provider", async () => {
  const { graph } = await workspace(["cell:_1471_", "cell:_1746_"], 88);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const terminals = graph.edges.filter((edge) => nodes.get(edge.source)?.kind === "cell" && nodes.get(edge.target)?.kind === "focus-output");
  assert.ok(terminals.length > 100);
  assertRouted(graph);
});

test("eq012 focused dual-root geometry satisfies routing invariants across supported spacing", async () => {
  for (const spacing of spacingMatrix) {
    const { graph, fullGraph } = await workspace(["cell:_2021_", "cell:_2406_"], spacing);
    assert.ok(fullGraph.nodes.length > graph.nodes.length);
    for (const net of ["_0179_", "_0198_", "clk"]) assert.ok(graph.edges.some((edge) => edge.net === net), net);
    assertRouted(graph);
  }
});

test("eq012 clock fanout keeps one complete physical tree and no duplicated segments", async () => {
  const { graph } = await workspace(["cell:_2021_", "cell:_2406_"], 4);
  const edges = graph.edges.filter((edge) => edge.net === "clk");
  const route = graph.wireRoutes.find((route) => route.netGroupKey === "input:clk\u0000clk");
  assert.ok(edges.length > 1);
  assert.ok(route);
  assert.equal(new Set(route.segments.map((segment) => JSON.stringify([segment.start, segment.end]))).size, route.segments.length);
  assert.equal(route.treeFallback, false);
  assertRouted(graph);
});
