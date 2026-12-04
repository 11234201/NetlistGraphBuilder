import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseCellConfig, serializeCellConfig } from "../../src/infer/cellConfig.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";

const source = name => readFileSync(new URL(`../fixtures/multibit/${name}.v`, import.meta.url), "utf8");
const graphFor = (text, options) => {
  const design = parseVerilog(text);
  const module = design.modules.find(({ name }) => name === "top") || design.modules[0];
  const before = structuredClone(design);
  const graph = buildSchematicGraph(module, { moduleLibrary: design.modules, ...options });
  assert.deepEqual(design, before);
  return graph;
};
const expressions = graph => graph.nodes.filter(({ operatorInfo }) => operatorInfo?.origin === "expression");
const cell = (graph, name) => graph.nodes.find(({ ref }) => ref?.instance === name);

test("sample 02 lowers signed arithmetic, multiplication and MUX with independent widths", () => {
  const graph = graphFor(source("02_arith_expr"));
  assert.deepEqual(expressions(graph).map(({ operatorInfo: op }) => [op.family, op.selfWidth, op.evaluationWidth, op.connectionWidth, op.signed]), [
    ["ADD", 34, 35, 35, true], ["SUB", 34, 35, 35, true], ["MUL", 34, 68, 68, false], ["MUX", 35, 35, 35, false]
  ]);
  assert.equal(graph.stats.cells, 0);
  assert.equal(graph.diagnostics.some(({ code }) => code === "unsupported-assign-expression"), false);
  const output = graph.nodes.find(({ kind, ref }) => kind === "output" && ref?.name === "O2[0]");
  const input = graph.nodes.find(({ kind, ref }) => kind === "input" && ref?.name === "I1[0]");
  const result = netlistPathIndex(graph).query({ enabled: true, starts: [input.id], ends: [output.id] });
  assert.equal(result.status, "complete");
  assert.ok(result.nodeIds.has(expressions(graph).find(({ operatorInfo }) => operatorInfo.family === "MUX").id));
  assert.ok(result.nodeIds.has(expressions(graph).find(({ operatorInfo }) => operatorInfo.family === "SUB").id));
});

test("sample 03 preserves shift, comparison and nested bitwise dependencies", () => {
  const graph = graphFor(source("03_shift_compare"));
  const nodes = expressions(graph);
  assert.deepEqual(nodes.map(({ operatorInfo: op }) => [op.family, op.evaluationWidth]),
    [["SHL", 16], ["SHR", 16], ["LT", 1], ["GE", 1], ["EQ", 1], ["AND", 16], ["XOR", 16], ["OR", 16]]);
  const or = nodes.find(({ operatorInfo }) => operatorInfo.family === "OR");
  const byId = new Map(nodes.map((node) => [node.id, node.operatorInfo.family]));
  assert.deepEqual([...new Set(graph.edges.filter(({ target }) => target === or.id).map(({ source }) => byId.get(source)))].sort(), ["AND", "XOR"]);
});

test("sample 05 handles cast provenance and the explicit unresolved-constant convention", () => {
  const original = source("05_signed_mixed");
  const profile = { operatorProfiles: { logicalConstants: true } };
  const graph = graphFor(original, profile);
  const nodes = expressions(graph);
  assert.deepEqual(nodes.map(({ operatorInfo: op }) => [op.family, op.signed, op.selfWidth]),
    [["ADD", true, 8], ["ADD", false, 8], ["ADD", false, 9]]);
  assert.ok(graph.nodes.some(({ kind, label }) => kind === "constant" && label === "1'b0"));
  assert.ok(!graph.nodes.some(({ kind, label }) => kind === "implicit" && label === "LOGICAL_0"));
  const declared = graphFor(original.replace("assign y_const", "wire [2:0] LOGICAL_0; assign y_const"), profile);
  assert.equal(expressions(declared)[2].operatorInfo.selfWidth, 11);
  assert.ok(declared.nodes.some(({ kind, label }) => kind === "implicit" && /^LOGICAL_0/.test(label)));
});

test("Cell Config preserves the explicit constants profile through JSON and applies it to wiring", () => {
  const config = parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {}, operatorProfiles: { logicalConstants: true } });
  assert.deepEqual(parseCellConfig(serializeCellConfig(config)), config);
  const text = "module top(output y); assign y=LOGICAL_0; endmodule";
  assert.ok(graphFor(text, { cellConfig: config }).nodes.some(({ kind, label }) => kind === "constant" && label === "1'b0"));
  assert.ok(graphFor(text).nodes.some(({ kind, label }) => kind === "implicit" && label === "LOGICAL_0"));
  assert.throws(() => parseCellConfig({ ...config, operatorProfiles: { aliases: [{ type: "a", family: "" }] } }), /profile aliases/i);
});

