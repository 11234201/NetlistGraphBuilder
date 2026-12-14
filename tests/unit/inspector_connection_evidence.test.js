import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup, readNodeConnections } from "../../src/analysis/graphInspector.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const build = (text, connectionMode, options = {}) => {
  const { modules } = parseVerilog(text);
  return buildWorkspaceGraph(modules[0], { connectionMode, moduleLibrary: modules, ...options });
};
const cell = graph => graph.nodes.find(node => node.kind === "cell");
const inspectRange = (graph, signalId, left, right) => inspectGraphNet(graph, signalId,
  { signalRange: { signalId, left, right }, summarizeConnections: true });

test("folded outputs link both ends, retaining the original pin and the explicit assign when visible", () => {
  for (const mode of ["bus", "bits"]) {
    for (const [source, netName] of [
      ["module t(input a,output y);wire n; BUF u(.A(a),.Y(n));assign y=n;endmodule", "y"],
      ["module t(input [3:0] a,b,output same);assign same=a==b;endmodule", "same"]
    ]) {
      const graph = build(source, mode);
      const before = structuredClone(graph);
      const row = inspectGraphNode(graph, cell(graph)).connections.find(row => row.rawPin === "Y");
      assert.equal(row.netTarget.name, netName);
      assert.equal(row.netTarget.label, netName);
      assert.notEqual(row.originalNetTarget.name, netName);
      assert.equal(row.peerTargets[0].id, "output:" + netName);
      const peer = inspectGraphNet(graph, netName).connections.find(row => row.pin === "driver").peerTargets[0];
      assert.equal(peer.id, cell(graph).id);
      assert.equal(peer.terminalId, "Y");
      assert.deepEqual(graph, before);
      const visible = build(source, mode, { showAliases: true });
      const direct = inspectGraphNode(visible, cell(visible)).connections.find(row => row.rawPin === "Y");
      assert.ok(visible.nodes.some(node => node.kind === "assign" && node.id === direct.peerTargets[0].id));
      assert.equal(direct.originalNetTarget, undefined);
    }
  }
});

test("folded chains follow only the witnessed pin and preserve several downstream names", () => {
  const graph = build(`module t(input a,output y,z); wire n,x;
    BUF u(.A(a),.Y(n)); assign x=n; assign y=x; assign z=x; endmodule`, "bus");
  assert.ok(graph.collapsedAliasParents);
  const u = cell(graph);
  const other = { ...graph.edges.find(edge => edge.net === "y"), net: "unrelated", target: "cell:other",
    collapsedAliasHead: undefined };
  const full = { ...graph, edges: [...graph.edges, other], nodes: [...graph.nodes, { id: other.target, label: "other" }] };
  const row = inspectGraphNode(full, u).connections.find(row => row.rawPin === "Y");
  assert.deepEqual(row.netTargets.map(target => target.name), ["y", "z"]);
  assert.deepEqual(row.peerTargets.map(target => target.id).sort(), ["output:y", "output:z"]);
});

test("the same physical slot can carry a folded and an unrelated direct net, even when their labels coincide", () => {
  const node = { id: "c", label: "u", kind: "cell", ref: { pins: [{ pin: "Y" }] },
    pinEndpoints: [{ pin: "Y", rawPin: "Y", name: "n" }, { pin: "Y", rawPin: "Y", name: "y" }] };
  const graph = { nodes: [node, { id: "left", label: "v" }, { id: "right", label: "v" }],
    aliases: [{ nodeId: "alias", lhs: "y", rhs: "n" }],
    edges: [
      { source: "c", sourcePin: "Y", net: "y", target: "left", targetPin: "A", collapsedAliasNodeIds: ["alias"] },
      { source: "c", sourcePin: "Y", net: "y", target: "right", targetPin: "A" }
    ] };
  for (const edges of [graph.edges, graph.edges.toReversed()]) {
    const { connections } = readNodeConnections({ ...graph, edges }, node);
    assert.deepEqual(connections.map(row => [row.net, row.peerTargets.map(peer => peer.id)]),
      [["n", ["left"]], ["y", ["right"]]]);
  }
});

test("folded input port groups and their bit nodes agree on visible wire targets", () => {
  for (const mode of ["bus", "bits"]) {
    const graph = build("module t(input [3:0] a,output [3:0] y); assign y=a; endmodule", mode);
    const group = inspectGraphPortGroup(graph, "a", "input");
    const inputs = graph.nodes.filter(node => node.kind === "input");
    assert.deepEqual(group.connections, inputs.flatMap(node => readNodeConnections(graph, node).connections));
    assert.deepEqual(group.connections.map(row => row.netTarget.name), mode === "bus" ? ["y"] : ["y[3]", "y[2]", "y[1]", "y[0]"]);
  }
});

