import assert from "node:assert/strict";
import test from "node:test";
import { builtinCellCatalog } from "../../src/infer/builtin_cell_catalog_data.js";
import { findBuiltinCell, matchBuiltinCell, builtinCellTitle } from "../../src/infer/builtin_cells.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";

const examples = [
  ["AOI21_X1", "aoi", "AOI"], ["OAI21_X1", "oai", "OAI"],
  ["AO21x1_ASAP7_75t_L", "ao", "AO"], ["OA21x2_ASAP7_75t_L", "oa", "OA"],
  ["FA_X1", "fa", "FA"], ["HA_X1", "ha", "HA"],
  ["A2O1A1Ixp33_ASAP7_75t_L", "complex", "COMBINATIONAL"],
  ["sky130_fd_sc_hd__fahcin_1", "multi-output", "MULTI-OUTPUT"],
  ["LOGIC0_X1", "constant", "CONSTANT"], ["DLH_X1", "latch", "LATCH"],
  ["CLKGATE_X1", "clock-gate", "CLOCK GATE"], ["TBUF_X1", "tri-state", "TRI-STATE"],
  ["FILLCELL_X1", "physical", "PHYSICAL"]
];

test("known built-in families have explicit kinds without rewriting audited catalog facts", () => {
  for (const [type, kind, title] of examples) {
    const raw = builtinCellCatalog[type], before = JSON.stringify(raw);
    const cell = findBuiltinCell(type);
    assert.equal(cell.kind, kind, type);
    assert.equal(cell.legacyKind, "blackbox", type);
    assert.equal(builtinCellTitle(cell), title, type);
    assert.equal(cell, findBuiltinCell(type), "repeated queries share the immutable descriptor");
    assert.equal(Object.isFrozen(cell), true);
    assert.equal(raw.kind, "blackbox");
    for (const key of ["pins", "outputs", "sourceFamilies"]) assert.equal(cell[key], raw[key]);
    assert.equal(cell.category, raw.category);
    assert.equal(cell.status, raw.status);
    assert.equal(JSON.stringify(raw), before);
    assert.throws(() => { cell.kind = "blackbox"; }, TypeError);
  }
  assert.equal(findBuiltinCell("AND2_X1"), builtinCellCatalog.AND2_X1);
  assert.equal(findBuiltinCell("DFF_X1"), builtinCellCatalog.DFF_X1);
});

test("explicit built-in kinds preserve metadata while Show Path uses every structural input", () => {
  for (const [type, kind] of examples.filter(([, kind]) => ["aoi", "oai", "ao", "oa", "fa", "ha", "complex", "multi-output"].includes(kind))) {
    const cell = findBuiltinCell(type);
    const dataPins = Object.entries(cell.pins).filter(([, pin]) => !pin.role && ["input", "output"].includes(pin.direction));
    const module = parseVerilog(`module top(${dataPins.map(([name, pin]) => `${pin.direction} n_${name}`).join(",")});
      ${type} G(${dataPins.map(([name]) => `.${name}(n_${name})`).join(",")}); endmodule`).modules[0];
    const graph = buildSchematicGraph(module), node = graph.nodes.find((item) => item.id === "cell:G");
    assert.equal(node.gateKind, kind, type);
    assert.equal(node.inferenceSource, "builtin", type);
    const inputs = dataPins.filter(([, pin]) => pin.direction === "input").map(([name]) => name);
    for (const output of Object.keys(cell.outputs)) {
      const path = netlistPathIndex(graph).query({ enabled: true, starts: [], ends: ["output:n_" + output] });
      assert.equal(path.status, "complete", `${type}.${output}`);
      assert.equal(path.startCount, inputs.length, `${type}.${output}`);
      for (const input of inputs) assert.ok(path.nodeIds.has("input:n_" + input), `${type}.${output} needs ${input}`);
      assert.deepEqual(path.boundaryDiagnostics, []);
    }
  }
});

test("classification preserves interface rejection and exact canonical lookup", () => {
  const mismatch = matchBuiltinCell({ type: "AOI21_X1", pins: [{ pin: "NOT_A_PIN", net: "n" }] });
  assert.deepEqual(mismatch, { definition: null, reason: "builtin-interface-mismatch" });
  const duplicate = matchBuiltinCell({ type: "AOI21_X1", pins: [{ pin: "A", net: "n" }, { pin: "A", net: "m" }] });
  assert.deepEqual(duplicate, { definition: null, reason: "builtin-interface-mismatch" });
  for (const name of ["AOI21_X128", "\\AOI21_X1", "__proto__", "unknown_cell"]) {
    assert.equal(findBuiltinCell(name), null, name);
    assert.deepEqual(matchBuiltinCell({ type: name, pins: [] }), { definition: null, reason: null });
  }
});
