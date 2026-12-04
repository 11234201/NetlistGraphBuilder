import assert from "node:assert/strict";
import test from "node:test";
import { parseExpression } from "../../src/parser/constant_expression.js";
import { evaluateConstantExpression } from "../../src/netlist/parameter_environment.js";
import { makeSignalLiteral } from "../../src/netlist/signal_literal.js";
import { analyzeExpressionSemantics } from "../../src/infer/expression_semantics.js";

const syntax = text => {
  const parsed = parseExpression(text); assert.deepEqual(parsed.diagnostics, []); return parsed.expression;
};
const analyze = (text, declarations, connectionWidth = null, extra = {}) => analyzeExpressionSemantics(syntax(text), {
  resolveReference: node => {
    const value = declarations[node.rootName];
    return typeof value === "number" ? { width: value, signed: false } : value;
  },
  resolveLiteral: node => makeSignalLiteral(node.text, node.span),
  evaluateConstant: node => evaluateConstantExpression(node, extra.parameters || {}),
  connectionWidth, ...extra
});
const child = (node, role) => node.children.find(item => item.role === role).node;

test("addition/multiplication use native width and assignment context without automatic carry/product widening", () => {
  for (const operator of ["+", "*"]) {
    const narrow = analyze(`a${operator}b`, { a: 8, b: 8 }, 8);
    const wide = analyze(`a${operator}b`, { a: 8, b: 8 }, 16);
    assert.deepEqual([narrow.selfWidth, narrow.evaluationWidth, narrow.connectionWidth], [8, 8, 8]);
    assert.deepEqual([wide.selfWidth, wide.evaluationWidth, wide.connectionWidth], [8, 16, 16]);
    assert.equal(wide.root.contextApplied, true);
    assert.equal(child(wide.root, "A").evaluationWidth, 16);
    assert.equal(child(wide.root, "A").conversions[0].stage, "evaluation");
    assert.deepEqual(wide.diagnostics, []);
  }
});

test("sample02 signed 34-bit arithmetic, 68-bit multiplication and 35-bit ternary have exact widths", () => {
  const declarations = { I1: 34, I2: 34, s: 1, w_add: 35, w_sub: 35 };
  for (const operator of ["+", "-"]) {
    const result = analyze(`$signed(I1[33:0]) ${operator} $signed(I2[33:0])`, declarations, 35);
    assert.deepEqual([result.selfWidth, result.evaluationWidth, result.connectionWidth, result.signed], [34, 35, 35, true]);
    const cast = child(result.root, "A");
    assert.deepEqual([cast.selfWidth, cast.evaluationWidth, cast.connectionWidth], [34, 34, 35]);
    assert.ok(cast.conversions.some(item => item.kind === "sign-extend" && item.stage === "connection"));
    assert.equal(child(cast, "item").evaluationWidth, 34);
  }
  const product = analyze("I1[33:0] * I2[33:0]", declarations, 68);
  assert.deepEqual([product.selfWidth, product.evaluationWidth, product.connectionWidth], [34, 68, 68]);
  const mux = analyze("s ? w_add[34:0] : w_sub[34:0]", declarations, 35);
  assert.equal(mux.root.family, "MUX"); assert.equal(mux.evaluationWidth, 35);
  assert.deepEqual(mux.root.children.map(item => item.role), ["S", "T", "F"]);
});

