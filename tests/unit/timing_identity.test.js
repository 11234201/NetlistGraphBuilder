import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { mergeTimingDatasets } from "../../src/timing/timingParser.js";
import { createTimingMatchReporter } from "../../src/app/timing_match_log.js";
import { indexModuleHierarchy } from "../../src/timing/timing_occurrence_index.js";

const read = text => importTimingSource(text).timing;
const cell = graph => graph.nodes.find(n => n.kind === "cell");
const top = String.raw`module K(input a,output z); BUF b(.A(a),.Z(z)); endmodule
  module \T.X (input a,output z); K \x::u (.a(a),.z(z)); endmodule
  module \T.X::x (input a,output z); K u(.a(a),.z(z)); endmodule`;

test("root and occurrence segments with colons cannot combine into a false unique timing match", () => {
  const modules = parseVerilog(top).modules;
  const rows = ["T.X/x::u/b/A 2 1 -1", "T.X::x/u/b/Z 2 1 -9"];
  for (const reverse of [false, true]) {
    const build = options => buildWorkspaceGraph(modules[0], { moduleLibrary: reverse ? modules.toReversed() : modules,
      timing: read((reverse ? rows.toReversed() : rows).join("\n")), ...options });
    const definition = build();
    assert.equal(definition.timingSummary.ambiguousOccurrenceCount, 2);
    assert.equal(new Set(definition.timingSummary.occurrenceExamples).size, 2);
    assert.equal(cell(definition).timing, undefined);
    for (const [root, instance, pin, slack] of [["T.X", "x::u", "A", -1], ["T.X::x", "u", "Z", -9]]) {
      const graph = build({ occurrenceRootModuleName: root, occurrencePath: [instance] });
      assert.equal(graph.timingSummary.matchedRecordCount, 1);
      assert.equal(cell(graph).timing.pins[pin].slack, slack);
    }
  }
});

test("same-source module lookup separates colons in file names and type names", () => {
  const first = { sourceFile: "a", name: "first", originalName: "b::c" };
  const second = { sourceFile: "a::b", name: "second", originalName: "c" };
  for (const modules of [[first, second], [second, first]]) {
    const index = indexModuleHierarchy(modules);
    for (const module of modules) assert.equal(index.resolveChild(module.originalName, module), module);
  }
});

test("explicit __default__ timing never shares a scope with unscoped points in text or JSON", () => {
  const modules = parseVerilog(["__default__", "other"].map(name =>
    "module " + name + "(input a,output z); BUF b(.A(a),.Z(z)); endmodule").join(" ")).modules;
  for (const source of ["@module __default__\nb/A 2 1 -1", JSON.stringify({ module: "__default__", points: { "b/A": { slack: -1 } } })]) {
    const explicit = read(source);
    const merged = mergeTimingDatasets([read("other/b/Z 3 1 -2"), explicit]);
    assert.equal(merged.scopeCount, 2);
    assert.equal(merged.instanceCount, 2);
    const legacy = { ...merged, scopes: { __default__: merged.records }, scopeCount: 1 };
    for (const timing of [merged, structuredClone(merged), legacy]) {
      const graphs = modules.map(module => buildWorkspaceGraph(module, { moduleLibrary: modules, timing }));
      assert.equal(cell(graphs[0]).timing.pins.A.slack, -1);
      assert.equal(cell(graphs[1]).timing.pins.Z.slack, -2);
      for (const graph of graphs) {
        assert.equal(graph.timingSummary.matchedRecordCount, 1);
        assert.equal(graph.timingSummary.diagnostics.reportScopeCount, 2);
        assert.deepEqual(new Set(graph.timingSummary.diagnostics.reportScopes), new Set([null, "__default__"]));
      }
    }
    assert.deepEqual(legacy.scopes, { __default__: merged.records });
    assert.equal(buildWorkspaceGraph(modules[1], { moduleLibrary: modules, timing: explicit }).timingSummary.matchedRecordCount, 0);
  }
});

test("a proven undeclared child pin cannot outrank a declared, disconnected or bus pin", () => {
  const modules = parseVerilog("module parent(input a,output z); child b(.A(a),.Z(z)); endmodule " +
    "module child(input A, input [3:0] DATA, input SPARE, output Z); assign Z=A; endmodule").modules;
  const timing = read("@module parent\nb/A 2 1 -1\nb/GHOST 9 1 -8\nb/DATA[1] 3 1 -2\nb/SPARE 4 1 -3");
  const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules, timing });
  assert.equal(timing.records.length, 4);
  assert.equal(graph.timingSummary.matchedRecordCount, 3);
  assert.equal(graph.timingSummary.unmatchedRecordCount, 1);
  assert.equal(cell(graph).timing.worstPin, "SPARE");
  assert.equal(cell(graph).timing.pins.GHOST, undefined);
  const logs = [], report = createTimingMatchReporter();
  for (const side of ["left", "left", "right"]) report((...args) => logs.push(args), graph, timing, { side });
  assert.deepEqual(logs.map(row => row[3].side), ["left", "right"]);
  for (const [level, , , details] of logs) {
    assert.equal(level, "warning");
    assert.equal(details.unmatchedExamples[0].reason, "undeclared-module-pin");
    assert.equal(details.unmatchedExamples[0].point, "b/GHOST");
  }
  const unknown = buildWorkspaceGraph(modules[0], { timing });
  assert.equal(cell(unknown).timing.worstPin, "GHOST");
});

test("an exact slash-bearing port remains eligible after rejecting a nonexistent child pin", () => {
  const modules = parseVerilog(String.raw`module parent(input \b/GHOST , input a, output z);
    child b(.A(a),.Z(z)); endmodule module child(input A, output Z); endmodule`).modules;
  const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules, timing: read("@module parent\nb/GHOST 9 1 -8") });
  assert.equal(graph.timingSummary.matchedRecordCount, 1);
  assert.ok(graph.nodes.find(n => n.ref?.name === "b/GHOST").timing);
  assert.equal(cell(graph).timing, undefined);
});

test("fixed bus bounds reject impossible lanes without excluding parameter-dependent ones", () => {
  const modules = parseVerilog("module parent(input a); child #(.N(9)) b(.A(a)); endmodule " +
    "module child #(parameter N=2) (input A, input [-1:2] X, input [N-1:0] DATA); endmodule").modules;
  const timing = read("@module parent\nb/X[-1] 2 1 -1\nb/X[0:2] 3 1 -2\nb/DATA[8] 4 1 -3\nb/X[3] 5 1 -4\nb/X[1:3] 6 1 -5");
  const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules, timing });
  assert.equal(graph.timingSummary.matchedRecordCount, 3);
  assert.equal(graph.timingSummary.diagnostics.undeclaredModulePinCount, 2);
  assert.equal(cell(graph).timing.worstPin, "DATA[8]");
  const blackbox = { ...modules[0], cells: modules[0].cells.map(item => ({ ...item, blackbox: true })) };
  const legacy = buildWorkspaceGraph(blackbox, { moduleLibrary: [blackbox, modules[1]], timing });
  assert.equal(legacy.timingSummary.matchedRecordCount, 5);
});
