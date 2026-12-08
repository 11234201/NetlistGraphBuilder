import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { lowerAlwaysBlocks, ALWAYS_LOWERING_LIMITS } from "../../src/netlist/always_graph.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { lowerGraphExpressions } from "../../src/netlist/expression_graph.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";

const parse = (body, header = "input en, input [3:0] a,b,c, output logic [3:0] y,z") =>
  parseVerilog(`module sample(${header});\n${body}\nendmodule`).modules[0];
const lower = (body, header) => lowerAlwaysBlocks(parse(body, header));
const warnings = result => result.diagnostics.filter(({ operation }) => operation === "netlist.always.resolve");
const assignments = result => (result.module.unsupportedAssigns || []).filter(({ alwaysSource }) => alwaysSource);
const expression = assignment => assignment.rhsConnection.expression;
const operators = result => result.module.cells.filter(({ expressionOperator }) => expressionOperator);
const lowerExpressions = (module, maximumOperators = 20000) => lowerGraphExpressions(module, {
  resolver: createModuleConnectionResolver(module), resolveInput: () => ({ direction: "input", connectionWidth: 4 }), maximumOperators
});

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

test("all three combinational headers produce immutable derived expressions, not storage", () => {
  for (const header of ["always @(*)", "always @*", "always_comb"]) {
    const module = parse(`${header} if (en) y = a + b; else y = c;`), before = JSON.stringify(module);
    freeze(module);
    const result = lowerAlwaysBlocks(module);
    assert.equal(result.module.cells.length, 0);
    assert.equal(assignments(result).length, 1);
    assert.equal(expression(assignments(result)[0]).kind, "ternary");
    assert.equal(assignments(result)[0].alwaysSource.alwaysKind, header === "always_comb" ? "always_comb" : "always");
    assert.deepEqual(warnings(result), []);
    assert.equal(JSON.stringify(module), before);
    assert.deepEqual(lowerAlwaysBlocks(module), result);
  }
});

test("blocking defaults followed by conditional overwrites preserve statement priority", () => {
  const result = lower("always_comb begin y=a; if(en) y=b; end");
  const tree = expression(assignments(result)[0]);
  assert.equal(tree.thenValue.rootName, "b"); assert.equal(tree.elseValue.rootName, "a");
  const late = lower("always_comb begin if(en) y=a; y=b; end");
  assert.equal(expression(assignments(late)[0]).rootName, "b");
  assert.deepEqual(warnings(late), []);
});

test("if/else-if produces one priority decision tree and never an invented enable", () => {
  const result = lower("always_comb if (s[1]) y=a; else if(s[0]) y=b; else y=c;",
    "input [1:0] s, input [3:0] a,b,c, output logic [3:0] y");
  const tree = expression(assignments(result)[0]);
  assert.equal(tree.kind, "ternary"); assert.equal(tree.elseValue.kind, "ternary");
  assert.equal(result.module.cells.length, 0);
});

test("case default is independent of its textual position and multiple labels use exact equality", () => {
  for (const cases of ["default:y=c; 2'd0:y=a; 2'd1,2'd2:y=b;", "2'd0:y=a; default:y=c; 2'd1,2'd2:y=b;"]) {
    const result = lower(`always_comb case(sel) ${cases} endcase`,
      "input [1:0] sel, input [3:0] a,b,c, output logic [3:0] y");
    const tree = expression(assignments(result)[0]);
    assert.equal(tree.condition.operator, "===");
    assert.equal(tree.elseValue.condition.operator, "||");
    assert.equal(tree.elseValue.elseValue.rootName, "c");
    assert.deepEqual(warnings(result), []);
  }
});

test("known constant if and case selectors prune through the shared constant evaluator", () => {
  const variants = [
    "always_comb if (1) y=a;",
    "parameter USE=1; always_comb if (USE) y=a; else y=b;",
    "always_comb if (0) y=b; else y=a;",
    "always_comb case (1'b0) 1'b0:y=a; endcase",
    "always_comb case (4'sb1111) 4'b1111:y=a; endcase"
  ];
  for (const body of variants) {
    const result = lower(body);
    assert.equal(assignments(result).length, 1, `${body}: ${JSON.stringify(warnings(result))}`);
    assert.equal(expression(assignments(result)[0]).rootName, "a");
    assert.deepEqual(warnings(result), []);
  }
  for (const body of ["always_comb if(0)y=a;else z=b;", "always_comb case(1'b0)1'b0:z=b;default:y=a;endcase"]) {
    const result = lower(body);
    assert.equal(assignments(result).length, 1);
    assert.equal(assignments(result)[0].alwaysSource.target, "z");
    assert.deepEqual(warnings(result), []);
  }
});

