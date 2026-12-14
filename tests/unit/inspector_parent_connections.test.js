import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup } from "../../src/analysis/graphInspector.js";
import { buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { withInspectorParentBindings } from "../../src/domains/netlist/inspector_parent_bindings.js";
import { findGraphNetEdges } from "../../src/domains/netlist/graph_object_refs.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph, selectWorkspaceGraphView } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function fixture(source, connectionMode, instance = "c", options = {}) {
  const design = parseVerilog(source), currentModule = design.modules.find(module => module.name === "child");
  const raw = { design, currentModule, rootModuleName: "top", occurrencePath: [instance] };
  const graph = buildWorkspaceGraph(currentModule, { moduleLibrary: design.modules, connectionMode,
    occurrenceRootModuleName: raw.rootModuleName, occurrencePath: raw.occurrencePath });
  const node = graph.nodes.find(item => item.ref?.instance === "u");
  const hierarchyContext = withInspectorParentBindings(raw, options);
  return { graph, node, raw, hierarchyContext };
}

const sample = `module top(input [3:0] a,output [3:0] b);
  child c(.q({a[3:2],a[1:0]}),.y(b)); endmodule
  module child(input [3:0] q,output [3:0] y); BUF u(.A(q),.Y(y)); endmodule`;

function pairs(inspection) {
  return inspection.hierarchyConnections.filter(row => row.boundary.startsWith("child.q"))
    .map(row => [row.boundary, row.target?.name]);
}

test("cell, port group, net and selected range use the same occurrence binding in Buses and Bits", () => {
  for (const connectionMode of ["bus", "bits"]) {
    const { graph, node, hierarchyContext, raw } = fixture(sample, connectionMode);
    const before = structuredClone(raw.design);
    const expected = [3, 2, 1, 0].map(bit => [`child.q[${bit}]`, `a[${bit}]`]);
    for (const context of [hierarchyContext, raw]) {
      const options = { hierarchyContext: context };
      assert.deepEqual(pairs(inspectGraphNode(graph, node, options)), expected);
      assert.deepEqual(pairs(inspectGraphPortGroup(graph, "q", "input", options)), expected);
      assert.deepEqual(pairs(inspectGraphNet(graph, "q", options)), expected);
      assert.deepEqual(pairs(inspectGraphNet(graph, "q[2:1]", { ...options,
        signalRange: { signalId: "q", left: 2, right: 1 } })), expected.slice(1, 3));
    }
    assert.deepEqual(raw.design, before);
  }
});

test("parameterized reversed ports and distinct occurrences keep their own parent labels and identities", () => {
  const source = `module top(input [7:4] a,b);
    child #(.W(4)) \\c/1 (.q({a[5:4],a[7:6]}));
    child #(.W(4)) c(.q(b)); endmodule
    module child #(parameter W=2)(input [0:W-1] q); BUF u(.A(q)); endmodule`;
  for (const connectionMode of ["bus", "bits"]) {
    const first = fixture(source, connectionMode, "c/1");
    const templates = buildModuleConnectivityTemplates(first.raw.design);
    const inspect = (instance, left, right) => inspectGraphNet(first.graph, "q", {
      hierarchyContext: withInspectorParentBindings({ ...first.raw, occurrencePath: [instance] }, { readTemplates: () => templates }),
      signalRange: { signalId: "q", left, right }
    });
    const firstRows = inspect("c/1", 0, 3);
    assert.deepEqual(pairs(firstRows), [5, 4, 7, 6].map((bit, i) => [`child.q[${i}]`, `a[${bit}]`]));
    const other = inspect("c", 1, 1);
    assert.deepEqual(pairs(other), [["child.q[1]", "b[6]"]]);
    assert.deepEqual(other.hierarchyConnections[0].target.occurrencePath, []);
    assert.deepEqual(inspect("missing", 1, 1).hierarchyConnections, []);
  }
});

test("compact opposite declarations retain exact bit and slice targets in the parent's Focused view", () => {
  const source = `module top(input [3:0] a, output [3:0] b); child c(.q(a), .y(b)); endmodule
    module child(input [0:3] q, output [3:0] y); BUF u(.A(q),.Y(y)); endmodule`;
  for (const connectionMode of ["bus", "bits"]) {
    const { graph, hierarchyContext, raw, node } = fixture(source, connectionMode);
    const parent = buildWorkspaceGraph(raw.design.modules[0], { moduleLibrary: raw.design.modules, connectionMode });
    if (connectionMode === "bits") {
      assert.deepEqual(pairs(inspectGraphNode(graph, node, { hierarchyContext })),
        [3, 2, 1, 0].map((bit, i) => [`child.q[${i}]`, `a[${bit}]`]));
    }
    for (const [left, right, name] of [[3, 3, "a[0]"], [1, 2, "a[2:1]"]]) {
      const result = inspectGraphNet(graph, "q", { hierarchyContext, signalRange: { signalId: "q", left, right } });
      const [row] = result.hierarchyConnections;
      assert.equal(row.target.name, name);
      assert.equal(row.target.label, "top." + name);
      const focused = selectWorkspaceGraphView(parent, { viewMode: "focused", rootNetIds: [row.target.name],
        faninDepth: 1, fanoutDepth: 1 });
      const displayed = connectionMode === "bus" ? projectNetlistBuses(focused, parent) : focused;
      assert.ok(findGraphNetEdges(displayed, row.target.name).some(edge => edge.target === "cell:c"));
    }
  }
});

test("incompatible widths do not guess a parent bit or expose a navigation target", () => {
  const { graph, node, hierarchyContext } = fixture(sample.replace("{a[3:2],a[1:0]}", "a[2:1]"), "bits");
  const inspection = inspectGraphNode(graph, node, { hierarchyContext });
  const unresolved = inspection.hierarchyConnections.filter(row => row.boundary.startsWith("child.q"));
  assert.ok(unresolved.length);
  assert.ok(unresolved.every(row => !row.target && row.reason === "Unresolved parent binding"));
  assert.ok(inspection.hierarchyConnections.some(row => row.boundary.startsWith("child.y") && row.target));
});

test("root inspection does not read templates and a failed parent lookup preserves the local evidence", () => {
  const error = new Error("template failed", { cause: new Error("source unavailable") });
  const failures = [];
  const options = { readTemplates() { throw error; }, onFailure: original => failures.push(original) };
  const { graph, node, raw, hierarchyContext } = fixture(sample, "bus", "c", options);
  const root = withInspectorParentBindings({ ...raw, occurrencePath: [] }, options);
  assert.deepEqual(inspectGraphNode(graph, node, { hierarchyContext: root }).hierarchyConnections, []);
  assert.deepEqual(failures, []);
  const result = inspectGraphNode(graph, node, { hierarchyContext });
  assert.deepEqual(result.hierarchyConnections, []);
  assert.ok(result.connections.some(row => row.pin === "A"));
  assert.deepEqual(failures, [error]);
  assert.equal(failures[0], error);
  const cancelled = withInspectorParentBindings(raw, { ...options, readTemplates() {
    throw Object.assign(new Error("cancelled"), { name: "AbortError" });
  } });
  assert.deepEqual(inspectGraphNode(graph, node, { hierarchyContext: cancelled }).hierarchyConnections, []);
  assert.equal(failures.length, 1);
  const retry = withInspectorParentBindings(raw, { onSuccess: () => failures.length = 0 });
  assert.ok(inspectGraphNode(graph, node, { hierarchyContext: retry }).hierarchyConnections.length);
  assert.deepEqual(failures, []);
});
