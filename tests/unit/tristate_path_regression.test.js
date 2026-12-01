import assert from "node:assert/strict";
import test from "node:test";
import { SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const sorted = (values) => [...values].sort();
const query = (index, starts = []) => index.query({ enabled: true, starts, ends: ["output:z"] });
const sourceText = (enable = "e") => `module top(input a,input e,input unrelated,output z);
  T G(.A(a),.E(${enable}),.Z(z)); endmodule`;

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

function options(source, unknownEnable = false) {
  if (source === "user-config") return { cellConfig: parseCellConfig({ kind: "netlist-cell-config", version: 1,
    cells: { T: { gateKind: "TRI-STATE", pins: { A: "input", E: unknownEnable ? "unknown" : "input", Z: "output" } } } }) };
  return {
    cellLibrary: buildLibertyModel(parseLiberty(`library(test){cell(T){
      pin(A,E){direction:input;}pin(Z){direction:output;function:A;three_state:!E;}}}`)),
    ...(unknownEnable ? { overrides: { cellPinDirections: { G: { E: "unknown" } } } } : {})
  };
}

function fixture(source, text = sourceText(), unknownEnable = false) {
  const design = parseVerilog(text), originalDesign = structuredClone(design);
  freeze(design);
  const graph = buildSchematicGraph(design.modules[0], options(source, unknownEnable));
  const originalGraph = structuredClone(graph);
  freeze(graph);
  return { graph, index: netlistPathIndex(graph), unchanged() {
    assert.deepEqual(design, originalDesign, "path construction preserves parser IR");
    assert.deepEqual(graph, originalGraph, "path queries preserve graph and inference metadata");
  } };
}

test("configured and Liberty tri-state cells share structural paths without silently stopping at the output", () => {
  for (const source of ["user-config", "library"]) {
    const sample = fixture(source);
    assert.equal(sample.graph.nodes.find((node) => node.id === "cell:G").gateKind, "tri-state");
    const automatic = query(sample.index);
    assert.equal(automatic.status, "complete", source);
    assert.deepEqual(sorted(automatic.starts.map((row) => row.id)), ["input:a", "input:e"]);
    assert.deepEqual(sorted(automatic.nodeIds), ["cell:G", "input:a", "input:e", "output:z"]);
    assert.deepEqual(automatic.boundaryDiagnostics, []);
    for (const input of ["a", "e"]) {
      const path = query(sample.index, ["input:" + input]);
      assert.equal(path.status, "complete", source + ":" + input);
      assert.deepEqual(sorted(path.nodeIds), ["cell:G", "input:" + input, "output:z"]);
      assert.deepEqual(path.starts[0].toTarget, { min: 1, max: 1 });
      assert.deepEqual([path.ends[0].min, path.ends[0].max], [1, 1]);
      assert.deepEqual(path.reasons, []);
    }
    const disconnected = query(sample.index, ["input:unrelated"]);
    assert.equal(disconnected.status, "no-path");
    assert.equal(disconnected.nodeIds.size, 0);
    assert.deepEqual(disconnected.reasons, []);
    sample.unchanged();
  }
});

test("tri-state direction uncertainty and unconnected inputs retain scoped connection diagnostics", () => {
  for (const source of ["user-config", "library"]) {
    for (const [unknownEnable, enable, code] of [
      [true, "e", "ambiguous-pin-direction"],
      [false, "", "unverified-cell-pins"]
    ]) {
      const sample = fixture(source, sourceText(enable), unknownEnable);
      const path = query(sample.index);
      assert.equal(path.status, "partial", source + ":" + code);
      assert.ok(path.reasons.includes(code));
      assert.equal(path.nodeIds.has("input:e"), false, "an unresolved input does not create a real connection");
      const diagnostic = path.boundaryDiagnostics.find((item) => item.pin === "E");
      assert.equal(diagnostic.code, code);
      assert.equal(diagnostic.nodeId, "cell:G");
      assert.equal(diagnostic.cellType, "T");
      assert.equal(diagnostic.source, source);
      assert.ok(diagnostic.reason.length > 0);
      assert.equal(path.boundaryDiagnosticsTruncated, false);
      assert.equal(query(sample.index, ["input:unrelated"]).status, "no-path", "warnings remain local to the queried connections");
      sample.unchanged();
    }
  }
});

test("tri-state missing-connection diagnostics stay bounded without hiding the total", () => {
  const count = SHOW_PATH_POLICY.maximumBoundaryDiagnostics + 8;
  const wires = Array.from({ length: count - 1 }, (_, index) => "n" + index);
  const cells = Array.from({ length: count }, (_, index) =>
    `T G${index}(.A(${index ? wires[index - 1] : "a"}),.E(),.Z(${index === count - 1 ? "z" : wires[index]}));`);
  const text = `module top(input a,output z);wire ${wires.join(",")};${cells.join("\n")}endmodule`;
  for (const source of ["user-config", "library"]) {
    const sample = fixture(source, text), path = query(sample.index);
    assert.equal(path.status, "partial");
    assert.equal(path.boundaryDiagnosticCount, count);
    assert.equal(path.boundaryDiagnostics.length, SHOW_PATH_POLICY.maximumBoundaryDiagnostics);
    assert.equal(path.boundaryDiagnosticsTruncated, true);
    assert.ok(path.boundaryDiagnostics.every((item) => item.code === "unverified-cell-pins" && item.pin === "E" && item.source === source));
    assert.doesNotThrow(() => JSON.stringify(path.boundaryDiagnostics));
    sample.unchanged();
  }
});
