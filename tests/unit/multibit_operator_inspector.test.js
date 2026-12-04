import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildCellIndex } from "../../src/timing/timing_matches.js";
import { missingCellTimingDetails } from "../../src/timing/timing_diagnostics.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

const graphFor = (text) => buildSchematicGraph(parseVerilog(text).modules[0]);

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
  assert.match(renderObjectDetails(inspection), /LT · &lt;/);
  assert.equal(buildCellIndex(graph.nodes).byNodeId.has(node.id), false);
  assert.equal(missingCellTimingDetails(node, { diagnostics: { targetModule: "top" } }), null);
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
