import assert from "node:assert/strict";
import test from "node:test";
import { createProcessLog } from "../../src/app/processLog.js";
import { createTimingMatchReporter } from "../../src/app/timing_match_log.js";
import { mergeNetlistSources } from "../../src/domains/netlist/design_merge.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createHierarchyTimingContext } from "../../src/timing/timing_scopes.js";

// Independently composed mechanism fixtures: these names have no tool/vendor meaning.
const source = (name) => `module ${name}(input a, output z); BUF u (.A(a), .Z(z)); endmodule\n`;
const report = (scope, points) => importTimingSource(`@module ${scope}\npoint at rt slack\n` +
  points.map((point) => `${point} 2 1 -1`).join("\n"), { name: "names.txt" }).timing;
const project = (modules, target, timing, options = {}) => buildWorkspaceGraph(
  modules.find((mod) => mod.name === target), { moduleLibrary: modules, timing, ...options });
const cell = (graph) => graph.nodes.find((node) => node.id === "cell:u");

test("wrapper pruning counts all nonempty boundary pairs, including candidates too short to match", () => {
  const { moduleNames } = createHierarchyTimingContext({}, "Core");
  // 22 delimiters give 276 pairs before discounting empty tokens.
  const atLimit = "Core_A_B" + "_".repeat(20);
  const overLimit = "Core_A_B_C" + "_".repeat(19);
  assert.deepEqual(moduleNames.resolve(atLimit), { names: ["Core"], limited: false });
  assert.deepEqual(moduleNames.resolve(overLimit), { names: [], limited: true });
  assert.deepEqual(moduleNames.resolve(overLimit.replace("Core", "Other")), { names: [], limited: true });
  const exact = createHierarchyTimingContext({}, overLimit).moduleNames.resolve(overLimit);
  assert.deepEqual(exact, { names: [overLimit], limited: false, exact: true });
  for (let i = 0; i < 1000; i++) {
    assert.deepEqual(moduleNames.resolve("run_" + i + "_Core").names, ["Core"]);
    assert.deepEqual(moduleNames.resolve("run_" + i + "_Core1").names, []);
  }
  assert.deepEqual(moduleNames.resolve(atLimit), { names: ["Core"], limited: false });
});

test("long prefixes preserve slash-containing child boundaries and exact longest instance suffixes", () => {
  const modules = parseVerilog(String.raw`module Core(input a, output z);
    BUF \child/block (.A(a), .Z(spare));
    BUF \stage/u (.A(a), .Z(z));
    BUF u (.A(a), .Z(other));
  endmodule`).modules;
  const prefix = "wrapper/".repeat(30);
  const accepted = project(modules, "Core", report("Core", [prefix + "stage/u/Z"]));
  assert.equal(accepted.nodes.find(node => node.ref?.instance === "stage/u").timing.pins.Z.slack, -1);
  assert.equal(cell(accepted).timing, undefined);
  const rejected = project(modules, "Core", report("Core", [prefix + "child/block/stage/u/Z"]));
  assert.equal(rejected.timingSummary.matchedRecordCount, 0);
  assert.equal(rejected.timingSummary.diagnostics.unmatchedExamples[0].childBoundary, "child/block");
});

test("report-side affixes use delimiter boundaries, actual targets and case-sensitive exact names", () => {
  const modules = parseVerilog(source("Core") + source("core") + source("Peer")).modules;
  for (const wrapper of ["build_Core_variant", "Core-rev7", "run.Core.variant", "job:Core:copy"]) {
    const graph = project(modules, "Core", report(wrapper, [`${wrapper}/u/Z`]));
    assert.equal(cell(graph).timing.pins.Z.slack, -1, wrapper);
    assert.equal(cell(project(modules, "core", report(wrapper, ["u/Z"]))).timing, undefined);
  }
  assert.equal(cell(project(modules, "Core", report("prefixCoretail", ["u/Z"]))).timing, undefined);
  const missing = project(modules, "Core", report("run_Core_tail", ["missing/Z"]));
  assert.equal(missing.timingSummary.matchedRecordCount, 0);
  assert.equal(missing.timingSummary.diagnostics.unmatchedExamples[0].point, "missing/Z");
  assert.equal(cell(project(modules, "Core", report("core", ["u/Z"]))).timing, undefined);
});

