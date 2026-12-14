import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseCellConfig, serializeCellConfig } from "../../src/infer/cellConfig.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { collectCellTypeSummary, createCellDefinitionDraft } from "../../src/domains/netlist/cell_definition_query.js";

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
const muxProfileConfig = parseCellConfig(readFileSync(new URL("../fixtures/multibit/01_vector_mux_cell_config.json", import.meta.url), "utf8"));

test("unconfigured vector MUX suffixes use formal ports in both the graph and hierarchy", () => {
  for (const type of ["xxx_MUX", "WORD_MUX", "MUX", "\\vendor/path_mux "]) {
    const text = `module top(input [7:0] a,b, input s, output [3:0] y);
      ${type} u(.Z(y),.SEL(s),.B({b[7:6],b[1:0]}),.A(a[3:0])); endmodule`;
    const graph = graphFor(text), node = cell(graph, "u");
    const module = parseVerilog(text).modules[0];
    const template = createModuleConnectivityTemplate(module).cellByInstance.get("u");
    assert.deepEqual([node.gateKind, template.semantics.kind, node.inferenceSource], ["mux", "mux", "rule"], type);
    assert.equal(node.operatorInfo.originalType, module.cells[0].type);
    assert.deepEqual(template.operatorInfo, node.operatorInfo);
    assert.deepEqual([node.operatorInfo.provenance, node.operatorInfo.family, node.operatorInfo.interfaceStatus],
      ["gate", "MUX", "verified"]);
    assert.deepEqual(node.operatorInfo.ports.map(({ name, direction, role, actualWidth }) => [name, direction, role, actualWidth]),
      [["A", "input", "data", 4], ["B", "input", "data", 4], ["SEL", "input", "select", 1], ["Z", "output", "result", 4]]);
    assert.equal(node.pinDirections.SEL.role, "select");
    assert.equal(node.pinDirections.Z.direction, "output");
    assert.ok(!graph.diagnostics.some(({ instance }) => instance === "u"));
  }
});

test("binary MUX uses the named branch count and rejects conflicts without losing connectivity", () => {
  const text = `module top(input [3:0] a,b,c,d, input [1:0] s, output [3:0] y);
    CORE_MUX u(.D3(d),.D1(b),.S(s),.Y(y),.D0(a),.D2(c)); endmodule`;
  const mux = cell(graphFor(text), "u");
  assert.equal(mux.gateKind, "mux");
  assert.equal(createCellDefinitionDraft(collectCellTypeSummary(parseVerilog(text), "CORE_MUX")).definition.gateKind, "AUTO");
  assert.equal(mux.operatorInfo.interfaceStatus, "verified");
  assert.deepEqual(mux.operatorInfo.ports.filter(port => port.role === "data").map(port => port.order), [0, 1, 2, 3]);
  const wrong = graphFor(text.replace(".S(s)", ".S(s[0])"));
  assert.equal(cell(wrong, "u").gateKind, "blackbox");
  assert.ok(wrong.diagnostics.some(item => item.code === "vector-interface-mismatch" && item.pin === "S" &&
    item.actual === 1 && item.expected === 2 && item.instance === "u"));
  assert.ok(wrong.edges.some(edge => edge.source === "cell:u" && edge.target.startsWith("output:y")));
  const conflict = graphFor(text.replace("CORE_MUX", "AND_MUX"));
  assert.equal(cell(conflict, "u").gateKind, "blackbox");
  assert.ok(conflict.diagnostics.some(item => item.code === "naming-ambiguous"));
  assert.equal(cell(graphFor(text.replace("CORE_MUX", "CORE_MUX_EXTRA")), "u").gateKind, "blackbox");
});

test("numbered scalar mux inputs and unused outputs still follow the gate conventions", () => {
  const text = `module top(input a,b,s, output y);
    LIB_MUX numbered(.A1(a),.A2(b),.S(s),.Y(y));
    LIB_MUX unused(.A(a),.B(b),.S(s),.Y()); endmodule`;
  const graph = graphFor(text);
  assert.equal(cell(graph, "numbered").operatorInfo.interfaceStatus, "verified");
  assert.equal(cell(graph, "unused").gateKind, "mux");
  assert.equal(cell(graph, "unused").operatorInfo.interfaceStatus, "unknown");
  const malformed = graphFor(`module top(input [7:0] a,b, input [3:0] s, output [7:0] y);
    LIB_PMUX2_X1 u(.A(a),.B(b),.S(s),.Y(y)); endmodule`);
  assert.equal(cell(malformed, "u").gateKind, "blackbox");
  assert.equal(cell(malformed, "u").operatorInfo.interfaceStatus, "mismatch");
});

