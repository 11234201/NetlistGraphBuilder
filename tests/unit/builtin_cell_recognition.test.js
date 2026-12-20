import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { resolveCellConnectivity } from "../../src/infer/cell_connectivity.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { sourceIndex, fixedOutput } from "../../src/domains/netlist/reconvergence_scope.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { collectCellTypeSummary, createInferredCellDefinition } from "../../src/domains/netlist/cell_definition_query.js";
import { analyzeHierarchicalCone, createModuleConnectivityTemplate, projectHierarchicalRenderGraph } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { bindShowPath } from "../../src/ui/show_path_controller.js";
import { createPathDraftSession } from "../../src/application/path_draft_session.js";
import { createProcessLog } from "../../src/app/processLog.js";

const library = (body) => buildLibertyModel(parseLiberty(`library(explicit){${body}}`, { name: "explicit.lib" }));
const query = (starts, ends) => ({ enabled: true, starts, ends });
const sort = (items) => [...items].sort();

function sample(type, inputs, outputs, options = {}) {
  const pins = [...inputs, ...outputs];
  const design = parseVerilog(`module top(${pins.map((name) => `${inputs.includes(name) ? "input" : "output"} n_${name}`).join(",")});
    ${type} G(${pins.map((name) => `.${name}(n_${name})`).join(",")}); endmodule`);
  const graph = buildSchematicGraph(design.modules[0], options);
  const node = graph.nodes.find((item) => item.id === "cell:G");
  return { design, graph, node, connectivity: () => connectivity(graph, node),
    path: (output, starts = []) => netlistPathIndex(graph).query(query(starts, ["output:n_" + output])) };
}

function connectivity(graph, node) {
  const index = sourceIndex(graph);
  return resolveCellConnectivity(node, {
    inputPins: node.portDescriptors.filter((port) => index.canUse(node, port.pin, "input")).map((port) => port.pin),
    outputPins: node.portDescriptors.filter((port) => index.canUse(node, port.pin, "output")).map((port) => port.pin)
  });
}

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

test("default recognition uses verified Nangate and IHP interfaces without an attached library", () => {
  for (const [type, inputs, output] of [
    ["AND2_X1", ["A1", "A2"], "ZN"], ["sg13g2_and2_1", ["A", "B"], "X"]
  ]) {
    const f = sample(type, inputs, [output]);
    assert.equal(f.node.gateKind, "and", type);
    assert.equal(f.node.inferenceSource, "builtin", type);
    assert.equal(f.node.libraryInfo, undefined, "a built-in fact table is not a user-loaded Liberty attachment");
    assert.equal(f.node.builtinInfo.status, "combinational");
    assert.ok(f.node.builtinInfo.sourceFamilies.length > 0);
    assert.equal(f.node.pinDirections[output].direction, "output");
    assert.equal(f.node.pinDirections[output].source, "builtin");
    for (const input of inputs) assert.equal(f.node.pinDirections[input].direction, "input");
    assert.deepEqual(f.connectivity().dependencies.get(output), inputs);
    const path = f.path(output);
    assert.equal(path.status, "complete");
    assert.deepEqual(sort(path.nodeIds), ["cell:G", ...inputs.map((name) => "input:n_" + name), "output:n_" + output].sort());
    assert.deepEqual(path.boundaryDiagnostics, []);
  }
});

test("compound built-in logic has a concrete kind and remains traversable", () => {
  const f = sample("AOI21_X1", ["A", "B1", "B2"], ["ZN"]);
  assert.equal(f.node.gateKind, "aoi");
  assert.equal(f.node.inferenceSource, "builtin");
  assert.equal(f.node.builtinInfo.category, "complex");
  assert.equal(f.connectivity().source, "builtin");
  assert.deepEqual(f.connectivity().dependencies.get("ZN"), ["A", "B1", "B2"]);
  assert.equal(f.path("ZN").status, "complete");
  assert.equal(f.path("ZN").startCount, 3);
});

