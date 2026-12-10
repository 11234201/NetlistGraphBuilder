import test from "node:test";
import assert from "node:assert/strict";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";

test("cell recognition warnings preserve bounded scope and JSONL fields and deduplicate redraws", () => {
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const graph = { moduleName: "top", diagnostics: Array.from({ length: 30 }, (_, i) => ({
    code: "builtin-interface-mismatch", instance: "G" + i, cellType: "AND2_X1", span: { start: { line: i + 1, column: 2 } }
  })) };
  const before = structuredClone(graph), context = { document: { documentId: "d1", sourceRevision: 2 }, requestId: 3, provider: "native-layered" };
  report(write, graph, context);
  report(write, structuredClone(graph), { ...context, requestId: 4 });
  assert.equal(log.entries().length, 1);
  const row = JSON.parse(log.toJsonLines());
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "cell.recognize");
  assert.equal(row.details.code, "cell.interface-mismatch");
  assert.equal(row.details.documentRevision, 2);
  assert.equal(row.details.requestId, 3);
  assert.equal(row.details.provider, "native-layered");
  assert.equal(row.details.count, 30);
  assert.equal(row.details.truncated, true);
  assert.equal(row.details.diagnostics.length, 20);
  assert.equal(row.details.diagnostics[0].span.start.line, 1);
  for (const side of ["left", "right"]) report(write, graph, { ...context, side });
  assert.equal(log.entries().length, 3);
  report(write, graph, { ...context, document: { ...context.document, sourceRevision: 3 } });
  assert.equal(log.entries().length, 4);
  report(write, { diagnostics: [] }, context);
  report(write, graph, context);
  assert.equal(log.entries().length, 5);
  assert.deepEqual(graph, before);
});

test("recognition reporter stays silent for expected unknown cells and tolerates unavailable logging", () => {
  const report = createCellRecognitionReporter();
  let calls = 0;
  report(() => calls++, { diagnostics: [] });
  assert.equal(calls, 0);
  assert.doesNotThrow(() => report(() => { throw new Error("sink unavailable"); }, {
    moduleName: "top", diagnostics: [{ code: "builtin-interface-mismatch", cellType: "AND2_X1", instance: "g" }]
  }));
});

test("Split detail-budget warnings keep view scope, details, and JSONL export", () => {
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const fullGraph = { moduleName: "wide", diagnostics: [] };
  const warning = { code: "vector-width-limit", operation: "netlist.bus-projection", severity: "warning",
    partial: true, reason: "bit-detail-budget", maximumMaterializedBits: 4096, omittedSplitAdapters: 2 };
  const displayGraph = { moduleName: "wide", diagnostics: [warning] };
  const context = { document: { documentId: "wide-doc", sourceRevision: 7 }, requestId: 14,
    provider: "native-layered", displayGraph };
  report(write, fullGraph, context);
  report(write, fullGraph, { ...context, requestId: 15 });
  assert.equal(log.entries().length, 1);
  const row = JSON.parse(log.toJsonLines());
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "netlist.bus-projection");
  assert.equal(row.details.code, "netlist.bus-projection-partial");
  assert.equal(row.details.documentId, "wide-doc");
  assert.equal(row.details.provider, "native-layered");
  assert.deepEqual(row.details.diagnostics, [{ code: "vector-width-limit", reason: "bit-detail-budget",
    maximumMaterializedBits: 4096, omittedSplitAdapters: 2 }]);
  report(write, fullGraph, { ...context, side: "left" });
  report(write, fullGraph, { ...context, side: "right" });
  assert.equal(log.entries().length, 3);
  report(write, fullGraph, { ...context, displayGraph: { diagnostics: [] } });
  report(write, fullGraph, context);
  assert.equal(log.entries().length, 4);
  assert.doesNotThrow(() => report(() => { throw new Error("sink failed"); }, fullGraph,
    { ...context, side: "new-side" }));
});

test("unresolved overlapping Split intervals export the original projection reason", () => {
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  report(write, { moduleName: "compact", diagnostics: [] }, { requestId: 2,
    displayGraph: { diagnostics: [{ code: "bus-overlap-unresolved", operation: "netlist.bus-projection",
      severity: "warning", partial: true, reason: "compact-source-interval", unresolvedOverlapClusters: 1 }] } });
  const row = JSON.parse(log.toJsonLines());
  assert.equal(row.details.operation, "netlist.bus-projection");
  assert.deepEqual(row.details.diagnostics, [{ code: "bus-overlap-unresolved",
    reason: "compact-source-interval", unresolvedOverlapClusters: 1 }]);
});

test("RTL syntax warnings retain process location, bounded JSONL and per-document/side deduplication", () => {
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const graph = { moduleName: "rtl", diagnostics: Array.from({ length: 25 }, (_, index) => ({
    code: "always-unsupported-statement", operation: "netlist.always.resolve", severity: "warning", partial: true,
    keyword: "for", span: { line: index + 2, column: 3, endLine: index + 2, endColumn: 40 },
    groupId: "rtl-group", ownerSpan: { line: 1, column: 1 }, rolledBack: true
  })) };
  const before = structuredClone(graph), context = { document: { documentId: "rtl-doc", sourceRevision: 1 }, requestId: 9 };
  report(write, graph, context);
  report(write, graph, { ...context, requestId: 10 });
  assert.equal(log.entries().length, 1);
  const row = JSON.parse(log.toJsonLines());
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "netlist.always.resolve");
  assert.equal(row.details.code, "netlist.always-partial");
  assert.equal(row.details.moduleName, "rtl");
  assert.equal(row.details.documentId, "rtl-doc");
  assert.equal(row.details.requestId, 9);
  assert.equal(row.details.count, 25);
  assert.equal(row.details.truncated, true);
  assert.equal(row.details.diagnostics.length, 10);
  assert.deepEqual(row.details.diagnostics[0].span, graph.diagnostics[0].span);
  assert.equal(row.details.diagnostics[0].partial, true);
  assert.equal(row.details.diagnostics[0].keyword, "for");
  assert.equal(row.details.diagnostics[0].groupId, "rtl-group");
  assert.deepEqual(row.details.diagnostics[0].ownerSpan, { line: 1, column: 1 });
  assert.equal(row.details.diagnostics[0].rolledBack, true);
  for (const side of ["left", "right"]) report(write, graph, { ...context, side });
  report(write, graph, { ...context, document: { documentId: "new-rtl", sourceRevision: 1 } });
  assert.equal(log.entries().length, 4);
  assert.doesNotThrow(() => report(() => { throw new Error("sink failed"); }, graph, { ...context, side: "new-side" }));
  assert.deepEqual(graph, before);
});
