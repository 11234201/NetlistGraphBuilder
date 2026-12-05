import assert from "node:assert/strict";
import test from "node:test";
import { parseExpression, parseRangeExpression, tokenizeExpression } from "../../src/parser/constant_expression.js";
import { parseVerilog, tokenize } from "../../src/parser/verilogParser.js";
import { createParameterEnvironment, evaluateConstantExpression } from "../../src/netlist/parameter_environment.js";
import { analyzeHierarchicalCone, buildModuleConnectivityTemplates, getOccurrenceConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";

const ast = (text) => {
  const parsed = parseExpression(text);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.expression;
};
const value = (text, scope, options) => evaluateConstantExpression(ast(text), scope, options);

test("shared grammar preserves arithmetic priority, unary binding and right associative condition/power", () => {
  const sum = ast("a+b*c");
  assert.equal(sum.operator, "+"); assert.equal(sum.right.operator, "*");
  assert.equal(ast("(a+b)*c").left.kind, "group");
  assert.equal(ast("s?a:b?c:d").elseValue.kind, "ternary");
  assert.equal(ast("2**3**2").right.operator, "**");
  assert.equal(ast("-2**2").left.kind, "unary");
});

test("existing Verilog token arrays share the grammar without losing source locations", () => {
  const parsed = parseExpression(tokenize("\n   a[W - 1:0] + (* keep *) b"));
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.expression.kind, "binary");
  assert.equal(parsed.expression.left.kind, "select");
  assert.equal(parsed.expression.left.selector.left.operator, "-");
  assert.equal(parsed.expression.span.line, 2);
  assert.equal(parsed.expression.span.column, 4);
});

test("grammar distinguishes escaped roots, selectors and hierarchical path segments", () => {
  const scalar = ast(String.raw`\q[0] `), selected = ast(String.raw`\q [0]`);
  assert.equal(scalar.rootName, "q[0]"); assert.equal(scalar.kind, "reference");
  assert.equal(selected.kind, "select"); assert.equal(selected.value.rootName, "q");
  assert.equal(ast("u.W").path.length, 2);
  assert.equal(ast(String.raw`\u.W `).path.length, 1);
});

test("syntax failures retain source evidence and all parser diagnostic arrays stay bounded", () => {
  const malformed = parseExpression("a +");
  assert.equal(malformed.expression.kind, "unsupported");
  assert.equal(malformed.expression.text, "a +");
  assert.equal(malformed.diagnostics[0].code, "expression-syntax");
  assert.ok(malformed.diagnostics[0].span.line);
  assert.ok(tokenizeExpression("@".repeat(500)).diagnostics.length <= 200);
  assert.equal(parseExpression("(1)", { maximumDepth: 1 }).expression.kind, "unsupported");
  assert.equal(parseExpression("1+2", { maximumNodes: 1 }).diagnostics[0].code, "expression-node-limit");
  assert.equal(parseExpression("1+2", { maximumTokens: 2 }).expression.kind, "unsupported");
});

test("parameter defaults resolve forward dependencies and localparams from one immutable environment", () => {
  const definitions = [{ name: "W", expression: ast("N*2") }, { name: "N", expression: ast("8") },
    { name: "AW", local: true, expression: ast("$clog2(W)") }];
  const original = JSON.stringify(definitions), environment = createParameterEnvironment(definitions);
  assert.equal(environment.resolve("W").value, 16);
  assert.equal(environment.resolve("AW").value, 4);
  const range = environment.resolveRange(parseRangeExpression("[W-1:0]").expression);
  assert.deepEqual(range.range, { msb: 15, lsb: 0, width: 16, ascending: false });
  assert.equal(JSON.stringify(definitions), original);
});