test("real half and full adders keep both output dependencies, including an omitted output", () => {
  for (const [type, inputs] of [["HA_X1", ["A", "B"]], ["FA_X1", ["A", "B", "CI"]]]) {
    const f = sample(type, inputs, ["CO", "S"]);
    assert.equal(f.node.inferenceSource, "builtin");
    assert.equal(f.node.builtinInfo.category, "multi-output");
    assert.equal(f.node.pinDirections.S.direction, "output");
    assert.equal(f.node.pinDirections.CO.direction, "output");
    for (const pin of ["CO", "S"]) {
      assert.deepEqual(f.connectivity().dependencies.get(pin), inputs);
      assert.equal(f.path(pin).status, "complete");
      assert.equal(f.path(pin).startCount, inputs.length);
    }
    const onlySum = sample(type, inputs, ["S"]);
    assert.equal(onlySum.node.inferenceSource, "builtin");
    assert.deepEqual(onlySum.connectivity().dependencies.get("S"), inputs);
    assert.equal(onlySum.path("S").status, "complete");
  }
});

test("verified tie cells retain their classification and output-only structural sources", () => {
  for (const [type, output] of [["LOGIC0_X1", "Z"], ["LOGIC1_X1", "Z"], ["sg13g2_tiehi", "L_HI"], ["sg13g2_tielo", "L_LO"]]) {
    const f = sample(type, [], [output]);
    assert.equal(f.node.inferenceSource, "builtin", type);
    assert.equal(f.node.builtinInfo.category, "constant");
    assert.equal(f.node.pinDirections[output].direction, "output");
    assert.deepEqual(f.connectivity().dependencies.get(output), []);
    assert.equal(fixedOutput(f.node, output), true);
    assert.equal(fixedOutput(f.node, "\\" + output), true);
    const debug = sample(type, [], [output], {
      overrides: { nodeProperties: { "cell:G": { gateKind: "buf", title: "Debug" } } }
    });
    assert.equal(debug.node.gateKind, "buf");
    assert.equal(fixedOutput(debug.node, output), true);
    const path = f.path(output);
    assert.equal(path.status, "complete");
    assert.equal(path.startCount, 1);
    assert.equal(path.starts[0].boundary, "source");
    assert.deepEqual(path.starts[0].toTarget, { min: 0, max: 0 });
    assert.deepEqual(path.boundaryDiagnostics, []);
  }
});

test("registers, latches and stateful clock gates keep their types and traverse one structural level", () => {
  for (const [type, inputs, output, category] of [
    ["DFF_X1", ["D", "CK"], "Q", "dff"], ["DLH_X1", ["D", "G"], "Q", "latch"],
    ["CLKGATE_X1", ["CK", "E"], "GCK", "clock-gate"]
  ]) {
    const f = sample(type, inputs, [output]);
    assert.equal(f.node.inferenceSource, "builtin", type);
    assert.equal(f.node.builtinInfo.status, "sequential", type);
    assert.equal(f.node.builtinInfo.category, category, type);
    assert.equal(f.node.pinDirections[output].direction, "output");
    const resolved = f.connectivity();
    assert.equal(resolved.traversable, true);
    assert.deepEqual(resolved.dependencies.get(output), sort(inputs));
    assert.equal(resolved.unknownOutputs.size, 0);
    assert.equal(f.path(output).status, "complete");
    assert.deepEqual(sort(f.path(output).nodeIds), sort(["cell:G", ...inputs.map((input) => "input:n_" + input), "output:n_" + output]));
    for (const input of inputs) {
      const path = f.path(output, ["input:n_" + input]);
      assert.equal(path.status, "complete");
      assert.deepEqual(path.starts[0].toTarget, { min: 1, max: 1 });
    }
  }
});

test("tri-state classification remains distinct while structural data and enable inputs traverse", () => {
  const f = sample("TBUF_X1", ["A", "EN"], ["Z"]);
  assert.equal(f.node.inferenceSource, "builtin");
  assert.equal(f.node.builtinInfo.status, "three-state-or-inout");
  assert.equal(f.node.builtinInfo.category, "tri-state");
  assert.equal(f.connectivity().traversable, true);
  assert.deepEqual(f.connectivity().dependencies.get("Z"), ["A", "EN"]);
  assert.equal(f.path("Z").nodeIds.has("input:n_A"), true);
  assert.equal(f.path("Z").nodeIds.has("input:n_EN"), true);
  assert.equal(f.path("Z", ["input:n_A"]).status, "complete");
});

