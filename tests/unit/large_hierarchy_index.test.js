import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { startHierarchyIndex } from "../e2e/large_hierarchy_index.mjs";

async function fixture(t, { levels = 6, invalid = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ngb-index-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "cold build"), manifest = join(dir, "manifest.json"), liberty = join(dir, "private.lib");
  await mkdir(output);
  // Six levels of ten instances give a million leaves with only 61 cell rows.
  const rtl = ["module m0();", invalid ? "BUF b (.A(a), .A(private_input));" : "BUF b (.A(a), .Z(z));", "endmodule"];
  for (let i = 1; i <= levels; i++) {
    rtl.push("module m" + i + "();");
    for (let j = 0; j < 10; j++) rtl.push("m" + (i - 1) + " u" + j + " ();");
    rtl.push("endmodule");
  }
  const text = rtl.join("\n");
  const entry = { name: "bp_quad", path: "input.v", topModule: "m" + levels, hierarchical: true,
    expectedMinCells: 10 ** levels, sha256: createHash("sha256").update(text).digest("hex") };
  await writeFile(join(dir, entry.path), text);
  await writeFile(manifest, JSON.stringify({ version: 1, cases: [entry] }));
  await writeFile(liberty, "cell(BUF) { pin(A) { direction : input; } pin(Z) { direction : output; } }");
  return { manifest, output, liberty, report: {} };
}

test("cold hierarchy indexing publishes a complete database once and records the browser clock interval", async t => {
  const options = await fixture(t);
  const start = performance.now(), job = startHierarchyIndex(options);
  const status = options.report.backgroundIndex;
  assert.equal(status.status, "running");
  const result = await job.done;
  await job.close();
  assert.equal(status.status, "completed");
  assert.ok(start <= status.started && status.started < status.completed && status.completed <= performance.now());
  assert.equal(status.elapsedMs, status.completed - status.started);
  assert.deepEqual([status.expandedCells, result.modules, result.reachableModules], [1_000_000, 7, 7]);
  assert.equal(result.indexPath, join(options.output, "bp_quad.sqlite"));
  const published = await readFile(result.indexPath);
  assert.equal(published.subarray(0, 15).toString(), "SQLite format 3");
  await assert.rejects(startHierarchyIndex(options).done, error =>
    error.code === "corpus.index-failed" && error.cause?.code === "EEXIST");
  assert.deepEqual(await readFile(result.indexPath), published);
  assert.deepEqual(await readdir(options.output), ["bp_quad.sqlite"]);
});

test("a failed index remains observable after pairing without leaking the source or invocation into diagnostics", async t => {
  const options = await fixture(t, { invalid: true });
  const job = startHierarchyIndex(options);
  const deadline = performance.now() + 10_000;
  while (options.report.backgroundIndex.status === "running" && performance.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(job.done, error => {
    const detail = sanitizeLogDetails(error);
    assert.equal(detail.diagnostic.operation, "corpus.index");
    assert.equal(detail.code, "corpus.index-failed");
    assert.equal(detail.cause.name, "ValueError");
    assert.match(detail.cause.message, /Duplicate named pin/);
    assert.ok(detail.cause.stack.some(frame => frame.function === "index_netlist"));
    assert.doesNotMatch(JSON.stringify(detail), /private_input|private\.lib|ngb-index-probe-/);
    return true;
  });
  await job.close();
  assert.equal(options.report.backgroundIndex.status, "failed");
  assert.deepEqual(await readdir(options.output), []);
});

test("an undersized index is never published", async t => {
  const options = await fixture(t, { levels: 2 });
  await assert.rejects(startHierarchyIndex(options).done, { code: "corpus.index-mismatch" });
  assert.deepEqual(await readdir(options.output), []);
});

test("configuration and process start failures do not expose execFile arguments", async t => {
  const options = await fixture(t);
  await assert.rejects(startHierarchyIndex({ ...options, liberty: "" }).done, { code: "corpus.missing-liberty" });
  const python = join(options.output, "missing-interpreter");
  await assert.rejects(startHierarchyIndex({ ...options, python }).done, error => {
    const detail = sanitizeLogDetails(error);
    assert.equal(detail.cause.code, "ENOENT");
    assert.doesNotMatch(JSON.stringify(detail), /missing-interpreter|private\.lib|ngb-index-probe-/);
    return true;
  });
  assert.deepEqual(await readdir(options.output), []);
});

test("timeout and explicit cancellation settle the process and release only its private files", async t => {
  const options = await fixture(t);
  await writeFile(join(options.output, "untouched"), "retain");
  const timed = startHierarchyIndex({ ...options, timeoutMs: 1 });
  await assert.rejects(timed.done, { code: "corpus.index-timeout" });
  assert.equal(options.report.backgroundIndex.status, "timed-out");
  const cancelled = startHierarchyIndex(options);
  await Promise.all([cancelled.close(), cancelled.close()]);
  await assert.rejects(cancelled.done, { code: "CANCELLED", name: "AbortError" });
  assert.equal(options.report.backgroundIndex.status, "cancelled");
  assert.deepEqual(await readdir(options.output), ["untouched"]);
});
