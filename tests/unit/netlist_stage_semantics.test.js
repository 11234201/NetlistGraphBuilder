import test from "node:test";
import assert from "node:assert/strict";
import { createYosysStageCellConfig, verifyNetlistStageSemantics, verifyStageGraphSemantics, verifyStageWorkspaceSemantics } from "../../tools/netlist_stage_semantics.mjs";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getProductLayoutProvider } from "../../tools/layout_product_graph.mjs";

const source = String.raw`module tc(input signed [1:0] a, input [0:1] b, output [1:0] y);
wire [1:0] t;
\$add #(.A_SIGNED(0), .B_SIGNED(0), .A_WIDTH(2), .B_WIDTH(2), .Y_WIDTH(2)) u
  (.A({a[0], a[1]}), .B(b), .Y(t));
assign y = t;
endmodule`;
const oracle = {
  ports: { a: { direction: "input", bits: [2, 3] }, b: { direction: "input", bits: [4, 5], upto: 1 }, y: { direction: "output", bits: [6, 7] } },
  netnames: { a: { bits: [2, 3], signed: 1 }, b: { bits: [4, 5], upto: 1 }, y: { bits: [6, 7] }, t: { bits: [6, 7] } },
  cells: { u: { type: "$add", parameters: Object.fromEntries(Object.entries({ A_SIGNED: 0, B_SIGNED: 0, A_WIDTH: 2, B_WIDTH: 2, Y_WIDTH: 2 }).map(([name,value]) => [name, value.toString(2).padStart(32, "0")])),
    port_directions: { A: "input", B: "input", Y: "output" }, connections: { A: [3, 2], B: [4, 5], Y: [6, 7] } } }
};
const options = { cellConfig: createYosysStageCellConfig() };

test("three-stage semantic oracle verifies signed declarations, ascending ranges, concat order, parameters and Bus/Bits facts", () => {
  const before = structuredClone(oracle), result = verifyNetlistStageSemantics(source, oracle, options);
  assert.equal(result.metrics.pinBits, 6);
  assert.equal(result.metrics.portBits, 6);
  assert.equal(result.metrics.assignBits, 2);
  assert.equal(result.metrics.operators, 1);
  assert.deepEqual(oracle, before);
});

test("three-stage semantic oracle rejects a reversed pin bus even when widths match", () => {
  assert.throws(() => verifyNetlistStageSemantics(source.replace("{a[0], a[1]}", "a"), oracle, options), /ordered connection bits/);
});

test("three-stage semantic oracle rejects width, signedness and parameter changes", () => {
  assert.throws(() => verifyNetlistStageSemantics(source.replace("input signed [1:0]", "input signed [2:0]"), oracle, options), /port width/);
  assert.throws(() => verifyNetlistStageSemantics(source.replace("input signed", "input"), oracle, options), /declaration signedness/);
  assert.throws(() => verifyNetlistStageSemantics(source.replace(".A_WIDTH(2)", ".A_WIDTH(3)"), oracle, options), /parameter value/);
});

test("three-stage semantic oracle rejects an alias swap and missing graph alias", () => {
  assert.throws(() => verifyNetlistStageSemantics(source.replace("assign y = t", "assign y = {t[0],t[1]}"), oracle, options), /alias bit mapping/);
  const result = verifyNetlistStageSemantics(source, oracle, options);
  const graph = structuredClone(result.graphs.bus);
  graph.signalConnections.aliases = [];
  assert.throws(() => verifyStageGraphSemantics(graph, result.module, oracle, options), /lost alias/);
});

test("three-stage semantic oracle rejects changed graph direction and physical slot connection", () => {
  const result = verifyNetlistStageSemantics(source, oracle, options);
  const wrongDirection = structuredClone(result.graphs.bus);
  wrongDirection.nodes.find(node => node.ref?.instance === "u").pinDirections.A.direction = "output";
  assert.throws(() => verifyStageGraphSemantics(wrongDirection, result.module, oracle, options), /graph pin direction/);
  const wrongSlot = structuredClone(result.graphs.bus);
  wrongSlot.signalConnections.loads.find(record => record.endpoint.rawPin === "A").endpoint.sequencePosition = 1;
  assert.throws(() => verifyStageGraphSemantics(wrongSlot, result.module, oracle, options), /physical terminal bits/);
  const wrongWidth = structuredClone(result.graphs.bus);
  wrongWidth.nodes.find(node => node.ref?.instance === "u").operatorInfo.ports[0].actualWidth = 3;
  assert.throws(() => verifyStageGraphSemantics(wrongWidth, result.module, oracle, options), /displayed operator width/);
  const missingEdge = structuredClone(result.graphs.bus);
  missingEdge.edges = missingEdge.edges.filter(edge => edge.targetPin !== "B");
  assert.throws(() => verifyStageGraphSemantics(missingEdge, result.module, oracle, options), /missing display edge/);
  const wrongSource = structuredClone(result.graphs.bus);
  const cell = wrongSource.nodes.find(node => node.ref?.instance === "u");
  const edge = wrongSource.edges.find(edge => edge.source === cell.id);
  edge.sourcePin = "B";
  assert.throws(() => verifyStageGraphSemantics(wrongSource, result.module, oracle, options), /display edge direction/);
});

