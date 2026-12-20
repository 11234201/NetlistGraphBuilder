import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { findBuiltinCell, matchBuiltinCell } from "../../src/infer/builtin_cells.js";
import { resolveCellConnectivity } from "../../src/infer/cell_connectivity.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { sourceIndex } from "../../src/domains/netlist/reconvergence_scope.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { bindShowPath } from "../../src/ui/show_path_controller.js";
import { createPathDraftSession } from "../../src/application/path_draft_session.js";

const config = (gateKind, pins = {}) => parseCellConfig({ kind: "netlist-cell-config", version: 1,
  cells: { AND2_X1: { gateKind, displayName: "User title", pins } } });

function sample(source, options = {}) {
  const design = parseVerilog(source), before = structuredClone(design);
  const graph = buildSchematicGraph(design.modules[0], options);
  assert.deepEqual(design, before, "inference must not rewrite source connections or names");
  const node = graph.nodes.find((entry) => entry.id === "cell:G");
  return { design, graph, node, path: (end = "output:z") =>
    netlistPathIndex(graph).query({ enabled: true, starts: [], ends: [end] }) };
}

function connectivity(graph, node) {
  const index = sourceIndex(graph);
  return resolveCellConnectivity(node, {
    inputPins: node.portDescriptors.filter((port) => index.canUse(node, port.pin, "input")).map((port) => port.pin),
    outputPins: node.portDescriptors.filter((port) => index.canUse(node, port.pin, "output")).map((port) => port.pin)
  });
}

test("unsupported and explicitly empty required inputs cannot become complete automatic starts", () => {
  for (const [expression, issue] of [["user_func(a,b)", "unsupported-pin-expression"], ["", "unconnected-pin"]]) {
    const source = `module top(input a,input b,output z); AND2_X1 G(.A1(${expression}),.A2(b),.ZN(z)); endmodule`;
    const f = sample(source), path = f.path();
    assert.equal(f.node.inferenceSource, "builtin");
    assert.equal(f.node.portDescriptors.find((port) => port.pin === "A1").connectionIssue, issue);
    assert.deepEqual(connectivity(f.graph, f.node).dependencies.get("ZN"), ["A1", "A2"]);
    assert.equal(connectivity(f.graph, f.node).unknownOutputs.size, 0);
    assert.equal(path.status, "partial");
    assert.deepEqual(path.reasons, ["unverified-cell-pins"]);
    assert.ok(path.nodeIds.has("input:b"), "valid structural inputs remain visible beside incomplete inputs");
    assert.ok(path.starts.every((row) => row.boundary !== "constant"));
    assert.deepEqual(path.boundaryDiagnostics.map(({ code, nodeId, cellType, pin, source }) =>
      ({ code, nodeId, cellType, pin, source })), [{ code: "unverified-cell-pins", nodeId: "cell:G",
      cellType: "AND2_X1", pin: "A1", source: "builtin" }]);
    const validPath = netlistPathIndex(f.graph).query({ enabled: true, starts: ["input:b"], ends: ["output:z"] });
    assert.equal(validPath.status, "complete");
    assert.deepEqual([...validPath.nodeIds].sort(), ["cell:G", "input:b", "output:z"]);
    assert.deepEqual(validPath.starts[0].toTarget, { min: 1, max: 1 });
    assert.deepEqual(validPath.boundaryDiagnostics, []);
    const pinPath = f.path(JSON.stringify(["pin", "cell:G", "A1"]));
    assert.equal(pinPath.status, "partial");
    assert.deepEqual(pinPath.reasons, ["unverified-cell-pins"]);
    assert.equal(pinPath.boundaryDiagnostics[0].pin, "A1");
    const legacy = sample(source, { builtinCellRecognition: false });
    assert.ok(legacy.node.portDescriptors.every((port) => !Object.hasOwn(port, "connectionIssue")));
    assert.ok(legacy.graph.diagnostics.every((entry) => !entry.code?.startsWith("builtin-")));
  }
});