test("a packed PMUX is distinct from a binary MUX even with a single select bit", () => {
  for (const [type, width] of [["CORE_PMUX", 3], ["OP_PMUX", 2], ["PMUX", 1]]) {
    const text = `module top(input [3:0] a, input [${4 * width - 1}:0] b, input [${width - 1}:0] s, output [3:0] y);
      ${type} u(.A(a),.B(b),.S(s),.Y(y)); endmodule`;
    const graph = graphFor(text), node = cell(graph, "u"), info = node.operatorInfo;
    assert.deepEqual([node.gateKind, node.title, info.family, info.interfaceStatus], ["pmux", "PMUX", "PMUX", "unknown"]);
    assert.deepEqual(info.ports.map(({ role, actualWidth }) => [role, actualWidth]),
      [["default-data", 4], ["packed-data", 4 * width], ["select", width], ["result", 4]]);
    assert.equal(node.pinDirections.S.role, "select");
    assert.equal(node.pinDirections.Y.direction, "output");
    assert.equal(info.properties.selectEncoding, undefined);
    assert.ok(info.diagnostics.some(({ reason }) => reason === "property-evidence-required:selectEncoding"));
    assert.ok(!graph.diagnostics.some(({ code }) => code.startsWith("naming-")));
    const summary = collectCellTypeSummary(parseVerilog(text), type);
    assert.equal(createCellDefinitionDraft(summary).definition.gateKind, "AUTO");
    const wrong = cell(graphFor(text.replace(".B(b)", ".B(b[0])")), "u");
    assert.deepEqual([wrong.gateKind, wrong.operatorInfo.interfaceStatus], ["blackbox", "mismatch"]);
    const forced = cell(graphFor(text, { cellConfig: { cells: { [type]: { gateKind: "BLACKBOX", pins: {} } } } }), "u");
    assert.deepEqual([forced.gateKind, forced.inferenceSource, forced.operatorInfo], ["blackbox", "user-config", undefined]);
  }
});

test("an exact pre-mapping convention is distinct from ordinary MUX evidence and preserves sample 01 topology", () => {
  const netlist = source("01_vector_mux");
  const ordinary = graphFor(netlist);
  const premapped = graphFor(netlist, { cellConfig: muxProfileConfig });
  assert.deepEqual(premapped.edges, ordinary.edges);
  assert.deepEqual(parseCellConfig(serializeCellConfig(muxProfileConfig)), muxProfileConfig);
  for (const name of ["u3", "u5"]) {
    assert.equal(cell(ordinary, name).operatorInfo.provenance, "gate");
    const node = cell(premapped, name), info = node.operatorInfo;
    assert.deepEqual([info.provenance, info.family, info.interfaceStatus, info.originalType], ["premapped", "MUX", "verified", "OP_MUX"]);
    assert.equal(info.properties.selectEncoding.value, "binary");
    assert.deepEqual(info.ports.map(({ name, role, actualWidth }) => [name, role, actualWidth]),
      [["A", "data", 2], ["B", "data", 2], ["S", "select", 1], ["Y", "result", 2]]);
    const rows = new Map(inspectGraphNode(premapped, node).definitionRows);
    assert.match(rows.get("Operator origin"), /Known pre-mapping operator/);
    assert.equal(rows.get("Original type"), "OP_MUX");
    assert.match(rows.get("Source"), /Line \d+, column \d+/);
  }
});

test("declared modules, Cell Config and Liberty override matching pre-mapping type conventions", () => {
  const text = "module top(input a,b,s,output y); OP_MUX u(.A(a),.B(b),.S(s),.Y(y)); endmodule";
  const config = parseCellConfig({ ...muxProfileConfig, cells: { OP_MUX: { gateKind: "MUX", pins: { A: "input", B: "input", S: "input", Y: "output" } } } });
  const library = buildLibertyModel(parseLiberty(`library(mapped) { cell(OP_MUX) {
    pin(A) { direction : input; } pin(B) { direction : input; } pin(S) { direction : input; }
    pin(Y) { direction : output; function : "(!S * A) + (S * B)"; } } }`));
  for (const [options, expectedSource] of [[{ cellConfig: config }, "user-config"], [{ cellConfig: muxProfileConfig, cellLibrary: library }, "library"]]) {
    const graph = graphFor(text, options), node = cell(graph, "u"), info = node.operatorInfo;
    assert.deepEqual([info.provenance, info.semanticSource, info.interfaceStatus], ["gate", expectedSource, "verified"]);
    assert.equal(info.ports.find(({ name }) => name === "S").role, "select");
    assert.match(new Map(inspectGraphNode(graph, node).definitionRows).get("Operator origin"), /Ordinary gate-level MUX/);
  }
  const hierarchical = cell(graphFor(`${text}\nmodule OP_MUX(input A, B, S, output Y); endmodule`, { cellConfig: config, cellLibrary: library }), "u");
  assert.equal(hierarchical.operatorInfo, undefined);
  assert.equal(hierarchical.referencedModuleName, "OP_MUX");
  assert.deepEqual(hierarchical.navigationTarget, { kind: "unit", id: "OP_MUX" });
});