test("three-stage semantic oracle preserves constant lanes and catches swapped constant edge", () => {
  const withConstant = structuredClone(oracle);
  withConstant.cells.u.connections.B = [4, "1"];
  const result = verifyNetlistStageSemantics(source.replace(".B(b)", ".B({1'b1,b[1]})"), withConstant, options);
  const graph = structuredClone(result.graphs.bus);
  graph.nodes.find(node => node.kind === "constant").ref.name = "1'b0";
  assert.throws(() => verifyStageGraphSemantics(graph, result.module, withConstant, options), /different physical bits/);
});

async function workspaceFixture(mutate = graph => graph) {
  const fixtureOracle = structuredClone(oracle); fixtureOracle.cells.u.connections.B = [4, "1"];
  const checked = verifyNetlistStageSemantics(source.replace(".B(b)", ".B({1'b1,b[1]})"), fixtureOracle, options), provider = await getProductLayoutProvider("native-layered");
  const wrapped = { id: provider.id, label: provider.label, measurementContract: provider.measurementContract,
    layoutMeasured: async (graph, request) => mutate(await provider.layoutMeasured(graph, { ...request, strictRouting: true })) };
  const workspace = await buildModuleWorkspace({ module: checked.module, moduleLibrary: checked.design.modules,
    cellConfig: options.cellConfig, layoutProvider: wrapped, useFanoutHubs: false, viewMode: "whole",
    presentationPolicy: { connectionMode: "bus", gateSymbolMode: "conventional" } });
  return { workspace, checked, fixtureOracle };
}

test("workspace semantics cover Bus projection adapters and aliases through the real provider", async () => {
  const { workspace, checked, fixtureOracle } = await workspaceFixture();
  assert.ok(workspace.sourceGraph.nodes.some(node => node.busAdapter));
  verifyStageWorkspaceSemantics(workspace, checked.module, fixtureOracle, options);
  const removed = { ...workspace, sourceGraph: { ...workspace.sourceGraph, edges: workspace.sourceGraph.edges.filter(edge => edge.busAdapterNodeId) } };
  assert.throws(() => verifyStageWorkspaceSemantics(removed, checked.module, fixtureOracle, options), /lost physical connections/);
  const badWidth = structuredClone(workspace.sourceGraph);
  const edge = badWidth.edges.find(edge => !edge.busAdapterNodeId && edge.busWidth > 1);
  assert.ok(edge); edge.busWidth++;
  assert.throws(() => verifyStageWorkspaceSemantics({ ...workspace, sourceGraph: badWidth }, checked.module, fixtureOracle, options), /edge bus width differs/);
});

test("workspace semantics reject provider output with dropped edges or changed displayed pin width", async () => {
  for (const mutate of [
    graph => ({ ...graph, edges: [] }),
    graph => ({ ...graph, nodes: graph.nodes.map(node => node.kind === "cell" ? { ...node, operatorInfo: { ...node.operatorInfo,
      ports: node.operatorInfo.ports.map((port, index) => index === 0 ? { ...port, actualWidth: port.actualWidth + 1 } : port) } } : node) })
  ]) {
    const { workspace, checked, fixtureOracle } = await workspaceFixture(mutate);
    assert.throws(() => verifyStageWorkspaceSemantics(workspace, checked.module, fixtureOracle, options), /changed projected connection semantics/);
  }
});

test("stage semantics reject unknown intermediate cell types absent from fixed interfaces", () => {
  const altered = structuredClone(oracle); altered.cells.u.type = "$unsupported";
  assert.throws(() => verifyNetlistStageSemantics(source.replace("\\$add", "\\$unsupported"), altered, options), /fixed upstream interfaces/);
});

test("nested replication preserves every physical pin position in the independent oracle", () => {
  const nestedSource = String.raw`module tc(input [1:0] a,input b,output [9:0] y);
\$not #(.A_SIGNED(0),.A_WIDTH(10),.Y_WIDTH(10)) u(.A({2{{2{a}},b}}),.Y(y)); endmodule`;
  const nestedOracle = { ports: { a: { direction: "input", bits: [2,3] }, b: { direction: "input", bits: [4] },
    y: { direction: "output", bits: Array.from({ length: 10 }, (_, index) => 5 + index) } },
    netnames: { a: { bits: [2,3] }, b: { bits: [4] }, y: { bits: Array.from({ length: 10 }, (_, index) => 5 + index) } },
    cells: { u: { type: "$not", parameters: Object.fromEntries(Object.entries({ A_SIGNED: 0, A_WIDTH: 10, Y_WIDTH: 10 }).map(([name,value]) => [name,value.toString(2).padStart(32,"0")])),
      port_directions: { A: "input", Y: "output" }, connections: { A: [4,2,3,2,3,4,2,3,2,3], Y: Array.from({ length: 10 }, (_, index) => 5 + index) } } } };
  const checked = verifyNetlistStageSemantics(nestedSource, nestedOracle, options);
  const corrupt = structuredClone(checked.graphs.bus), repeated = corrupt.signalConnections.loads.find(record => record.endpoint.repeat?.nested?.length);
  assert.ok(repeated);
  repeated.endpoint.repeat.nested[0].width++;
  assert.throws(() => verifyStageGraphSemantics(corrupt, checked.module, nestedOracle, options), /physical terminal bits/);
});
