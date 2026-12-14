import assert from "node:assert/strict";
import test from "node:test";
import { collectCellTypeSummary, createCellDefinitionDraft, prepareCellDefinitionSave } from "../../src/domains/netlist/cell_definition_query.js";
import { inferCellKind } from "../../src/infer/defaultCellRules.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { compareModules } from "../../src/analysis/moduleCompare.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { analyzeHierarchicalCone, createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const selector = ".A(a),.B(b),.S(s),.Y(y)";
const binary = ".A(a),.B(b),.Y(y)";

function classify(type, pins = selector, options = {}, width = 4) {
  const module = parseVerilog(`module top(input [${width - 1}:0] a,b, input s, output [${width - 1}:0] y);
    ${type} u(${pins}); endmodule`).modules[0];
  const graph = buildSchematicGraph(module, options);
  const node = graph.nodes.find(n => n.ref?.instance === "u");
  const leaf = createModuleConnectivityTemplate(module, new Map(), options).cellByInstance.get("u");
  assert.equal(leaf.semantics.kind, node.gateKind, type);
  assert.deepEqual(leaf.operatorInfo, node.operatorInfo, type);
  if (node.pinDirections.S?.role) {
    assert.equal(leaf.pins.find(pin => pin.rawName === "S").role, node.pinDirections.S.role, type);
  }
  return { kind: node.gateKind, family: node.operatorInfo?.family, status: node.operatorInfo?.interfaceStatus,
    select: node.pinDirections.S?.role, codes: graph.diagnostics.map(d => d.code) };
}

test("generic gate cores preserve their original intervals and independent conflicts", () => {
  for (const [core, kind] of [["AND2", "and"], ["AOI21", "aoi"], ["DFF", "dff"], ["MUX2", "mux"]]) {
    for (const prefix of ["", "xxx_", "LIB_", "RTL_", "P8197_", "OP_", "CORE_", "WORD_", "VENDOR_"]) {
      const type = prefix + core;
      const result = inferCellKind(type);
      assert.equal(result.kind, kind, type);
      assert.equal(type.slice(result.naming.start, result.naming.end), core, type);
    }
  }
  for (const type of ["AND2_INV", "prefixAND2_INVtail", "NAND2NOR2", "ADFFR_PN_MUX2", "AND2AND3", "AND_MUX", "DFF_PMUX", "OP_ADD_MUX", "OP_SUB_MUX"]) {
    assert.equal(inferCellKind(type).naming.status, "ambiguous", type);
  }
});

test("pin order and forced black boxes survive both graph projections", () => {
  const valid = classify("WORD_MUX");
  assert.deepEqual(valid, { kind: "mux", family: "MUX", status: "verified", select: "select", codes: [] });
  assert.deepEqual(classify("xxx_MUX", ".Y(y),.S(s),.B(b),.A(a)"), valid);
  const options = { cellConfig: { cells: { WORD_MUX: { gateKind: "BLACKBOX", pins: {} } } } };
  const forced = classify("WORD_MUX", selector, options);
  assert.equal(forced.kind, "blackbox");
  assert.equal(forced.family, undefined);
});

test("drive suffixes and indexed selectors follow the same candidate rules", () => {
  for (const type of ["xxx_MUX2", "xxx_MUX_X1", "CORE_MUX2", "WORD_MUX2X1"]) {
    assert.deepEqual(classify(type), classify("MUX"), type);
  }
  assert.equal(classify("LIB_PMUX2X1", selector, {}, 1).family, "PMUX");
  for (const type of ["DFF_PMUX", "OP_SUB_MUX", "OP_ADD_MUX"]) {
    assert.deepEqual(classify(type).codes, ["naming-ambiguous"]);
  }
});

test("identical bitwise interfaces reach validation for any wrapper", () => {
  for (const family of ["AND", "OR"]) {
    const result = classify("OP_" + family, binary);
    assert.deepEqual([result.kind, result.family, result.status], [family.toLowerCase(), family, "verified"]);
    assert.deepEqual(classify("xxx_" + family, binary), result);
  }
});

test("exact aliases determine pin roles and the family before the name is considered", () => {
  for (const [type, family] of [["PICK", "MUX"], ["CORE_PMUX", "MUX"], ["CORE_MUX", "PMUX"], ["DFF_PMUX", "MUX"]]) {
    const operatorProfiles = { aliases: [{ type, family }], properties: { [type]: {
      selectEncoding: { value: family === "MUX" ? "binary" : "one-hot", source: "test" },
      branchOrder: { value: "lsb-first", source: "test" }
    } } };
    const expected = { kind: family.toLowerCase(), family, status: "verified", select: "select", codes: [] };
    assert.deepEqual(classify(type, selector, { operatorProfiles }), expected, type);
    assert.deepEqual(classify(type, selector, { cellConfig: { cells: {}, operatorProfiles } }), expected, type);
    const overridden = { cellConfig: { cells: { [type]: { gateKind: "AUTO", pins: { S: "output" } } }, operatorProfiles } };
    const conflict = classify(type, selector, overridden);
    assert.equal(conflict.status, "mismatch", type);
    assert.equal(conflict.kind, "blackbox", type);
    assert.ok(conflict.codes.includes("vector-interface-mismatch"));
  }
});

test("display overrides leave Inspector, Compare and the analysis model on the original classification", () => {
  const [module] = parseVerilog("module top(input a,b,s,output y); CORE_MUX2 u(" + selector + "); endmodule").modules;
  const graph = buildSchematicGraph(module);
  const debug = buildSchematicGraph(module, { overrides: { nodeProperties: {
    "cell:u": { gateKind: "blackbox", inferenceSource: "user-config", title: "Debug title" }
  } } });
  const node = debug.nodes.find(item => item.ref?.instance === "u");
  assert.deepEqual([node.gateKind, node.title, node.dependencyModel], ["blackbox", "Debug title", "scalar"]);
  const summary = new Map(inspectGraphNode(debug, node).summary);
  assert.deepEqual([summary.get("Gate"), summary.get("Inference")], ["mux", "rule"]);
  assert.deepEqual(compareModules(module, module, graph, debug).commonGateKinds, ["mux"]);
});

test("hierarchical cones distinguish ordinary leaves, unverified interfaces and unknown definitions", () => {
  for (const [type, code] of [["CORE_MUX2", null], ["CORE_PMUX", "unverified-interface"], ["UNMODELED", "blackbox"]]) {
    const design = parseVerilog(`module top(input a,b,s,output y); ${type} u(${selector}); endmodule`);
    const cone = analyzeHierarchicalCone(design, { rootModuleName: "top", kind: "net", localId: "y" },
      { direction: "fanin", faninDepth: 1 });
    const leaves = cone.diagnostics.filter(item => ["unverified-interface", "blackbox"].includes(item.code));
    if (type === "CORE_PMUX") assert.ok(cone.diagnostics.some(item => item.code === "operator-interface-unverified"));
    assert.deepEqual(leaves.map(item => item.code), code ? [code] : [], type);
  }
});

test("saving a title for an exact alias keeps its pin and type inference automatic", () => {
  const summary = collectCellTypeSummary(parseVerilog("module top(input a,b,s,output y); PICK u(" + selector + "); endmodule"), "PICK");
  const operatorProfiles = { aliases: [{ type: "PICK", family: "MUX" }] };
  const draft = createCellDefinitionDraft(summary, null, { operatorProfiles });
  const saved = prepareCellDefinitionSave({ ...draft.definition, displayName: "choice" }, draft);
  assert.equal(saved.gateKind, "AUTO");
  assert.deepEqual(saved.pins, {});
  assert.equal(classify("PICK", selector, { cellConfig: { cells: { PICK: saved }, operatorProfiles } }).status, "verified");
});

test("numbered data and split controls preserve branch order and reject wrong widths", () => {
  for (const prefix of ["CORE_", "RT7_", "OP_"]) {
    const pins = ".D3(a),.D1(b),.S1(s),.S0(s),.D2(a),.Y(y),.D0(b)";
    const result = classify(prefix + "MUX4", pins);
    assert.deepEqual([result.kind, result.family, result.status], ["mux", "MUX", "verified"]);
    assert.equal(classify(prefix + "MUX4", pins.replace("S0(s)", "S0(a)")).status, "mismatch");
    assert.equal(classify(prefix + "MUX4", pins.replace("S0(s)", "S3(s)")).kind, "blackbox");
  }
});

test("invalid aliases and conflicting selector shapes cannot reopen the naming fallback", () => {
  const operatorProfiles = { aliases: [{ type: "CORE_MUX", family: "MUX" }, { type: "CORE_MUX", family: "PMUX" }] };
  const conflict = classify("CORE_MUX", selector, { operatorProfiles });
  assert.equal(conflict.kind, "blackbox");
  assert.deepEqual(conflict.codes, ["operator-profile-invalid"]);
  const scalar = classify("WORD_MUX4", selector, {}, 1);
  assert.equal(scalar.kind, "blackbox");
  assert.equal(scalar.status, "mismatch");
  for (const prefix of ["", "OP_", "CORE_", "LIB_"]) {
    const result = classify(prefix + "MUX2", ".A(a),.B(b[0]),.S(s),.Y(y)");
    assert.equal(result.kind, "blackbox", prefix);
    assert.equal(result.status, "mismatch", prefix);
  }
});