test("named/positional overrides isolate occurrences and evaluate in the supplied parent scope", () => {
  const definitions = [{ name: "N", expression: ast("8") }, { name: "W", expression: ast("N*2") },
    { name: "AW", local: true, expression: ast("$clog2(W)") }];
  const first = createParameterEnvironment(definitions, { W: ast("N+1") }, { overrideEnvironment: new Map([["N", 31]]) });
  const second = createParameterEnvironment(definitions, [4]);
  assert.equal(first.resolve("W").value, 32);
  assert.equal(first.resolve("N").value, 8);
  assert.equal(second.resolve("W").value, 8);
  assert.equal(second.resolve("AW").value, 3);
  assert.equal(createParameterEnvironment(definitions, { W: ast("N+1") }).resolve("W").status, "unknown");
  const invalid = createParameterEnvironment(definitions, { AW: 5, ABSENT: 3 });
  assert.equal(invalid.resolve("AW").diagnostics[0].code, "parameter-local-override");
  assert.ok(invalid.diagnostics.some((entry) => entry.code === "parameter-override-unknown"));
});

test("cyclic/unknown parameters do not poison unrelated values and repeated lookup is deduplicated", () => {
  const environment = createParameterEnvironment([{ name: "A", expression: ast("B+1") }, { name: "B", expression: ast("A+1") },
    { name: "C", expression: ast("8") }], {}, { moduleName: "top" });
  assert.equal(environment.resolve("A").status, "unknown");
  assert.equal(environment.resolve("C").value, 8);
  assert.ok(environment.diagnostics.some((entry) => entry.code === "parameter-cycle" && entry.moduleName === "top" && entry.parameter));
  const count = environment.diagnostics.length;
  environment.resolve("A"); assert.equal(environment.diagnostics.length, count);
  assert.equal(environment.resolve("missing").diagnostics[0].code, "parameter-reference-unknown");
});

test("integral constants preserve width, signedness and finite shift semantics", () => {
  assert.equal(value("8'shff + 16'd1").value, 256);
  assert.equal(value("8'shff >>> 2").value, -1);
  assert.equal(value("8'shff >> 2").value, 63);
  assert.equal(value("32'd1 << 40").value, 0);
  assert.equal(value("64'd1 << 40").value, 1099511627776);
  assert.equal(value("1 ? 8'shff : 16'd0").value, 255);
  assert.equal(value("{3{2'b10}}").value, 42);
  assert.equal(value("8'hf0[7:4]").value, 15);
  assert.equal(value("$unsigned(8'shff)").value, 255);
  const environment = createParameterEnvironment([{ name: "N", type: "integer", expression: ast("64'd1099511627776") }]);
  assert.equal(environment.resolve("N").value, 0);
});

test("constant selectors use declared parameter bit indices and preserve range direction", () => {
  const module = parseVerilog(`module m #(
    parameter [7:4] P=4'b1010, parameter [0:3] Q=4'b1010,
    parameter HI=P[7], LOW=P[4], PART=P[7:6], INDEXED=P[5+:2],
    parameter ASC=Q[0:1], ASC_INDEXED=Q[1+:2],
    parameter BAD=P[3], REVERSED=Q[1:0]
  ) (); endmodule`).modules[0];
  const before = structuredClone(module), environment = createParameterEnvironment(module.parameters);
  for (const [name, expected] of [["HI", 1], ["LOW", 0], ["PART", 2], ["INDEXED", 1],
    ["ASC", 2], ["ASC_INDEXED", 1]]) assert.equal(environment.resolve(name).value, expected, name);
  for (const name of ["BAD", "REVERSED"]) {
    const result = environment.resolve(name);
    assert.equal(result.status, "unknown", name);
    assert.equal(result.diagnostics[0].code, "parameter-selection-invalid", name);
    assert.equal(result.diagnostics[0].operation, "netlist.parameters.evaluate", name);
    assert.ok(result.diagnostics[0].span.line);
  }
  assert.deepEqual(module, before);
});