test("sample03 shifts keep independent count widths and comparison/logical/reduction outputs stay one bit", () => {
  const declarations = { a: 16, b: 16, sh: 4 };
  for (const operator of ["<<", ">>", "<<<", ">>>"]) {
    const result = analyze(`a[15:0] ${operator} sh[3:0]`, declarations, 32);
    assert.deepEqual([result.selfWidth, result.evaluationWidth], [16, 32]);
    assert.equal(child(result.root, "A").connectionWidth, 32);
    assert.equal(child(result.root, "B").evaluationWidth, 4);
  }
  for (const operator of ["<", ">=", "==", "===", "&&", "||"]) {
    const result = analyze(`a ${operator} b`, declarations, 8);
    assert.deepEqual([result.selfWidth, result.evaluationWidth, result.connectionWidth, result.signed], [1, 1, 8, false]);
    assert.ok(result.root.conversions.some(item => item.kind === "zero-extend" && item.fromWidth === 1));
    assert.equal(child(result.root, "A").evaluationWidth, 16);
  }
  assert.equal(analyze("&a", declarations, 8).root.family, "REDUCE_AND");
  const logic = analyze("(a[15:0]&b[15:0]) | (a[15:0]^b[15:0])", declarations, 16).root;
  assert.equal(logic.family, "OR"); assert.equal(child(child(logic, "A"), "item").family, "AND");
  assert.equal(child(child(logic, "B"), "item").family, "XOR");
});

test("sample05 casts, mixed signedness and explicit constants retain their own type boundaries", () => {
  const declarations = { a: 8, b: 8, LOGICAL_0: { width: 1, signed: false, constant: true, profileId: "upstream-logical" } };
  assert.equal(analyze("$signed(a[7:0])+$signed(b[7:0])", declarations, 9).signed, true);
  assert.equal(analyze("$unsigned(a[7:0])+$unsigned(b[7:0])", declarations, 9).signed, false);
  assert.equal(analyze("$signed(a)+b", declarations, 9).signed, false);
  const concatenated = analyze("{LOGICAL_0,a[7:0]} + {1'b0,1'b1,1'b0,1'b0,1'b0,1'b0,1'b0,1'b0,1'b0}", declarations, 9);
  assert.deepEqual([concatenated.selfWidth, concatenated.evaluationWidth], [9, 9]);
  assert.equal(child(concatenated.root, "A").wiringKind, "concat");
  assert.deepEqual(concatenated.diagnostics, []);
});

test("unsized decimal operands, sized operands and signed casts obey the fixed documented subset", () => {
  const declarations = { a: 8 };
  const unsized = analyze("a+1", declarations, 8);
  assert.deepEqual([unsized.selfWidth, unsized.evaluationWidth, unsized.connectionWidth, unsized.signed], [32, 32, 8, false]);
  assert.ok(unsized.root.conversions.some(item => item.stage === "connection" && item.kind === "truncate"));
  assert.equal(analyze("a+8'd1", declarations, 8).evaluationWidth, 8);
  assert.deepEqual([analyze("a+8'd1", declarations, 16).selfWidth, analyze("a+8'd1", declarations, 16).evaluationWidth], [8, 16]);
  assert.equal(analyze("$signed(a)+1", declarations, 8).signed, true);
  const oversized = analyze("2147483648", {}, 64);
  assert.equal(oversized.selfWidth, null);
  assert.ok(oversized.diagnostics.some(item => item.code === "unsupported-literal-width"));
  assert.equal(analyze("32'd2147483648", {}, 64).selfWidth, 32);
});

test("concat/repeat are unsigned self-determined wiring and large repeat counts stay compact", () => {
  const result = analyze("{a,b}", { a: { width: 8, signed: true }, b: 4 }, 24);
  assert.deepEqual([result.selfWidth, result.evaluationWidth, result.connectionWidth, result.signed], [12, 12, 24, false]);
  assert.equal(child(result.root, "0").evaluationWidth, 8);
  const repeated = analyze("{N{a}}", { a: 8 }, 32, { parameters: { N: 3 } });
  assert.deepEqual([repeated.selfWidth, repeated.evaluationWidth, repeated.root.repeatCount], [24, 24, 3]);
  assert.equal(repeated.root.children.length, 1);
  assert.equal(child(repeated.root, "item").selfWidth, 8);
  const huge = analyze("{1000000000{a}}", { a: 8 });
  assert.equal(huge.selfWidth, 8000000000); assert.equal(huge.root.children.length, 1);
  assert.equal(analyze("{N{a}}", { a: 8 }).widthStatus, "unknown");
  assert.equal(analyze("{-1{a}}", { a: 8 }).widthStatus, "conflict");
});

