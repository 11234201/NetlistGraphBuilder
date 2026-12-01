import test from "node:test";
import assert from "node:assert/strict";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { resolveCellConnectivity } from "../../src/infer/cell_connectivity.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { sourceIndex } from "../../src/domains/netlist/reconvergence_scope.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";

function fixture(type, pins, options = {}) {
  const inputs = pins.filter((pin) => !["Z", "ZN", "Y", "Q", "QN", "W", "V", "U", "T"].includes(pin));
  const module = parseVerilog(`module m(${pins.map((pin) => `${inputs.includes(pin) ? "input" : "output"} n_${pin}`).join(",")});
    ${type} G(${pins.map((pin) => `.${pin}(n_${pin})`).join(",")}); endmodule`).modules[0];
  const graph = buildSchematicGraph(module, { builtinCellRecognition: false, ...options }), node = graph.nodes.find((node) => node.id === "cell:G");
  const source = sourceIndex(graph);
  const inputPins = node.portDescriptors.filter((port) => source.canUse(node, port.pin, "input")).map((port) => port.pin);
  const outputPins = node.portDescriptors.filter((port) => source.canUse(node, port.pin, "output")).map((port) => port.pin);
  return { graph, node, inputPins, outputPins, resolve: () => resolveCellConnectivity(node, { inputPins, outputPins }) };
}
const library = (body) => buildLibertyModel(parseLiberty(`library(test){${body}}`));
const config = (gateKind) => ({ kind: "netlist-cell-config", version: 1,
  cells: { AND2_X1: { gateKind, displayName: "AND2_X1", pins: { A1: "input", A2: "input", ZN: "output" } } } });

test("analysis consumes the shared standard naming facts without mutating drawing kinds or directions", () => {
  const families = {
    AND2: ["A1", "A2"], AND3: ["A1", "A2", "A3"], AND4: ["A1", "A2", "A3", "A4"],
    OR2: ["A1", "A2"], OR3: ["A1", "A2", "A3"], OR4: ["A1", "A2", "A3", "A4"],
    AOI21: ["A", "B1", "B2"], AOI211: ["A", "B", "C1", "C2"], AOI22: ["A1", "A2", "B1", "B2"],
    AOI221: ["A", "B1", "B2", "C1", "C2"], AOI222: ["A1", "A2", "B1", "B2", "C1", "C2"],
    OAI21: ["A", "B1", "B2"], OAI211: ["A", "B", "C1", "C2"], OAI22: ["A1", "A2", "B1", "B2"],
    OAI221: ["A", "B1", "B2", "C1", "C2"], OAI33: ["A1", "A2", "A3", "B1", "B2", "B3"]
  };
  for (const [family, inputs] of Object.entries(families)) for (const output of ["ZN", "Z", "Y"]) {
    const sample = fixture(family + "_X1", [...inputs, output]);
    const before = structuredClone(sample.graph);
    const result = sample.resolve();
    assert.equal(sample.node.gateKind, family.startsWith("AND") ? "and" : family.startsWith("OR") ? "or" : "blackbox", family);
    assert.equal(sample.node.inferenceSource, "rule", family);
    assert.equal(sample.node.pinDirections[output].direction, "output");
    for (const pin of inputs) assert.equal(sample.node.pinDirections[pin].direction, "input");
    assert.equal(result.traversable, true, family);
    assert.equal(result.source, "rule");
    assert.deepEqual(result.dependencies.get(output), [...inputs].sort());
    assert.equal(result.unknownOutputs.size, 0);
    assert.deepEqual(sample.graph, before, "analysis must not alter source graph");
  }
  assert.equal(fixture("AOI21_X4", ["A", "B1", "B2", "ZN"]).resolve().traversable, true);
});

test("structural traversal ignores naming confidence but retains unresolved directions", () => {
  for (const type of ["CUSTOM_AND2_X1", "AND2_X1_SUFFIX", "AND2_X0", "AND2X1", "AOI23_X1", "OAI222_X1", "AOI21"]) {
    const result = fixture(type, ["A1", "A2", "ZN"]).resolve();
    assert.equal(result.traversable, true, type);
    assert.deepEqual(result.dependencies.get("ZN"), ["A1", "A2"]);
    assert.equal(result.unknownOutputs.size, 0);
  }
  for (const pins of [["A1", "ZN"], ["A1", "A2", "B", "ZN"], ["A1", "A2", "Z", "ZN"], ["A", "B", "ZN"]]) {
    const result = fixture("AND2_X1", pins).resolve();
    assert.equal(result.traversable, true);
    assert.equal(result.unknownOutputs.size, 0);
  }
  const result = fixture("AND2_X1", ["A1", "A2", "ZN"], {
    overrides: { cellPinDirections: { G: { A1: "unknown" } } }
  }).resolve();
  assert.equal(result.reason, "ambiguous-pin-direction");
  assert.deepEqual(result.dependencies.get("ZN"), ["A2"]);
});

