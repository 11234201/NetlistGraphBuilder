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
