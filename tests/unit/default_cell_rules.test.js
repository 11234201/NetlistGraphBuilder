import assert from "node:assert/strict";
import test from "node:test";
import { inferCellKind, inferPinDirection } from "../../src/infer/defaultCellRules.js";
import { resolveCellSemantics } from "../../src/infer/cell_semantics.js";
import { resolveCellConnectivity } from "../../src/infer/cell_connectivity.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";

const graphFor = (type, connections = ".A(a),.B(b),.Y(y)", options = {}) => {
  const module = parseVerilog(`module top(input a,input b,input s,output y); ${type} g(${connections}); endmodule`).modules[0];
  return { module, graph: buildSchematicGraph(module, { builtinCellRecognition: false, ...options }) };
};
const cellOf = (graph) => graph.nodes.find((node) => node.id === "cell:g");
const connectivity = (node) => resolveCellConnectivity(node, {
  inputPins: node.portDescriptors.filter((pin) => pin.direction === "input").map((pin) => pin.pin),
  outputPins: node.portDescriptors.filter((pin) => pin.direction === "output").map((pin) => pin.pin)
});

test("one fallback recognizes leading and embedded gate cores with arbitrary adjacent text", () => {
  for (const type of ["AND2tail", "prefixAND2suffix", "ALPHA_AND2_X1"]) {
    const result = inferCellKind(type);
    assert.equal(result.kind, "and", type);
    assert.equal(result.source, "rule");
    assert.equal(result.naming.core, "AND2");
    assert.equal(type.slice(result.naming.start, result.naming.end), "AND2");
    assert.equal(result.naming.originalType, type);
    const { graph } = graphFor(type);
    assert.equal(cellOf(graph).gateKind, "and");
    assert.equal(cellOf(graph).namingInference.interface, "compatible");
    assert.equal(cellOf(graph).namingInference.semanticConfidence, "heuristic");
    assert.equal(cellOf(graph).pinDirections.Y.direction, "output");
    assert.deepEqual(connectivity(cellOf(graph)).dependencies.get("Y"), ["A", "B"]);
  }
  const escaped = inferCellKind("ßAND2suffix");
  assert.equal(escaped.naming.start, 1);
  assert.equal(escaped.naming.originalType.slice(escaped.naming.start, escaped.naming.end), "AND2");
});

test("longest compound cores own their interval and conflicting cores stay unknown", () => {
  for (const [type, core, kind] of [["prefixXNOR2suffix", "XNOR2", "xnor"], ["prefixNAND2suffix", "NAND2", "nand"],
    ["ALPHA_ADFFR_PN_CELL", "ADFFR_PN", "dff"], ["BETA_LOGIC_NOT_CELL", "LOGIC_NOT", "logic_not"],
    ["BETA_EQ_CELL", "EQ", "eq"]]) {
    const result = inferCellKind(type);
    assert.equal(result.kind, kind);
    assert.equal(result.naming.core, core);
    assert.equal(result.naming.status, "candidate");
  }
  for (const type of ["AND2_INV", "NAND2NOR2", "ADFFR_PN_MUX2", "AND2AND3"]) {
    const result = inferCellKind(type);
    assert.equal(result.kind, "blackbox");
    assert.equal(result.naming.status, "ambiguous");
    assert.equal(result.naming.candidates.length, 2);
  }
  assert.equal(inferCellKind("MYSTERY").naming.status, "unknown");
  assert.equal(inferCellKind("x".repeat(4097)).naming.status, "budget-exceeded");
  assert.equal(inferCellKind("OR_".repeat(33)).naming.status, "budget-exceeded");
});

