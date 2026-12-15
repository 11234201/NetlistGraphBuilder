import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { auditConnectionBudget, auditFailure, auditRecordBoundary, auditWhole, runConnectionAudit }
  from "../../tools/connection_budget_audit.mjs";
import { getProductLayoutProvider } from "../../tools/layout_product_graph.mjs";

const source = "module t(input [1:0] a, output [1:0] y); assign y=a; endmodule";

test("collector demand and the second wiring record reservation are independent", () => {
  const options = { maximumRecords: 6 };
  const regular = auditRecordBoundary(6, false, options);
  assert.equal(regular.collection.retained, 6);
  assert.equal(regular.collection.aliases, 1);
  assert.equal(regular.sample.byName.partial, false);
  assert.equal(regular.sample.direct.drivers, 1);
  const exact = auditRecordBoundary(5, true, options);
  assert.equal(exact.queryDemand, 6);
  assert.equal(exact.sample.direct.queryRecordWarning, false);
  const over = auditRecordBoundary(6, true, options);
  assert.equal(over.collection.retained, 6);
  assert.equal(over.collection.wiring, 1);
  assert.equal(over.collection.overflow, false);
  assert.equal(over.queryDemand, 7);
  assert.equal(over.sample.direct.queryRecordWarning, true);
  assert.equal(over.sample.byBit.partial, true);
  assert.equal(over.sample.direct.undrivenSegments, null);
});

test("audit reports loss separately from a truncated warning sample and absent name lookup", () => {
  const problem = { code: "interval.record-limit", partial: true, reason: "connection-record-budget" };
  const unrelated = Array.from({ length: 25 }, () => ({ code: "net-unresolved-driver" }));
  const graph = { nodes: [], edges: [], diagnostics: [...unrelated, problem], signalConnections: {
    drivers: [], loads: [], aliases: [], wiring: [], conflicts: [], signalIds: {}, diagnostics: [problem]
  } };
  const before = structuredClone(graph);
  const display = { ...graph, hiddenOutputBits: { a: [0, 1], b: [3] }, diagnostics: [{ operation: "netlist.bus-projection",
    code: "vector-width-limit", partial: true, reason: "bit-detail-budget", omittedSplitAdapters: 1 }] };
  const result = auditConnectionBudget(graph, display, { signalId: "a", left: 1, right: 0 });
  assert.equal(result.collection.overflow, true);
  assert.equal(result.collection.demandAtLeast, 100001);
  assert.equal(result.sample.byName, null);
  assert.equal(result.sample.byBit, null);
  assert.equal(result.sample.direct.partial, true);
  assert.equal(result.sample.direct.undrivenSegments, null);
  assert.equal(result.graph.hiddenOutputBits, 3);
  assert.equal(result.projection.omittedSplitAdapters, 1);
  assert.equal(result.reporterReplay[0].truncated, true);
  assert.equal(result.reporterReplay[1].bitBudgetSample, true);
  assert.deepEqual(graph, before);
});

test("Whole without layout and real workspace expose the same pre-layout observations", async () => {
  const design = parseVerilog(source);
  const options = { module: design.modules[0], moduleLibrary: design.modules, presentationPolicy: { connectionMode: "bus" } };
  const before = structuredClone(design);
  const observations = await auditWhole(options);
  const { workspace, layout, ...actual } = await auditWhole(options, await getProductLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID));
  assert.deepEqual(actual, observations);
  assert.equal(layout.provider, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(layout.status, "routed");
  assert.equal(layout.final.nodes, workspace.graph.nodes.length);
  assert.deepEqual(design, before);
});

test("module sweep checks inventory, digests and selected input without claiming a layout", async t => {
  const dir = mkdtempSync(join(tmpdir(), "connection-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "inputs.json");
  const spec = { file: "t.v", fileSha256: createHash("sha256").update(source).digest("hex"),
    stage: "mapped", top: "t", kind: "modules", names: ["t"], heapMiB: 384, rssMiB: 512,
    timeoutMs: 20000, caseTimeoutMs: 10000, shards: 1 };
  writeFileSync(join(dir, spec.file), source);
  const save = () => writeFileSync(path, JSON.stringify({ inputs: { example: spec } }));
  save();
  const args = ["--manifest", path, "--key", "example"];
  const rows = [], emit = row => rows.push(row);
  await runConnectionAudit(args, emit);
  assert.deepEqual(rows.map(row => row.event), ["config", "observation", "summary"]);
  assert.equal(rows[1].inputSha256, spec.fileSha256);
  assert.equal(rows[1].layout, undefined);
  assert.equal(rows[1].collection.retained, 3);
  assert.equal(rows[2].count, 1);
  await assert.rejects(runConnectionAudit([...args, "--only", "absent"], emit), /No matching input/);
  await assert.rejects(runConnectionAudit([...args, "--workspace"], emit), /workspace/);
  spec.names.push("unknown");
  save();
  await assert.rejects(runConnectionAudit(args, emit), /inventory differs/);
  spec.fileSha256 = "0".repeat(64);
  save();
  await assert.rejects(runConnectionAudit(args, emit), /Hash mismatch/);
  assert.equal(rows.filter(row => row.event === "summary").length, 1);
});

test("audit failure keeps operation, cause and bounded detail without input data", () => {
  const error = Object.assign(new Error("read failed", { cause: new Error("unavailable") }), { code: "EIO" });
  const row = auditFailure(error, { moduleName: "t", source });
  assert.equal(row.level, "error");
  assert.equal(row.details.operation, "connection-budget.audit");
  assert.equal(row.details.code, "connection-budget.failed");
  assert.equal(row.details.moduleName, "t");
  assert.equal(row.details.error.code, "EIO");
  assert.equal(row.details.error.cause.message, "unavailable");
  assert.equal(row.details.error.stack, error.stack);
  assert.ok(!JSON.stringify(row).includes(source));
});
