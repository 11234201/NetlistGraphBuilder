import assert from "node:assert/strict";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getExpressionSearchContribution, findExpressionNode } from "../../src/domains/netlist/expression_objects.js";
import { graphNodeToObjectRef, objectRefToNodeId } from "../../src/domains/netlist/graph_object_refs.js";
import { analyzeHierarchicalCone, buildModuleConnectivityTemplates, getOccurrenceConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { lowerAlwaysBlocks } from "../../src/netlist/always_graph.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { lowerGraphExpressions } from "../../src/netlist/expression_graph.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { searchDesignIndex } from "../../src/search/designSearch.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

const registers = graph => graph.nodes.filter(node => node.operatorInfo?.family === "DFF");
const templateRegisters = template => template.cells.filter(cell => cell.operatorInfo?.family === "DFF");
const port = (node, name) => node.operatorInfo.ports.find(item => item.name === name);
const parse = source => parseVerilog(source).modules[0];
const snapshot = value => JSON.stringify(value);

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freeze(item);
  return Object.freeze(value);
}

test("real graph lowering preserves one vector register, its full D/Q connections and immutable source IR", () => {
  const module = freeze(parse(`module vector_register(input clk,input [7:0] d,output reg [7:0] q);
    always @(posedge clk) q <= d;
  endmodule`));
  const before = snapshot(module), graph = buildSchematicGraph(module, { connectionMode: "bus" });
  const [dff] = registers(graph);
  assert.equal(registers(graph).length, 1);
  assert.equal(dff.kind, "cell");
  assert.equal(dff.operatorInfo.interfaceStatus, "verified");
  assert.equal(port(dff, "D").formalWidth, 8);
  assert.equal(port(dff, "Q").formalWidth, 8);
  assert.equal(port(dff, "CLK").formalWidth, 1);
  assert.ok(graph.edges.some(edge => edge.target === dff.id && /^D(?:\{|$)/.test(edge.targetPin)));
  assert.ok(graph.edges.some(edge => edge.source === dff.id && /^Q(?:\{|$)/.test(edge.sourcePin)));
  assert.ok(!graph.diagnostics.some(({ code }) => /unsupported|missing-driver|multiple-driver/.test(code)));
  assert.ok(graph.signalConnections);
  assert.equal(snapshot(module), before);
  assert.equal(module.cells.length, 0);
  assert.equal(module.assigns.length, 0);
});

test("a register D expression receives the target width through the shared expression lowering boundary", () => {
  const module = parse(`module product_register(input clk,input [7:0] a,b,output reg [15:0] q);
    always_ff @(posedge clk) q <= a * b;
  endmodule`);
  const graph = buildSchematicGraph(module, { connectionMode: "bus" });
  const [dff] = registers(graph), multiply = graph.nodes.find(node => node.operatorInfo?.family === "MUL");
  assert.ok(dff && multiply);
  assert.deepEqual([multiply.operatorInfo.selfWidth, multiply.operatorInfo.evaluationWidth, multiply.operatorInfo.connectionWidth], [8, 16, 16]);
  assert.deepEqual([port(dff, "D").formalWidth, port(dff, "Q").formalWidth], [16, 16]);
  assert.ok(graph.edges.some(edge => edge.source === multiply.id && edge.target === dff.id));
  assert.ok(!graph.diagnostics.some(({ code }) => /width-unknown|width-conflict|unsupported/.test(code)));
});

test("the shared expression budget discards every register and operator from a failed clocked process", () => {
  const module = freeze(parse(`module register_budget(input clk, input [3:0] a,b, output reg [3:0] q,r,s, output y);
    always @(posedge clk) begin q <= a + b; r <= a ^ b; end
    always @(posedge clk) s <= a;
    BUF u1(.A(a[0]),.Y(y));
  endmodule`));
  const before = snapshot(module), staged = lowerAlwaysBlocks(module).module;
  const result = lowerGraphExpressions(staged, { resolver: createModuleConnectionResolver(staged), maximumOperators: 1,
    resolveInput: (cell, pin) => cell.expressionOperator.ports.find(({ name }) => name === pin.pin) });
  assert.deepEqual(result.module.cells.map(({ instanceDisplayName }) => instanceDisplayName).sort(), ["s", "u1"]);
  assert.equal(result.module.nets.length, module.nets.length);
  assert.equal(result.module.assigns.length, module.assigns.length);
  assert.equal(result.diagnostics.length, 1);
  const [warning] = result.diagnostics;
  assert.equal(warning.operation, "netlist.always.resolve");
  assert.equal(warning.code, "always-lowering-budget");
  assert.equal(warning.reason, "expression-operator-budget");
  assert.equal(warning.rolledBack, true);
  assert.equal(warning.ownerSpan.line, 2);
  assert.ok(warning.groupId);
  assert.equal(snapshot(module), before);

  const preparedTargets = [];
  const lateFailure = lowerGraphExpressions(staged, { resolver: createModuleConnectionResolver(staged), maximumOperators: 4,
    resolveInput(cell, pin) {
      preparedTargets.push(cell.instanceDisplayName);
      const formal = cell.expressionOperator.ports.find(({ name }) => name === pin.pin);
      return cell.instanceDisplayName === "r" ? { ...formal, direction: "unknown" } : formal;
    } });
  assert.ok(preparedTargets.indexOf("q") >= 0 && preparedTargets.indexOf("q") < preparedTargets.indexOf("r"));
  assert.deepEqual(lateFailure.module.cells.map(({ instanceDisplayName }) => instanceDisplayName).sort(), ["s", "u1"]);
  assert.equal(lateFailure.module.nets.length, module.nets.length);
  assert.equal(lateFailure.module.assigns.length, module.assigns.length);
  assert.equal(lateFailure.diagnostics.length, 1);
  assert.equal(lateFailure.diagnostics[0].reason, "expression-pin-direction-unknown");
  assert.equal(lateFailure.diagnostics[0].groupId, warning.groupId);
  assert.equal(lateFailure.diagnostics[0].rolledBack, true);
});

test("async reset comparisons must distinguish both scalar bit patterns at Verilog comparison width", () => {
  for (const [declaration, condition] of [["input signed rst", "rst == 1"], ["input rst", "~rst == 1"]]) {
    const module = parse(`module reset_predicate(input clk,d, ${declaration}, output reg q);
      always @(posedge clk or posedge rst) if (${condition}) q <= 1'b0; else q <= d;
    endmodule`);
    const graph = buildSchematicGraph(module);
    assert.equal(registers(graph).length, 0, condition);
    const [warning] = graph.diagnostics.filter((entry) => entry.operation === "netlist.always.resolve");
    assert.equal(warning.code, "always-unsupported-sensitivity");
    assert.equal(warning.span.line, 2);
  }
  const graph = buildSchematicGraph(parse(`module valid_predicate(input clk,d, input signed rst, output reg q);
    always @(posedge clk or posedge rst) if (rst == 1'sb1) q <= 1'b0; else q <= d;
  endmodule`));
  const [dff] = registers(graph);
  assert.equal(dff?.operatorInfo.properties.resetPolarity.value, "active-high");
  assert.deepEqual(graph.diagnostics, []);
});

test("parameterized hierarchy templates lower each register occurrence with isolated widths and source identity", () => {
  const design = freeze(parseVerilog(`module sub #(parameter W=8)(input clk,input [W-1:0] d,output reg [W-1:0] q);
    always_ff @(posedge clk) q <= d;
  endmodule
  module top(input clk,input [3:0] d4,input [5:0] d6,output [3:0] q4,output [5:0] q6);
    sub #(.W(4)) u4(.clk(clk),.d(d4),.q(q4));
    sub #(.W(6)) u6(.clk(clk),.d(d6),.q(q6));
  endmodule`));
  const before = snapshot(design), templates = buildModuleConnectivityTemplates(design);
  const small = getOccurrenceConnectivityTemplate(templates, "top", ["u4"]);
  const large = getOccurrenceConnectivityTemplate(templates, "top", ["u6"]);
  const [dff4] = templateRegisters(small), [dff6] = templateRegisters(large);
  assert.equal(templateRegisters(small).length, 1);
  assert.equal(templateRegisters(large).length, 1);
  assert.deepEqual([port(dff4, "D").formalWidth, port(dff6, "D").formalWidth], [4, 6]);
  assert.deepEqual([port(dff4, "Q").formalWidth, port(dff6, "Q").formalWidth], [4, 6]);
  assert.ok(dff4.pins.every(pin => pin.directionVerified));
  assert.equal(dff4.childModuleName, null);
  // The default template keeps unsliced vectors compact. A bit root is a
  // separate, explicitly materialized query contract rather than an alias
  // invented for a net absent from that template.
  const result = analyzeHierarchicalCone(design, { rootModuleName: "top", occurrencePath: ["u4"], kind: "net", localId: "q" },
    { templates, direction: "fanin", faninDepth: 1 });
  assert.ok(result.nodes.some(node => node.operatorInfo?.family === "DFF"));
  assert.ok(result.nodes.some(node => !node.occurrencePath.length && node.localId === "d4"));
  assert.ok(!result.nodes.some(node => !node.occurrencePath.length && /^d6/.test(node.localId)));
  assert.equal(result.partial, false);
  const detailed = buildModuleConnectivityTemplates(design, { forceDetailedSignals: ["q", "d", "q4", "d4", "q6", "d6"] });
  const bit = analyzeHierarchicalCone(design, { rootModuleName: "top", occurrencePath: ["u4"], kind: "net", localId: "q[0]" },
    { templates: detailed, direction: "fanin", faninDepth: 1 });
  assert.ok(bit.nodes.some(node => node.operatorInfo?.family === "DFF"));
  assert.ok(bit.nodes.some(node => !node.occurrencePath.length && node.localId === "d4[0]"));
  assert.ok(!bit.nodes.some(node => !node.occurrencePath.length && /^d6/.test(node.localId)));
  assert.equal(bit.partial, false);
  assert.equal(snapshot(design), before);
});

test("register Inspector, expression ObjectRef and search expose the same RTL source and control evidence", () => {
  const graph = buildSchematicGraph(parse(`module inspect_register(input clk,rst_n,en,input [7:0] d,output logic [7:0] q);
    always_ff @(negedge clk or negedge rst_n) begin
      if (!rst_n) q <= 8'hA5;
      else if (en) q <= d;
    end
  endmodule`), { connectionMode: "bus" });
  const [dff] = registers(graph), before = snapshot(graph);
  const inspection = inspectGraphNode(graph, dff), overview = new Map(inspection.definitionPresentation.overview);
  const details = new Map(inspection.definitionRows);
  assert.equal(overview.get("Origin"), "RTL always_ff");
  assert.match(details.get("clockEdge"), /falling.*rtl-always/);
  assert.match(details.get("resetKind"), /async.*rtl-always/);
  assert.match(details.get("resetPolarity"), /active-low.*rtl-always/);
  assert.match(details.get("resetValue"), /8'hA5/);
  assert.match(details.get("Source"), /Line 3, column \d+/);
  assert.match(details.get("Process source"), /Line 2, column \d+/);
  const markup = renderObjectDetails(inspection);
  assert.match(markup, /RTL always_ff/);
  assert.match(markup, /active-low/);
  const context = { documentId: "rtl-document", unitId: graph.moduleName, side: "right", searchScope: 3 };
  const reference = graphNodeToObjectRef(dff, context);
  assert.equal(reference.kind, "expression");
  assert.equal(objectRefToNodeId(reference, graph), dff.id);
  assert.equal(findExpressionNode(graph, reference), dff);
  const contribution = getExpressionSearchContribution(graph, context);
  assert.equal(contribution.partial, false);
  const [entry] = contribution.entries.filter(item => item.objectRef.localId === reference.localId);
  assert.ok(entry);
  assert.equal(entry.side, "right");
  assert.equal(entry.searchScope, 3);
  assert.equal(entry.sourceSpan.line, 3);
  assert.equal(dff.operatorInfo.source.ownerSpan.line, 2);
  assert.ok(searchDesignIndex(contribution.entries, "DFF").some(item => item.objectRef.localId === reference.localId));
  assert.equal(snapshot(graph), before);
});

test("Show Path and Focused share the real DFF vertex and reliable D/Q connectivity", () => {
  const graph = buildSchematicGraph(parse(`module path_register(input clk,d,output reg q,output y);
    always @(posedge clk) q <= d;
    BUF u_output(.A(q),.Y(y));
  endmodule`));
  const [dff] = registers(graph), before = snapshot(graph);
  const path = queryNetlistView(graph, { mode: "whole", showPath: { enabled: true, starts: ["input:d"], ends: ["output:y"] } },
    { useFanoutHubs: false });
  assert.equal(path.path.status, "complete");
  assert.ok(path.path.nodeIds.has(dff.id));
  assert.ok(path.path.nodeIds.has("input:d"));
  assert.ok(path.path.nodeIds.has("output:y"));
  const focused = queryNetlistView(graph, { mode: "focused", rootNodeIds: [dff.id], faninDepth: 1, fanoutDepth: 1 },
    { useFanoutHubs: false });
  assert.ok(focused.visibleGraph.nodes.some(node => node.id === dff.id));
  assert.ok(focused.visibleGraph.nodes.some(node => node.id === "input:d"));
  assert.ok(focused.visibleGraph.nodes.some(node => node.id === "cell:u_output"));
  assert.equal(snapshot(graph), before);
});

function layoutSnapshot(graph) {
  const sorted = entries => entries.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  return { width: graph.width, height: graph.height,
    nodes: sorted(graph.nodes.map(({ id, x, y, width, height, ports }) => ({ id, x, y, width, height, ports }))),
    edges: sorted(graph.edges.map(({ id, source, target, sourcePin, targetPin, points }) => ({ id, source, target, sourcePin, targetPin, points }))) };
}

test("real RTL workspaces keep default AnchorLayered and explicit ELK deterministic across source and graph permutations", async t => {
  const blocks = ["always @(posedge clk) q <= d + e;", "always @(posedge clk) r <= d;"];
  const source = order => `module stable_registers(input clk,input [3:0] d,e,output reg [3:0] q,r); ${order.join("\n")} endmodule`;
  const original = parse(source(blocks)), reordered = parse("\n\n" + source([...blocks].reverse()));
  const providers = [getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
  for (const layoutProvider of providers) {
    await t.test(`selected provider: ${layoutProvider.id}`, async () => {
      const options = { layoutProvider, useFanoutHubs: false, presentationPolicy: { connectionMode: "bus", gateSymbolMode: "rectangle" } };
      const first = await buildModuleWorkspace({ ...options, module: original });
      const second = await buildModuleWorkspace({ ...options, module: reordered });
      assert.equal(registers(first.fullGraph).length, 2);
      assert.equal(first.scene.nodeCount, first.graph.nodes.length);
      assert.deepEqual(validateLayoutGraph(first.graph), []);
      assert.deepEqual(validateLayoutGraph(second.graph), []);
      assert.deepEqual(layoutSnapshot(second.graph), layoutSnapshot(first.graph));
      const permuted = { ...first.fullGraph, nodes: [...first.fullGraph.nodes].reverse(), edges: [...first.fullGraph.edges].reverse() };
      const third = await buildModuleWorkspace({ ...options, module: original, preparedFullGraph: permuted });
      assert.deepEqual(validateLayoutGraph(third.graph), []);
      assert.deepEqual(layoutSnapshot(third.graph), layoutSnapshot(first.graph));
    });
  }
});
