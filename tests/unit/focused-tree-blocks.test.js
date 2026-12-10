import assert from "node:assert/strict";
import test from "node:test";
import { buildFocusedFaninTreeBlocks } from "../../src/layout/layered/focusedTreeBlocks.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";

function fixture() {
  const nodes = [
    { id: "root", kind: "cell", isFocusedRoot: true, level: 3, y: 100 },
    { id: "a", kind: "cell", level: 2, y: 0 },
    { id: "b", kind: "cell", level: 2, y: 200 },
    { id: "a-leaf", kind: "cell", level: 1, y: 0 },
    { id: "shared", kind: "cell", level: 1, y: 100 },
    { id: "b-leaf", kind: "cell", level: 1, y: 200 }
  ];
  const edges = [
    { id: "ar", source: "a", target: "root" },
    { id: "br", source: "b", target: "root" },
    { id: "aa", source: "a-leaf", target: "a" },
    { id: "sa", source: "shared", target: "a" },
    { id: "sb", source: "shared", target: "b" },
    { id: "bb", source: "b-leaf", target: "b" }
  ];
  return { nodes, edges };
}

const memberships = result => result.entries.map(({ nodeId, ownerIds, shared }) => ({ nodeId, ownerIds, shared }));

test("Focused membership retains shared leaves once with all owners", () => {
  const { nodes, edges } = fixture();
  const result = buildFocusedFaninTreeBlocks(nodes, edges);
  assert.equal(result.rootId, "root");
  assert.deepEqual(result.branchRootIds, ["a", "b"]);
  assert.deepEqual(memberships(result), [
    { nodeId: "a", ownerIds: ["a"], shared: false },
    { nodeId: "a-leaf", ownerIds: ["a"], shared: false },
    { nodeId: "b", ownerIds: ["b"], shared: false },
    { nodeId: "b-leaf", ownerIds: ["b"], shared: false },
    { nodeId: "shared", ownerIds: ["a", "b"], shared: true }
  ]);
  assert.equal(result.membershipByNodeId.get("shared"), result.entries.at(-1));
});

test("Focused membership is invariant to node/edge order and duplicate connections", () => {
  const { nodes, edges } = fixture();
  const expected = buildFocusedFaninTreeBlocks(nodes, edges);
  const actual = buildFocusedFaninTreeBlocks(nodes.toReversed(), [...edges.toReversed(), edges[0]]);
  assert.deepEqual(actual, expected);
});

test("Focused membership keeps its input geometry and topology unchanged", () => {
  const graph = immutableSnapshot(fixture());
  const before = structuredClone(fixture());
  const result = buildFocusedFaninTreeBlocks(graph.nodes, graph.edges);
  assert.deepEqual(graph, before);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.branchRootIds));
  assert.ok(Object.isFrozen(result.entries));
  assert.throws(() => result.entries[0].ownerIds.push("other"), TypeError);
});

test("Focused membership bounds cyclic reachability and ignores missing endpoints and root self-loops", () => {
  const { nodes, edges } = fixture();
  const result = buildFocusedFaninTreeBlocks(nodes, [...edges,
    { source: "a", target: "a-leaf" }, { source: "root", target: "root" },
    { source: "missing", target: "a" }, { source: "a", target: "missing" }
  ]);
  assert.equal(result.entries.length, 5);
  assert.equal(result.membershipByNodeId.has("missing"), false);
  assert.equal(result.membershipByNodeId.has("root"), false);
  assert.deepEqual(result.membershipByNodeId.get("a-leaf").ownerIds, ["a"]);
  assert.deepEqual(result.membershipByNodeId.get("shared").ownerIds, ["a", "b"]);
});

test("Focused membership is empty without exactly one focused cell root", () => {
  const { nodes, edges } = fixture();
  for (const candidates of [[], nodes.map(node => ({ ...node, isFocusedRoot: false })),
    nodes.map(node => ({ ...node, isFocusedRoot: ["root", "a"].includes(node.id) })),
    nodes.map(node => node.id === "root" ? { ...node, kind: "focus-output" } : node)]) {
    const result = buildFocusedFaninTreeBlocks(candidates, edges);
    assert.equal(result.rootId, null);
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.branchRootIds, []);
    assert.equal(result.membershipByNodeId.size, 0);
  }
});

test("real Netlist measurement carries deterministic Focused order groups without changing source", () => {
  const module = parseVerilog(`module top(input a,b,output y);
    wire s,l,r;
    AND2 shared(.A(a),.B(b),.Y(s));
    BUF left(.A(s),.Y(l)); INV right(.A(s),.Y(r));
    AND2 root(.A(l),.B(r),.Y(y));
  endmodule`).modules[0];
  const full = buildWorkspaceGraph(module);
  const graph = { ...full, nodes: full.nodes.map(node => ({ ...node, isFocusedRoot: node.id === "cell:root" })) };
  const before = structuredClone(graph);
  const measured = measureNetlistGraph(graph, { focusedOrderGroups: true });
  assert.deepEqual(measured.measurements.orderGroups.find(entry => entry.nodeId === "cell:shared").ownerIds,
    ["cell:left", "cell:right"]);
  assert.ok(Object.isFrozen(measured.measurements.orderGroups));
  const permuted = measureNetlistGraph({ ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() },
    { focusedOrderGroups: true });
  assert.deepEqual(permuted.measurements.orderGroups, measured.measurements.orderGroups);
  assert.deepEqual(measureNetlistGraph(graph).measurements.orderGroups, []);
  assert.deepEqual(graph, before);
});