test("short-circuit and inactive conditional branches do not execute invalid arithmetic", () => {
  assert.equal(value("0 && (1/0)").value, 0);
  assert.equal(value("1 || unknown").value, 1);
  assert.equal(value("1 ? 8 : 1/0").value, 8);
  assert.equal(value("0 ? 1/0 : 7").value, 7);
  assert.equal(value("1 ? 0 : 4'bx").value, 0);
});

test("unbased fill literals use the parameter and operand context without widening self-determined values", () => {
  const module = parseVerilog("module t #(parameter [7:0] MASK='1)(output [MASK:0] y); endmodule").modules[0];
  const before = structuredClone(module), environment = createParameterEnvironment(module.parameters);
  assert.equal(environment.resolve("MASK").value, 255);
  assert.equal(environment.resolveRange(module.ports[0].rangeExpression).range.width, 256);
  assert.equal(value("'1").value, 1);
  assert.equal(value("8'hf0 & '1").value, 240);
  assert.equal(value("{'1, '0}").value, 2);
  assert.equal(value("'1", undefined, { contextWidth: 8, contextSigned: true }).value, -1);
  assert.equal(value("1'b1", undefined, { contextWidth: 8 }).value, 1);
  assert.deepEqual(module, before);

  const overflow = value("'1", undefined, { contextWidth: 54 });
  assert.equal(overflow.status, "unknown");
  assert.equal(overflow.diagnostics[0].code, "parameter-integer-overflow");
  assert.equal(overflow.diagnostics[0].operation, "netlist.parameters.evaluate");
  assert.ok(overflow.diagnostics[0].span.line);
  const limited = value("'1", undefined, { contextWidth: 1000000000 });
  assert.equal(limited.status, "unknown");
  assert.equal(limited.diagnostics[0].code, "parameter-bit-operation-budget");
});

test("constant failure classes carry operation/span and never turn uncertain values into zero", () => {
  for (const [source, code] of [["1/0", "parameter-division-by-zero"], ["4'bx", "parameter-four-state-unknown"],
    ["4'b2", "parameter-literal-invalid"], ["9007199254740992", "parameter-integer-overflow"],
    ["$clog2(-1)", "parameter-clog2-invalid"], ["custom(1)", "parameter-expression-unsupported"],
    ["1000000000000'd1 << 100000000000", "parameter-bit-operation-budget"]]) {
    const result = value(source);
    assert.equal(result.status, "unknown", source); assert.equal(result.value, null, source);
    assert.equal(result.diagnostics[0].code, code, source);
    assert.equal(result.diagnostics[0].operation, "netlist.parameters.evaluate");
    assert.ok(result.diagnostics[0].span.line);
  }
  assert.equal(value("u.W", new Map([["u.W", 8]])).diagnostics[0].code, "parameter-hierarchy-unsupported");
});

test("large range/repeat widths use checked arithmetic without expanding bits or copies", () => {
  const environment = createParameterEnvironment();
  const huge = environment.resolveRepeatWidth(65536, ast("1000000000"));
  assert.equal(huge.width, 65536000000000);
  assert.ok(environment.steps < 20);
  assert.equal(environment.resolveRepeatWidth(2, ast("9007199254740991")).status, "unknown");
  assert.equal(environment.resolveRepeatWidth(8, ast("-1")).status, "unknown");
  assert.deepEqual(environment.resolveRange(parseRangeExpression("[-3:-1]").expression).range,
    { msb: -3, lsb: -1, width: 3, ascending: true });
  assert.equal(environment.resolveRange(ast("9007199254740991"), ast("-9007199254740991")).status, "unknown");
});