test("overlapping known module names are ambiguous while exact names and real instances remain authoritative", () => {
  const modules = parseVerilog(source("Top") + source("Top_copy") + `
    module Root(input a, output z);
      Top_copy wrapped_Top_copy_tail (.a(a), .z(z));
    endmodule`).modules;
  const ambiguous = report("wrapped_Top_copy_tail", ["u/Z"]);
  for (const target of ["Top", "Top_copy"]) {
    const graph = project(modules, target, ambiguous);
    assert.equal(cell(graph).timing, undefined);
    assert.equal(graph.timingSummary.diagnostics.excludedReasons["ambiguous-module-name"], 1);
  }
  assert.equal(cell(project(modules, "Top", report("Top_copy", ["u/Z"]))).timing, undefined);
  assert.equal(cell(project(modules, "Top_copy", report("Top_copy", ["u/Z"]))).timing.pins.Z.slack, -1);
  const rooted = report("Root", ["wrapped_Top_copy_tail/u/Z"]);
  assert.equal(cell(project(modules, "Top_copy", rooted)).timing.pins.Z.slack, -1);
  assert.equal(cell(project(modules, "Top", rooted)).timing, undefined);
  const ambiguousPoint = project(modules, "Top", report("Top", ["wrapped_Top_copy_tail/u/Z"]));
  assert.equal(cell(ambiguousPoint).timing, undefined, "a scoped report cannot bypass ambiguous prefixes via a leaf suffix");
  assert.equal(ambiguousPoint.timingSummary.diagnostics.nameCandidateIssues["ambiguous-module-name"], 1);
  assert.equal(ambiguousPoint.timingSummary.unmatchedRecordCount, 1);
});

test("generic report wrappers never invent module definitions or collapse escaped path segments", () => {
  const modules = parseVerilog(source("Core") + `
    module Root(input a, output z); unknown_Core_tail instance (.a(a), .z(z)); endmodule
  `).modules;
  assert.equal(cell(project(modules, "Core", report("Root", ["instance/u/Z"]))).timing, undefined);
  assert.equal(cell(project(modules, "Core", report(String.raw`path\/Core`, ["u/Z"]))).timing, undefined);
  const graph = project(modules, "Core", report("Root", [String.raw`path\/Core/u/Z`]));
  assert.equal(cell(graph).timing, undefined);
});

test("same-name modules from different files require a qualified name or a proven occurrence", () => {
  const modules = mergeNetlistSources([
    { name: "left.v", text: source("Core") },
    { name: "right.v", text: source("Core") }
  ]).model.modules;
  const ambiguous = report("run_Core_tail", ["u/Z"]);
  for (const mod of modules) {
    const graph = project(modules, mod.name, ambiguous);
    assert.equal(cell(graph).timing, undefined);
    assert.equal(graph.timingSummary.diagnostics.excludedReasons["ambiguous-module-name"], 1);
  }
  const qualified = report("Core [left.v]", ["u/Z"]);
  assert.equal(cell(project(modules, "Core [left.v]", qualified)).timing.pins.Z.slack, -1);
  assert.equal(cell(project(modules, "Core [right.v]", qualified)).timing, undefined);
  assert.equal(cell(project(modules, "Core [left.v]", report("Core [left.v]", ["Core/u/Z"]))).timing.pins.Z.slack, -1);
});

test("qualified hierarchy scopes retain their root identity when points use the original root name", () => {
  const text = source("Core") + "module Root(input a, output z); Core i (.a(a), .z(z)); endmodule";
  const modules = mergeNetlistSources([{ name: "left.v", text }, { name: "right.v", text }]).model.modules;
  const options = { occurrenceRootModuleName: "Root [left.v]", occurrencePath: ["i"] };
  for (const point of ["i/u/Z", "Root/i/u/Z", "Root[left.v]/i/u/Z"]) {
    const timing = report("Root [left.v]", [point]);
    for (const navigation of [{}, options]) {
      const graph = project(modules, "Core [left.v]", timing, navigation);
      assert.equal(cell(graph).timing?.pins.Z.slack, -1, point);
      assert.equal(graph.timingSummary.matchedRecordCount, 1);
      assert.deepEqual(graph.timingSummary.diagnostics.excludedReasons, {});
    }
    const otherSide = project(modules, "Core [right.v]", timing,
      { occurrenceRootModuleName: "Root [right.v]", occurrencePath: ["i"] });
    assert.equal(cell(otherSide).timing, undefined, "a qualified scope cannot annotate the other file");
  }
  const global = importTimingSource("point at rt slack\nRoot/i/u/Z 2 1 -1", { name: "global.txt" }).timing;
  assert.equal(cell(project(modules, "Core [left.v]", global, options)).timing?.pins.Z.slack, -1,
    "an explicitly selected root also supplies the missing ownership");
  assert.equal(cell(project(modules, "Core [left.v]", global)).timing, undefined,
    "a target module alone cannot disambiguate a global report's root name");
});