test("sample 06 retains reliable blackbox paths and reports only explicitly constrained mixed widths", () => {
  const original = source("06_unknown_operator");
  const allowed = graphFor(original);
  assert.equal(cell(allowed, "u_unknown").gateKind, "blackbox");
  assert.ok(allowed.diagnostics.some(({ code }) => code === "operator-family-unknown"));
  assert.equal(cell(allowed, "u_mismatch").operatorInfo.interfaceStatus, "verified");
  const add = { id: "test.add.equal.v1", source: "user-profile", ports: [
    { name: "A", role: "data", direction: "input" }, { name: "B", role: "data", direction: "input" },
    { name: "Y", role: "result", direction: "output" }
  ], checks: [{ kind: "equal", pins: ["A", "B", "Y"] }] };
  const constrained = graphFor(original, { operatorProfiles: { definitions: { OP_ADD: add } } });
  assert.equal(cell(constrained, "u_mismatch").operatorInfo.interfaceStatus, "mismatch");
  assert.deepEqual(cell(constrained, "u_mismatch").operatorInfo.ports.map(({ actualWidth, formalWidth }) => [actualWidth, formalWidth]),
    [[8, null], [4, null], [8, null]]);
  assert.ok(constrained.diagnostics.some(({ code, reason, span }) => code === "vector-interface-mismatch" && reason === "equal-width-required" && span?.line));
  assert.deepEqual(constrained.edges, allowed.edges);
});

test("input expressions receive formal widths and keep independent source identities", () => {
  const top = `module alu(input [15:0] a, input [15:0] b, output [15:0] y); endmodule
module top(input [7:0] x, input [7:0] z, output [15:0] y);
alu u(.a(x+z),.b(x+z),.y(y)); endmodule`;
  const graph = graphFor(top);
  const nodes = expressions(graph);
  assert.deepEqual(nodes.map(({ operatorInfo: op }) => [op.source.instance, op.source.pin, op.selfWidth, op.evaluationWidth]),
    [["u", "a", 8, 16], ["u", "b", 8, 16]]);
  assert.notEqual(nodes[0].id, nodes[1].id);
  assert.deepEqual(expressions(graphFor(`\n${top.replace(".a(x+z),.b(x+z)", ".b(x + z),.a(x + z)")}`)).map(({ id }) => id).sort(),
    nodes.map(({ id }) => id).sort());
  assert.equal(graph.diagnostics.some(({ code }) => code === "unsupported-pin-expression"), false);
});

test("an input expression computes before a narrowing connection and retains both width facts", () => {
  const graph = graphFor(`module alu(input [7:0] a, output [7:0] y); endmodule
module top(input [7:0] x, output [7:0] y); alu u(.a(x+1),.y(y)); endmodule`);
  const expression = expressions(graph)[0];
  assert.deepEqual([expression.operatorInfo.evaluationWidth, expression.operatorInfo.connectionWidth], [32, 8]);
  const instance = cell(graph, "u");
  const pin = instance.portDescriptors.find(({ rawPin }) => rawPin === "a");
  assert.deepEqual(pin.connectionConversion, { kind: "truncate", direction: "input", fromWidth: 32, toWidth: 8 });
  const edges = graph.edges.filter(({ target }) => target === instance.id);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].signalSpan.width, 8);
});

test("illegal output expressions retain their boundary and emit one scoped structured warning", () => {
  const text = "module top(input a,input b); BUF u (.A(a), .Y(a+b)); endmodule";
  const graph = graphFor(text);
  assert.equal(expressions(graph).length, 0);
  assert.equal(graph.edges.some(({ source }) => source === "cell:u"), false);
  const report = createCellRecognitionReporter(), calls = [];
  const log = (...args) => calls.push(args);
  const context = { side: "right", document: { documentId: "d", sourceRevision: 7 }, requestId: 12, provider: "native-layered" };
  report(log, graph, context);
  report(log, graph, { ...context, requestId: 13 });
  const logs = calls.map((item) => item.at(-1)).filter(({ operation }) => operation === "netlist.expressions.resolve");
  assert.equal(logs.length, 1);
  const warning = logs[0];
  assert.deepEqual([warning.side, warning.requestId, warning.documentRevision], ["right", 12, 7]);
  assert.ok(warning.diagnostics.some(({ code, instance, pin, span }) => code === "invalid-output-connection" &&
    instance === "u" && pin === "Y" && span.line === 1));
});

test("deep structural concatenation reaches the syntax boundary without losing the next connection", () => {
  const nested = "{".repeat(140) + "a" + "}".repeat(140);
  const graph = graphFor(`module top(input a,output y,z); assign y=${nested}; BUF u(.A(a),.Y(z)); endmodule`);
  assert.ok(graph.diagnostics.some(({ code, span }) => code === "unsupported-assign-expression" && span?.line === 1));
  assert.ok(graph.edges.some(({ source, target }) => source === "cell:u" && target === "output:z"));
});

test("samples 08 and 10 retain scalar gate kinds and escaped ascending syntax", () => {
  const legacy = graphFor(source("08_legacy_gate"));
  assert.deepEqual(legacy.nodes.filter(({ kind }) => kind === "cell").map(({ gateKind, operatorInfo }) => [gateKind, operatorInfo]),
    [["and", undefined], ["or", undefined], ["inv", undefined]]);
  const escaped = graphFor(source("10_attr_escape"));
  const multiply = expressions(escaped)[0];
  assert.equal(multiply.operatorInfo.family, "MUL");
  assert.match(multiply.operatorInfo.source.target, /\\w\[0\]/);
  assert.deepEqual(multiply.pinEndpoints.filter(({ rawPin }) => rawPin === "A").map(({ bitIndex }) => bitIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
});
