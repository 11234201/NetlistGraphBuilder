import assert from "node:assert/strict";
import test from "node:test";
import { analyzeLibertyFunction, LIBERTY_FUNCTION_LIMITS } from "../../src/infer/liberty_function.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";

const inputs = ["A", "B", "C", "D", "E", "F", "G", "H"];

test("Liberty classifies positive two-level compound functions independently of cell names", () => {
  for (const [kind, expressions] of [
    ["ao", ["A * B + C", "(A & B) | (C & D)", "A B C + D + E F", "G H + (D E F + A B C)"]],
    ["oa", ["(A + B) * C", "(A | B) & (C | D)", "(A+B+C) D (E+F)", "(G+H) ((D+E+F) (A+B+C))"]],
    ["aoi", ["!(A * B + C)", "((A & B) | (C & D))'", "!(A B C + D + E F)"]],
    ["oai", ["!((A + B) * C)", "((A | B) & (C | D))'", "!((A+B+C) D (E+F))"]]
  ]) {
    for (const expression of expressions) assert.deepEqual(analyzeLibertyFunction(expression, inputs),
      { kind, status: "recognized", legacyKind: "blackbox", legacyStatus: "complex" }, expression);
  }
});

test("compound classification retains direction and associativity across input permutations", () => {
  for (const expression of ["!(C + A * B)", "!(B A + C)", "!((A * B) + (C * D))", "!((D * C) + (B * A))"])
    assert.equal(analyzeLibertyFunction(expression, inputs).kind, "aoi", expression);
  for (const expression of ["!(C * (A + B))", "!((B + A) C)", "!((A + B) * (C + D))", "!((D + C) * (B + A))"])
    assert.equal(analyzeLibertyFunction(expression, inputs).kind, "oai", expression);
});

test("compound recognition rejects negative inputs, XOR, repeated dependencies and deeper alternating logic", () => {
  for (const expression of [
    "!(!A * B + C)", "!((A + !B) * C)", "!((A ^ B) + C)",
    "!((A * B) + (A * C))", "!((A + B) * (A + C))", "!(A A B + C)",
    "!((A + B) * C + D)", "!((A * B + C) * D)",
    "!(A * B + C + 0)", "!((A + B) * C * 1)", "!!(A * B + C)"
  ]) assert.deepEqual(analyzeLibertyFunction(expression, inputs), { kind: "blackbox", status: "complex" }, expression);
});

test("existing primitive, mux and constant classifications retain their exact results", () => {
  for (const [expression, kind] of [["A", "buf"], ["!A", "inv"], ["A * B", "and"],
    ["!(A * B)", "nand"], ["A + B", "or"], ["!(A + B)", "nor"], ["A ^ B", "xor"], ["(A ^ B)'", "xnor"]])
    assert.deepEqual(analyzeLibertyFunction(expression, inputs), { kind, status: "recognized" });
  assert.deepEqual(analyzeLibertyFunction("!C A + C B", inputs), { kind: "mux", status: "recognized", selectPin: "C" });
  assert.deepEqual(analyzeLibertyFunction("0", inputs), { kind: "blackbox", status: "constant" });
});

test("compound classification preserves parser budgets and unsupported-function diagnostics", () => {
  const cases = [
    ["A ".repeat(LIBERTY_FUNCTION_LIMITS.maxLength), inputs, "function length limit"],
    ["(".repeat(70) + "A * B + C" + ")".repeat(70), inputs, "function depth limit"],
    [Array.from({ length: 130 }, () => "A").join(" * ") + " + B", inputs, "function node limit"],
    ["A * B + C + D + E + F + G + H + I", [...inputs, "I"], "function variable limit"],
    ["!(A * B + MISSING)", inputs, "function references non-input MISSING"]
  ];
  for (const [expression, names, reason] of cases)
    assert.deepEqual(analyzeLibertyFunction(expression, names), { kind: "blackbox", status: "unsupported", reason });
  const library = buildLibertyModel(parseLiberty(`library(test) {
    cell(COMPOUND) { pin(A) { direction: input; } pin(B) { direction: input; }
      pin(Z) { direction: output; function: "!(A * B + MISSING)"; } }
  }`, { name: "compound.lib" }));
  assert.equal(library.cells.COMPOUND.logic.status, "unsupported");
  assert.equal(library.diagnostics.length, 1);
  const diagnostic = library.diagnostics[0];
  assert.equal(diagnostic.code, "unsupported-function");
  assert.equal(diagnostic.severity, "warning");
  assert.equal(diagnostic.cellName, "COMPOUND");
  assert.equal(diagnostic.sourceName, "compound.lib");
  assert.equal(diagnostic.span.start.line, 2);
  assert.match(diagnostic.message, /function references non-input MISSING/);
});
