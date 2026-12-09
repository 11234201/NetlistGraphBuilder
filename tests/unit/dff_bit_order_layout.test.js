import assert from "node:assert/strict";
import test from "node:test";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createMeasuredLayoutGraph } from "../../src/contracts/measured_graph.js";
import { buildDffOrderChains } from "../../src/domains/netlist/dff_order_chains.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { layoutGraph } from "../../src/layout/anchor_layered/anchor.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const bits = [5, 1, 7, 0, 3, 6, 2, 4];
const source = `module top(input clk, input [7:0] d, output [7:0] q);
  ${bits.map((bit, index) => `DFF u${index} (.D(d[${bit}]), .CK(clk), .Q(q[${bit}]));`).join("\n  ")}
endmodule`;
const module = parseVerilog(source).modules[0];
const chain = [3, 1, 6, 4, 7, 0, 5, 2].map((index) => `cell:u${index}`);
const provider = getLayoutProvider();

function registerOrder(graph) {
  const positions = new Map(graph.nodes.map((node) => [node.id, node.y]));
  return [...chain].sort((a, b) => positions.get(a) - positions.get(b));
}

function assertMonotonic(graph) {
  const order = registerOrder(graph);
  assert.ok(order.every((id, index) => id === chain[index]) ||
    order.every((id, index) => id === chain[chain.length - index - 1]), order.join(", "));
  assert.deepEqual(validateLayoutGraph(graph), []);
}

test("DFF order derives from physical output bits, then indexed instance names", () => {
  const graph = buildSchematicGraph(module);
  const before = JSON.stringify(graph);
  assert.deepEqual(buildDffOrderChains(graph), [chain]);
  const driven = graph.edges.find((edge) => edge.source === chain[0]);
  assert.deepEqual(buildDffOrderChains({ ...graph,
    edges: [...graph.edges, ...Array(1000).fill(driven)] }), [chain]);
  assert.equal(JSON.stringify(graph), before);
  assert.deepEqual(buildDffOrderChains({ nodes: [
    { id: "a", kind: "cell", gateKind: "dff", ref: { instance: "bank[11]" } },
    { id: "b", kind: "cell", gateKind: "dff", ref: { instance: "bank[2]" } },
    { id: "c", kind: "cell", gateKind: "and", ref: { instance: "bank[3]" } }
  ], edges: [] }), [["b", "a"]]);
  assert.deepEqual(buildDffOrderChains({ nodes: graph.nodes, edges: graph.edges.map((edge) =>
    edge.source === chain[0] ? { ...edge, signalSpan: { signalId: "q", left: 1, right: 1, width: 1 } } : edge) }), []);
});

test("invalid order hints fail at the measurement boundary with a diagnostic", () => {
  const diagram = { nodes: [{ id: "a" }, { id: "b" }], edges: [] };
  const nodes = new Map(diagram.nodes.map((node) => [node.id, { width: 20, height: 20, ports: [] }]));
  assert.throws(() => createMeasuredLayoutGraph(diagram, { nodes, orderChains: [["a", "missing"]] }),
    (error) => error.code === "invalid-order-chain" && error.diagnostic.phase === "measure" &&
      error.diagnostic.entityIds[0] === "missing");
});

test("disconnected components receive only their own order-chain members", async () => {
  const nodes = ["a0", "a1", "b0", "b1"].map((id) => ({ id, width: 40, height: 30, ports: [
    { id: `${id}:in`, side: "WEST", x: 0, y: 15 },
    { id: `${id}:out`, side: "EAST", x: 40, y: 15 }
  ] }));
  const edges = [["a0", "a1"], ["b0", "b1"]].map(([source, target]) => ({
    id: `${source}-${target}`, physicalNetId: source,
    sourcePortId: `${source}:out`, targetPortId: `${target}:in`
  }));
  const input = { nodes, edges, orderChains: [["a0", "b0", "a1", "b1"]] };
  const before = JSON.stringify(input), components = [];
  await layoutGraph(input, { profile: "anchor", onPhase: (phase, componentId) => {
    if (phase.phase === "p0") components.push([componentId, phase.orderChains]);
  } });
  assert.deepEqual(components, [["a0", [["a0", "a1"]]], ["b0", [["b0", "b1"]]]]);
  assert.equal(JSON.stringify(input), before);
});

for (const connectionMode of ["bits", "bus"]) {
  test(`${provider.id} keeps 8 DFFs monotonic in ${connectionMode} view`, async () => {
    const workspace = await buildModuleWorkspace({ module, layoutProvider: provider,
      presentationPolicy: { connectionMode } });
    assertMonotonic(workspace.graph);
  });
}

test(`${provider.id} keeps a 64-bit DFF bank monotonic`, async () => {
  const count = 64;
  const cells = Array.from({ length: count }, (_, index) => {
    const bit = (index * 29) % count;
    return `DFF u${index} (.D(d[${bit}]), .CK(clk), .Q(q[${bit}]));`;
  });
  const wide = parseVerilog(`module top(input clk, input [63:0] d, output [63:0] q);
    ${cells.join("\n    ")}
  endmodule`).modules[0];
  const graph = buildSchematicGraph(wide);
  const ordered = buildDffOrderChains(graph)[0];
  assert.equal(ordered.length, count);
  const layout = await provider.layoutMeasured(measureNetlistGraph(graph));
  const positions = new Map(layout.nodes.map((node) => [node.id, node.y]));
  const ascending = ordered.every((id, index) => index === 0 || positions.get(ordered[index - 1]) < positions.get(id));
  const descending = ordered.every((id, index) => index === 0 || positions.get(ordered[index - 1]) > positions.get(id));
  assert.ok(ascending || descending);
  assert.deepEqual(validateLayoutGraph(layout), []);
});

test(`${provider.id} DFF ordering is independent of node and edge array order`, async () => {
  const graph = buildSchematicGraph(module), before = JSON.stringify(graph);
  const reversed = { ...graph, nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() };
  const first = await provider.layoutMeasured(measureNetlistGraph(graph));
  const second = await provider.layoutMeasured(measureNetlistGraph(reversed));
  assertMonotonic(first);
  assertMonotonic(second);
  assert.deepEqual(first.nodes.map((node) => [node.id, node.x, node.y]).sort(),
    second.nodes.map((node) => [node.id, node.x, node.y]).sort());
  assert.equal(JSON.stringify(graph), before);
});

test(`${provider.id} keeps a causally layered shift register routable`, async () => {
  const shifted = parseVerilog(`module top(input clk, input d, output [3:0] q);
    DFF u0 (.D(d), .CK(clk), .Q(q[0]));
    DFF u1 (.D(q[0]), .CK(clk), .Q(q[1]));
    DFF u2 (.D(q[1]), .CK(clk), .Q(q[2]));
    DFF u3 (.D(q[2]), .CK(clk), .Q(q[3]));
  endmodule`).modules[0];
  const workspace = await buildModuleWorkspace({ module: shifted, layoutProvider: provider,
    presentationPolicy: { connectionMode: "bits" } });
  assert.deepEqual(validateLayoutGraph(workspace.graph), []);
});