test("default-before-case provides coverage without an explicit default item", () => {
  const result = lower("always_comb begin y=c; case(en) 1'b1:y=a; endcase end");
  assert.equal(assignments(result).length, 1);
  assert.deepEqual(warnings(result), []);
  assert.equal(expression(assignments(result)[0]).elseValue.rootName, "c");
});

test("missing else/default and per-target incomplete paths reject every staged target", () => {
  const variants = [
    "always_comb if(en) y=a;",
    "always_comb case(en) 1'b0:y=a; 1'b1:y=b; endcase",
    "always_comb begin y=a; if(en) z=b; end",
    "always_comb if(en) begin y=a;z=b; end else y=c;"
  ];
  for (const body of variants) {
    const result = lower(body);
    assert.equal(assignments(result).length, 0, body);
    assert.equal(result.module.assigns.length, 0);
    assert.equal(result.module.cells.length, 0);
    assert.equal(warnings(result).length, 1);
    assert.equal(warnings(result)[0].code, "always-inferred-latch");
    assert.equal(warnings(result)[0].partial, true);
    assert.equal(warnings(result)[0].moduleName, "sample");
  }
});

test("disjoint constant slices have separate coverage and preserve ascending or descending ranges", () => {
  for (const [range, first, second] of [["7:0", "7:4", "3:0"], ["0:7", "0:3", "4:7"]]) {
    const result = lower(`always_comb begin y[${first}]=a; y[${second}]=b; if(en) y[${first}]=c; end`,
      `input en, input[3:0] a,b,c, output logic[${range}] y`);
    assert.equal(assignments(result).length, 2); assert.deepEqual(warnings(result), []);
    const partial = lower(`always_comb if(en) y[${first}]=a; else y[${second}]=b;`,
      `input en, input[3:0] a,b, output logic[${range}] y`);
    assert.equal(assignments(partial).length, 0); assert.equal(warnings(partial)[0].code, "always-inferred-latch");
  }
});

test("blocking reads of assigned intervals in data, conditions or case selectors are rejected", () => {
  const variants = [
    "always_comb begin y=a; z=y; end",
    "always_comb y=y+a;",
    "always_comb begin y=a; if(y[0]) z=b; else z=c; end",
    "always_comb begin y=a; case(y) 4'd0:z=b;default:z=c;endcase end"
  ];
  for (const body of variants) {
    const result = lower(body);
    assert.equal(assignments(result).length, 0);
    assert.equal(warnings(result)[0].code, "always-sequential-overwrite-unsupported");
  }
  const disjoint = lower("always_comb begin y[3:0]=a; z=y[7:4]; end", "input[3:0] a, output logic[7:0] y, output logic[3:0] z");
  assert.equal(assignments(disjoint).length, 2);
  assert.deepEqual(warnings(disjoint), []);
});

test("nonblocking, mixed kinds and contradictory process keywords never lower as combinational hardware", () => {
  for (const body of ["always_comb y<=a;", "always_comb begin y=a;z<=b;end", "always_ff @* y=a;", "always_comb @(posedge en) y=a;"]) {
    const result = lower(body);
    assert.equal(assignments(result).length, 0, body);
    assert.ok(warnings(result).length > 0, body);
  }
});

test("source-order changes preserve expression IDs and process owner spans", () => {
  const source = "always_comb begin y=a+b;z=b+c;end", module = parse(source);
  const first = lowerExpressions(lowerAlwaysBlocks(module).module);
  const reordered = lowerExpressions(lower("always_comb begin z=b+c;y=a+b;end").module);
  assert.deepEqual(operators(first).map(({ instance }) => instance).sort(), operators(reordered).map(({ instance }) => instance).sort());
  for (const cell of operators(first)) {
    assert.equal(cell.expressionOperator.source.kind, "always");
    assert.equal(cell.expressionOperator.source.alwaysKind, "always_comb");
    assert.deepEqual(cell.expressionOperator.source.ownerSpan, module.alwaysBlocks[0].span);
  }
});

