import assert from "node:assert/strict";
import test from "node:test";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { resolveCellPinFormalWidth } from "../../src/infer/cell_semantics.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const library = buildLibertyModel(parseLiberty(`library(old) {
  type(word) { bit_from: 7; bit_to: 0; bit_width: 8; }
  cell(OLD_BUF) { pin(A) { direction: input; } pin(Y) { direction: output; function: "A"; } }
  cell(OLD_BUS) { bus(A) { bus_type: word; direction: input; } bus(Y) { bus_type: word; direction: output; } }
}`));
const expressions = graph => graph.nodes.filter(node => node.operatorInfo?.origin === "expression");

test("library width lookup refreshes when public bus arrays are replaced or extended", () => {
  const libraryCell = { pins: { A: {}, B: {} }, buses: [{ name: "A", from: 7, to: 0 }] };
  const semantics = { libraryCell };
  assert.equal(resolveCellPinFormalWidth(semantics, "A"), 8);
  libraryCell.buses = [{ name: "A", from: 3, to: 0 }];
  assert.equal(resolveCellPinFormalWidth(semantics, "A"), 4);
  libraryCell.buses.push({ name: "B", from: 4, to: 11 });
  assert.equal(resolveCellPinFormalWidth(semantics, "B"), 8);
  assert.equal(resolveCellPinFormalWidth(semantics, "missing"), null);
});

function build(text, options = {}) {
  const design = parseVerilog(text), original = structuredClone(design);
  const module = design.modules.find(module => module.name === "top");
  const effective = { cellLibrary: library, ...options };
  const graph = buildSchematicGraph(module, { moduleLibrary: design.modules, ...effective });
  const template = buildModuleConnectivityTemplates(design, effective).get("top");
  assert.deepEqual(design, original);
  return { graph, template };
}

test("Liberty scalar input truncates a wide expression before the physical cell pin", () => {
  const { graph, template } = build("module top(input [7:0] a,b,output y);OLD_BUF u(.A(a+b),.Y(y));endmodule");
  const expression = expressions(graph)[0];
  assert.deepEqual([expression.operatorInfo.selfWidth, expression.operatorInfo.evaluationWidth, expression.operatorInfo.connectionWidth], [8, 8, 1]);
  const pin = graph.nodes.find(node => node.id === "cell:u").portDescriptors.find(pin => pin.rawPin === "A");
  assert.deepEqual([pin.actualWidth, pin.formalWidth], [8, 1]);
  assert.deepEqual(pin.connectionConversion, { kind: "truncate", direction: "input", fromWidth: 8, toWidth: 1 });
  const incoming = graph.edges.filter(edge => edge.target === "cell:u");
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].signalSpan?.width ?? 1, 1);
  const physical = template.cellByInstance.get("u").pins.filter(pin => pin.name === "A");
  assert.deepEqual(physical.map(pin => [pin.actualWidth, pin.formalWidth]), [[1, 1]]);
  assert.equal(template.cells.find(cell => cell.operatorInfo?.origin === "expression").operatorInfo.connectionWidth, 1);
});

test("Liberty bus input supplies the evaluation context while individual bus members stay scalar", () => {
  for (const [actual, formal, expected] of [["A", "Y", 8], ["\\A[7] ", "\\Y[7] ", 1]]) {
    const text = `module top(input [3:0] a,b,output ${expected > 1 ? "[7:0] " : ""}y);OLD_BUS u(.${actual}(a+b),.${formal}(y));endmodule`;
    const { graph, template } = build(text);
    const expression = expressions(graph)[0].operatorInfo;
    assert.deepEqual([expression.selfWidth, expression.evaluationWidth, expression.connectionWidth], [4, Math.max(4, expected), expected]);
    const pins = template.cellByInstance.get("u").pins.filter(pin => pin.name === actual.trim().replace(/^\\/, ""));
    assert.ok(pins.length > 0);
    assert.ok(pins.every(pin => pin.actualWidth === expected && pin.formalWidth === expected));
  }
});

test("verified built-in scalar interfaces also constrain expression connections", () => {
  const matched = build("module top(input [7:0] a,b,output y);NAND2_X1 u(.A1(a+b),.A2(b[0]),.ZN(y));endmodule", { cellLibrary: null });
  assert.equal(matched.graph.nodes.find(node => node.id === "cell:u").inferenceSource, "builtin");
  assert.equal(expressions(matched.graph)[0].operatorInfo.connectionWidth, 1);
  assert.equal(matched.template.cells.find(cell => cell.operatorInfo?.origin === "expression").operatorInfo.connectionWidth, 1);
});

test("module widths take priority and Cell Config keeps independent kind and direction overrides", () => {
  const source = "module top(input [3:0] a,b,output [3:0] y);OLD_BUF u(.A(a+b),.Y(y));endmodule";
  const module = build(source + "\nmodule OLD_BUF(input [15:0] A,output [3:0] Y);endmodule");
  assert.equal(expressions(module.graph)[0].operatorInfo.connectionWidth, 16);
  const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {
    OLD_BUF: { gateKind: "BUF", pins: { A: "input", Y: "output" } }
  } });
  const withLibrary = build(source, { cellConfig });
  assert.equal(withLibrary.graph.nodes.find(node => node.id === "cell:u").inferenceSource, "user-config");
  assert.equal(expressions(withLibrary.graph)[0].operatorInfo.connectionWidth, 1);
  const configured = build(source, { cellConfig, cellLibrary: null });
  assert.equal(expressions(configured.graph)[0].operatorInfo.connectionWidth, null);
  assert.equal(configured.template.cells.find(cell => cell.operatorInfo?.origin === "expression").operatorInfo.connectionWidth, null);
});

test("Liberty output expressions remain rejected with bounded scoped diagnostics after width resolution", () => {
  const { graph, template } = build("module top(input [7:0] a,b);OLD_BUF u(.A(a+b),.Y(a+b));endmodule");
  assert.equal(expressions(graph).length, 1);
  assert.equal(graph.edges.some(edge => edge.source === "cell:u"), false);
  for (const diagnostics of [graph.diagnostics, template.diagnostics]) assert.ok(diagnostics.some(item =>
    item.operation === "netlist.expressions.resolve" && item.code === "invalid-output-connection" &&
    item.instance === "u" && item.pin === "Y" && item.span.line === 1));
  const report = createCellRecognitionReporter(), logs = [];
  const context = { side: "left", requestId: 7, document: { documentId: "library-expressions", sourceRevision: 3 } };
  const log = (...args) => logs.push(args.at(-1));
  report(log, graph, context); report(log, graph, { ...context, requestId: 8 });
  const failures = logs.filter(item => item.operation === "netlist.expressions.resolve");
  assert.equal(failures.length, 1);
  assert.deepEqual([failures[0].code, failures[0].side, failures[0].requestId, failures[0].documentRevision],
    ["netlist.expressions-partial", "left", 7, 3]);
  assert.ok(failures[0].diagnostics.some(item => item.code === "invalid-output-connection" && item.pin === "Y"));
});