test("an ordinary MUX uses its configured or Liberty select name and keeps exact physical slots", () => {
  for (const selectPin of ["SEL", "CHOICE"]) {
    const text = `module top(input a,b,s,output y); CUSTOM_MUX u(.A(a),.B(b),.${selectPin}(s),.Y(y)); endmodule`;
    const cellConfig = parseCellConfig({ ...muxProfileConfig, cells: { CUSTOM_MUX: { gateKind: "MUX",
      pins: { A: "input", B: "input", [selectPin]: "input", Y: "output" } } } });
    const cellLibrary = buildLibertyModel(parseLiberty(`library(mapped) { cell(CUSTOM_MUX) {
      pin(A) { direction : input; } pin(B) { direction : input; } pin(${selectPin}) { direction : input; }
      pin(Y) { direction : output; function : "(!${selectPin} * A) + (${selectPin} * B)"; } } }`));
    const graph = graphFor(text, selectPin === "SEL" ? { cellConfig } : { cellLibrary }), node = cell(graph, "u");
    assert.equal(node.operatorInfo.provenance, "gate");
    assert.deepEqual(node.portDescriptors.filter(({ role }) => role === "select").map(({ rawPin }) => rawPin), [selectPin]);
    assert.ok(graph.edges.some(({ source, target, targetPin }) => source === "input:s" && target === node.id && targetPin === selectPin));
  }
  const inferred = cell(graphFor("module top(input a,b,s,output y); OP_MUX u(.A(a),.B(b),.SEL(s),.Y(y)); endmodule"), "u");
  assert.equal(inferred.operatorInfo.provenance, "gate");
  assert.equal(inferred.operatorInfo.ports.find(({ name }) => name === "SEL").role, "select");
});

test("a mismatched exact profile remains a candidate and reports one scoped recognition warning", () => {
  const text = "module top(input [1:0] a,s,input b,output [1:0] y); OP_MUX u(.A(a),.B(b),.S(s),.Y(y)); endmodule";
  const graph = graphFor(text, { cellConfig: muxProfileConfig }), node = cell(graph, "u"), info = node.operatorInfo;
  assert.deepEqual([info.provenance, info.interfaceStatus, info.widthStatus], ["candidate", "mismatch", "conflict"]);
  assert.deepEqual(graph.edges.filter(({ target }) => target === node.id).map(({ targetPin, signalSpan }) => [targetPin, signalSpan?.width ?? 1]).sort(),
    [["A", 2], ["B", 1], ["S", 2]]);
  assert.match(new Map(inspectGraphNode(graph, node).definitionRows).get("Operator origin"), /Unverified candidate/);

  const report = createCellRecognitionReporter(), log = createProcessLog();
  const logger = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { side: "left", document: { documentId: "test-document", sourceRevision: 7 }, requestId: 16, provider: "anchor-layered" };
  report(logger, graph, context);
  report(logger, graph, { ...context, requestId: 17 });
  const entries = log.toJsonLines().trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.details.operation === "cell.recognize");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].details.code, "cell.naming-unverified");
  assert.deepEqual([entries[0].level, entries[0].details.view, entries[0].details.documentId, entries[0].details.documentRevision,
    entries[0].details.side, entries[0].details.requestId], ["warning", "compare", "test-document", 7, "left", 16]);
  assert.ok(entries[0].details.diagnostics.some(({ code, reason, instance, pin, span }) =>
    code === "vector-interface-mismatch" && reason === "width-constraint-conflict" && instance === "u" && pin === "S" && span.line === 1));
});