test("bit/part selects drop signedness, preserve declared index direction and support explicit cast restoration", () => {
  const declarations = { a: { width: 8, signed: true, range: { msb: 7, lsb: 0 } },
    ascending: { width: 8, signed: true, range: { msb: 0, lsb: 7 } }, n: { width: 3, signed: true, range: { msb: -1, lsb: -3 } } };
  assert.equal(analyze("a", declarations).signed, true);
  assert.equal(analyze("a[7:0]", declarations).signed, false);
  assert.equal(analyze("a[2]", declarations).signed, false);
  assert.equal(analyze("$signed(a[7:0])", declarations).signed, true);
  assert.equal(analyze("ascending[0:3]", declarations).selfWidth, 4);
  assert.equal(analyze("n[-1]", declarations).selfWidth, 1);
  assert.equal(analyze("a[0:3]", declarations).widthStatus, "conflict");
  assert.equal(analyze("a[8]", declarations).widthStatus, "conflict");
  const dynamic = analyze("a[index]", declarations);
  assert.equal(dynamic.selfWidth, 1); assert.equal(dynamic.widthStatus, "unknown");
});

test("four-state literal spelling and contextual fill differ from explicit unsigned zero extension", () => {
  for (const [source, width, kind, bit] of [["'1", 1, "fill", "1"], ["1'b1", 1, "zero-extend", undefined],
    ["'hx", 32, "fill", "x"], ["'hz", 32, "fill", "z"], ["32'hxxxxxxxx", 32, "zero-extend", undefined]]) {
    const result = analyze(source, {}, 64);
    assert.equal(result.selfWidth, width, source);
    assert.equal(result.evaluationWidth, 64, source);
    assert.equal(result.root.conversions[0].kind, kind, source);
    assert.equal(result.root.conversions[0].bit, bit, source);
  }
  const signedBased = analyze("'shffffffff", {}, 64);
  assert.equal(signedBased.selfWidth, 32); assert.equal(signedBased.signed, true);
  assert.equal(analyze("8'hxz", {}, 16).root.literal.fourState, true);
});

test("unknown and invalid reference evidence stay separate with bounded structured diagnostics", () => {
  const unknown = analyze("a+missing", { a: 8 }, 16);
  assert.equal(unknown.widthStatus, "unknown"); assert.equal(unknown.selfWidth, null);
  assert.equal(unknown.connectionWidth, 16);
  assert.ok(unknown.diagnostics.some(item => item.operation === "netlist.expression.analyze" && item.path === "root.right" && item.span.line));
  assert.equal(analyze("a", { a: { width: 0, signed: false } }, 8).widthStatus, "conflict");
  assert.equal(analyze("a", { a: 8 }, 0).widthStatus, "conflict");
  assert.equal(analyze("{a,b}", { a: Number.MAX_SAFE_INTEGER, b: 1 }).widthStatus, "conflict");
  const comparison = analyze("a<missing", { a: 8 }, 8);
  assert.equal(comparison.selfWidth, 1); assert.equal(comparison.widthStatus, "unknown");
});

test("source AST remains unchanged, paths do not depend on line numbers and callback failures remain original", () => {
  const expression = syntax("a+b"), original = JSON.stringify(expression);
  const options = { resolveReference: () => ({ width: 8, signed: false }), connectionWidth: 16 };
  const first = analyzeExpressionSemantics(expression, options);
  const second = analyzeExpressionSemantics(syntax("\n\n a+b"), options);
  assert.deepEqual(first.root.children.map(item => item.node.path), second.root.children.map(item => item.node.path));
  assert.equal(JSON.stringify(expression), original);
  const failure = new Error("reference lookup", { cause: new Error("nested") });
  assert.throws(() => analyzeExpressionSemantics(expression, { resolveReference() { throw failure; } }), error => error === failure);
  const limited = analyze("a+b+c+d", { a: 8, b: 8, c: 8, d: 8 }, 8, { maximumNodes: 3 });
  assert.equal(limited.widthStatus, "unknown");
  assert.ok(limited.diagnostics.length <= 200);
});
