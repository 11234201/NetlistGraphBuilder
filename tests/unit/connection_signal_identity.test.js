import assert from "node:assert/strict";
import test from "node:test";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const expression = (graph, output) => graph.nodes.find(node => node.operatorInfo?.source?.target === output);

function firstOperand(graph, output) {
  const node = expression(graph, output);
  assert.ok(node, output);
  const edge = graph.edges.find(edge => edge.target === node.id && edge.targetPin === "A");
  assert.ok(edge, output);
  return { edge, driver: graph.nodes.find(candidate => candidate.id === edge.source) };
}

test("an implicit escaped signal is distinct from a vector bit and an existing qualified-looking root", () => {
  const module = parseVerilog(String.raw`module t(input [1:0] a, input b, output y,z,k);
    assign y=a[0]^b; assign z=\a[0] ^ b; assign k=\\a[0] ^ b;
  endmodule`).modules[0];
  assert.ok(!module.nets.some(net => net.name.endsWith("a[0]")));
  const before = structuredClone(module);

  for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { showAliases });
    const bit = firstOperand(graph, "y"), escaped = firstOperand(graph, "z"), second = firstOperand(graph, "k");
    assert.equal(bit.driver.kind, "input");
    assert.equal(bit.edge.net, "a[0]");
    assert.equal(escaped.driver.kind, "implicit");
    assert.equal(second.driver.kind, "implicit");
    assert.equal(escaped.edge.label, String.raw`\a[0]`);
    assert.equal(second.edge.label, String.raw`\\a[0]`);
    assert.equal(new Set([bit.edge.net, escaped.edge.net, second.edge.net]).size, 3);
    assert.equal(graph.signalConnections.signalIds["a[0]"], escaped.edge.net);
    assert.equal(graph.signalConnections.signalIds[String.raw`\a[0]`], second.edge.net);

    const query = getSignalConnectionQuery(graph);
    const loadNodes = range => query.queryLoads(range).matches.map(match => match.endpoint.nodeId);
    assert.deepEqual(loadNodes({ signalId: "a", left: 0, right: 0 }), [expression(graph, "y").id]);
    assert.deepEqual(loadNodes({ signalId: escaped.edge.net, left: 0, right: 0 }), [expression(graph, "z").id]);
  }
  assert.deepEqual(module, before);
});

test("an implicit escaped signal is distinct from an explicitly connected logic literal", () => {
  const module = parseVerilog(String.raw`module t(input b, output y,z);
    assign y=1'b0 ^ b; assign z=\1'b0 ^ b;
  endmodule`).modules[0];
  assert.ok(!module.nets.some(net => net.name === "1'b0"));

  for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { showAliases });
    const literal = firstOperand(graph, "y"), escaped = firstOperand(graph, "z");
    assert.equal(literal.driver.kind, "constant");
    assert.equal(literal.edge.net, "1'b0");
    assert.equal(escaped.driver.kind, "implicit");
    assert.equal(escaped.edge.label, String.raw`\1'b0`);
    assert.notEqual(escaped.edge.net, literal.edge.net);
  }
});

test("a literal materialized from a wider sequence does not drive an implicit escaped signal", () => {
  const module = parseVerilog(String.raw`module t(input b, output [1:0] y, output z);
    assign y={2'b00}; assign z=\1'b0 ^ b;
  endmodule`).modules[0];
  assert.ok(!module.nets.some(net => net.name === "1'b0"));

  const graph = buildWorkspaceGraph(module, { showAliases: false });
  const escaped = firstOperand(graph, "z");
  assert.ok(graph.nodes.some(node => node.kind === "constant" && node.ref?.name === "1'b0"));
  assert.equal(escaped.driver.kind, "implicit");
  assert.equal(escaped.edge.label, String.raw`\1'b0`);
  assert.notEqual(escaped.edge.net, "1'b0");
});

test("bare and selected parameter pin constants do not drive escaped nets with the same spelling", () => {
  for (const [range, operand, literal] of [["0:0", "P", "1'd0"], ["1:0", "P[0]", "(2'd0)[0:0]"]]) {
    const module = parseVerilog(`module t(output y,z);
      localparam [${range}] P=2'b00;
      BUF_X1 u0(.A(${operand}),.Z(y)); BUF_X1 u1(.A(\\${literal} ),.Z(z));
    endmodule`).modules[0];
    const graph = buildWorkspaceGraph(module, { showAliases: false });
    const readInput = id => graph.edges.find(edge => edge.target === id && edge.targetPin === "A");
    const parameter = readInput("cell:u0"), escaped = readInput("cell:u1");
    assert.equal(graph.nodes.find(node => node.id === parameter.source)?.kind, "constant", operand);
    assert.equal(parameter.net, literal, operand);
    assert.equal(graph.nodes.find(node => node.id === escaped.source)?.kind, "implicit", operand);
    assert.equal(escaped.label, `\\${literal}`, operand);
    assert.notEqual(escaped.net, parameter.net, operand);
  }
});

test("nested escaped roots keep compact selections and equally spelled scalar nets separate", () => {
  for (const [upper, selection, selectedOutput] of [[65536, "0", ""], [65536, "3:2", "[1:0]"], [3, "0", ""]]) {
    const scalarName = `a[0][${selection}]`;
    const escapedScalar = `\\${scalarName}`;
    const module = parseVerilog(String.raw`module t(input [1:0] a, input [${upper}:0] \a[0] , input ${escapedScalar} ,
      output ${selectedOutput} y,r, output z,q);
      assign y=\a[0] [${selection}]; assign r=\a[0] [${selection}]; assign z=${escapedScalar} ; assign q=a[0];
    endmodule`).modules[0];
    const source = structuredClone(module);
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus" });
    const { signalIds } = graph.signalConnections;
    const compactKey = `${signalIds["a[0]"]}[${selection}]`;
    assert.notEqual(signalIds[scalarName], compactKey);
    assert.ok(!graph.diagnostics.some(item => item.code === "compact-display-source-ambiguous"));

    const [y, r, z, q] = ["y", "r", "z", "q"].map(name => graph.edges.find(edge => edge.target === `output:${name}`));
    assert.equal(y.source, r.source);
    assert.notEqual(y.source, z.source);
    assert.equal(graph.nodes.find(node => node.id === q.source)?.ref?.bitIndex, 0);
    const selected = graph.nodes.find(node => node.id === y.source);
    if (upper > 3) {
      assert.equal(selected?.signalFragment?.signalId, signalIds["a[0]"]);
      assert.equal(graph.nodes.filter(node => node.signalFragment).length, 1);
    } else {
      const visible = applyWorkspaceGraphTransforms(graph, { useFanoutHubs: false });
      const display = projectNetlistBuses(visible, graph);
      assert.equal(display.edges.filter(edge => ["y", "r"].includes(edge.net) && edge.sourceBusNet === compactKey).length, 2);
    }
    assert.equal(graph.nodes.find(node => node.id === z.source)?.ref?.rootName, scalarName);
    assert.deepEqual(module, source);
  }
});