test("intersections, repeated uses, slots and exact bit targets remain distinct on both display modes", () => {
  for (const mode of ["bus", "bits"]) for (const part of ["2:1", "7:6"]) {
    const graph = build(`module t(input [7:0] a, output [3:0] y);
      BUF u(.A({a[7:6],a[${part}]}),.Y(y)); endmodule`, mode);
    const result = inspectRange(graph, "a", 7, 0);
    assert.deepEqual(inspectGraphNet(graph, "a[7:0]").connections, result.connections);
    assert.deepEqual(inspectGraphNet(graph, "unconnected").connections, []);
    const loads = result.connections.filter(row => row.pin === "load");
    assert.deepEqual(loads.map(row => row.net), ["a[7:6]", `a[${part}]`]);
    assert.deepEqual(loads.map(row => row.netTarget.name), loads.map(row => row.net));
    assert.deepEqual(loads.map(row => row.selectedRange), [result.signalRange, result.signalRange]);
    assert.deepEqual(loads.map(row => row.rawPin), ["A", "A"]);
    assert.deepEqual(loads.flatMap(row => row.peerTargets.map(peer => peer.terminalId)), ["A{3}", "A{2}", "A{1}", "A{0}"]);
    assert.deepEqual(loads.flatMap(row => row.peerTargets.map(peer => peer.signalRange.left)),
      part === "2:1" ? [7, 6, 2, 1] : [7, 6, 7, 6]);
    assert.deepEqual(loads.map(row => row.sourceRange.left), [0, 2]);
    const cellRows = inspectGraphNode(graph, cell(graph)).connections.filter(row => row.rawPin === "A");
    assert.deepEqual(cellRows.map(row => row.sequenceIndex), [0, 1, 2, 3]);
    assert.deepEqual(cellRows.map(row => row.terminalId), ["A{3}", "A{2}", "A{1}", "A{0}"]);
  }
});

test("continuous rows prove their own coverage and retain original slots and source indices", () => {
  const graph = build("module t(input [0:3] a,output [3:0] y); BUF u(.A({a[0:1],a[2:3]}),.Y(y)); endmodule", "bits");
  const result = inspectRange(graph, "a", 0, 3);
  const [driver, load] = result.connectionSummaries;
  for (const row of [driver, load]) {
    assert.deepEqual(row.requestedRange, { left: 0, right: 3 });
    assert.equal(row.proof.kind, "continuous");
    assert.deepEqual(row.sourceRows.map(index => result.connections[index].pin), row.sourceRows.map(() => row.pin));
    assert.deepEqual(row.bitDetails.map(record => record.netTarget.signalRange.left), [0, 1, 2, 3]);
  }
  assert.deepEqual(load.sourceRows, [4, 5]);
  assert.deepEqual(load.bitDetails.map(row => row.peerTargets[0].terminalId), ["A{3}", "A{2}", "A{1}", "A{0}"]);
  assert.equal(load.peerTargets[0].terminalId, "A");
});

test("canonical ranges and source pins remain distinct from escaped display text", () => {
  const graph = build(`module t(input [3:0] \\a/0 ,output [3:0] y);
    custom u(.\\I/p (\\a/0 ),.Y(y)); endmodule`, "bits");
  const inspection = inspectGraphNode(graph, cell(graph));
  assert.equal(inspection.pinSignals[0].rawPin, "I/p");
  assert.equal(inspection.connections[0].rawPin, "I/p");
  const result = inspectRange(graph, "a/0", 3, 0);
  const row = result.connections.find(row => row.pin === "load");
  assert.equal(row.netTarget.name, "a/0[3:0]");
  assert.equal(row.netTarget.label, "\\a/0 [3:0]");
  assert.equal(row.endpoint.rawPin, "I/p");
});

test("partial compact slots and repeated mappings carry no invented terminal proof", () => {
  const compact = build("module t(input [7:0] a,output [7:0] y); BUF u(.A(a),.Y(y)); endmodule", "bits",
    { maximumMaterializedBits: 0 });
  const result = inspectRange(compact, "a", 3, 0);
  const row = result.connections.find(row => row.pin === "load");
  assert.equal(row.proof.kind, "boundary");
  assert.equal(row.peerTargets[0].terminalId, undefined);
  assert.equal(row.netTarget.name, "a[3:0]");
  assert.equal(result.connectionSummaries, undefined);
  const repeated = build("module t(input [3:0] a,output [7:0] y); BUF u(.A({2{a}}),.Y(y)); endmodule", "bus");
  const load = inspectRange(repeated, "a", 3, 0).connections.find(row => row.pin === "load");
  assert.equal(load.proof.repeat.count, 2);
  assert.equal(load.peerTargets[0].terminalId, undefined);
});