test("duplicate combinational sources preserve expression multisets and diagnose interval multi-drivers", () => {
  const module = parse("always_comb y=a+b;always_comb y=a+b;");
  const graph = buildSchematicGraph(module);
  const expressionNodes = graph.nodes.filter(({ operatorInfo }) => operatorInfo?.family === "ADD");
  assert.equal(expressionNodes.length, 2);
  assert.equal(new Set(expressionNodes.map(({ id }) => id)).size, 2);
  assert.ok(graph.diagnostics.some(({ code }) => code === "net-interval-multiple-drivers"));
  module.alwaysBlocks.reverse();
  const reversed = buildSchematicGraph(module);
  assert.deepEqual(reversed.nodes.map(({ id }) => id).sort(), graph.nodes.map(({ id }) => id).sort());
});

test("the shared operator quota atomically reserves a whole combinational process after existing assigns", () => {
  const module = parse("assign c=a+b; always_comb begin y=a-b;z=a^b;end",
    "input[3:0] a,b, output wire[3:0] c, output logic[3:0] y,z");
  const derived = lowerAlwaysBlocks(module).module;
  const limited = lowerExpressions(derived, 2);
  assert.equal(operators(limited).length, 1);
  assert.equal(operators(limited)[0].expressionOperator.source.kind, "assign");
  assert.equal(limited.module.assigns.length, 1);
  assert.equal(limited.diagnostics.filter(({ operation }) => operation === "netlist.always.resolve").length, 1);
  const diagnostic = limited.diagnostics.find(({ operation }) => operation === "netlist.always.resolve");
  assert.equal(diagnostic.code, "always-lowering-budget"); assert.equal(diagnostic.rolledBack, true);
  assert.deepEqual(diagnostic.span, module.alwaysBlocks[0].span);
  assert.ok(diagnostic.groupId);
  const exact = lowerExpressions(derived, 3);
  assert.equal(operators(exact).length, 3);
  assert.equal(exact.module.assigns.length, 3);
});

test("a late shared-expression failure rolls back its entire group while retaining ordinary assigns", () => {
  const module = parse("assign c=a+b; always_comb begin y=a-b;z=a^b;end",
    "input[3:0] a,b, output wire[3:0] c, output logic[3:0] y,z");
  const derived = lowerAlwaysBlocks(module).module;
  const last = derived.unsupportedAssigns.filter(({ alwaysSource }) => alwaysSource).at(-1);
  last.rhsConnection = { kind: "unsupported", expression: { kind: "call", name: "$not_supported", args: [] } };
  const before = JSON.stringify(derived), result = lowerExpressions(freeze(derived), 4);
  assert.equal(JSON.stringify(derived), before);
  assert.equal(operators(result).length, 1); assert.equal(result.module.assigns.length, 1);
  const warnings = result.diagnostics.filter(({ operation }) => operation === "netlist.always.resolve");
  assert.equal(warnings.length, 1); assert.equal(warnings[0].rolledBack, true);
  assert.equal(warnings[0].code, "always-unsupported-statement");
  assert.ok(warnings[0].diagnosticCodes.length > 0);
  assert.deepEqual(warnings[0].ownerSpan, module.alwaysBlocks[0].span);
});

test("unexpected shared-expression exceptions propagate unchanged and never mutate source data", () => {
  const derived = lower("always_comb begin y=a+b;z=a-b;end").module;
  const resolver = createModuleConnectionResolver(derived), original = new Error("resolver failed"), before = JSON.stringify(derived);
  const second = derived.unsupportedAssigns.filter(({ alwaysSource }) => alwaysSource).at(-1);
  second.rhsConnection = { kind: "unsupported", expression: { kind: "reference", name: "trip", rootName: "trip" } };
  const snapshot = JSON.stringify(derived);
  assert.throws(() => lowerGraphExpressions(derived, { resolver: { ...resolver, getExpressionSequence(value) {
    if (value.rootName === "trip") throw original;
    return resolver.getExpressionSequence(value);
  } }, resolveInput: () => ({ direction: "input" }) }), error => error === original);
  assert.equal(JSON.stringify(derived), snapshot);
  assert.notEqual(snapshot, before);
});

test("long flat conditional chains hit a structured depth budget and contribute no staged target", () => {
  const body = `always_comb begin z=a;y=b;${"if(en)y=c;".repeat(ALWAYS_LOWERING_LIMITS.depth + 4)}end`;
  const result = lower(body);
  assert.equal(assignments(result).length, 0);
  assert.equal(warnings(result)[0].code, "always-lowering-budget");
});

