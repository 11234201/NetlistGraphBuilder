import assert from "node:assert/strict";
import test from "node:test";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";

const sorted = (values) => [...values].sort();
const pinId = (pin) => JSON.stringify(["pin", "cell:G", pin]);

function fixture(body, directions) {
  const parsed = parseLiberty(`library(test) {\n  cell(C) { ${body} }\n}`, { name: "descriptive.lib" });
  const originalParsed = JSON.stringify(parsed);
  const library = buildLibertyModel(parsed);
  assert.equal(JSON.stringify(parsed), originalParsed, "classification preserves the parsed library");
  const design = parseVerilog(`module top(${Object.entries(directions).map(([pin, direction]) => `${direction} n_${pin}`).join(",")});
    C G(${Object.keys(directions).map((pin) => `.${pin}(n_${pin})`).join(",")}); endmodule`);
  const originalDesign = structuredClone(design);
  const graph = buildSchematicGraph(design.modules[0], { cellLibrary: library });
  const legacy = buildSchematicGraph(design.modules[0], { cellLibrary: library, builtinCellRecognition: false });
  assert.deepEqual(design, originalDesign, "new and legacy graphs preserve source IR");
  const node = graph.nodes.find((item) => item.id === "cell:G");
  const legacyNode = legacy.nodes.find((item) => item.id === "cell:G");
  for (const [pin, direction] of Object.entries(directions)) {
    assert.equal(node.pinDirections[pin].direction, direction);
    assert.equal(node.pinDirections[pin].source, "library");
    assert.deepEqual(legacyNode.pinDirections[pin], node.pinDirections[pin]);
  }
  const path = (output, starts = [], selectedGraph = graph) => netlistPathIndex(selectedGraph).query({
    enabled: true, starts, ends: ["output:n_" + output]
  });
  return { library, graph, legacy, node, legacyNode, path };
}

function assertDescriptive(sample, kind, status) {
  assert.deepEqual(sample.library.cells.C.logic, { kind, status, legacyKind: "blackbox", legacyStatus: status });
  assert.equal(sample.node.gateKind, kind);
  assert.equal(sample.node.inferenceSource, "library");
  assert.equal(sample.node.libraryInfo.logicStatus, status);
  assert.equal(sample.legacyNode.gateKind, "blackbox");
  assert.equal(sample.legacyNode.libraryInfo.logicStatus, status);
  assert.equal(sample.node.outputBubble, false);
  assert.equal(sample.legacyNode.outputBubble, false);
  assert.deepEqual(sample.node.libraryInfo.functions, sample.legacyNode.libraryInfo.functions);
}

test("known complex Liberty logic keeps its dependencies with an explicit complex kind", () => {
  const sample = fixture('pin(A,B,C){direction:input;}pin(Z){direction:output;function:"!(A B + A C)";}',
    { A: "input", B: "input", C: "input", Z: "output" });
  assertDescriptive(sample, "complex", "complex");
  for (const graph of [sample.graph, sample.legacy]) {
    const path = sample.path("Z", [], graph);
    assert.equal(path.status, "complete");
    assert.deepEqual(sorted(path.starts.map((row) => row.id)), ["input:n_A", "input:n_B", "input:n_C"]);
    assert.ok(path.starts.every((row) => row.toTarget.min === 1 && row.toTarget.max === 1));
    assert.deepEqual(path.boundaryDiagnostics, []);
  }
});

test("output-only Liberty cells remain structural sources in active and explicit legacy graphs", () => {
  for (const value of ["0", "1"]) {
    const sample = fixture(`pin(Z){direction:output;function:${value};}`, { Z: "output" });
    assertDescriptive(sample, "constant", "constant");
    for (const graph of [sample.graph, sample.legacy]) {
      const path = sample.path("Z", [], graph);
      assert.equal(path.status, "complete");
      assert.deepEqual(path.starts.map((row) => [row.id, row.boundary, row.toTarget]),
        [[pinId("Z"), "source", { min: 0, max: 0 }]]);
      assert.deepEqual(path.boundaryDiagnostics, []);
    }
  }
});

test("multi-output functions remain metadata while every structural input reaches every output", () => {
  const sample = fixture('pin(A,B){direction:input;}pin(Y){direction:output;function:A;}pin(Z){direction:output;function:B;}',
    { A: "input", B: "input", Y: "output", Z: "output" });
  assertDescriptive(sample, "multi-output", "interface-only");
  for (const graph of [sample.graph, sample.legacy]) {
    for (const [input, output, unrelated] of [["A", "Y", "B"], ["B", "Z", "A"]]) {
      const path = sample.path(output, [], graph);
      assert.equal(path.status, "complete");
      assert.deepEqual(sorted(path.nodeIds), sorted(["input:n_A", "input:n_B", "cell:G", "output:n_" + output]));
      assert.deepEqual(path.starts[0].toTarget, { min: 1, max: 1 });
      assert.equal(sample.path(output, ["input:n_" + unrelated], graph).status, "complete");
    }
  }
  const invalidOutput = fixture('pin(A){direction:input;}pin(Y){direction:output;function:A;}pin(Z){direction:output;function:"MISSING";}',
    { A: "input", Y: "output", Z: "output" });
  assertDescriptive(invalidOutput, "multi-output", "interface-only");
  assert.equal(invalidOutput.path("Y").status, "complete");
  assert.equal(invalidOutput.path("Z").status, "complete");
  assert.deepEqual(invalidOutput.path("Z").boundaryDiagnostics, []);
  assert.equal(invalidOutput.node.libraryInfo.functions.Z, "MISSING");
});

