import assert from "node:assert/strict";
import test from "node:test";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { logDesignDiagnostics } from "../../src/app/design_diagnostics.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function importLog(design) {
  const log = createProcessLog({ clock: () => new Date(0) });
  logDesignDiagnostics((level, phase, message, details) =>
    log.append({ level, phase, message, details }), design, "mux.v", 1, null, false);
  return log;
}

test("shared provider derivation notes retain their module scope exactly once without a parse warning", () => {
  const diagnostics = ["child", "top"].map(() => ({ code: "yosys.snapshot-derivation", severity: "info" }));
  const modules = ["child", "top"].map((name, i) => ({ name, diagnostics: [diagnostics[i]] }));
  const log = importLog({ modules, diagnostics });
  const [entry] = log.entries();
  assert.equal(entry.level, "info");
  assert.equal(entry.details.code, "netlist.parsed");
  assert.equal(entry.details.diagnosticCount, 2);
  assert.deepEqual(entry.details.diagnosticExamples.map(row => row.moduleName), ["child", "top"]);
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, entry.details);
});

test("warnings, errors and unclassified diagnostics stay visible ahead of bounded informational samples", () => {
  const notes = Array.from({ length: 10 }, () => ({ code: "provider.note", severity: "info" }));
  for (const severity of ["warning", "error", undefined]) {
    const problem = { code: "parse.issue", severity, line: 42 };
    const log = importLog({ modules: [{ name: "top", diagnostics: notes }], diagnostics: [...notes, problem] });
    const [entry] = log.entries();
    assert.equal(entry.level, "warning");
    assert.equal(entry.details.code, "netlist.parsed-with-warnings");
    assert.equal(entry.details.diagnosticCount, 11);
    assert.equal(entry.details.diagnosticExamples.length, 8);
    assert.equal(entry.details.diagnosticExamples[0].code, "parse.issue");
    assert.equal(entry.details.diagnosticExamples[0].line, 42);
    assert.deepEqual(JSON.parse(log.toJsonLines()).details, entry.details);
  }
});

test("design warning feedback counts all affected modules once and links the bounded Log sample", () => {
  const diagnostics = Array.from({ length:20 }, () => ({ code:"unterminated-module", severity:"warning" }));
  const modules = diagnostics.map((d, i) => ({ name:"broken" + i, diagnostics:[d] }));
  const summary = logDesignDiagnostics((level, phase, _, details) => {
    assert.deepEqual([level, phase, details.documentRevision, details.compareSide], ["warning","parse",7,"left"]);
    assert.equal(details.warningCount, 20);
    assert.equal(details.diagnosticExamples.length, 8);
    return 42;
  }, { modules, diagnostics }, "all.v", 2, "left", true, {sourceRevision:7});
  assert.equal(summary.sequence, 42);
  assert.match(summary.summary, /20 parse warning/);
  assert.equal(logDesignDiagnostics(() => 1, { modules:[], diagnostics:[{severity:"info"}] }).summary, "");
});

test("a drawn vector mux does not produce an unsupported-assign import warning", () => {
  const design = parseVerilog(`module mux(input [3:0] a,b,input s,output [3:0] y);
    assign y[3:0]=s?a[3:0]:b[3:0]; endmodule`);
  const graph = buildSchematicGraph(design.modules[0]);
  assert.equal(graph.nodes.filter((node) => node.operatorInfo?.family === "MUX").length, 1);
  assert.deepEqual(graph.diagnostics, []);
  const [entry] = importLog(design).entries();
  assert.equal(entry.level, "info");
  assert.deepEqual([entry.details.code, entry.details.diagnosticCount], ["netlist.parsed", 0]);
});

test("an unparseable assign remains a positioned warning in log details and JSONL", () => {
  const design = parseVerilog(`module mux(input [3:0] a,input s,output [3:0] y);
    assign y[3:0]=s?a[3:0]:; endmodule`);
  const log = importLog(design);
  const [entry] = log.entries();
  assert.equal(entry.level, "warning");
  assert.equal(entry.details.code, "netlist.parsed-with-warnings");
  assert.equal(entry.details.diagnosticCount, 1);
  assert.deepEqual(entry.details.diagnosticExamples[0], {
    code: "unsupported-assign-expression", moduleName: "mux", severity: "warning",
    line: 2, column: 5, fileName: "mux.v"
  });
  assert.deepEqual(JSON.parse(log.toJsonLines()).details, entry.details);
});

test("a semantically unsupported assign is reported by the graph operation", () => {
  const module = parseVerilog("module m(input a,output y); assign y=foo(a); endmodule").modules[0];
  assert.deepEqual(module.diagnostics, []);
  const graph = buildSchematicGraph(module);
  const diagnostic = graph.diagnostics.find(({ reason }) => reason === "expression-call-unsupported");
  assert.equal(diagnostic.operation, "netlist.expression.analyze");
  const log = createProcessLog({ clock: () => new Date(0) });
  const report = createCellRecognitionReporter();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { document: { documentId: "document:primary", sourceRevision: 4 },
    requestId: 7, provider: "native-layered" };
  report(write, graph, context);
  report(write, graph, { ...context, requestId: 8 });
  report(write, graph, { ...context, side: "right", requestId: 9 });
  const entries = log.entries().filter(({ details }) => details.operation === "netlist.expressions.resolve");
  assert.deepEqual(entries.map(({ details }) => [details.view, details.side, details.requestId]),
    [["single", null, 7], ["compare", "right", 9]]);
  const [entry] = entries;
  assert.equal(entry.level, "warning");
  assert.deepEqual([entry.details.code, entry.details.documentRevision, entry.details.requestId],
    ["netlist.expressions-partial", 4, 7]);
  assert.deepEqual(entry.details.diagnostics[0], {
    code: "width-unknown", reason: "expression-call-unsupported", span: diagnostic.span
  });
  assert.deepEqual(JSON.parse(log.toJsonLines().split("\n").find((row) =>
    JSON.parse(row).details.operation === "netlist.expressions.resolve")).details, entry.details);
});