test("shared expression budget injection is normalized at its owning boundary", () => {
  const module = parse("always_comb y=a+b;");
  for (const maximumOperators of [0, -1, 1.5, Infinity, 20001]) {
    assert.throws(() => lowerExpressions(lowerAlwaysBlocks(module).module, maximumOperators), { code: "expression-graph-limit-invalid" });
  }
});

test("speculative combinational folding does not diagnose runtime signals as unknown parameters", () => {
  for (const body of ["always_comb if(en)y=a;else y=b;", "always_comb if(a==b)y=a;else y=c;",
    "always_comb case(en)1'b0:y=a;default:y=b;endcase"]) {
    const graph = buildSchematicGraph(parse(body));
    assert.deepEqual(graph.diagnostics.filter(({ code }) => code.startsWith("parameter-")), [], body);
  }
  const escaped = parseVerilog("module sample(input \\scope/en ,input[3:0] a,b,output logic[3:0] y);always_comb if(\\scope/en )y=a;else y=b;endmodule").modules[0];
  assert.deepEqual(buildSchematicGraph(escaped).diagnostics.filter(({ code }) => code.startsWith("parameter-")), []);
});

test("the published guide RTL snippet builds its advertised graph without false parameter warnings", () => {
  const markdown = readFileSync(new URL("../../docs/guide/02-import-and-libraries.md", import.meta.url), "utf8");
  const snippet = markdown.match(/```verilog\r?\n([\s\S]*?)```/)[1];
  const module = parseVerilog(snippet).modules[0], graph = buildSchematicGraph(module);
  assert.equal(module.name, "rtl_preview");
  assert.deepEqual(graph.nodes.map(({ operatorInfo }) => operatorInfo?.family).filter(Boolean).sort(), ["ADD", "DFF", "MUX"]);
  assert.deepEqual(graph.diagnostics, []);
});

test("declared parameter failures remain visible while genuine constant branch folding still works", () => {
  const invalid = parse("parameter BAD=MISSING;always_comb if(BAD)y=a;else y=b;");
  assert.ok(buildSchematicGraph(invalid).diagnostics.some(({ code }) => code === "parameter-reference-unknown"));
  const badRange = parseVerilog("module sample #(parameter WIDTH=MISSING)(input[3:0] a,output logic[WIDTH-1:0] y);always_comb y=a;endmodule").modules[0];
  assert.ok(buildSchematicGraph(badRange).diagnostics.some(({ code }) => code === "parameter-reference-unknown"));
  const valid = lower("parameter USE=1;always_comb if(USE)y=a;else y=b;");
  assert.equal(expression(assignments(valid)[0]).rootName, "a");
  assert.deepEqual(warnings(valid), []);
});

test("constant probes preserve unexpected parameter resolver exceptions", () => {
  const module = parse("parameter USE=1;always_comb if(USE)y=a;else y=b;"), resolver = createModuleConnectionResolver(module);
  const original = new Error("parameter lookup failed");
  assert.throws(() => lowerAlwaysBlocks(module, { resolver: { ...resolver,
    parameterEnvironment: { ...resolver.parameterEnvironment, resolve() { throw original; } } } }), error => error === original);
});

test("procedural branches preserve separate RHS signed shift and multiply assignment contexts", () => {
  const module = parse("always_comb if(en)y=a>>>1;else y=b;",
    "input en, input signed[3:0] a, input[7:0] b, output logic[3:0] y");
  const result = lowerAlwaysBlocks(module), decision = expression(assignments(result)[0]);
  assert.equal(decision.thenValue.kind, "assignment-context");
  assert.equal(decision.elseValue.kind, "assignment-context");
  const graph = buildSchematicGraph(module), shift = graph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "SSHR");
  assert.equal(shift.operatorInfo.evaluationSigned, true);
  assert.equal(shift.operatorInfo.evaluationWidth, 4);
  assert.deepEqual(graph.diagnostics, []);
  const wide = parse("always_comb if(en)y=a*b;else y=c;",
    "input en, input[7:0] a,b, input[31:0] c, output logic[15:0] y");
  const wideGraph = buildSchematicGraph(wide), multiply = wideGraph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "MUL");
  assert.equal(multiply.operatorInfo.selfWidth, 8);
  assert.equal(multiply.operatorInfo.evaluationWidth, 16);
  assert.equal(multiply.operatorInfo.evaluationSigned, false);
});