test("verified GTECH arithmetic and RTL retain distinct source and width evidence", () => {
  const graph = graphFor(`module top(input [31:0] a,b,input s,output [31:0] y,z,output [32:0] wider,output compare);
    ADD_UNS_OP u(.A(a),.B(b),.Z(y)); LEQ_TC_OP u_cmp(.A(a),.B(b),.Z(compare));
    assign z=s ? a : b;
    assign wider=a+b;
    endmodule`);
  const add = cell(graph, "u").operatorInfo;
  assert.deepEqual([add.family, add.provenance, add.signed, add.interfaceStatus], ["ADD", "gtech", false, "verified"]);
  assert.deepEqual(add.ports.map(({ name, actualWidth }) => [name, actualWidth]), [["A", 32], ["B", 32], ["Z", 32]]);
  const comparison = cell(graph, "u_cmp").operatorInfo;
  assert.deepEqual([comparison.family, comparison.provenance, comparison.symbol, comparison.signed], ["LE", "gtech", "≤", true]);
  const [mux, wider] = expressions(graph).map(({ operatorInfo }) => operatorInfo);
  assert.deepEqual([mux.provenance, mux.symbol, mux.ports.find(({ role }) => role === "select").name], ["rtl", "?:", "S"]);
  assert.deepEqual([wider.provenance, wider.symbol, wider.connectionWidth], ["rtl", "+", 33]);
});

test("only valid exact profiles establish GTECH MUX pin direction and provenance", () => {
  const text = "module top(input a,b,s,output z); GTECH_MUX2 u(.A(a),.B(b),.S(s),.Z(z)); endmodule";
  const graph = graphFor(text), info = cell(graph, "u").operatorInfo;
  assert.deepEqual([info.provenance, info.family, info.match.source, info.interfaceStatus],
    ["gtech", "MUX", "known-gtech-type", "verified"]);
  assert.equal(info.properties.selectEncoding.value, "binary");
  const ambiguous = cell(graphFor(text.replace("GTECH_MUX2", "OTHER_GTECH_MUX2")), "u");
  assert.equal(ambiguous.operatorInfo.provenance, "gate");

  const profile = { id: "broken", source: "test", family: "MUX", provenance: "gtech", ports: [
    { name: "B", role: "result", direction: "output" }, { name: "A", role: "data", direction: "input" }
  ], checks: [{ kind: "constant", pin: "not-a-profile-pin", width: 1 }] };
  const malformed = cell(graphFor(text, { operatorProfiles: { definitions: { GTECH_MUX2: profile } } }), "u");
  assert.equal(malformed.pinDirections.B.direction, "input");
  assert.equal(malformed.operatorInfo.provenance, "candidate");
  assert.ok(malformed.operatorInfo.diagnostics.some(({ reason }) => reason === "invalid-profile-definition"));
});

test("declared selectors retain ordered data and vector or independent select pins", () => {
  const cellConfig = parseCellConfig(readFileSync(new URL("../fixtures/multibit/p8_selector_cell_config.json", import.meta.url), "utf8"));
  const netlist = source("p8_selectors"), graph = graphFor(netlist, { cellConfig });
  const vector = cell(graph, "vector_select"), separate = cell(graph, "pin_select");
  assert.deepEqual([vector, separate].map(({ operatorInfo: info }) => [info.family, info.provenance, info.interfaceStatus, info.properties.selectEncoding.value]),
    [["SELECTOR", "gtech", "verified", "one-hot"], ["SELECTOR", "gtech", "verified", "priority"]]);
  assert.deepEqual(vector.operatorInfo.ports.filter(({ role }) => role === "data").map(({ name, order }) => [name, order]),
    [["D0", 0], ["D1", 1], ["D2", 2], ["D3", 3]]);
  assert.deepEqual(vector.portDescriptors.filter(({ role }) => role === "select").map(({ rawPin, actualWidth }) => [rawPin, actualWidth]),
    [["SEL", 4]]);
  assert.ok(graph.edges.some(({ target, targetPin, signalSpan }) => target === vector.id && targetPin === "SEL" &&
    signalSpan.signalId === "sel" && signalSpan.width === 4 && signalSpan.left === 3 && signalSpan.right === 0));
  assert.deepEqual(separate.portDescriptors.filter(({ role }) => role === "select").map(({ rawPin }) => rawPin), ["S0", "S1"]);
  assert.equal(separate.operatorInfo.properties.priorityOrder.value, "lsb-first");
  const mismatch = cell(graphFor(netlist.replace("[3:0] sel", "[2:0] sel"), { cellConfig }), "vector_select").operatorInfo;
  assert.equal(mismatch.provenance, "candidate");
  assert.ok(mismatch.diagnostics.some(({ reason }) => reason === "selector-width-conflict"));
});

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
  assert.ok(!allowed.diagnostics.some(({ code }) => code === "operator-family-unknown"));
  const scoped = graphFor(original, { operatorProfiles: { namespaces: ["OP_"] } });
  assert.ok(scoped.diagnostics.some(({ code }) => code === "operator-family-unknown"));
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
