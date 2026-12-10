import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const source = body => `module top(input a,b,c,output y,z); assign y=a^b; ${body} endmodule`;
const operator = (graph, target) => graph.nodes.find(node => node.operatorInfo?.source.target === target);
const resultName = (graph, target) => operator(graph, target).ref.pins.find(pin => pin.pin === "Y").net;
const parse = body => parseVerilog(source(body)).modules[0];
const reserved = resultName(buildWorkspaceGraph(parse("")), "y");
const escaped = `\\${reserved}`;

test("an implicit escaped signal cannot take an expression's generated net identity", () => {
  const module = parse(`assign z=${escaped} & c;`);
  assert.ok(!module.nets.some(net => net.name === reserved));
  const saved = structuredClone(module);
  for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { showAliases });
    const target = operator(graph, "z");
    const input = graph.edges.find(edge => edge.target === target.id && edge.net === reserved);
    assert.ok(input, "the escaped reference keeps its source net identity");
    assert.equal(graph.nodes.find(node => node.id === input.source)?.kind, "implicit");
    assert.match(resultName(graph, "y"), /^@expression_\/net\//);
  }
  assert.deepEqual(module, saved);
});

test("an unsupported expression still reserves its escaped and dotted source names", () => {
  for (const reference of [escaped, `${escaped} .deeper`]) {
    const module = parse(`assign z=unsupported(${reference} );`);
    const graph = buildWorkspaceGraph(module);
    assert.equal(operator(graph, "z"), undefined);
    assert.ok(graph.diagnostics.some(item => item.reason === "expression-call-unsupported"));
    assert.match(resultName(graph, "y"), /^@expression_\/net\//);
  }
});

test("a declared escaped net reserves its namespace and an unrelated dotted name does not", () => {
  const declared = parse(`wire ${escaped} ; assign z=${escaped} & c;`);
  assert.ok(declared.nets.some(net => net.name === reserved));
  assert.match(resultName(buildWorkspaceGraph(declared), "y"), /^@expression_\/net\//);

  const graph = buildWorkspaceGraph(parse(String.raw`assign z=\@expression .ordinary & c;`));
  assert.ok(graph.edges.some(edge => edge.net === "@expression.ordinary"));
  assert.equal(resultName(graph, "y"), reserved);
});