test("an unresolved structural input marks every output partial while valid inputs still traverse", () => {
  // Keep the adapter contract independent of which multi-output cells a catalog contains.
  const f = sample("module top(input b,output y,output z); HA_X1 G(.A(),.B(b),.S(y),.CO(z)); endmodule");
  f.node.builtinInfo = { ...f.node.builtinInfo, outputs: { S: ["A"], CO: ["B"] } };
  const result = connectivity(f.graph, f.node);
  assert.deepEqual([...result.dependencies], [["CO", ["A", "B"]], ["S", ["A", "B"]]]);
  assert.equal(result.dependencies.get("CO"), result.dependencies.get("S"));
  assert.equal(result.unknownOutputs.size, 0);
  for (const end of ["output:y", "output:z"]) {
    const path = f.path(end);
    assert.equal(path.status, "partial");
    assert.deepEqual(path.reasons, ["unverified-cell-pins"]);
    assert.deepEqual([...path.nodeIds].sort(), ["cell:G", "input:b", end]);
    assert.equal(path.boundaryDiagnostics[0].pin, "A");
  }
});

test("unconnected optional outputs and constant input connections stay valid", () => {
  const f = sample("module top(input a,output z); HA_X1 G(.A(a),.B(1'b0),.S(z),.CO()); endmodule");
  assert.equal(f.node.inferenceSource, "builtin");
  assert.equal(f.path().status, "complete");
  assert.deepEqual(f.path().boundaryDiagnostics, []);
});

test("scalar interfaces reject both input and output ranges with multiple endpoints", () => {
  for (const range of ["[1:0]", "[0:1]", "[-1:0]", "[999999999999999999999:0]"]) {
    for (const input of [true, false]) {
      const f = sample(`module top(input [1:0] a,input b,output [1:0] z);
        AND2_X1 G(.A1(a${input ? range : "[0]"}),.A2(b),.ZN(z${input ? "[0]" : range})); endmodule`);
      assert.equal(f.node.inferenceSource, "unknown", `${input ? "input" : "output"} ${range}`);
      assert.equal(f.node.builtinRejection, "builtin-interface-mismatch");
      const output = f.node.portDescriptors.find((port) => port.rawPin === "ZN");
      const path = f.path(JSON.stringify(["pin", "cell:G", output.pin]));
      assert.ok(path.nodeIds.has("input:b"), "valid inputs traverse regardless of scalar classification");
      // The declarations descend [1:0]: reverse and out-of-bounds selects
      // are invalid Verilog connections, not undeclared scalar drivers.
      const unresolvedInput = input && range !== "[1:0]";
      assert.equal(path.status, unresolvedInput ? "partial" : "complete");
      assert.deepEqual(path.reasons, unresolvedInput ? ["unverified-cell-pins"] : []);
      if (range !== "[1:0]") assert.ok(f.graph.diagnostics.some(entry => entry.code ===
        (range === "[999999999999999999999:0]" ? "vector-width-limit" : "vector-range-invalid")));
      assert.equal(f.graph.diagnostics.filter((entry) => entry.code === "builtin-interface-mismatch").length, 1);
    }
  }
});

test("single-bit ranges and escaped names containing range text are scalar connections", () => {
  const f = sample("module top(input [0:0] a,input b,output [0:0] z); AND2_X1 G(.A1(a[0:0]),.A2(b),.ZN(z[0:0])); endmodule");
  assert.equal(f.node.inferenceSource, "builtin");
  assert.equal(f.path("output:z_0_").status, "complete");
  const escaped = sample(String.raw`module top(input \a[1:0] ,input b,output z); AND2_X1 G(.A1(\a[1:0] ),.A2(b),.ZN(z)); endmodule`);
  assert.equal(escaped.node.inferenceSource, "builtin");
  assert.equal(escaped.path().status, "complete");
  // Synthetic reference trees are also supported by the shared IR contract.
  const cell = { type: "AND2_X1", pins: [{ pin: "A1", connection: { kind: "reference", name: "a[1:0]" } }] };
  assert.equal(matchBuiltinCell(cell).reason, "builtin-interface-mismatch");
  cell.pins[0].connection.escaped = true;
  assert.ok(matchBuiltinCell(cell).definition);
});

