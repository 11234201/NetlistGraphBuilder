import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { CELL_CONFIG_GATE_KINDS, parseCellConfig } from "../../src/infer/cellConfig.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { collectCellTypeSummary, createCellDefinitionDraft, prepareCellDefinitionSave } from "../../src/domains/netlist/cell_definition_query.js";

const cases = [
  ["PREFIX_AOI21_SUFFIX", "aoi", ["A", "B1", "B2"], ["ZN"]],
  ["PREFIX_OAI21_SUFFIX", "oai", ["A", "B1", "B2"], ["ZN"]],
  ["PREFIX_AO21_SUFFIX", "ao", ["A1", "A2", "B"], ["Y"]],
  ["PREFIX_OA21_SUFFIX", "oa", ["A1", "A2", "B"], ["Y"]],
  ["AO21", "ao", ["A1", "A2", "B"], ["Y"]],
  ["OA21", "oa", ["A1", "A2", "B"], ["Y"]],
  ["FA_X128", "fa", ["A", "B", "CI"], ["S", "CO"]],
  ["HA_X128", "ha", ["A", "B"], ["S", "CO"]]
];
const sorted = (values) => [...values].sort();
const pinId = (name) => JSON.stringify(["pin", "cell:G", name]);

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

function fixture(type, inputs, outputs, options = {}) {
  const design = parseVerilog(`module top(${[
    ...inputs.map((pin) => `input n_${pin}`), ...outputs.map((pin) => `output n_${pin}`)
  ].join(",")});
    wire before_gate, ${outputs.map((pin) => `after_${pin}`).join(",")};
    BUF before(.A(n_${inputs[0]}), .Y(before_gate));
    ${type} G(${[
      ...inputs.map((pin, index) => `.${pin}(${index ? "n_" + pin : "before_gate"})`),
      ...outputs.map((pin) => `.${pin}(after_${pin})`)
    ].join(",")});
    ${outputs.map((pin) => `BUF tail_${pin}(.A(after_${pin}), .Y(n_${pin}));`).join("\n")}
  endmodule`);
  const original = structuredClone(design);
  freeze(design);
  const build = (extra = {}) => buildSchematicGraph(design.modules[0], { ...options, ...extra });
  const graph = build();
  return { type, inputs, outputs, design, original, graph, build,
    node: graph.nodes.find((node) => node.id === "cell:G") };
}

function query(graph, starts, output) {
  return netlistPathIndex(graph).query({ enabled: true, starts, ends: ["output:n_" + output] });
}

function assertTraversable(sample, graph = sample.graph) {
  const node = graph.nodes.find((item) => item.id === "cell:G");
  for (const pin of sample.inputs) assert.equal(node.pinDirections[pin].direction, "input", sample.type + "." + pin);
  for (const pin of sample.outputs) assert.equal(node.pinDirections[pin].direction, "output", sample.type + "." + pin);
  const before = structuredClone(graph);
  freeze(graph);
  for (const output of sample.outputs) {
    const path = query(graph, ["input:n_" + sample.inputs[0]], output);
    assert.equal(path.status, "complete", sample.type + "." + output);
    assert.deepEqual(sorted(path.nodeIds), sorted([
      "input:n_" + sample.inputs[0], "cell:before", "cell:G", "cell:tail_" + output, "output:n_" + output
    ]));
    assert.deepEqual(path.starts[0].toTarget, { min: 3, max: 3 });
    assert.deepEqual([path.ends[0].min, path.ends[0].max], [3, 3]);
    assert.deepEqual(path.boundaryDiagnostics, []);
    const automatic = query(graph, [], output);
    assert.equal(automatic.status, "complete");
    assert.deepEqual(sorted(automatic.starts.map((row) => row.id)), sorted(sample.inputs.map((pin) => "input:n_" + pin)));
    for (const row of automatic.starts) {
      const depth = row.id === "input:n_" + sample.inputs[0] ? 3 : 2;
      assert.equal(row.boundary, "input");
      assert.deepEqual(row.toTarget, { min: depth, max: depth });
    }
  }
  assert.deepEqual(graph, before, "path queries preserve graph semantics and geometry");
  assert.deepEqual(sample.design, sample.original, "graph and path construction preserve parser IR");
}