test("legacy naming budgets count only cores supported by the frozen projection", () => {
  const type = "AND2_".repeat(32) + "AO21";
  const legacy = inferCellKind(type, null, { preserveLegacyKinds: true });
  assert.equal(legacy.kind, "and");
  assert.equal(legacy.source, "rule");
  assert.equal(legacy.naming.status, "candidate");
  assert.equal(legacy.naming.version, 2);
  const { graph } = graphFor(type);
  assert.equal(cellOf(graph).gateKind, "and");
  assert.equal(cellOf(graph).namingInference.interface, "compatible");
  assert.deepEqual(graph.diagnostics, []);
  assert.equal(inferCellKind(type).naming.status, "budget-exceeded");
  assert.equal(inferCellKind(type + "_AND2", null, { preserveLegacyKinds: true }).naming.status, "budget-exceeded");
});

test("register and mux pin conventions follow their core without requiring a named wrapper", () => {
  for (const type of ["ADFFR_PNtail", "prefixADFFR_PNsuffix"]) {
    for (const pin of ["clocked_on", "next_state", "clear"]) {
      assert.deepEqual(inferPinDirection(pin, type), { direction: "input", source: "cell-rule" });
    }
    const { graph } = graphFor(type, ".clocked_on(s),.next_state(a),.clear(b),.Q(y)");
    assert.equal(cellOf(graph).gateKind, "dff");
    assert.equal(connectivity(cellOf(graph)).traversable, true);
    assert.deepEqual(connectivity(cellOf(graph)).dependencies.get("Q"), ["clear", "clocked_on", "next_state"]);
  }
  const { graph } = graphFor("prefixMUX2suffix", ".A(a),.B(b),.S(s),.Y(y)");
  assert.equal(cellOf(graph).gateKind, "mux");
  assert.deepEqual(cellOf(graph).pinDirections.S, { direction: "input", source: "cell-rule", role: "select", side: "left" });
  assert.equal(cellOf(graphFor("MYSTERY", ".clocked_on(s),.clear(b),.Q(y)").graph).gateKind, "blackbox");
});

test("incompatible, duplicated, vector or direction-conflicting interfaces reject shape candidates", () => {
  for (const connections of [".A(a),.Y(y)", ".A(a),.B(b),.Y(y),.Z(y)", ".A(a),.A(b),.Y(y)",
    ".A({a,b}),.B(b),.Y(y)", ".A(a[3:0]),.B(b),.Y(y)", ".A(),.B(b),.Y(y)"]) {
    const { graph } = graphFor("prefixAND2suffix", connections);
    const node = cellOf(graph);
    assert.equal(node.gateKind, "blackbox", connections);
    assert.equal(node.namingInference.interface, "incompatible");
    assert.ok(graph.diagnostics.some((entry) => entry.code === "naming-interface-mismatch"));
    assert.equal(connectivity(node).traversable, true, "shape rejection does not remove structurally directed pins");
  }
  const { graph } = graphFor("prefixAND2suffix", undefined, { overrides: { cellPinDirections: { g: { A: "unknown" } } } });
  assert.equal(cellOf(graph).pinDirections.A.source, "override");
  assert.equal(cellOf(graph).pinDirections.A.direction, "unknown");
  assert.equal(cellOf(graph).gateKind, "blackbox");
});

test("naming confidence remains distinct from structural Show Path connectivity", () => {
  for (const [type, pins] of [["FLOOR2", ".A(a),.B(b),.Y(y)"], ["prefixINVtail", ".A(a),.Y(y)"]]) {
    const { graph } = graphFor(type, pins);
    assert.notEqual(cellOf(graph).gateKind, "blackbox");
    const result = netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
    assert.equal(result.status, "complete");
    assert.deepEqual([...result.nodeIds].sort(), ["cell:g", "input:a", "output:y"]);
    assert.deepEqual(result.reasons, []);
  }
  const { graph } = graphFor("AND2_X1", ".A1(a),.A2(b),.ZN(y)");
  assert.equal(cellOf(graph).namingInference.semanticConfidence, "supported-convention");
  assert.deepEqual(connectivity(cellOf(graph)).dependencies.get("ZN"), ["A1", "A2"]);
  const lower = graphFor("and2_x1", ".A1(a),.A2(b),.ZN(y)").graph;
  assert.deepEqual(connectivity(cellOf(lower)).dependencies.get("ZN"), ["A1", "A2"]);
  for (const pins of [".CLK(a),.RESET(b),.Y(y)", ".a(a),.A(b),.Y(y)"]) {
    const unexpected = cellOf(graphFor("NAND2", pins).graph);
    assert.equal(unexpected.namingInference.interface, "compatible");
    assert.equal(unexpected.namingInference.semanticConfidence, "heuristic");
    assert.equal(connectivity(unexpected).traversable, true, "structural connectivity does not require a Boolean pin convention");
  }
  const lowerCompound = cellOf(graphFor("AOI21_X1", ".a(a),.b1(b),.b2(s),.zn(y)").graph);
  assert.equal(lowerCompound.namingInference.interface, "compatible");
  assert.equal(lowerCompound.namingInference.semanticConfidence, "heuristic");
  assert.deepEqual(connectivity(lowerCompound).dependencies.get("zn"), ["a", "b1", "b2"]);
});