test("scoped hierarchy matching still rejects conflicting identities and logs real ambiguity", () => {
  const text = source("Core") + "module Root(input a, output z); Core i (.a(a), .z(z)); endmodule";
  const modules = mergeNetlistSources([{ name: "left.v", text }, { name: "right.v", text }]).model.modules;
  const options = { occurrenceRootModuleName: "Root [left.v]", occurrencePath: ["i"] };
  for (const point of ["Root[right.v]/i/u/Z", "root/i/u/Z", "Other/i/u/Z", String.raw`Root\/i/u/Z`]) {
    const graph = project(modules, "Core [left.v]", report("Root [left.v]", [point]), options);
    assert.equal(cell(graph).timing, undefined, point);
    assert.equal(graph.timingSummary.matchedRecordCount, 0);
  }
  const log = createProcessLog(), reporter = createTimingMatchReporter();
  const sink = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { side: "A", document: { documentId: "left", sourceRevision: 3 }, requestId: 7 };
  for (const [scope, point] of [["Root", "Root/i/u/Z"], ["Root [left.v]", "build_Root_variant/i/u/Z"]]) {
    const timing = report(scope, [point]);
    const graph = project(modules, "Core [left.v]", timing, options);
    assert.equal(cell(graph).timing, undefined);
    assert.equal(graph.timingSummary.diagnostics.excludedReasons["ambiguous-module-name"], 1);
    reporter(sink, graph, timing, context);
    reporter(sink, graph, timing, { ...context, requestId: 8 });
  }
  const entries = log.toJsonLines().split("\n").filter(Boolean).map(JSON.parse);
  assert.equal(entries.length, 2, "redraws do not duplicate either ambiguity warning");
  for (const entry of entries) {
    assert.equal(entry.level, "warning");
    assert.equal(entry.details.operation, "timing.match");
    assert.equal(entry.details.code, "timing.ambiguous-module-name");
    assert.equal(entry.details.documentId, "left");
    assert.equal(entry.details.side, "A");
    assert.equal(entry.details.moduleName, "Core [left.v]");
    assert.equal(entry.details.matchedRecordCount, 0);
    assert.equal(entry.details.excludedExamples[0].fileName, "names.txt");
    assert.equal(entry.details.excludedExamples[0].line, 3);
  }
});

test("an exact port name wins over a stripped wrapper and multiple wrapper splits do not pick the first port", () => {
  const modules = parseVerilog(`module Core(input a, input Core__a, input tail__a, output z);
    BUF u (.A(a), .Z(z)); endmodule`).modules;
  const exact = project(modules, "Core", report("Core", ["Core__a"]));
  assert.equal(exact.nodes.find((node) => node.ref?.name === "Core__a").timing.slack, -1);
  assert.equal(exact.nodes.find((node) => node.ref?.name === "a").timing, undefined);
  const ambiguous = project(modules, "Core", report("Other", ["Core_suffix__tail__a"]));
  assert.equal(ambiguous.timingSummary.diagnostics.excludedReasons["ambiguous-module-name"], 1);
  assert.equal(ambiguous.nodes.some((node) => node.timing), false);
});