test("explicit cell configuration and node kind overrides preserve structural traversal", () => {
  const cellLibrary = library('cell(AND2_X1){pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;function:"A1";}}');
  for (const gateKind of ["BLACKBOX", "REGISTER"]) {
    const sample = fixture("AND2_X1", ["A1", "A2", "ZN"], { cellConfig: config(gateKind), cellLibrary });
    const result = sample.resolve();
    assert.equal(result.traversable, true);
    assert.equal(result.source, "user-config");
    assert.equal(result.unknownOutputs.size, 0);
  }
  const configured = fixture("AND2_X1", ["A1", "A2", "ZN"], { cellConfig: config("AND"), cellLibrary }).resolve();
  assert.deepEqual(configured.dependencies.get("ZN"), ["A1", "A2"]);
  const sample = fixture("AND2_X1", ["A1", "A2", "ZN"], {
    overrides: { nodeProperties: { "cell:G": { gateKind: "blackbox" } } }
  });
  assert.equal(sample.node.hasExplicitGateKind, true);
  assert.equal(sample.node.inferenceSource, "rule");
  assert.equal(sample.resolve().source, "override");
  assert.equal(sample.resolve().unknownOutputs.size, 0);
  assert.equal(sample.resolve().traversable, true);
});

test("Liberty functions remain metadata while every current-level input reaches each output", () => {
  const cellLibrary = library(`cell(SPLIT){pin(A){direction:input;}pin(B){direction:input;}
    pin(Z){direction:output;function:"A";}pin(W){direction:output;function:"B";}
    pin(T){direction:output;function:"0";}pin(U){direction:output;}pin(V){direction:output;function:"MISSING";}}`);
  const result = fixture("SPLIT", ["A", "B", "Z", "W", "T", "U", "V"], { cellLibrary }).resolve();
  assert.equal(result.source, "library");
  assert.equal(result.traversable, true);
  assert.deepEqual([...result.dependencies], ["T", "U", "V", "W", "Z"].map((pin) => [pin, ["A", "B"]]));
  assert.equal(result.unknownOutputs.size, 0);
  for (const functionText of ["", 'function:"MISSING";', 'function:"A1 ? A2 : 0";']) {
    const incomplete = library(`cell(AND2_X1){pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;${functionText}}}`);
    const uncertain = fixture("AND2_X1", ["A1", "A2", "ZN"], { cellLibrary: incomplete }).resolve();
    assert.deepEqual(uncertain.dependencies.get("ZN"), ["A1", "A2"]);
    assert.equal(uncertain.unknownOutputs.size, 0);
  }
});

test("modules and registers traverse their current-level pins regardless of library functions", () => {
  const sample = fixture("DFFR_X1", ["D", "CK", "RN", "Q", "QN"]);
  assert.equal(sample.resolve().traversable, true);
  assert.deepEqual(sample.resolve().dependencies.get("Q"), ["CK", "D", "RN"]);
  assert.equal(sample.resolve().unknownOutputs.size, 0);
  const sequential = library('cell(AND2_X1){ff(IQ,IQN){clocked_on:"A2";next_state:"A1";}pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;function:"A1";}}');
  assert.equal(fixture("AND2_X1", ["A1", "A2", "ZN"], { cellLibrary: sequential }).resolve().traversable, true);
  const explicit = fixture("AND2_X1", ["A1", "A2", "ZN"], { cellLibrary: sequential, cellConfig: config("AND") });
  assert.deepEqual(explicit.resolve().dependencies.get("ZN"), ["A1", "A2"]);
  assert.ok(explicit.graph.diagnostics.some((entry) => entry.code === "library-kind-conflict"));
  const node = { ...sample.node, gateKind: "and", hasExplicitGateKind: true, referencedModuleName: "DFFR_X1" };
  const result = resolveCellConnectivity(node, sample);
  assert.equal(result.boundary, null);
  assert.equal(result.source, "module-definition");
  assert.equal(result.traversable, true);
});

test("Liberty canonical escaped pin names map to display terminals without joining concatenation slots", () => {
  const node = { gateKind: "blackbox", inferenceSource: "library", libraryInfo: { logicStatus: "complex",
    functions: { Z: "A/B" } }, portDescriptors: [{ pin: "\\A/B", rawPin: "A/B" }, { pin: "Z", rawPin: "Z" }] };
  assert.deepEqual(resolveCellConnectivity(node, { inputPins: ["\\A/B"], outputPins: ["Z"] }).dependencies.get("Z"), ["\\A/B"]);
  const slots = { ...node, libraryInfo: { ...node.libraryInfo, functions: { Z: "A" } },
    portDescriptors: [{ pin: "A{1}", rawPin: "A" }, { pin: "A{0}", rawPin: "A" }, { pin: "Z", rawPin: "Z" }] };
  const result = resolveCellConnectivity(slots, { inputPins: ["A{0}", "A{1}"], outputPins: ["Z"] });
  assert.deepEqual(result.dependencies.get("Z"), ["A{0}", "A{1}"]);
  assert.equal(result.unknownOutputs.size, 0);
});