test("physical filler cells are identified without inventing logical terminals", () => {
  const f = sample("FILLCELL_X1", [], []);
  assert.equal(f.node.inferenceSource, "builtin");
  assert.equal(f.node.builtinInfo.status, "physical-only");
  assert.equal(f.node.builtinInfo.category, "physical");
  assert.deepEqual(f.node.portDescriptors, []);
  assert.deepEqual(f.graph.edges, []);
  assert.equal(f.connectivity().traversable, false);
  assert.equal(f.connectivity().dependencies.size, 0);
  assert.equal(f.connectivity().unknownOutputs.size, 0);
});

test("disabling the catalog uses shared naming inference without altering default recognition or source IR", () => {
  const design = freeze(parseVerilog("module top(input a,input b,output z); AND2_X1 G(.A1(a),.A2(b),.ZN(z)); endmodule"));
  const saved = JSON.stringify(design);
  const legacy = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const active = buildSchematicGraph(design.modules[0]);
  assert.equal(legacy.nodes.find((node) => node.id === "cell:G").gateKind, "and");
  assert.equal(legacy.nodes.find((node) => node.id === "cell:G").inferenceSource, "rule");
  assert.equal(legacy.nodes.find((node) => node.id === "cell:G").builtinInfo, undefined);
  assert.equal(active.nodes.find((node) => node.id === "cell:G").gateKind, "and");
  assert.equal(JSON.stringify(design), saved);
  assert.deepEqual(buildSchematicGraph(design.modules[0], { builtinCellRecognition: false }), legacy);
});

test("similar names and mismatched scalar interfaces do not inherit a catalog cell's proof", () => {
  for (const type of ["CUSTOM_AND2_X1", "AND2_X1_SUFFIX", "and2_x1", "__proto__", "constructor"]) {
    const f = sample(type, ["A1", "A2"], ["ZN"]);
    assert.notEqual(f.node.inferenceSource, "builtin", type);
    assert.equal(f.node.builtinInfo, undefined, type);
    assert.deepEqual(f.connectivity().dependencies.get("ZN"), ["A1", "A2"], type);
  }
  for (const inputs of [["A", "B"], ["A1", "A2", "EXTRA"]]) {
    const f = sample("AND2_X1", inputs, ["ZN"]);
    assert.equal(f.node.gateKind, "blackbox");
    assert.notEqual(f.node.inferenceSource, "builtin");
    assert.deepEqual(f.connectivity().dependencies.get("ZN"), sort(inputs));
    assert.equal(f.path("ZN").status, "complete");
    assert.ok(f.graph.diagnostics.some((entry) => /builtin/.test(entry.code)));
  }
  const design = parseVerilog("module top(input a,input b,input c,output z); AND2_X1 G(.A1({a,b}),.A2(c),.ZN(z)); endmodule");
  const graph = buildSchematicGraph(design.modules[0]), node = graph.nodes.find((item) => item.id === "cell:G");
  assert.equal(connectivity(graph, node).traversable, true);
  assert.equal(netlistPathIndex(graph).query(query([], ["output:z"])).status, "complete");
  assert.ok(graph.diagnostics.some((entry) => /builtin/.test(entry.code)));
});

test("omitted pins are not fabricated and real direction ambiguity preserves valid structural inputs", () => {
  for (const inputs of [["A1"], []]) {
    const f = sample("AND2_X1", inputs, ["ZN"]);
    assert.deepEqual(f.connectivity().dependencies.get("ZN"), inputs);
    const path = f.path("ZN");
    assert.equal(path.status, "complete");
    assert.ok(path.starts.every((row) => row.boundary === (inputs.length ? "input" : "source")));
  }
  for (const direction of ["unknown", "inout", "output"]) {
    const f = sample("AND2_X1", ["A1", "A2"], ["ZN"], {
      overrides: { cellPinDirections: { G: { A1: direction } } }
    });
    assert.equal(f.node.inferenceSource, "builtin");
    assert.equal(f.node.pinDirections.A1.direction, direction);
    assert.equal(f.node.pinDirections.A1.source, "override");
    assert.deepEqual(f.connectivity().dependencies.get("ZN"), ["A2"]);
    assert.equal(f.path("ZN").status, direction === "output" ? "complete" : "partial");
    assert.equal(f.path("ZN").nodeIds.has("input:n_A2"), true);
    assert.equal(f.path("ZN").nodeIds.has("input:n_A1"), false);
  }
});

