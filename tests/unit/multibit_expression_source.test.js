import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseExpression } from "../../src/parser/constant_expression.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const graphFor = (body) => buildSchematicGraph(parseVerilog(
  `module top(input a,b,c,d,e,output reg y); ${body} endmodule`).modules[0]);
const expression = (graph, path) => graph.nodes.find(node => node.operatorInfo?.source?.syntaxPath === path);
const text = (graph, path) => new Map(inspectGraphNode(graph, expression(graph, path)).definitionPresentation.overview).get("Expression");

test("derived if predicates retain nested ternary grouping in expression details", () => {
  const graph = graphFor("always @* if (a ? b : c) y=d; else y=e;");
  assert.equal(graph.diagnostics.length, 0);
  assert.equal(text(graph, "root.condition"), "a ? b : c");
  assert.equal(text(graph, "root"), "(a ? b : c) ? d : e");
});

test("derived case comparisons retain the grouping of the selector expression", () => {
  const graph = graphFor("always @* case (a ? b : c) 1'b0:y=d; default:y=e; endcase");
  assert.equal(graph.diagnostics.length, 0);
  assert.equal(text(graph, "root.condition"), "(a ? b : c) === 1'b0");
  assert.equal(text(graph, "root"), "((a ? b : c) === 1'b0) ? d : e");
});

const reference = (name) => ({ kind: "reference", rootName: name, displayName: name });
const binary = (operator, left, right) => ({ kind: "binary", operator, left, right });
const unary = (operator, value) => ({ kind: "unary", operator, value });
const conditional = () => ({ kind: "ternary", condition: reference("a"), thenValue: reference("b"), elseValue: reference("c") });

test("source formatting preserves generated AST precedence, associativity and separate unary tokens", () => {
  const a = reference("a"), b = reference("b"), c = reference("c");
  const cases = [
    [binary("*", binary("+", a, b), c), "(a + b) * c"],
    [binary("-", a, binary("-", b, c)), "a - (b - c)"],
    [binary("**", binary("**", a, b), c), "(a ** b) ** c"],
    [unary("&", unary("&", a)), "&(&a)"],
    [unary("-", binary("+", a, b)), "-(a + b)"],
    [binary("+", { kind: "select", value: binary("+", a, b), selector: { kind: "bit", index: { kind: "literal", text: "0" } } }, c), "(a + b)[0] + c"],
    [binary("+", conditional(), c), "(a ? b : c) + c"]
  ];
  for (const [syntax, expected] of cases) {
    const module = parseVerilog("module top(input [7:0] a,b,c,output [7:0] y); assign y=a+b; endmodule").modules[0];
    module.unsupportedAssigns[0].rhsConnection.expression = syntax;
    const graph = buildSchematicGraph(module), printed = text(graph, "root");
    assert.equal(graph.diagnostics.length, 0);
    assert.equal(printed, expected);
    const reparsed = parseExpression(printed);
    assert.deepEqual(reparsed.diagnostics, []);
    assert.deepEqual(shape(reparsed.expression), shape(syntax));
  }
});

test("simple source assignments keep their existing notation", () => {
  for (const [rhs, expected] of [["a+b", "a + b"], ["(a+b)*c", "(a + b) * c"], ["a?b:c", "a ? b : c"]]) {
    const graph = graphFor(`assign y=${rhs};`);
    assert.equal(text(graph, "root"), expected);
  }
});

function shape(node) {
  if (node?.kind === "group") return shape(node.value);
  if (Array.isArray(node)) return node.map(shape);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => !["span", "displayName", "escapedRoot", "path"].includes(key))
    .map(([key, value]) => [key, shape(value)]));
}
