import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectDefinition, inspectExpressionDefinition } from "../../src/analysis/definition_inspection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function expression(text, family) {
  const graph = buildSchematicGraph(parseVerilog(text).modules[0]);
  return graph.nodes.find(node => node.operatorInfo?.family === family);
}

const visible = ({ definitionDisplay: { overview, details } }) => [...overview, ...details];
const values = (rows, key) => rows.filter(([label]) => label === key).map(([, value]) => value);

test("expression node and sole net driver show one result conversion and both identical operand casts", () => {
  const node = expression("module top(input [7:0] a,b,output [8:0] y); assign y=$signed(a) < $signed(b); endmodule", "LT");
  const before = structuredClone(node);
  for (const inspection of [inspectDefinition(node), inspectExpressionDefinition(node.operatorInfo)]) {
    const rows = visible(inspection);
    for (const key of ["Expression", "Target", "Source", "Result conversion", "A conversion", "B conversion"]) {
      assert.equal(values(rows, key).length, 1, key);
    }
    assert.deepEqual(values(rows, "A conversion"), values(rows, "B conversion"));
    assert.deepEqual(values(rows, "Y conversion"), []);
    assert.match(values(rows, "Pin Y")[0], /output · result.*self 1-bit.*evaluation 1-bit.*connection 9-bit/);
    assert.match(values(rows, "Type")[0], /self 1-bit.*evaluation 1-bit.*connection 9-bit/);
    assert.deepEqual(values(rows, "Widths"), []);
    assert.deepEqual(values(inspection.definitionRows, "Y conversion"), values(rows, "Result conversion"));
    assert.deepEqual(inspection.definitionPresentation.details, inspection.definitionRows);
  }
  assert.deepEqual(node, before);
});

test("MUL keeps four overview and sixteen complete properties, exposing equal stage widths in details", () => {
  const node = expression(readFileSync(new URL("../fixtures/multibit/10_attr_escape.v", import.meta.url), "utf8"), "MUL");
  const { definitionRows, definitionPresentation, definitionDisplay } = inspectDefinition(node);
  assert.equal(definitionRows.length, 16);
  assert.deepEqual(definitionPresentation.details, definitionRows);
  assert.equal(definitionPresentation.overview.length, 4);
  assert.deepEqual(definitionDisplay.overview, definitionPresentation.overview);
  assert.equal(definitionDisplay.details.length, 12);
  assert.match(values(definitionDisplay.details, "Widths")[0], /self 8-bit.*evaluation 8-bit.*connection 8-bit/);
  assert.match(values(definitionDisplay.details, "Signedness")[0], /Verilog operator rule/);
});

test("conversion identity includes the stage and properties cannot shadow expression evidence", () => {
  const conversion = { stage: "cast", kind: "reinterpret", fromWidth: 8, toWidth: 8 };
  const inspection = inspectExpressionDefinition({
    origin: "expression", family: "DFF", symbol: "DFF", interfaceStatus: "verified", widthStatus: "known",
    source: { expressionText: "a+b", text: "(a+b)*c", span: { line: 42 } },
    conversions: [conversion], ports: [{ name: "Y", role: "result", direction: "output",
      conversions: [{ ...conversion, stage: "connection" }, { ...conversion }] }],
    properties: { Source: { value: "code", source: "override" } }
  });
  const rows = visible(inspection);
  assert.deepEqual(values(rows, "Operator"), ["DFF"]);
  assert.deepEqual(values(inspection.definitionRows, "Operator"), ["DFF · DFF"]);
  assert.deepEqual(values(rows, "Source"), ["Line 42, column 1", "code · override"]);
  assert.deepEqual(values(rows, "Assignment expression"), ["(a+b)*c"]);
  assert.deepEqual(values(rows, "Result conversion"), ["reinterpret · 8-bit → 8-bit"]);
  assert.deepEqual(values(rows, "Y conversion"), ["reinterpret · 8-bit → 8-bit"]);
  assert.equal(values(inspection.definitionRows, "Y conversion").length, 2);
});