test("shared budgets bound nested dependencies and unexpected lookup errors preserve the original exception", () => {
  const limited = value("1+2+3+4", undefined, { maximumSteps: 3 });
  assert.equal(limited.diagnostics[0].code, "parameter-evaluation-budget");
  const definitions = Array.from({ length: 100 }, (_, index) => ({ name: `P${index}`, expression: ast(index === 99 ? "1" : `P${index + 1}+1`) }));
  const deep = createParameterEnvironment(definitions).resolve("P0");
  assert.equal(deep.status, "unknown");
  assert.match(deep.diagnostics[0].code, /depth|budget/);
  const original = new Error("lookup failed", { cause: new Error("inner") });
  assert.throws(() => value("W", () => { throw original; }), (error) => error === original);
});

test("structural parser captures header/body formals, signed declarations and unresolved range AST without evaluating", () => {
  const source = `module leaf #(parameter integer W=8, H=W+1, parameter unsigned [3:0] MASK=4'hf)
    (input signed [W-1:0] a, output unsigned [1:0] y);
    localparam LAST=H-1; wire signed [W-1:0] temp; endmodule`;
  const module = parseVerilog(source).modules[0];
  assert.deepEqual(module.parameters.map((entry) => [entry.name, entry.kind, entry.local]),
    [["W", "parameter", false], ["H", "parameter", false], ["MASK", "parameter", false], ["LAST", "localparam", true]]);
  assert.equal(module.parameters[1].expression.operator, "+");
  assert.equal(module.parameters[2].signed, false);
  assert.equal(module.ports[0].range, undefined);
  assert.equal(module.ports[0].rangeExpression.left.operator, "-");
  assert.equal(module.ports[0].signed, true);
  assert.equal(module.nets.find((net) => net.name === "temp").signed, true);
  assert.deepEqual(module.ports[1].range, { msb: 1, lsb: 0, width: 2 });
  assert.equal(module.ports[1].signed, false);
  assert.deepEqual(module.diagnostics, []);
  assert.equal(createParameterEnvironment(module.parameters).resolve("LAST").value, 8);
  assert.equal(createParameterEnvironment(module.parameters).resolve("MASK").value, 15);
});

test("parameterized instances capture named/positional AST and explicit default slots", () => {
  const module = parseVerilog(`module top(input a,output y,z); parameter N=8;
    leaf #(.W(N+1),.H()) u(.A(a),.Y(y)); leaf #(4,,N*2) v(.A(a),.Y(z)); endmodule`).modules[0];
  assert.equal(module.cells.length, 2);
  const named = module.cells[0].parameterOverrides, positional = module.cells[1].parameterOverrides;
  assert.equal(named.kind, "named"); assert.equal(named.entries[0].name, "W");
  assert.equal(named.entries[0].expression.operator, "+"); assert.equal(named.entries[1].useDefault, true);
  assert.equal(positional.kind, "positional"); assert.equal(positional.entries.length, 3);
  assert.equal(positional.entries[1].useDefault, true); assert.equal(positional.entries[2].expression.operator, "*");
  assert.deepEqual(module.diagnostics, []);
});

test("nontrivial selectors and repeated/concatenated assigns keep source AST for downstream resolution", () => {
  const module = parseVerilog(`module t #(parameter W=8)(input [W-1:0] a,output [W-1:0] y);
    X u(.A({2{a[W-1:4]}}),.Y(y)); assign {y[7:4],y[3:0]}={a[3:0],a[7:4]};
    assign y=(a); assign y={W{1'b0}}; endmodule`).modules[0];
  const repeated = module.cells[0].pins[0].connection;
  assert.equal(repeated.kind, "repeat"); assert.equal(repeated.item.items[0].kind, "select");
  assert.equal(repeated.item.items[0].selector.left.operator, "-");
  assert.equal(module.assigns.length, 3);
  assert.equal(module.assigns[0].lhsConnection.kind, "concat");
  assert.equal(module.assigns[1].rhsConnection.kind, "group");
  assert.equal(module.assigns[2].rhsConnection.kind, "repeat");
  assert.deepEqual(module.diagnostics, []);
});

