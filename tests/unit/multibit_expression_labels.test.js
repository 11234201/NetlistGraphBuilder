import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet, inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createOperatorSymbolPrimitives } from "../../src/domains/netlist/operator_symbol_primitives.js";
import { parseExpression } from "../../src/parser/constant_expression.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

function graphFor(source, connectionMode = "bus") {
  const module = parseVerilog(source).modules[0], before = structuredClone(module);
  const full = buildWorkspaceGraph(module, { connectionMode });
  const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  const graph = connectionMode === "bus" ? projectNetlistBuses(visible, full) : visible;
  assert.deepEqual(module, before, "display names must not change source IR");
  return graph;
}
const operators = graph => graph.nodes.filter(node => node.operatorInfo?.origin === "expression");
const outputEdges = (graph, node) => graph.edges.filter(edge => edge.source === node.id);
const rows = inspection => new Map(inspection.definitionPresentation.overview);

test("assign operators retain source names on their output wires in Buses and Bits", () => {
  const source = `module top(input [7:0] a,b,c,output [7:0] y);
    wire [7:0] sum; assign sum=a+b; assign y=sum*c; endmodule`;
  for (const mode of ["bus", "bits"]) {
    const graph = graphFor(source, mode);
    for (const node of operators(graph)) {
      const expected = node.operatorInfo.family === "ADD" ? "sum" : "y";
      const edges = outputEdges(graph, node);
      assert.ok(edges.length);
      assert.ok(edges.every(edge => edge.signalSpan.rootName === expected && edge.label.startsWith(expected + "[")));
    }
    assert.ok(graph.edges.every(edge => !edge.label.includes("@expression")));
  }
});

test("anonymous results have distinct compact names stable across statement order, formatting and connection modes", () => {
  const header = "module top(input [7:0] a,b,c,output [7:0] y,z);";
  const statements = ["assign y=(a+b)*c;", "assign z=(b-c)+a;"];
  const sources = [header + statements.join("\n") + "endmodule",
    header + "\n\n" + statements.toReversed().map(text => text.replaceAll("+", " + ")).join("\n\n") + "endmodule"];
  let expected;
  for (const source of sources) for (const mode of ["bus", "bits"]) {
    const graph = graphFor(source, mode), names = [];
    for (const node of operators(graph)) {
      const edges = outputEdges(graph, node).filter(edge => edge.signalSpan?.rootName.startsWith("@expression/"));
      if (!edges.length) continue;
      const aliases = [...new Set(edges.map(edge => edge.signalSpan.rootDisplayName))];
      assert.equal(aliases.length, 1);
      assert.match(aliases[0], /^n[a-z0-9]+$/);
      assert.ok(aliases[0].length <= 5);
      names.push([node.id, aliases[0]]);
    }
    names.sort(([left], [right]) => left.localeCompare(right));
    assert.equal(names.length, 2);
    assert.notEqual(names[0][1], names[1][1]);
    if (!expected) expected = names;
    else assert.deepEqual(names, expected);
    if (mode === "bus") {
      const permuted = projectNetlistBuses({ ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() });
      assert.deepEqual(permuted.edges.map(edge => [edge.id, edge.label]).sort(), graph.edges.map(edge => [edge.id, edge.label]).sort());
    }
  }
});

test("generated display names avoid source net names without changing either canonical identity", () => {
  const graph = graphFor("module top(input [7:0] a,b,c,n0,n1,output [7:0] y); assign y=(a+b)*c; endmodule");
  const edge = graph.edges.find(item => item.signalSpan?.rootName.startsWith("@expression/"));
  assert.ok(edge);
  assert.ok(!["n0", "n1"].includes(edge.signalSpan.rootDisplayName));
  assert.match(edge.net, /^@expression\//);
  assert.ok(graph.nodes.some(node => node.ref?.name === "n0"));
  assert.ok(graph.nodes.some(node => node.ref?.name === "n1"));
});

test("operator and wire Inspector show the matching subexpression and retain the whole assignment in details", () => {
  const graph = graphFor("module top(input [7:0] a,b,c,output [7:0] y); assign y=(a+b)*c; endmodule");
  const add = operators(graph).find(node => node.operatorInfo.family === "ADD"), edge = outputEdges(graph, add)[0];
  for (const inspection of [inspectGraphNode(graph, add), inspectGraphNet(graph, edge.net),
    inspectGraphNet(graph, edge.net, { signalRange: edge.signalSpan })]) {
    assert.equal(rows(inspection).get("Expression"), "a + b");
    assert.equal(new Map(inspection.definitionRows).get("Assignment expression"), "(a+b)*c");
    assert.equal(rows(inspection).get("Target"), "y");
    assert.match(rows(inspection).get("Source"), /Line 1, column \d+/);
    assert.match(renderObjectDetails(inspection), /a \+ b/);
  }
  const result = graph.edges.find(item => item.signalSpan?.rootName === "y");
  assert.equal(rows(inspectGraphNet(graph, result.net, { signalRange: result.signalSpan })).get("Expression"), "(a + b) * c");
});

test("expression captions contain the operator while storage and source instances retain their labels", () => {
  const graph = graphFor("module top(input [7:0] a,b,input s,output [7:0] y); assign y=s ? a%b : ~a; endmodule");
  for (const node of operators(graph)) for (const gateSymbolMode of ["rectangle", "conventional"]) {
    const positioned = { ...node, x: 0, y: 0, width: 140, height: 90, ports: [] };
    const result = createOperatorSymbolPrimitives({ node: positioned, gateSymbolMode });
    assert.equal(result.captions.length, 1);
    assert.equal(result.captions[0].children[0].value, node.operatorInfo.symbol);
    assert.equal(result.labels.length, 0);
    const instance = createOperatorSymbolPrimitives({ node: positioned, gateSymbolMode,
      operatorInfo: { ...node.operatorInfo, origin: "explicit-cell", provenance: "operator-profile" } });
    if (!["circle", "gate"].includes(instance.shape)) assert.ok(instance.captions.some(item => item.attributes.class === "node-label"));
  }
});

test("net definitions follow visible and hidden assign aliases for both scalar and vector results", () => {
  for (const connectionMode of ["bus", "bits"]) for (const showAliases of [false, true]) {
    for (const width of ["", "[7:0]"]) {
      const source = `module top(input ${width} a,b,output ${width} y); wire ${width} value;
        assign value=a+b; assign y=value; endmodule`;
      const module = parseVerilog(source).modules[0], before = structuredClone(module);
      const graph = buildWorkspaceGraph(module, { connectionMode, showAliases });
      const reference = width && connectionMode === "bits" ? "y[0]" : "y";
      const inspection = inspectGraphNet(graph, reference);
      assert.equal(rows(inspection).get("Expression"), "a + b");
      assert.equal(rows(inspection).get("Target"), "value");
      assert.deepEqual(module, before);
    }
  }
});

test("expression definitions respect the selected interval and exclude zero-extension bits", () => {
  const module = parseVerilog("module top(input [3:0] a,b,output [7:0] y); assign y=a<b; endmodule").modules[0];
  for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases });
    assert.equal(rows(inspectGraphNet(graph, "y[0]")).get("Expression"), "a < b");
    assert.equal(inspectGraphNet(graph, "y[7:1]").definitionPresentation, undefined);
    assert.equal(inspectGraphNet(graph, "y", { signalRange: { signalId: "y", left: 7, right: 1 } }).definitionPresentation, undefined);
  }
});

