import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph, applyWorkspaceGraphTransforms } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectConstantDrivers } from "../../src/domains/netlist/constant_driver_projection.js";
import { projectNetlistPath } from "../../src/domains/netlist/netlist_bus_projection.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { getNetGroupKey } from "../../src/layout/layoutTopology.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";

const source = `module constants(input d,output y,z,w,q);
  wire a,b,c; assign a=1'b0; assign b=1'b0; assign c=a;
  assign y=a&d; assign z=b|d; assign w=c^d; assign q=d&1'b0;
endmodule`;
const module = parseVerilog(source).modules[0];
const provider = getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
const sorted = values => values.toSorted((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const geometry = graph => ({
  nodes: sorted(graph.nodes.map(({ id, x, y, width, height, ports }) => ({ id, x, y, width, height, ports }))),
  edges: sorted(graph.edges.map(({ id, points }) => ({ id, points })))
});

test("independent constant aliases get separate display drivers while real aliases retain shared fanout", () => {
  const full = buildWorkspaceGraph(module), before = structuredClone(full);
  const graph = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  const constant = full.nodes.find(node => node.kind === "constant");
  const drivers = graph.nodes.filter(node => node.kind === "constant");
  assert.equal(drivers.length, 3);
  const sourceFor = net => graph.edges.find(edge => edge.net === net).source;
  assert.equal(sourceFor("a"), sourceFor("c"));
  assert.notEqual(sourceFor("a"), sourceFor("b"));
  assert.equal(sourceFor("1'b0"), constant.id);
  for (const node of drivers) {
    assert.equal(node.ref, constant.ref);
    assert.equal(new Set(graph.edges.filter(edge => edge.source === node.id).map(getNetGroupKey)).size, 1);
  }
  assert.deepEqual(graph.edges.map(({ id, net, label, sourcePin, target, targetPin }) => ({ id, net, label, sourcePin, target, targetPin })),
    full.edges.map(({ id, net, label, sourcePin, target, targetPin }) => ({ id, net, label, sourcePin, target, targetPin })));
  const reversed = applyWorkspaceGraphTransforms({ ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed(),
    aliases: full.aliases.toReversed() }, { useFanoutHubs: false });
  assert.deepEqual(sorted(reversed.nodes), sorted(graph.nodes));
  assert.deepEqual(sorted(reversed.edges), sorted(graph.edges));
  assert.equal(projectConstantDrivers(graph), graph, "projection is idempotent");
  assert.deepEqual(full, before);
  assert.equal(applyWorkspaceGraphTransforms(full, { useFanoutHubs: false, preserveLegacyProjection: true }), full);
  const explicit = buildWorkspaceGraph(module, { showAliases: true });
  assert.equal(projectConstantDrivers(explicit), explicit, "visible assigns already separate their outputs");
});

test("constant replicas keep source object references and Bits path endpoint highlighting", () => {
  const document = netlistFeature.importSource({ name: "constants.v", text: source }, { documentId: "doc:constants" });
  const result = netlistFeature.queryView(document, { unitId: "constants", mode: "whole" },
    { transforms: { useFanoutHubs: false } });
  const graph = result.visibleGraph;
  for (const node of graph.nodes.filter(node => node.kind === "constant")) {
    const ref = result.projectionMap.get(node.id);
    assert.equal(ref.kind, "constant");
    assert.equal(ref.localId, "1'b0");
    assert.equal(ref.documentId, document.documentId);
  }
  const edge = graph.edges.find(edge => edge.net === "b");
  const sourceId = result.fullGraph.nodes.find(node => node.kind === "constant").id;
  const path = { edgeIds: new Set([edge.id]), nodeIds: new Set([sourceId, edge.target]) };
  const mapped = projectNetlistPath(graph, path);
  assert.ok(mapped.nodeIds.has(edge.source));
  assert.equal(mapped.logicalNodeIds, path.nodeIds);
  assert.equal(path.nodeIds.has(edge.source), false);
});

test("constant replica IDs cannot collide with existing graph identities", () => {
  const graph = applyWorkspaceGraphTransforms(buildWorkspaceGraph(module), { useFanoutHubs: false });
  const replicaId = graph.nodes.find(node => node.logicalNodeIds?.length).id;
  const full = buildWorkspaceGraph(module);
  full.nodes.push({ id: replicaId, kind: "implicit", label: "occupied", ref: { name: "occupied" } });
  const projected = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  assert.equal(new Set(projected.nodes.map(node => node.id)).size, projected.nodes.length);
  assert.equal(projected.nodes.find(node => node.id === replicaId).kind, "implicit");
});

for (const connectionMode of ["bus", "bits"]) {
  test(`${connectionMode} constant aliases route in Single, Compare, Focused and Adjust without fallback`, async () => {
    const options = { module, layoutProvider: provider, useFanoutHubs: false,
      presentationPolicy: { connectionMode, gateSymbolMode: "conventional" } };
    const full = buildWorkspaceGraph(module, { connectionMode }), before = structuredClone(full);
    const single = await buildModuleWorkspace({ ...options, preparedFullGraph: full });
    const compare = await buildCompareWorkspace({ ...options, leftModule: module, rightModule: module });
    const reversed = await buildModuleWorkspace({ ...options, preparedFullGraph: { ...full,
      nodes: full.nodes.toReversed(), edges: full.edges.toReversed(), aliases: full.aliases.toReversed() } });
    for (const graph of [single.graph, compare.graphs.left, compare.graphs.right, reversed.graph]) {
      assert.equal(graph.layoutProvider, DEFAULT_LAYOUT_PROVIDER_ID);
      assert.equal(graph.layoutStatus, "routed");
      assert.deepEqual(validateLayoutGraph(graph), []);
      assert.deepEqual(geometry(graph), geometry(single.graph));
    }
    const focused = await buildModuleWorkspace({ ...options, viewMode: "focused", faninDepth: 1, fanoutDepth: 0,
      focusedRootNodeIds: full.nodes.filter(node => node.kind === "cell").map(node => node.id) });
    assert.equal(focused.graph.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(focused.graph), []);
    const constant = single.graph.nodes.find(node => node.logicalNodeIds?.length);
    const adjusted = applyPositionedOverrides(single.graph, {
      nodePositions: new Map([[constant.id, { x: constant.x - 30, y: constant.y }]])
    });
    assert.equal(adjusted.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(adjusted), []);
    assert.deepEqual(full, before);
  });
}

test("constant fanout hubs remain isolated by independent named net", async () => {
  const loads = Array.from({ length: 9 }, (_, i) => `BUFX1 u${i}(.A(a),.Y(y[${i}]));`).join("\n");
  const module = parseVerilog(`module hubs(output [8:0] y, output z);
    wire a,b; assign a=1'b0; assign b=1'b0; ${loads} BUFX1 v(.A(b),.Y(z)); endmodule`).modules[0];
  for (const useFanoutHubs of [false, true]) {
    const workspace = await buildModuleWorkspace({ module, layoutProvider: provider, useFanoutHubs });
    assert.equal(workspace.graph.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(workspace.graph), []);
    assert.equal(workspace.graph.nodes.filter(node => node.kind === "constant").length, 2);
    assert.equal(workspace.graph.nodes.some(node => node.kind === "hub"), useFanoutHubs);
  }
});
