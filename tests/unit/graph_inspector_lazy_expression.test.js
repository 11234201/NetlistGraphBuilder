import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

test("ordinary cell-net inspection keeps interval facts lazy until a range is requested", () => {
  for (const body of ["BUF u(.A(a),.Y(y));", "assign y=a;"]) for (const showAliases of [false, true]) {
    const module = parseVerilog(`module top(input [7:0] a,output [7:0] y); ${body} endmodule`).modules[0];
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases });
    const facts = graph.signalConnections;
    let reads = 0;
    Object.defineProperty(graph, "signalConnections", { get() { reads++; return facts; } });
    const inspection = inspectGraphNet(graph, "y");
    assert.equal(inspection.definitionPresentation, undefined);
    assert.ok(inspection.connections.some(row => row.direction === "output"));
    assert.equal(reads, 0);
    const ranged = inspectGraphNet(graph, "y", { signalRange: { signalId: "y", left: 7, right: 0 } });
    assert.ok(ranged.connections.some(row => row.direction === "output"));
    assert.ok(reads > 0);
  }
});

test("a whole bus assembled from expressions exposes the driver targets advertised by its summary", () => {
  const module = parseVerilog(`module top(input [3:0] a,b,c,d, output [7:0] y);
    assign y[7:4]=a+b; assign y[3:0]=c-d; endmodule`).modules[0];
  for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases });
    const inspection = inspectGraphNet(graph, "y");
    assert.equal(new Map(inspection.definitionPresentation.overview).get("Expression drivers"), 2);
    const driverIds = inspection.connections.filter(row => row.direction === "output")
      .flatMap(row => row.peerTargets).map(target => target.id);
    for (const node of graph.nodes.filter(node => node.operatorInfo?.origin === "expression")) {
      assert.ok(driverIds.includes(node.id), node.id);
    }
  }
});