test("scalar alias traversal stops at cells and terminates cycles without unrelated expressions", () => {
  const module = parseVerilog(`module top(input a,b,output y,z);
    wire first,second; assign first=second; assign second=first; assign y=first;
    assign z=a+b; endmodule`).modules[0];
  const graph = buildWorkspaceGraph(module, { showAliases: true });
  assert.equal(inspectGraphNet(graph, "y").definitionPresentation, undefined);
  assert.equal(rows(inspectGraphNet(graph, "z")).get("Expression"), "a + b");
});

test("whole buses summarize many expression drivers while each bit retains its own definition", () => {
  const width = 128;
  const source = `module top(input [${width - 1}:0] a,b,output [${width - 1}:0] y);
    ${Array.from({ length: width }, (_, index) => `assign y[${index}]=a[${index}]^b[${index}];`).join("\n")} endmodule`;
  const module = parseVerilog(source).modules[0];
  for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases });
    const whole = inspectGraphNet(graph, "y", { signalRange: { signalId: "y", left: width - 1, right: 0 } });
    assert.equal(rows(whole).get("Expression drivers"), width);
    assert.match(rows(whole).get("Expression details"), /Select a driver under Connections/);
    assert.equal(whole.definitionPresentation.overview.length, 2);
    assert.deepEqual(whole.definitionPresentation.details, []);
    assert.equal(rows(inspectGraphNet(graph, "y[17]", { signalRange: { signalId: "y", left: 17, right: 17 } })).get("Expression"), "a[17] ^ b[17]");
  }
});

test("escaped signal names and expression syntax stay escaped in wire details", () => {
  const graph = graphFor(String.raw`module top(input [7:0] a,b,output \out<&> ); assign \out<&> = a < b; endmodule`);
  const node = operators(graph)[0], edge = outputEdges(graph, node)[0];
  assert.equal(edge.label, String.raw`\out<&>`);
  const inspection = inspectGraphNet(graph, edge.net);
  assert.equal(rows(inspection).get("Expression"), "a < b");
  const markup = renderObjectDetails(inspection);
  assert.match(markup, /a &lt; b/);
  assert.match(markup, /out&lt;&amp;&gt;/);
  assert.doesNotMatch(markup, /out<&>/);
});

test("subexpression text keeps the whitespace separating an escaped identifier from its selector", () => {
  const graph = graphFor(String.raw`module top(input [7:0] \a[0] ,b,c,output [7:0] y);
    assign y=(\a[0] [3:0]+b[3:0])*c; endmodule`);
  const add = operators(graph).find(node => node.operatorInfo.family === "ADD");
  assert.equal(rows(inspectGraphNode(graph, add)).get("Expression"), String.raw`\a[0] [3:0] + b[3:0]`);
});

test("operator and wire Inspector preserve distinct adjacent unary operators", () => {
  const graph = graphFor(`module top(input [7:0] a, output [7:0] y, z, w);
    assign y = ~ &a;
    assign z = - -a;
    assign w = + +a;
  endmodule`);
  for (const [target, outer, inner] of [["y", "~", "&"], ["z", "-", "-"], ["w", "+", "+"]]) {
    const operator = operators(graph).find(node => node.operatorInfo.source.target === target &&
      node.operatorInfo.source.syntaxPath === "root");
    assert.ok(operator, target);
    const wire = outputEdges(graph, operator)[0];
    const expression = rows(inspectGraphNode(graph, operator)).get("Expression");
    assert.ok(!expression.startsWith(outer + inner), expression);
    const syntax = parseExpression(expression).expression;
    const value = syntax.value?.kind === "group" ? syntax.value.value : syntax.value;
    assert.deepEqual([syntax.kind, syntax.operator, value?.kind, value?.operator], ["unary", outer, "unary", inner], target);
    assert.equal(rows(inspectGraphNet(graph, wire.net, { signalRange: wire.signalSpan })).get("Expression"), expression, target);
  }
});
