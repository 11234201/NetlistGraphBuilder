import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { inspectOperatorEvidence } from "../../src/analysis/operator_inspection.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildCellIndex } from "../../src/timing/timing_matches.js";
import { missingCellTimingDetails } from "../../src/timing/timing_diagnostics.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

const graphFor = (text, options) => buildSchematicGraph(parseVerilog(text).modules[0], options);

test("Inspector reports expression width provenance, casts and source using escaped markup", () => {
  const graph = graphFor("module top(input [7:0] a,b,output [8:0] y); assign y=$signed(a) < $signed(b); endmodule");
  const node = graph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "LT");
  const inspection = inspectGraphNode(graph, node);
  const rows = new Map(inspection.definitionRows);
  assert.equal(new Map(inspection.summary).get("Kind"), "expression");
  assert.match(rows.get("Widths"), /self 1-bit.*evaluation 1-bit.*connection 9-bit/);
  assert.match(rows.get("Pin A"), /explicit cast/);
  assert.match(rows.get("Result conversion"), /zero-extend.*1-bit → 9-bit/);
  assert.match(rows.get("Source"), /Line 1, column \d+/);
  const overview = new Map(inspection.definitionPresentation.overview);
  assert.match(overview.get("Type"), /self 1-bit.*evaluation 1-bit.*connection 9-bit/);
  assert.match(overview.get("Result conversion"), /zero-extend.*1-bit → 9-bit/);
  assert.equal(overview.has("Y conversion"), false);
  assert.match(renderObjectDetails(inspection), /LT · &lt;/);
  assert.equal(buildCellIndex(graph.nodes).byNodeId.has(node.id), false);
  assert.equal(missingCellTimingDetails(node, { diagnostics: { targetModule: "top" } }), null);
});

test("the MUL fixture exposes four useful definition rows and retains all inference evidence", () => {
  const graph = graphFor(readFileSync(new URL("../fixtures/multibit/10_attr_escape.v", import.meta.url), "utf8"));
  const node = graph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "MUL");
  const inspection = inspectGraphNode(graph, node);
  assert.deepEqual(inspection.definitionPresentation.overview, [
    ["Expression", "a[0:7] * b[7:0]"], ["Target", String.raw`\w[0] [7:0]`],
    ["Type", "8-bit unsigned"], ["Source", "Line 12, column 26"]
  ]);
  assert.equal(inspection.definitionRows.length, 16);
  assert.deepEqual(inspection.definitionPresentation.details, inspection.definitionRows);
  assert.equal(inspection.definitionAdditional.length, 12);
  const additional = new Map(inspection.definitionAdditional);
  assert.match(additional.get("Widths"), /self 8-bit.*evaluation 8-bit.*connection 8-bit/);
  assert.match(additional.get("Signedness"), /Verilog operator rule/);
  const markup = renderObjectDetails(inspection);
  assert.match(markup, /<details data-inspector-inference-details><summary>Inference details<\/summary>/);
  assert.match(markup, /<dt>Profile<\/dt><dd><code>verilog\.integral-expression\.v1/);
  assert.match(markup, /<dt>Pin A<\/dt>/);
});

test("definition summary shows unverified operator status and points to further diagnostics", () => {
  const cellConfig = parseCellConfig(readFileSync(new URL("../fixtures/multibit/01_vector_mux_cell_config.json", import.meta.url), "utf8"));
  const graph = graphFor("module top(input [1:0] a,s,input b,output [1:0] y); OP_MUX u_mismatch(.A(a),.B(b),.S(s),.Y(y)); endmodule", { cellConfig });
  const node = graph.nodes.find(({ ref }) => ref?.instance === "u_mismatch");
  const inspection = inspectGraphNode(graph, node);
  const { overview, details } = inspection.definitionPresentation;
  const summary = new Map(overview);
  assert.equal(summary.get("Interface"), "mismatch");
  assert.equal(summary.get("Width status"), "conflict");
  assert.match(summary.get("Diagnostic"), /vector-interface-mismatch.*equal-width-required.*more in details/);
  assert.deepEqual(details, inspection.definitionRows);
  assert.ok(details.some(([label]) => label === "Pin A"));
  assert.ok(details.some(([label, message]) => label === "Diagnostic" && message.includes("width-constraint-conflict")));
});

test("simple gate inference remains in the summary without a duplicate attributes section", () => {
  const graph = graphFor("module top(input a,output y); BUF u (.A(a),.Y(y)); endmodule");
  const inspection = inspectGraphNode(graph, graph.nodes.find(({ id }) => id === "cell:u"));
  assert.ok(inspection.definitionRows.some(([label]) => label === "Inference"));
  assert.deepEqual(inspection.definitionPresentation, { overview: [], details: [] });
  assert.doesNotMatch(renderObjectDetails(inspection), /Definition &amp; inference/);
});

test("the overview presents a matching family and symbol once while complete properties stay compatible", () => {
  const operator = { family: "DFF", symbol: "DFF", interfaceStatus: "verified", widthStatus: "known" };
  const { overview, details, additional } = inspectOperatorEvidence(operator);
  assert.equal(new Map(overview).get("Operator"), "DFF");
  assert.equal(new Map(details).get("Operator"), "DFF · DFF");
  assert.equal(new Map(additional).has("Operator"), false);
});

test("Golden v5 disregards geometry and properties of all identical expression occurrences", () => {
  const graph = graphFor("module top(input a,b,output y); assign y=a+b; assign y=a+b; endmodule");
  const expression = graph.nodes.filter(({ operatorInfo }) => operatorInfo?.origin === "expression");
  assert.equal(expression.length, 2);
  assert.ok(expression.every(({ operatorInfo }) => operatorInfo.source.ambiguousOccurrence));
  const positioned = { ...graph, nodes: graph.nodes.map((node, index) => ({ ...node, x: index * 100, y: 0, width: 90, height: 45 })) };
  const properties = Object.fromEntries(expression.map(({ id }) => [id, { label: "saved label" }]));
  const golden = createLayoutGolden(positioned, { layoutOptions: {
    display: { presentationPolicy: { connectionMode: "bus" } }, graphOverrides: { nodeProperties: properties }
  } });
  const restored = getLayoutGoldenState(JSON.stringify(golden));
  assert.equal(restored.skippedAmbiguousGeometry, 2);
  assert.equal(golden.nodes.filter(({ stableGeometry }) => stableGeometry === false).length, 2);
  assert.ok(expression.every(({ id }) => !restored.nodePositions.has(id) && !restored.nodeSizes.has(id) && !restored.graphOverrides.nodeProperties[id]));
  assert.ok(restored.nodePositions.has("input:a"));
});

test("bus fanout through a visible alias keeps one physical routing group", () => {
  const text = readFileSync(new URL("../fixtures/multibit/02_arith_expr.v", import.meta.url), "utf8");
  const graph = buildWorkspaceGraph(parseVerilog(text).modules[0]);
  const displayed = projectNetlistBuses(applyWorkspaceGraphTransforms(graph));
  const add = displayed.nodes.find(({ operatorInfo }) => operatorInfo?.family === "ADD");
  const wires = displayed.edges.filter(({ source, busWidth }) => source === add.id && busWidth === 35);
  assert.equal(wires.length, 2);
  assert.deepEqual(wires.map(({ signalSpan }) => signalSpan.signalId).sort(), ["O1", "w_add"]);
  assert.equal(wires[0].routingNet, wires[1].routingNet);
});