test("built-in matching consumes canonical types and pins without stripping a second escape", () => {
  const escaped = sample(String.raw`module top(input a,input b,output z); \AND2_X1  G(.\A1 (a),.\A2 (b),.\ZN (z)); endmodule`);
  assert.equal(escaped.node.inferenceSource, "builtin");
  assert.equal(escaped.path().status, "complete");
  const distinct = sample(String.raw`module top(input a,input b,output z); \\AND2_X1  G(.A1(a),.A2(b),.ZN(z)); endmodule`);
  assert.equal(distinct.node.ref.type, "\\AND2_X1");
  assert.equal(findBuiltinCell(distinct.node.ref.type), null);
  assert.equal(distinct.node.inferenceSource, "rule");
  assert.equal(distinct.node.namingInference.originalType, "\\AND2_X1");
  assert.equal(distinct.node.namingInference.semanticConfidence, "heuristic");
  assert.equal(distinct.path().status, "complete");
  assert.deepEqual(distinct.path().reasons, []);
  const pin = sample(String.raw`module top(input a,input b,output z); AND2_X1 G(.\\A1 (a),.A2(b),.ZN(z)); endmodule`);
  assert.equal(pin.node.ref.pins[0].pin, "\\A1");
  assert.equal(pin.node.builtinRejection, "builtin-interface-mismatch");
  assert.equal(pin.path().status, "complete");
});

test("range interface rejection is logged once with scope, source location and JSONL provenance", () => {
  const f = sample("module top(input a,input b,output [1:0] z); AND2_X1 G(.A1(a),.A2(b),.ZN(z[1:0])); endmodule");
  const log = createProcessLog(), report = createCellRecognitionReporter();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { document: { documentId: "range-doc", sourceRevision: 4 }, side: "right", requestId: 7, provider: "elk" };
  report(write, f.graph, context);
  report(write, f.graph, context);
  assert.equal(log.entries().length, 1);
  const entry = log.entries()[0], details = entry.details;
  assert.equal(entry.level, "warning");
  assert.equal(details.operation, "cell.recognize");
  assert.equal(details.code, "cell.interface-mismatch");
  assert.equal(details.documentId, "range-doc");
  assert.equal(details.documentRevision, 4);
  assert.equal(details.moduleName, "top");
  assert.equal(details.side, "right");
  assert.equal(details.requestId, 7);
  assert.equal(details.count, 1);
  assert.deepEqual(details.diagnostics, [{ code: "builtin-interface-mismatch", instance: "G", cellType: "AND2_X1",
    pin: null, span: f.node.ref.span }]);
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, details);
});

test("an actual incomplete input produces a scoped partial warning in Show Path details and JSONL", async () => {
  const f = sample("module top(input a,input b,output z); AND2_X1 G(.A1(user_func(a,b)),.A2(b),.ZN(z)); endmodule");
  const elements = new Map(), log = createProcessLog();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, { value: "", innerHTML: "", querySelector: get,
      addEventListener() {}, replaceChildren() {}, toggleAttribute() {}, setAttribute() {} });
    return elements.get(id);
  };
  const panel = get("panel");
  panel.ownerDocument = { getElementById: get, addEventListener() {}, dispatchEvent() {},
    defaultView: { MutationObserver: class { observe() {} } } };
  const index = netlistPathIndex(f.graph);
  let state = { scope: "input-doc:right", side: "right", query: null, graph: f.graph, path: null, boundaries: [],
    diagnostic: { documentId: "input-doc", sessionId: "view:right", moduleName: "top", side: "right" },
    index: () => index, visible: () => true, async apply(query) {
      state = { ...state, query, path: index.query(query) };
      return true;
    } };
  const run = bindShowPath(panel, { createPathDraftSession, read: () => state, subscribe() {},
    log: (level, phase, message, details) => log.append({ level, phase, message, details }) });
  await run({ name: "path add", args: ["end", "output:z"], opts: {} });
  await run({ name: "path apply", args: [], opts: {} });
  await run({ name: "path report", args: [], opts: {} });
  assert.equal(log.entries().length, 1);
  const entry = log.entries()[0], details = entry.details;
  assert.equal(entry.level, "warning");
  assert.equal(details.operation, "show-path.apply");
  assert.equal(details.code, "show-path.partial");
  assert.equal(details.documentId, "input-doc");
  assert.equal(details.side, "right");
  assert.equal(details.boundaryDiagnosticCount, 1);
  assert.equal(details.boundaryDiagnostics[0].code, "unverified-cell-pins");
  assert.equal(details.boundaryDiagnostics[0].pin, "A1");
  assert.equal(details.boundaryDiagnostics[0].inference, "builtin");
  assert.match(get("pathReportBody").innerHTML, /G.A1.*AND2_X1/);
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, details);
});