test("a partial Cell Config overrides its own fields and retains verified default directions for the rest", () => {
  const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {
    sg13g2_and2_1: { gateKind: "AND", pins: { A: "unknown" } }
  } });
  const f = sample("sg13g2_and2_1", ["A", "B"], ["X"], { cellConfig });
  assert.equal(f.node.inferenceSource, "user-config");
  assert.equal(f.node.builtinInfo, undefined);
  assert.equal(f.node.pinDirections.A.source, "user-config");
  assert.equal(f.node.pinDirections.A.direction, "unknown");
  assert.equal(f.node.pinDirections.B.direction, "input");
  assert.equal(f.node.pinDirections.X.direction, "output");
  assert.equal(f.node.pinDirections.X.source, "builtin");
  assert.equal(f.path("X").status, "partial");
});

test("escaped cell and pin spelling retains canonical matches and endpoint identities", () => {
  const design = parseVerilog("module top(input a,input b,output z); \\AND2_X1  G(.\\A1 (a),.\\A2 (b),.\\ZN (z)); endmodule");
  const graph = buildSchematicGraph(design.modules[0]), node = graph.nodes.find((item) => item.id === "cell:G");
  assert.equal(node.inferenceSource, "builtin");
  assert.equal(node.gateKind, "and");
  assert.deepEqual(connectivity(graph, node).dependencies.get("\\ZN"), ["\\A1", "\\A2"]);
  const path = netlistPathIndex(graph).query(query([], ["output:z"]));
  assert.equal(path.status, "complete");
  assert.deepEqual(sort(path.nodeIds), ["cell:G", "input:a", "input:b", "output:z"]);
});

test("explicit Liberty metadata outranks builtin facts without limiting structural connectivity", () => {
  for (const functionText of ['function:"A1";', ""]) {
    const cellLibrary = library(`cell(AND2_X1){pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;${functionText}}}`);
    const f = sample("AND2_X1", ["A1", "A2"], ["ZN"], { cellLibrary });
    assert.equal(f.node.inferenceSource, "library");
    assert.equal(f.connectivity().source, "library");
    assert.deepEqual(f.connectivity().dependencies.get("ZN"), ["A1", "A2"]);
    assert.deepEqual(sort(f.path("ZN").nodeIds), ["cell:G", "input:n_A1", "input:n_A2", "output:n_ZN"]);
    assert.equal(f.path("ZN").status, "complete");
    assert.equal(f.node.libraryInfo.functions.ZN, functionText ? "A1" : undefined);
  }
});

test("user configuration, node overrides and real modules keep their authority", () => {
  const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {
    AND2_X1: { gateKind: "BLACKBOX", pins: { A1: "input", A2: "input", ZN: "output" } }
  } });
  for (const options of [{ cellConfig }, { overrides: { nodeProperties: { "cell:G": { gateKind: "blackbox" } } } }]) {
    const f = sample("AND2_X1", ["A1", "A2"], ["ZN"], options);
    assert.equal(f.connectivity().traversable, true);
    assert.deepEqual(f.connectivity().dependencies.get("ZN"), ["A1", "A2"]);
    assert.equal(f.path("ZN").status, "complete");
    assert.deepEqual(sort(f.path("ZN").nodeIds), ["cell:G", "input:n_A1", "input:n_A2", "output:n_ZN"]);
  }
  const design = parseVerilog(`module top(input a,input b,output z); AND2_X1 G(.A1(a),.A2(b),.ZN(z)); endmodule
    module AND2_X1(input A1,input A2,output ZN); assign ZN=A1; endmodule`);
  const graph = buildSchematicGraph(design.modules[0], { moduleLibrary: design.modules });
  const node = graph.nodes.find((item) => item.id === "cell:G");
  assert.equal(node.gateKind, "module");
  assert.equal(node.inferenceSource, "module-definition");
  assert.equal(node.builtinInfo, undefined);
  assert.equal(connectivity(graph, node).traversable, true);
  assert.equal(connectivity(graph, node).boundary, null);
  for (const start of ["input:a", "input:b"]) {
    const path = netlistPathIndex(graph).query(query([start], ["output:z"]));
    assert.equal(path.status, "complete");
    assert.deepEqual(sort(path.nodeIds), ["cell:G", start, "output:z"].sort());
    assert.deepEqual(path.starts[0].toTarget, { min: 1, max: 1 }, "a submodule counts once without expanding its internals");
  }
});

