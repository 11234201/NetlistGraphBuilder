import assert from "node:assert/strict";
import test from "node:test";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import {
  applyWorkspaceGraphTransforms, buildWorkspaceGraph, selectWorkspaceGraphView
} from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function FocusedBus(source) {
  const module = parseVerilog(source).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const focused = selectWorkspaceGraphView(full, {
    viewMode: "focused", rootNodeId: "output:y", faninDepth: 2, fanoutDepth: 0
  });
  const visible = applyWorkspaceGraphTransforms(focused, { fullGraph: full, useFanoutHubs: false });
  const before = structuredClone(visible);
  const projected = projectNetlistBuses(visible, full);
  assert.deepEqual(visible, before);
  return { visible, projected, full };
}

function InputSplit(graph) {
  return graph.nodes.find(node => node.gateKind === "split" &&
    graph.nodes.some(source => source.id === node.busAdapter.nodeId && source.kind === "input"));
}

test("Focused view keeps every Split pin when only one input bit is visible", () => {
  const { visible, projected } = FocusedBus(`module t(input [3:0] a,output y,z);
    OP_BUF v(.A(a[0]),.Y(y)); OP_BUF x(.A(a[0]),.Y(z)); endmodule`);
  assert.deepEqual(visible.nodes.filter(node => node.kind === "input").map(node => node.label), ["a[0]"]);
  const split = InputSplit(projected);
  assert.ok(split);
  assert.equal(split.busWidth, 4);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
  const edges = projected.edges.filter(edge => edge.source === split.id);
  assert.ok(edges.some(edge => edge.target === "cell:v" && edge.sourcePin === "4"));
  assert.ok(edges.every(edge => edge.sourcePin === "4"));
  assert.equal(projected.nodes.find(node => node.id === split.busAdapter.nodeId).busWidth, 4);
});

test("Focused view retains declared positions for nonadjacent visible input bits", () => {
  const { visible, projected, full } = FocusedBus(`module t(input [3:0] a,output y);
    OP_AND u(.A(a[2]),.B(a[0]),.Y(y)); endmodule`);
  assert.deepEqual(visible.nodes.filter(node => node.kind === "input").map(node => node.label), ["a[2]", "a[0]"]);
  const split = InputSplit(projected);
  assert.ok(split);
  assert.equal(split.busWidth, 4);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
  const branches = projected.edges.filter(edge => edge.source === split.id);
  assert.deepEqual(branches.map(edge => [edge.sourcePin, edge.targetPin]).sort(), [["2", "A"], ["4", "B"]]);
  assert.ok(branches.every(edge => edge.sourceSequencePosition < split.busWidth));
  const reversed = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, full);
  assert.deepEqual(InputSplit(reversed).busAdapter, split.busAdapter);
});