test("an exact object cannot exempt another kind or a weak suffix target from an ambiguous wrapper", () => {
  const modules = parseVerilog(String.raw`
    module A(input a, input \wrap_A_B/u/Z , output z);
      BUF u (.A(a), .Z(z));
    endmodule
    module B(input a, output z); BUF u (.A(a), .Z(z)); endmodule
  `).modules;
  const timingFor = (kind) => importTimingSource(`@module A\npoint at rt slack${kind ? " kind" : ""}\n` +
    `wrap_A_B/u/Z 2 1 -1${kind ? " " + kind : ""}`, { name: "exact-kind.txt" }).timing;
  const rejectedTiming = timingFor("pin");
  const rejected = project(modules, "A", rejectedTiming);
  assert.equal(rejected.nodes.some((node) => node.timing), false);
  assert.equal(rejected.timingSummary.diagnostics.nameCandidateIssues["ambiguous-module-name"], 1);
  const log = createProcessLog();
  createTimingMatchReporter()((level, phase, message, details) => log.append({ level, phase, message, details }),
    rejected, rejectedTiming, { side: "A", requestId: 1 });
  const entry = JSON.parse(log.toJsonLines());
  assert.equal(entry.details.code, "timing.ambiguous-module-name");
  assert.equal(entry.details.unmatchedExamples[0].kind, "pin");
  assert.equal(entry.details.unmatchedExamples[0].line, 3);
  assert.equal(entry.details.matchedRecordCount, 0);
  for (const kind of ["port", null]) {
    const graph = project(modules, "A", timingFor(kind));
    assert.equal(graph.nodes.find((node) => node.ref?.name === "wrap_A_B/u/Z").timing.slack, -1);
    assert.equal(cell(graph).timing, undefined);
    assert.equal(graph.timingSummary.matchedRecordCount, 1);
  }
  const withExactCell = parseVerilog(String.raw`
    module A(input a, input \wrap_A_B/u/Z , output z, output exact_z);
      BUF u (.A(a), .Z(z));
      BUF \wrap_A_B/u (.A(a), .Z(exact_z));
    endmodule
    module B(input a, output z); BUF u (.A(a), .Z(z)); endmodule
  `).modules;
  const graph = project(withExactCell, "A", timingFor("pin"));
  assert.equal(cell(graph).timing, undefined);
  assert.equal(graph.nodes.find((node) => node.ref?.instance === "wrap_A_B/u").timing.pins.Z.slack, -1);
  assert.equal(graph.nodes.find((node) => node.ref?.name === "wrap_A_B/u/Z").timing, undefined);
});

test("name-budget and ambiguity warnings preserve side, source position and bounded JSONL evidence", () => {
  const modules = parseVerilog(source("Core") + source("Core_copy")).modules;
  const cases = [
    ["wrap_Core_copy_tail", "ambiguous-module-name"],
    ["prefix_".repeat(40) + "Core_tail", "module-name-budget"]
  ];
  for (const [scope, reason] of cases) {
    const timing = report(scope, ["u/Z"]);
    const graph = project(modules, "Core", timing);
    assert.equal(cell(graph).timing, undefined);
    assert.equal(graph.timingSummary.diagnostics.excludedReasons[reason], 1);
    const reporter = createTimingMatchReporter();
    const log = createProcessLog();
    const sink = (level, phase, message, details) => log.append({ level, phase, message, details });
    const context = { side: "A", document: { documentId: "left", sourceRevision: 3 }, requestId: 7 };
    reporter(sink, graph, timing, context);
    reporter(sink, graph, timing, { ...context, requestId: 8 });
    reporter(sink, graph, timing, { ...context, side: "B", document: { documentId: "right", sourceRevision: 4 } });
    const entries = log.toJsonLines().split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(entries.length, 2, "redraws deduplicate within a side without hiding another side");
    assert.deepEqual(entries.map((entry) => entry.details.side), ["A", "B"]);
    for (const entry of entries) {
      assert.equal(entry.level, "warning");
      assert.equal(entry.details.operation, "timing.match");
      assert.equal(entry.details.code, `timing.${reason}`);
      assert.equal(entry.details.excludedExamples[0].fileName, "names.txt");
      assert.equal(entry.details.excludedExamples[0].line, 3);
      assert.ok(entry.details.excludedExamples[0].scope.length <= 240);
      assert.equal(entry.details.matchedRecordCount, 0);
    }
  }
  const longName = "exact_".repeat(40) + "Core";
  const exactModules = parseVerilog(source(longName)).modules;
  assert.equal(cell(project(exactModules, longName, report(longName, ["u/Z"]))).timing.pins.Z.slack, -1);
});