test("AUTO Cell Config keeps automatic dependencies and applies only explicit pin changes", () => {
  const source = "module top(input a,input b,output z); AND2_X1 G(.A1(a),.A2(b),.ZN(z)); endmodule";
  const automatic = sample(source, { cellConfig: config("AUTO") });
  assert.equal(automatic.node.inferenceSource, "builtin");
  assert.equal(automatic.path().status, "complete");
  assert.deepEqual([...automatic.path().nodeIds].sort(), ["cell:G", "input:a", "input:b", "output:z"]);
  const overridden = sample(source, { cellConfig: config("AUTO", { A1: "unknown" }) });
  assert.equal(overridden.node.inferenceSource, "builtin");
  assert.equal(overridden.node.pinDirections.A1.source, "user-config");
  assert.equal(overridden.path().status, "partial");
  assert.ok(overridden.path().reasons.includes("ambiguous-pin-direction"));
  const explicit = sample(source, { cellConfig: config("BLACKBOX") });
  assert.equal(explicit.node.inferenceSource, "user-config");
  assert.equal(explicit.path().status, "complete");
  assert.deepEqual([...explicit.path().nodeIds].sort(), ["cell:G", "input:a", "input:b", "output:z"]);
});

test("AUTO does not suppress interface diagnostics or enable recognition for legacy projections", () => {
  const source = "module top(input a,input b,output [1:0] z); AND2_X1 G(.A1(a),.A2(b),.ZN(z[1:0])); endmodule";
  const f = sample(source, { cellConfig: config("AUTO") });
  assert.equal(f.node.builtinRejection, "builtin-interface-mismatch");
  assert.equal(f.graph.diagnostics.filter((entry) => entry.code === "builtin-interface-mismatch").length, 1);
  const withoutConfig = sample(source, { builtinCellRecognition: false });
  const automatic = sample(source, { cellConfig: config("AUTO"), builtinCellRecognition: false });
  assert.deepEqual(automatic.graph, withoutConfig.graph);
});

test("AUTO retains explicit Liberty functions and uses all structural inputs without a false kind conflict", () => {
  const cellLibrary = buildLibertyModel(parseLiberty(`library(explicit){cell(AND2_X1){
    pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;function:"A1";}}}`, { name: "explicit.lib" }));
  const f = sample("module top(input a,input b,output z); AND2_X1 G(.A1(a),.A2(b),.ZN(z)); endmodule",
    { cellConfig: config("AUTO"), cellLibrary });
  assert.equal(f.node.inferenceSource, "library");
  assert.equal(f.node.libraryInfo.functions.ZN, "A1");
  assert.deepEqual(connectivity(f.graph, f.node).dependencies.get("ZN"), ["A1", "A2"]);
  assert.deepEqual([...f.path().nodeIds].sort(), ["cell:G", "input:a", "input:b", "output:z"]);
  assert.ok(f.graph.diagnostics.every((entry) => entry.code !== "library-kind-conflict"));
});

test("explicit gates and Liberty functions cannot prove paths through empty or unsupported inputs", () => {
  for (const expression of ["", "user_func(a,b)"]) {
    const source = `module top(input a,input b,output z); AND2_X1 G(.A1(${expression}),.A2(b),.ZN(z)); endmodule`;
    const explicit = sample(source, { cellConfig: config("AND") });
    assert.equal(explicit.path().status, "partial");
    assert.ok(explicit.path().reasons.includes("unverified-cell-pins"));
    for (const fn of ["A1 * A2", "A2"]) {
      const cellLibrary = buildLibertyModel(parseLiberty(`library(explicit){cell(AND2_X1){
        pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;function:"${fn}";}}}`));
      const f = sample(source, { cellLibrary });
      assert.equal(f.node.libraryInfo.functions.ZN, fn);
      assert.equal(f.path().status, "partial");
      assert.deepEqual(f.path().reasons, ["unverified-cell-pins"]);
      assert.deepEqual([...f.path().nodeIds].sort(), ["cell:G", "input:b", "output:z"]);
      const legacy = sample(source, { cellLibrary, builtinCellRecognition: false });
      assert.ok(legacy.node.portDescriptors.every((port) => !Object.hasOwn(port, "connectionIssue")));
    }
  }
});