test("a diagnostic shown in the overview leaves all later diagnostics, the reason and pin facts intact", () => {
  const diagnostic = { code: "mismatch", reason: "width", pin: "DATA" };
  const node = { ref: { type: "OP_MUX" }, subtitle: "pretty", semanticInferenceSource: "config", inferenceSource: "custom",
    operatorInfo: { origin: "instance", originalType: "OP_MUX", semanticSource: "config", provenance: "operator-profile",
      family: "MUX", interfaceStatus: "mismatch", widthStatus: "conflict", reason: "check profile",
      diagnostics: [diagnostic, { ...diagnostic }, { ...diagnostic, pin: "SEL" }],
      ports: [{ name: "DATA", role: "data", actualWidth: 8, formalWidth: 8 }] }
  };
  const inspection = inspectDefinition(node);
  assert.deepEqual(values(inspection.definitionRows, "Inference"), ["custom"]);
  assert.deepEqual(values(inspection.definitionRows, "Original type"), ["OP_MUX"]);
  const rows = visible(inspection);
  for (const key of ["Inference", "Original type", "Operator origin"]) assert.deepEqual(values(rows, key), []);
  for (const key of ["Interface", "Width status", "Operator", "Origin", "Reason"]) assert.equal(values(rows, key).length, 1);
  assert.match(values(rows, "Pin DATA")[0], /actual 8-bit · formal 8-bit/);
  assert.deepEqual(values(rows, "Diagnostic"), [
    "mismatch · width · DATA · 2 more in details", "mismatch · width · DATA", "mismatch · width · SEL"
  ]);
});

test("operator reasons follow pin conversions and an absent semantic source does not repeat the origin", () => {
  const operatorInfo = { family: "MUX", provenance: "gate", interfaceStatus: "verified", widthStatus: "known",
    reason: "matched by name", ports: [{ name: "A", conversions: [{ stage: "connection", kind: "truncate", fromWidth: 3, toWidth: 1 }] }] };
  const inspection = inspectDefinition({ operatorInfo });
  assert.deepEqual(inspection.definitionPresentation.overview, [
    ["Operator", "MUX"], ["Origin", "Ordinary gate-level MUX"],
    ["A conversion", "truncate · 3-bit → 1-bit"], ["Reason", "matched by name"]
  ]);
  assert.deepEqual(values(inspection.definitionRows, "Operator origin"), ["Ordinary gate-level MUX"]);
  for (const key of ["Operator origin", "Reason", "A conversion"]) assert.deepEqual(values(inspection.definitionDisplay.details, key), []);
});

test("library identity stays in summary and complete properties, with one status, function and conversion per formal pin", () => {
  const conversion = { direction: "input", kind: "truncate", fromWidth: 4, toWidth: 1 };
  const inspection = inspectDefinition({ inferenceSource: "liberty",
    libraryInfo: { name: "demo", sourceName: "demo.lib", logicStatus: "known", functions: { RESULT: "!(X Y)" } },
    portDescriptors: ["X", "X", "Y"].map(rawPin => ({ rawPin, connectionConversion: conversion })) });
  const x = ["X connection", "input · truncate · 4 → 1 bits"];
  const y = ["Y connection", "input · truncate · 4 → 1 bits"];
  assert.deepEqual(inspection.definitionRows, [
    ["Inference", "liberty"], ["Library", "demo"], ["Library file", "demo.lib"],
    ["Library logic", "known"], ["Function RESULT", "!(X Y)"], x, y
  ]);
  assert.deepEqual(inspection.definitionDisplay, {
    overview: [["Library logic", "known"], x, y], details: [["Function RESULT", "!(X Y)"]]
  });
  assert.deepEqual(inspectDefinition({ inferenceSource: "name" }).definitionDisplay, { overview: [], details: [] });
});

test("the built-in category shown as the semantic gate leaves status, families and per-output inputs", () => {
  const inspection = inspectDefinition({ semanticGateKind: "blackbox", gateKind: "custom",
    builtinInfo: { category: "logic", status: "resolved", sourceFamilies: ["A", "B"], outputs: { X: [], Y: ["a", "b"] } }
  });
  assert.deepEqual(inspection.definitionRows[0], ["Cell category", "logic"]);
  assert.deepEqual(inspection.definitionDisplay, {
    overview: [["Logic status", "resolved"]],
    details: [["Built-in families", "A, B"], ["Inputs for X", "constant"], ["Inputs for Y", "a, b"]]
  });
});