test("Cell Config defaults use the same verified kind and directions as the default graph", () => {
  const f = sample("sg13g2_and2_1", ["A", "B"], ["X"]);
  const definition = createInferredCellDefinition(collectCellTypeSummary(f.design, "sg13g2_and2_1"));
  assert.equal(definition.gateKind, "AND");
  assert.deepEqual(definition.pins, { A: "input", B: "input", X: "output" });
});

test("cell details expose built-in category, provenance and dependencies instead of an unknown black box", () => {
  const f = sample("AOI21_X1", ["A", "B1", "B2"], ["ZN"]);
  const inspection = inspectGraphNode(f.graph, f.node);
  const summary = Object.fromEntries(inspection.summary), definition = Object.fromEntries(inspection.definitionRows);
  assert.equal(summary.Gate, "aoi");
  assert.equal(summary.Inference, "builtin");
  assert.equal(definition["Cell category"], "complex");
  assert.equal(definition["Logic status"], "combinational");
  assert.equal(definition["Built-in families"], f.node.builtinInfo.sourceFamilies.join(", "));
  assert.equal(definition["Inputs for ZN"], "A, B1, B2");
  assert.equal(definition["Library file"], undefined);
  const constant = sample("LOGIC0_X1", [], ["Z"]);
  assert.equal(Object.fromEntries(inspectGraphNode(constant.graph, constant.node).definitionRows)["Inputs for Z"], "constant");
});

test("hierarchical templates and projected cells preserve recognized directions and descriptive category", () => {
  const f = sample("AOI21_X1", ["A", "B1", "B2"], ["ZN"]);
  const template = createModuleConnectivityTemplate(f.design.modules[0]);
  const cell = template.cells.find((item) => item.instance === "G");
  assert.equal(cell.semantics.source, "builtin");
  assert.equal(cell.semantics.category, "complex");
  assert.equal(cell.semantics.title, "AOI");
  for (const pin of cell.pins) assert.equal(pin.direction, f.node.pinDirections[pin.name].direction);
  const cone = analyzeHierarchicalCone(f.design, { rootModuleName: "top", kind: "net", localId: "n_ZN" }, { direction: "fanin" });
  const rendered = projectHierarchicalRenderGraph(cone).nodes.find((item) => item.localId === "G");
  assert.equal(rendered.inferenceSource, "builtin");
  assert.equal(rendered.title, "AOI");
  assert.equal(rendered.semantics.category, "complex");
  const legacy = createModuleConnectivityTemplate(f.design.modules[0], new Map(), { builtinCellRecognition: false });
  assert.equal(legacy.cells[0].semantics.category, undefined);
  assert.equal(legacy.cells[0].semantics.source, "rule");
});