test("Python service and browser accept the same Cell Config gate kinds", () => {
  const service = readFileSync(new URL("../../tools/serve.py", import.meta.url), "utf8");
  const declaration = service.match(/^GATE_KINDS\s*=\s*set\((\[[\s\S]*?\])\)/m);
  assert.ok(declaration, "the service gate-kind declaration is available for compatibility checking");
  assert.deepEqual(sorted(JSON.parse(declaration[1])), sorted(CELL_CONFIG_GATE_KINDS));
});

test("compound and adder naming produces explicit kinds and complete paths through each output", () => {
  for (const [type, kind, inputs, outputs] of cases) {
    const sample = fixture(type, inputs, outputs);
    assert.equal(sample.node.gateKind, kind, type);
    assert.equal(sample.node.inferenceSource, "rule", type);
    assert.equal(sample.node.namingInference.semanticConfidence, "supported-convention", type);
    assert.equal(sample.node.outputBubble, ["aoi", "oai"].includes(kind), type);
    assert.deepEqual(sample.graph.diagnostics, []);
    assertTraversable(sample);
  }
});

test("Auto Cell Config round trips preserve compound and adder dependencies after display edits", () => {
  for (const [type, kind, inputs, outputs] of cases) {
    const sample = fixture(type, inputs, outputs);
    const summary = collectCellTypeSummary(sample.design, type);
    const draft = createCellDefinitionDraft(summary, null);
    assert.equal(draft.allowAutomatic, true, type);
    assert.equal(draft.definition.gateKind, "AUTO", type);
    const definition = prepareCellDefinitionSave({ ...draft.definition, displayName: "Renamed " + type }, draft);
    const cellConfig = parseCellConfig(JSON.stringify({ kind: "netlist-cell-config", version: 1, cells: { [type]: definition } }));
    assert.deepEqual(cellConfig.cells[type].pins, {}, "unchanged directions remain automatic");
    const graph = sample.build({ cellConfig });
    const node = graph.nodes.find((item) => item.id === "cell:G");
    assert.equal(node.gateKind, kind, type);
    assert.equal(node.inferenceSource, "rule", type);
    assertTraversable(sample, graph);
    const reopened = createCellDefinitionDraft(summary, cellConfig.cells[type]);
    assert.equal(reopened.definition.gateKind, "AUTO");
    assert.equal(reopened.definition.displayName, "Renamed " + type);
    assert.deepEqual(prepareCellDefinitionSave(reopened.definition, reopened).pins, {});
  }
});

test("explicit BLACKBOX configurations remain deliberate path boundaries", () => {
  for (const [type, , inputs, outputs] of cases) {
    const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1,
      cells: { [type]: { gateKind: "BLACKBOX", displayName: type, pins: {} } } });
    const sample = fixture(type, inputs, outputs, { cellConfig });
    assert.equal(sample.node.gateKind, "blackbox");
    assert.equal(sample.node.inferenceSource, "user-config");
    for (const output of outputs) {
      const path = query(sample.graph, [], output);
      assert.equal(path.status, "complete");
      assert.deepEqual(path.starts.map((row) => [row.id, row.boundary, row.toTarget]),
        [[pinId(output), "blackbox", { min: 1, max: 1 }]]);
      assert.equal(path.nodeIds.has("cell:before"), false);
      assert.deepEqual(path.boundaryDiagnostics, []);
      assert.equal(query(sample.graph, ["input:n_" + inputs[0]], output).status, "no-path");
    }
    assert.deepEqual(sample.design, sample.original);
  }
});