test("latch and other sequential descriptions retain their types and traverse one structural level", () => {
  for (const [state, kind] of [
    ['latch(IQ,IQN){enable:E;data_in:D;}', "latch"],
    ['latch_bank(IQ,IQN,2){enable:E;data_in:D;}', "latch"],
    ['ff_bank(IQ,IQN,2){clocked_on:E;next_state:D;}', "sequential"],
    ['ff(IQ,IQN){next_state:D;}', "sequential"]
  ]) {
    const sample = fixture(`${state}pin(D,E){direction:input;}pin(Q){direction:output;function:IQ;}`,
      { D: "input", E: "input", Q: "output" });
    assertDescriptive(sample, kind, "sequential");
    for (const graph of [sample.graph, sample.legacy]) {
      const path = sample.path("Q", [], graph);
      assert.equal(path.status, "complete");
      assert.deepEqual(path.starts.map((row) => [row.id, row.boundary, row.toTarget]),
        [["input:n_D", "input", { min: 1, max: 1 }], ["input:n_E", "input", { min: 1, max: 1 }]]);
      assert.equal(sample.path("Q", ["input:n_D"], graph).status, "complete");
      assert.deepEqual(path.boundaryDiagnostics, []);
    }
  }
  const flipFlop = fixture('ff(IQ,IQN){clocked_on:E;next_state:D;}pin(D,E){direction:input;}pin(Q){direction:output;function:IQ;}',
    { D: "input", E: "input", Q: "output" });
  assert.deepEqual(flipFlop.library.cells.C.logic, { kind: "dff", status: "sequential" });
  assert.equal(flipFlop.node.gateKind, "dff");
  assert.equal(flipFlop.legacyNode.gateKind, "dff");
});

test("tri-state controls are structural inputs while inout ambiguity is reported separately", () => {
  for (const [body, directions] of [
    ['pin(A,E){direction:input;}pin(Z){direction:output;function:A;three_state:!E;}', { A: "input", E: "input", Z: "output" }],
    ['pin(A){direction:input;}pin(B){direction:inout;}pin(Z){direction:output;function:A;}', { A: "input", B: "inout", Z: "output" }]
  ]) {
    const sample = fixture(body, directions);
    assertDescriptive(sample, "tri-state", "three-state-or-inout");
    for (const graph of [sample.graph, sample.legacy]) {
      const path = sample.path("Z", [], graph);
      assert.equal(path.status, directions.B === "inout" ? "partial" : "complete");
      assert.equal(path.nodeIds.has("input:n_A"), true);
      if (directions.B === "inout") {
        assert.equal(path.boundaryDiagnostics[0].code, "ambiguous-pin-direction");
        assert.equal(path.boundaryDiagnostics[0].nodeId, "cell:G");
        assert.equal(path.boundaryDiagnostics[0].source, "library");
      } else {
        assert.equal(path.nodeIds.has("input:n_E"), true);
        assert.deepEqual(path.boundaryDiagnostics, []);
      }
    }
  }
});

test("unknown, malformed and bundled functions retain inference diagnostics without blocking structural paths", () => {
  for (const [body, directions, status, code] of [
    ['pin(A){direction:input;}pin(Z){direction:output;}', { A: "input", Z: "output" }, "interface-only", null],
    ['pin(A){direction:input;}pin(Y){direction:output;function:A;}pin(Z){direction:output;}',
      { A: "input", Y: "output", Z: "output" }, "interface-only", null],
    ['pin(A){direction:input;}pin(Z){direction:output;function:"A ? 1 : 0";}',
      { A: "input", Z: "output" }, "unsupported", "unsupported-function"],
    ['pin(A){direction:input;}pin(Z){direction:output;function:A;}bundle(EXTRA){members(Y);direction:output;}',
      { A: "input", Z: "output" }, "unsupported-bundle", "unsupported-bundle"]
  ]) {
    const sample = fixture(body, directions);
    assert.equal(sample.library.cells.C.logic.kind, "blackbox");
    assert.equal(sample.library.cells.C.logic.status, status);
    assert.equal(sample.library.cells.C.logic.legacyKind, undefined);
    assert.equal(sample.node.gateKind, "blackbox");
    assert.equal(sample.legacyNode.gateKind, "blackbox");
    assert.equal(sample.path("Z").status, "complete");
    assert.equal(sample.path("Z", [], sample.legacy).status, "complete");
    assert.deepEqual(sample.path("Z").boundaryDiagnostics, []);
    if (code) {
      assert.equal(sample.library.diagnostics.length, 1);
      const diagnostic = sample.library.diagnostics[0];
      assert.equal(diagnostic.code, code);
      assert.equal(diagnostic.severity, "warning");
      assert.equal(diagnostic.cellName, "C");
      assert.equal(diagnostic.sourceName, "descriptive.lib");
      assert.equal(diagnostic.span.start.line, 2);
      assert.match(diagnostic.message, code === "unsupported-function" ? /unsupported function token/ : /bundle interface is not interpreted/);
      assert.deepEqual(JSON.parse(JSON.stringify(diagnostic)), diagnostic);
    } else assert.deepEqual(sample.library.diagnostics, []);
  }
});