test("builtin function metadata does not restrict current-level multi-output connectivity", () => {
  // A controlled descriptor isolates the adapter's contract from the catalog generator.
  const f = sample("SPLIT", ["A", "B"], ["Y", "Z"]);
  f.node.inferenceSource = "builtin";
  f.node.builtinInfo = { name: "SPLIT", status: "combinational", category: "multi-output",
    pins: { A: { direction: "input" }, B: { direction: "input" }, Y: { direction: "output" }, Z: { direction: "output" } },
    outputs: { Y: ["A"], Z: ["B"] }, sourceFamilies: ["test-fixture"] };
  const saved = JSON.stringify(f.graph);
  freeze(f.graph);
  const resolved = f.connectivity();
  assert.deepEqual([...resolved.dependencies], [["Y", ["A", "B"]], ["Z", ["A", "B"]]]);
  assert.equal(resolved.dependencies.get("Y"), resolved.dependencies.get("Z"), "all outputs share a bounded structural fanin list");
  assert.deepEqual(sort(f.path("Y").nodeIds), ["cell:G", "input:n_A", "input:n_B", "output:n_Y"]);
  assert.deepEqual(sort(f.path("Z").nodeIds), ["cell:G", "input:n_A", "input:n_B", "output:n_Z"]);
  assert.equal(f.path("Z", ["input:n_A"]).status, "complete");
  assert.equal(f.path("Y", ["input:n_B"]).status, "complete");
  assert.equal(JSON.stringify(f.graph), saved);
  const partial = sample("SPLIT", ["A", "B"], ["Y", "Z"], {
    overrides: { cellPinDirections: { G: { A: "unknown" } } }
  });
  partial.node.inferenceSource = "builtin";
  partial.node.builtinInfo = f.node.builtinInfo;
  assert.deepEqual(partial.connectivity().dependencies.get("Y"), ["B"]);
  assert.deepEqual(partial.connectivity().dependencies.get("Z"), ["B"]);
  assert.equal(partial.path("Y").status, "partial");
  assert.equal(partial.path("Z").status, "partial", "unknown direction affects instance coverage, not the valid B paths");
  assert.ok(partial.path("Y").nodeIds.has("input:n_B"));
  assert.ok(partial.path("Z").nodeIds.has("input:n_B"));
});

function showPathController(graph) {
  const elements = new Map(), log = createProcessLog(), seenErrors = [];
  const get = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, { value: "", innerHTML: "", querySelector: get, listeners,
        addEventListener(type, callback) { listeners.set(type, callback); },
        replaceChildren() {}, toggleAttribute() {}, setAttribute() {} });
    }
    return elements.get(id);
  };
  const panel = get("panel");
  panel.ownerDocument = { getElementById: get, addEventListener() {}, dispatchEvent() {},
    defaultView: { MutationObserver: class { observe() {} } } };
  const retainedGraph = { retained: true };
  const state = { scope: "doc-builtin:right", side: "right", query: null, graph: retainedGraph, path: null, boundaries: [],
    diagnostic: { documentId: "doc-builtin", sessionId: "view:right", moduleName: "top", side: "right" },
    index: () => ({ endpoints: new Map([["output:n_ZN", { key: "output:n_ZN", label: "n_ZN", kind: "output" }]]) }),
    visible: () => true, async apply(value) { netlistPathIndex(graph).query(value); return true; } };
  const command = bindShowPath(panel, { createPathDraftSession, read: () => state, subscribe() {}, log(level, phase, message, details) {
    if (details.error) seenErrors.push(details.error);
    log.append({ level, phase, message, details });
  } });
  return { log, state, retainedGraph, seenErrors, run: (name, args = []) => command({ name, args, opts: {} }),
    applyButton: () => panel.listeners.get("click")({ target: { closest: () => ({ dataset: { pathAction: "apply" } }) } }) };
}

test("unexpected structural pin failures retain the original error at the scoped Show Path operation", async () => {
  const f = sample("AND2_X1", ["A1", "A2"], ["ZN"]);
  const error = new Error("structural pin access failed", { cause: new Error("port read cause") });
  Object.defineProperty(f.node, "portDescriptors", { get() { throw error; } });
  assert.throws(() => f.connectivity(), (actual) => actual === error);
  const controller = showPathController(f.graph);
  await controller.run("path add", ["end", "output:n_ZN"]);
  await controller.applyButton();
  assert.deepEqual(controller.seenErrors, [error]);
  assert.equal(controller.state.graph, controller.retainedGraph);
  const entries = controller.log.entries();
  assert.equal(entries.length, 1);
  const details = entries[0].details;
  assert.equal(entries[0].level, "error");
  assert.equal(details.operation, "show-path.apply");
  assert.equal(details.code, "show-path.apply.failed");
  assert.equal(details.documentId, "doc-builtin");
  assert.equal(details.side, "right");
  assert.equal(details.error.message, error.message);
  assert.equal(details.error.cause.message, error.cause.message);
  assert.match(details.error.stack, /builtin_cell_recognition/);
  assert.equal(details.retainedPreviousView, true);
  assert.deepEqual(JSON.parse(controller.log.toJsonLines()).details, details);
});