test("explicit combinational categories without dependencies report partial paths instead of silent boundaries", () => {
  const type = "MANUAL_CELL";
  for (const gateKind of ["COMPLEX", "MULTI-OUTPUT", "ADDER", "EQ", "LOGIC_NOT"]) {
    const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1,
      cells: { [type]: { gateKind, displayName: type, pins: { A: "input", B: "input", Y: "output" } } } });
    const sample = fixture(type, ["A", "B"], ["Y"], { cellConfig });
    const before = structuredClone(sample.graph);
    freeze(sample.graph);
    for (const starts of [[], ["input:n_A"]]) {
      const path = query(sample.graph, starts, "Y");
      assert.equal(path.status, "partial", gateKind);
      assert.ok(path.reasons.includes("unknown-cell-function"), gateKind);
      const diagnostic = path.boundaryDiagnostics.find((item) => item.code === "unknown-cell-function");
      assert.ok(diagnostic, gateKind);
      assert.equal(diagnostic.nodeId, "cell:G");
      assert.equal(diagnostic.cellType, type);
      assert.equal(diagnostic.pin, "Y");
      assert.equal(diagnostic.source, "user-config");
      assert.equal(path.nodeIds.has("cell:before"), false, "unknown dependencies never invent a path through the cell");
    }
    assert.deepEqual(sample.graph, before);
    assert.deepEqual(sample.design, sample.original);
  }
});

test("explicit constants are zero-cost path sources with no input dependency", () => {
  const design = parseVerilog("module top(output z); wire fixed; MANUAL_CONST G(.Y(fixed)); BUF tail(.A(fixed),.Y(z)); endmodule");
  const original = structuredClone(design);
  freeze(design);
  const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1,
    cells: { MANUAL_CONST: { gateKind: "CONSTANT", displayName: "Constant", pins: { Y: "output" } } } });
  const graph = buildSchematicGraph(design.modules[0], { cellConfig });
  const before = structuredClone(graph);
  freeze(graph);
  const path = netlistPathIndex(graph).query({ enabled: true, starts: [], ends: ["output:z"] });
  assert.equal(graph.nodes.find((node) => node.id === "cell:G").gateKind, "constant");
  assert.equal(path.status, "complete");
  assert.deepEqual(path.starts.map((row) => [row.id, row.boundary, row.toTarget]),
    [[pinId("Y"), "constant", { min: 1, max: 1 }]]);
  assert.deepEqual([path.ends[0].min, path.ends[0].max], [1, 1]);
  assert.deepEqual(sorted(path.nodeIds), ["cell:G", "cell:tail", "output:z"]);
  assert.deepEqual(path.boundaryDiagnostics, []);
  assert.deepEqual(graph, before);
  assert.deepEqual(design, original);
});

test("explicit latch and sequential categories retain intentional path boundaries", () => {
  const type = "MANUAL_CELL";
  for (const gateKind of ["LATCH", "SEQUENTIAL", "CLOCK-GATE"]) {
    const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1,
      cells: { [type]: { gateKind, displayName: type, pins: { A: "input", Y: "output" } } } });
    const sample = fixture(type, ["A"], ["Y"], { cellConfig });
    const before = structuredClone(sample.graph);
    freeze(sample.graph);
    const path = query(sample.graph, [], "Y");
    assert.equal(path.status, "complete", gateKind);
    assert.deepEqual(path.starts.map((row) => [row.id, row.boundary, row.toTarget]),
      [[pinId("Y"), gateKind.toLowerCase(), { min: 1, max: 1 }]]);
    assert.deepEqual(path.boundaryDiagnostics, []);
    assert.equal(path.nodeIds.has("cell:before"), false);
    assert.equal(query(sample.graph, ["input:n_A"], "Y").status, "no-path");
    assert.deepEqual(sample.graph, before);
    assert.deepEqual(sample.design, sample.original);
  }
});