test("declared vector references and wide literals cannot masquerade as scalar gate inputs", () => {
  for (const reference of ["bus", "4'b0010"]) {
    const module = parseVerilog(`module top(input [3:0] bus,input a,output y);
      NAND2_X8 g(.A(${reference}),.B(a),.Y(y)); endmodule`).modules[0];
    const graph = buildSchematicGraph(module, { builtinCellRecognition: false });
    const node = cellOf(graph);
    assert.equal(node.namingInference.interface, "incompatible");
    assert.equal(connectivity(node).traversable, true);
    const template = createModuleConnectivityTemplate(module, new Map(), { builtinCellRecognition: false });
    assert.equal(template.cells[0].semantics.naming.interface, "incompatible");
  }
});

test("names and IR stay intact across graph, hierarchy, caption and explicit title projection", () => {
  const { module, graph } = graphFor("prefixADFFR_PNsuffix", ".next_state(a),.Q(y)");
  const before = JSON.stringify(module), node = cellOf(graph);
  const template = createModuleConnectivityTemplate(module, new Map(), { builtinCellRecognition: false });
  assert.deepEqual(template.cells[0].semantics.naming, node.namingInference);
  assert.equal(node.ref.type, "prefixADFFR_PNsuffix");
  assert.equal(node.subtitle, "prefixADFFR_PNsuffix");
  const primitive = (extra = {}) => createNetlistNodePrimitive({ ...node, x: 0, y: 0, width: 140, height: 70, ports: [], ...extra });
  assert.ok(JSON.stringify(primitive()).includes("ADFFR_PN"));
  const custom = JSON.stringify(primitive({ title: "Custom caption", hasExplicitTitle: true }));
  assert.ok(custom.includes("Custom caption"));
  assert.ok(!custom.includes('"text":"ADFFR_PN"'));
  assert.equal(JSON.stringify(module), before);
});

test("naming warnings retain operation scope and JSONL diagnostics without unknown-cell noise", () => {
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const { graph } = graphFor("AND2_INV");
  const context = { document: { documentId: "naming", sourceRevision: 3 }, side: "right", requestId: 7 };
  report(write, graph, context); report(write, graph, context);
  const rows = log.toJsonLines().split("\n").filter(Boolean).map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].level, "warning");
  assert.equal(rows[0].details.operation, "cell.recognize");
  assert.equal(rows[0].details.code, "cell.naming-unverified");
  assert.equal(rows[0].details.side, "right");
  assert.equal(rows[0].details.requestId, 7);
  assert.equal(rows[0].details.diagnostics[0].code, "naming-ambiguous");
  assert.equal(rows[0].details.diagnostics[0].span.line, 1);
  report(write, graphFor("MYSTERY").graph, context);
  assert.equal(log.entries().length, 1);
});

test("unexpected naming input failures retain the original exception for the owning operation", () => {
  const error = new Error("cell metadata unavailable", { cause: new Error("original cause") });
  const cell = { get type() { throw error; }, pins: [] };
  assert.throws(() => resolveCellSemantics(cell), (actual) => actual === error && actual.cause.message === "original cause");
});