test("standard naming rules preserve escaped pin display identities", () => {
  const module = parseVerilog("module m(input a,input b,output z); AND2_X1 G(.\\A1 (a),.\\A2 (b),.\\ZN (z)); endmodule").modules[0];
  const graph = buildSchematicGraph(module, { builtinCellRecognition: false }), node = graph.nodes.find((node) => node.id === "cell:G");
  const source = sourceIndex(graph);
  const inputPins = node.portDescriptors.filter((port) => source.canUse(node, port.pin, "input")).map((port) => port.pin);
  const outputPins = node.portDescriptors.filter((port) => source.canUse(node, port.pin, "output")).map((port) => port.pin);
  const result = resolveCellConnectivity(node, { inputPins, outputPins });
  assert.equal(result.traversable, true);
  assert.deepEqual(result.dependencies.get("\\ZN"), ["\\A1", "\\A2"]);
  assert.equal(node.gateKind, "and");
});

test("dependency inputs are immutable, deterministic and shared for structural gate outputs", () => {
  const sample = fixture("BUF", ["A", "Z", "Y"], { overrides: { nodeProperties: { "cell:G": { gateKind: "buf" } } } });
  const node = Object.freeze(sample.node), inputs = Object.freeze(["A"]), outputs = Object.freeze(["Z", "Y"]);
  const result = resolveCellConnectivity(node, { inputPins: inputs, outputPins: outputs });
  assert.deepEqual([...result.dependencies], [["Y", ["A"]], ["Z", ["A"]]]);
  assert.equal(result.dependencies.get("Y"), result.dependencies.get("Z"));
  assert.notEqual(result.dependencies.get("Y"), inputs);
  assert.deepEqual([...resolveCellConnectivity(node, { inputPins: inputs, outputPins: [...outputs].reverse() }).dependencies], [...result.dependencies]);
});

test("unverified structural gate inputs cannot turn their output into a constant", () => {
  for (const direction of ["unknown", "inout"]) for (const explicit of [false, true]) {
    const sample = fixture("BUF", ["A", "Y"], { overrides: {
      cellPinDirections: { G: { A: direction } },
      ...(explicit ? { nodeProperties: { "cell:G": { gateKind: "buf" } } } : {})
    } });
    const result = sample.resolve();
    assert.deepEqual(result.dependencies.get("Y"), []);
    assert.equal(result.unknownOutputs.get("Y"), "ambiguous-pin-direction");
    const path = netlistPathIndex(sample.graph).query({ enabled: true, starts: [], ends: ["output:n_Y"] });
    assert.equal(path.status, "partial");
    assert.ok(path.reasons.includes("ambiguous-pin-direction"));
    assert.ok(path.starts.every((row) => row.boundary !== "constant"));
    assert.ok(!path.nodeIds.has("input:n_A"));
  }
  const mixed = fixture("NAND2", ["A", "B", "Y"], { overrides: { cellPinDirections: { G: { A: "unknown" } } } }).resolve();
  assert.deepEqual(mixed.dependencies.get("Y"), ["B"], "known connections remain traversable");
  assert.equal(mixed.unknownOutputs.get("Y"), "ambiguous-pin-direction");
  const absent = fixture("BUF", ["Y"]).resolve();
  assert.deepEqual(absent.dependencies.get("Y"), []);
  assert.equal(absent.unknownOutputs.size, 0, "do not invent absent library or naming inputs");
});

test("a verified Liberty constant remains exact with no data inputs", () => {
  const cellLibrary = library('cell(TIE){pin(Z){direction:output;function:"0";}}');
  const sample = fixture("TIE", ["Z"], { cellLibrary });
  const result = sample.resolve();
  assert.deepEqual(result.dependencies.get("Z"), []);
  assert.equal(result.unknownOutputs.size, 0);
  const path = netlistPathIndex(sample.graph).query({ enabled: true, starts: [], ends: ["output:n_Z"] });
  assert.equal(path.status, "complete");
  assert.equal(path.starts[0].boundary, "source");
});

test("structural queries do not read Boolean functions", () => {
  const error = new Error("metadata failed", { cause: new Error("root cause") });
  const node = { gateKind: "blackbox", inferenceSource: "library", libraryInfo: { logicStatus: "complex",
    functions: Object.defineProperty({}, "Z", { enumerable: true, get() { throw error; } }) } };
  assert.deepEqual(resolveCellConnectivity(node, { inputPins: ["A"], outputPins: ["Z"] }).dependencies.get("Z"), ["A"]);
  const invalid = Object.defineProperty({}, "portDescriptors", { get() { throw error; } });
  assert.throws(() => resolveCellConnectivity(invalid, { inputPins: ["A"], outputPins: ["Z"] }), (actual) => actual === error && actual.cause.message === "root cause");
});