test("ambiguous names and mismatched compound interfaces stop with scoped diagnostics", () => {
  for (const [type, inputs, diagnosticCode, pathCode] of [
    ["PREFIX_AOI21_OAI21_SUFFIX", ["A", "B1", "B2"], "naming-ambiguous", "unknown-cell-function"],
    ["PREFIX_AOI21_SUFFIX", ["A", "B1"], "naming-interface-mismatch", "unverified-cell-pins"],
    ["PREFIX_OAI21_SUFFIX", ["A", "B1"], "naming-interface-mismatch", "unverified-cell-pins"],
    ["AOI21_X1", ["A1", "A2", "B"], "builtin-interface-mismatch", "unverified-cell-pins"]
  ]) {
    const sample = fixture(type, inputs, ["ZN"]);
    assert.equal(sample.node.gateKind, "blackbox", type);
    const diagnostic = sample.graph.diagnostics.find((item) => item.code === diagnosticCode);
    assert.ok(diagnostic, type + ": missing " + diagnosticCode);
    assert.equal(diagnostic.severity, "warning");
    assert.equal(diagnostic.instance, "G");
    assert.equal(diagnostic.cellType, type);
    assert.ok(diagnostic.span.line > 0);
    assert.ok(diagnostic.span.column > 0);
    const path = query(sample.graph, [], "ZN");
    assert.equal(path.status, "partial", type);
    const boundary = path.boundaryDiagnostics.find((item) => item.code === pathCode);
    assert.ok(boundary, type + ": missing " + pathCode);
    assert.equal(boundary.nodeId, "cell:G");
    assert.equal(boundary.cellType, type);
    assert.equal(boundary.pin, "ZN");
    assert.equal(path.nodeIds.has("cell:before"), false);
    assert.deepEqual(sample.design, sample.original);
  }
});

test("basic gate affixes retain their previous heuristic dependency boundary", () => {
  const sample = fixture("PREFIX_AND2_SUFFIX", ["A1", "A2"], ["ZN"]);
  assert.equal(sample.node.gateKind, "and");
  assert.equal(sample.node.namingInference.semanticConfidence, "heuristic");
  const path = query(sample.graph, [], "ZN");
  assert.equal(path.status, "partial");
  assert.equal(path.boundaryDiagnostics[0].code, "unknown-cell-function");
  assert.equal(path.nodeIds.has("cell:before"), false);
});

test("frozen Simple projections retain legacy kinds, bubbles and editor defaults", () => {
  for (const [type, , inputs, outputs] of [...cases, ["AOI21_X1", "aoi", ["A", "B1", "B2"], ["ZN"]]]) {
    const sample = fixture(type, inputs, outputs, { builtinCellRecognition: false });
    assert.equal(sample.node.gateKind, "blackbox", type);
    assert.equal(sample.node.outputBubble, false, type);
    assert.equal(sample.node.builtinInfo, undefined, type);
    const draft = createCellDefinitionDraft(collectCellTypeSummary(sample.design, type), null, { builtinCellRecognition: false });
    assert.equal(draft.definition.gateKind, "BLACKBOX", type);
    assert.equal(draft.allowAutomatic, false, type);
    assert.deepEqual(sample.design, sample.original);
  }
});

test("Liberty compound functions supply explicit kinds while Simple retains legacy library status", () => {
  for (const [kind, expression] of [["ao", "A * B + C"], ["oa", "(A + B) * C"],
    ["aoi", "!(A * B + C)"], ["oai", "!((A + B) * C)"]]) {
    const cellLibrary = buildLibertyModel(parseLiberty(`library(test) {
      cell(UNNAMED_CELL) { pin(A) { direction: input; } pin(B) { direction: input; } pin(C) { direction: input; }
        pin(Y) { direction: output; function: "${expression}"; } }
      cell(BUF) { pin(A) { direction: input; } pin(Y) { direction: output; function: "A"; } }
    }`, { name: "compound.lib" }));
    const sample = fixture("UNNAMED_CELL", ["A", "B", "C"], ["Y"], { cellLibrary });
    assert.equal(sample.node.gateKind, kind);
    assert.equal(sample.node.inferenceSource, "library");
    assert.equal(sample.node.libraryInfo.logicStatus, "recognized");
    assert.deepEqual(sample.graph.diagnostics, []);
    assertTraversable(sample);
    const legacy = sample.build({ builtinCellRecognition: false });
    const node = legacy.nodes.find((item) => item.id === "cell:G");
    assert.equal(node.gateKind, "blackbox");
    assert.equal(node.outputBubble, false);
    assert.equal(node.libraryInfo.logicStatus, "complex");
    assert.deepEqual(node.libraryInfo.functions, { Y: expression });
    assertTraversable(sample, legacy);
    assert.equal(cellLibrary.cells.UNNAMED_CELL.logic.kind, kind, "legacy projection does not rewrite the library");
  }
});