test("P5 arithmetic assigns preserve complete expression/source while legacy alias output stays empty", () => {
  const module = parseVerilog("module t(input a,b,output y); assign y=(a+b)*2; endmodule").modules[0];
  assert.deepEqual(module.assigns, []);
  assert.equal(module.unsupportedAssigns.length, 1);
  assert.equal(module.unsupportedAssigns[0].rhsConnection.expression.operator, "*");
  assert.equal(module.unsupportedAssigns[0].rhsConnection.expression.left.kind, "group");
  assert.equal(module.unsupportedAssigns[0].syntax.rhs, "(a+b)*2");
  assert.equal(module.diagnostics[0].code, "unsupported-assign-expression");
});

test("occurrence templates isolate two parameter overrides while public defaults and source IR stay unchanged", () => {
  const design = parseVerilog(`module leaf #(parameter W=8)(input [W-1:0] d,output [W-1:0] q);
    assign q[W-1:0]=d[W-1:0]; endmodule
    module top(input [3:0] a,input [5:0] b,output [3:0] x,output [5:0] y);
    leaf #(.W(4)) narrow(.d(a),.q(x)); leaf #(.W(6)) wide(.d(b),.q(y)); endmodule`);
  const original = JSON.stringify(design), templates = buildModuleConnectivityTemplates(design), defaultLeaf = templates.get("leaf");
  const narrow = getOccurrenceConnectivityTemplate(templates, "top", ["narrow"]);
  const wide = getOccurrenceConnectivityTemplate(templates, "top", ["wide"]);
  assert.equal(defaultLeaf.ports.find(port => port.name === "d").width, 8);
  assert.equal(narrow.ports.find(port => port.name === "d").width, 4);
  assert.equal(wide.ports.find(port => port.name === "d").width, 6);
  assert.equal(templates.get("leaf"), defaultLeaf);
  assert.equal(getOccurrenceConnectivityTemplate(templates, "top", ["narrow"]), narrow);
  const query = analyzeHierarchicalCone(design, { rootModuleName: "top", moduleName: "leaf", occurrencePath: ["narrow"], kind: "net", localId: "q[0]" },
    { templates, direction: "fanin", faninDepth: 0 });
  assert.ok(query.nodes.some(node => node.occurrencePath.length === 0 && node.localId === "a[0]"));
  assert.ok(!query.nodes.some(node => node.occurrencePath.length === 0 && node.localId.startsWith("b[")));
  assert.equal(query.partial, false);
  assert.equal(JSON.stringify(design), original);
});

test("grandchild width expressions evaluate against the overridden parent occurrence", () => {
  const design = parseVerilog(`module leaf #(parameter W=8)(input [W-1:0] d,output [W-1:0] q);
    assign q[W-1:0]=d[W-1:0]; endmodule
    module mid #(parameter N=2)(input [N:0] d,output [N:0] q);
    leaf #(.W(N+1)) inner(.d(d),.q(q)); endmodule
    module top(input [4:0] a,output [4:0] y); mid #(.N(4)) outer(.d(a),.q(y)); endmodule`);
  const templates = buildModuleConnectivityTemplates(design);
  const grandchild = getOccurrenceConnectivityTemplate(templates, "top", ["outer", "inner"]);
  assert.equal(grandchild.ports.find(port => port.name === "d").width, 5);
  const query = analyzeHierarchicalCone(design, { rootModuleName: "top", moduleName: "leaf", occurrencePath: ["outer", "inner"], kind: "net", localId: "q[4]" },
    { templates, direction: "fanin", faninDepth: 0 });
  assert.ok(query.nodes.some(node => node.occurrencePath.length === 0 && node.localId === "a[4]"));
  assert.ok(!query.diagnostics.some(item => /missing|unresolved|mismatch/.test(item.code)));
  assert.equal(query.partial, false);
});

