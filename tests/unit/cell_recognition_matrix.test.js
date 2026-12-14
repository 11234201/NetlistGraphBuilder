import assert from "node:assert/strict";
import test from "node:test";
import { inferCellKind } from "../../src/infer/defaultCellRules.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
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
  return { kind: node.gateKind, family: node.operatorInfo?.family, status: node.operatorInfo?.interfaceStatus,
    select: node.pinDirections.S?.role, codes: graph.diagnostics.map(d => d.code) };
}

test("generic gate cores preserve their original intervals and independent conflicts", () => {
  for (const [core, kind] of [["AND2", "and"], ["AOI21", "aoi"], ["DFF", "dff"], ["MUX2", "mux"]]) {
    for (const prefix of ["", "xxx_", "LIB_", "RTL_", "P8197_"]) {
      const type = prefix + core;
      const result = inferCellKind(type);
      assert.equal(result.kind, kind, type);
      assert.equal(type.slice(result.naming.start, result.naming.end), core, type);
    }
  }
  for (const type of ["AND2_INV", "prefixAND2_INVtail", "NAND2NOR2", "ADFFR_PN_MUX2", "AND2AND3", "AND_MUX"]) {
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

// Characterize the split decisions before replacing the name and interface paths.
test("pre-refactor differences between matching, operator validation and graph classification", () => {
  for (const type of ["CORE_AND2", "WORD_AOI21", "VENDOR_DFF", "CORE_MUX2"]) {
    assert.equal(inferCellKind(type).naming.status, "ambiguous", type);
  }
  for (const type of ["xxx_MUX2", "xxx_MUX_X1"]) {
    assert.deepEqual(classify(type).codes, ["naming-interface-mismatch"], type);
  }
  for (const type of ["DFF_PMUX", "LIB_PMUX2X1"]) {
    assert.equal(classify(type, selector, {}, 1).family, "MUX", type);
  }
  for (const family of ["AND", "OR"]) {
    const result = classify("OP_" + family, binary);
    assert.deepEqual([result.kind, result.family, result.status], ["blackbox", family, "verified"]);
    assert.equal(classify("xxx_" + family, binary).family, undefined);
  }
  assert.equal(classify("OP_SUB_MUX").kind, "mux");
});
