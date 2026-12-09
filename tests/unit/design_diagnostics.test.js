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