test("a cyclic parameter occurrence stays partial without contaminating its explicitly overridden sibling", () => {
  const design = parseVerilog(`module leaf #(parameter W=K, K=W)(input [W-1:0] d,output [W-1:0] q); assign q=d; endmodule
    module top(input [3:0] a,b,output [3:0] x,y);
    leaf #(.W(4)) good(.d(a),.q(x)); leaf bad(.d(b),.q(y)); endmodule`);
  const templates = buildModuleConnectivityTemplates(design);
  const good = analyzeHierarchicalCone(design, { rootModuleName: "top", moduleName: "leaf", occurrencePath: ["good"], kind: "net", localId: "q" },
    { templates, direction: "fanin", faninDepth: 0 });
  const bad = analyzeHierarchicalCone(design, { rootModuleName: "top", moduleName: "leaf", occurrencePath: ["bad"], kind: "net", localId: "q" },
    { templates, direction: "fanin", faninDepth: 0 });
  assert.equal(good.partial, false);
  assert.ok(!good.diagnostics.some(item => item.code === "parameter-cycle"));
  assert.equal(bad.partial, true);
  assert.ok(bad.diagnostics.some(item => item.code === "parameter-cycle" && item.occurrencePath.join("/") === "bad"));
  const badBinding = templates.get("top").cellByInstance.get("bad").pins.find(pin => pin.name === "d");
  assert.equal(badBinding.formalWidth, null);
  assert.equal(badBinding.actualWidth, 4);
  assert.equal(badBinding.childNet, null);
});

test("hierarchy maps output lvalue concatenations and ascending/nonzero formal indices by sequence position", () => {
  const design = parseVerilog(`module leaf #(parameter W=2)(input [0:W-1] d,output [W+3:4] q);
    assign q[W+3:4]=d[0:W-1]; endmodule
    module top(input a0,a1,output hi,lo); leaf #(.W(2)) u(.d({a1,a0}),.q({lo,hi})); endmodule`);
  const query = analyzeHierarchicalCone(design, { rootModuleName: "top", kind: "net", localId: "hi" }, { direction: "fanin", faninDepth: 0 });
  assert.ok(query.nodes.some(node => node.occurrencePath.length === 0 && node.localId === "a0"));
  assert.ok(!query.nodes.some(node => node.occurrencePath.length === 0 && node.localId === "a1"));
  assert.ok(query.nodes.some(node => node.occurrencePath.join("/") === "u" && node.localId === "q[4]"));
  assert.ok(query.links.every(link => link.depth === 0));
  assert.equal(query.partial, false);
});

test("occurrence caches rebuild when public source arrays are replaced and missing paths never use defaults", () => {
  const design = parseVerilog(`module leaf #(parameter W=8)(input [W-1:0] d,output [W-1:0] q); assign q=d; endmodule
    module top(input [3:0] a,output [3:0] y); leaf #(.W(4)) u(.d(a),.q(y)); endmodule`);
  const templates = buildModuleConnectivityTemplates(design), first = getOccurrenceConnectivityTemplate(templates, "top", ["u"]);
  const leaf = design.modules.find(module => module.name === "leaf");
  leaf.parameters = parseVerilog("module changed #(parameter W=10)(); endmodule").modules[0].parameters;
  const rebuilt = getOccurrenceConnectivityTemplate(templates, "top", ["u"]);
  assert.notEqual(rebuilt, first);
  assert.equal(rebuilt.ports[0].width, 4);
  assert.equal(templates.get("leaf").ports[0].width, 10);
  assert.equal(getOccurrenceConnectivityTemplate(templates, "top", ["missing"]), null);
  const missing = analyzeHierarchicalCone(design, { rootModuleName: "top", moduleName: "leaf", occurrencePath: ["missing"], kind: "net", localId: "q" }, { templates });
  assert.equal(missing.partial, true);
  assert.ok(missing.diagnostics.some(item => item.code === "missing-occurrence"));
  assert.equal(missing.nodes.length, 0);
});
