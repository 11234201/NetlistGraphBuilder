import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGzip, gzipSync } from "node:zlib";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";
import { writeLargeLiberty } from "./liberty_stream_fixture.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const project = fileURLToPath(new URL("../..", import.meta.url));
const output = process.env.NGB_LIBERTY_STREAM_OUTPUT || join(project, "dc_runs/focused_liberty");
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "stream_browser_"));
const large = join(dir, "numeric_128.lib"), compressed = large + ".gz", broken = join(dir, "broken_65.lib");
await writeLargeLiberty(large, 128 * 1024 ** 2);
await pipeline(createReadStream(large), createGzip(), createWriteStream(compressed));
const concatenated = join(dir, "concatenated.lib.gz");
await writeFile(concatenated, Buffer.concat([gzipSync("/*private-member*/"), gzipSync("library(other){}")]));
await writeLargeLiberty(broken, 65 * 1024 ** 2, { broken: true });
const vendor = join(dir, "vendor.lib"), malformed = join(dir, "missing_semicolon.lib");
await writeFile(vendor, `library(test) {
  wire_load("ZeroWireload") {
    fanout_length(1,0.0000)
    fanout_length(2,0.0000)
  }
  cell(ODD) { area :
    1.2
    pin(X,Y) {direction:input;}
    pin(RESULT) {direction:output; capacitance:0.1
      function:"!(X Y)";}
  }
}`);
await writeFile(malformed, 'library(t){cell(C){pin(Y){direction:output\nfunction:"A";}}}');
const design = join(dir, "stream_design.v");
await writeFile(design, `module top(input a,b,output z); ODD u(.X(a),.Y(b),.RESULT(z)); endmodule
module feedback(input clk,output q); DFF r(.D(q),.CLK(clk),.Q(q)); endmodule
module feedback_peer(input clk,output q); DFF r(.D(q),.CLK(clk),.Q(q)); endmodule`);
const state = join(dir, "host.json");
const launcher = join(project, "tools/serve.mjs");
const server = spawn(process.execPath, [launcher, "start", "--no-open", "--port", "0", "--interactive",
  "--state-file", state, "--browse-root", dir], { cwd: project, env: { ...process.env, NGB_LOG_DIR: join(dir, "host_logs") } });
server.stderr.on("data", chunk => process.stderr.write(chunk));
const lines = createInterface({ input: server.stdout });
let browser, page, target, failure;
const report = { artifacts: dir, checks: [], pageErrors: [], transport: {} };
async function command(...argv) {
  const child = spawn(process.execPath, [launcher, "cmd", "--state-file", state, "--page", target,
    "--timeout", "120000", ...argv], { cwd: project });
  const chunks = [], errors = [];
  child.stdout.on("data", value => chunks.push(value)); child.stderr.on("data", value => errors.push(value)); child.stdin.end();
  try { await withBrowserTestTimeout(() => once(child, "close"), 125000, argv.slice(-3).join(" ")); }
  catch (error) { child.kill(); throw error; }
  const text = Buffer.concat(chunks).toString();
  assert.ok(text.trim(), Buffer.concat(errors).toString());
  return JSON.parse(text);
}
async function ok(...argv) {
  const response = await command(...argv);
  assert.equal(response.status, "committed", JSON.stringify(response)); return response.result;
}
async function waitFor(check, label) {
  const end = Date.now() + 15000;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
  throw new Error(`Timed out: ${label}`);
}
async function exportLog(name) {
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").evaluate(button => button.click());
  const download = await pending, path = join(dir, name);
  await download.saveAs(path);
  return (await readFile(path, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
}
try {
  const ready = JSON.parse((await withBrowserTestTimeout(() => once(lines, "line"), 20000, "Node host startup"))[0]);
  browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME_BINARY, args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => report.pageErrors.push(error.message));
  page.on("request", request => {
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const packet = request.postDataJSON();
    if (packet.op === "input-chunk") report.raw = (report.raw || 0) + 1;
    if (packet.op === "input-ir") {
      const entry = report.transport[packet.id] ||= { requests:0 };
      entry.requests++;
    }
  });
  await page.goto(ready.pairUrl);
  await page.locator("#remotePageLabel").waitFor({ state: "visible" });
  target = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  await ok("design", "open", design); await ok("module", "open", "top");
  await ok("--request-id", "vendor-liberty", "liberty", "load", vendor);
  const initial = await ok("liberty", "status");
  assert.equal(initial.cellCount, 1);
  assert.deepEqual(initial.diagnostics, []);
  assert.match(initial.source, /vendor\.lib$/);
  report.checks.push("small plain library with newline-terminated calls and split scalar metadata");
  const started = performance.now();
  await ok("--request-id", "large-liberty", "liberty", "load", large);
  report.importMs = performance.now() - started;
  assert.ok(report.transport["large-liberty"].requests > 0);
  assert.equal(report.raw ?? 0, 0);
  const loaded = await ok("liberty", "status");
  assert.equal(loaded.cellCount, 2); assert.match(loaded.source, /numeric_128\.lib/);
  await ok("selection", "set", "u");
  await page.locator('[data-inspector-tab="attributes"]').click();
  const selection = page.locator("#selectionDetails");
  assert.match(await selection.locator(".inspector-object-summary").innerText(), /Library file\s*numeric_128\.lib/);
  const evidence = selection.locator("[data-inspector-inference-details]");
  await evidence.locator("summary").click();
  await evidence.locator("dl").waitFor();
  assert.match(await evidence.innerText(), /!\(X Y\)/);
  report.checks.push("128MiB real CLI/Node/browser import, tail cell, formula and library source");
  await ok("--request-id", "gzip-liberty", "files", "import", compressed);
  assert.match((await ok("liberty", "status")).source, /numeric_128\.lib\.gz/);
  report.checks.push("files import gzip source descriptor and decompression");
  const rejected = await command("--request-id", "gzip-members", "liberty", "load", concatenated);
  assert.equal(rejected.status, "failed");
  assert.match((await ok("liberty", "status")).source, /numeric_128\.lib\.gz/);

  // Hold a result request while the independent cancellation lane runs.
  await page.route("**/__ngb/workbench", async route => {
    const packet = route.request().postDataJSON();
    if (packet?.op === "input-ir" && packet.id === "cancel-liberty") await new Promise(resolve => setTimeout(resolve, 200));
    await route.continue().catch(() => {});
  });
  const cancelling = command("--request-id", "cancel-liberty", "liberty", "load", large);
  await waitFor(() => report.transport["cancel-liberty"]?.requests > 0, "first result request");
  await ok("liberty", "cancel");
  const cancelled = await cancelling;
  assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
  assert.equal(cancelled.error?.code, "CANCELLED");
  assert.match((await ok("liberty", "status")).source, /numeric_128\.lib\.gz/);
  await page.unroute("**/__ngb/workbench");
  report.cancelReceipt = cancelled;
  report.checks.push("real cancellation lane retains previous library");

  const failed = await command("--request-id", "broken-liberty", "liberty", "load", broken);
  assert.equal(failed.status, "failed");
  const invalid = await command("--request-id", "invalid-direction", "liberty", "load", malformed);
  assert.equal(invalid.status, "failed");
  assert.match((await ok("liberty", "status")).source, /numeric_128\.lib\.gz/);
  const logs = await exportLog("process_log.jsonl");
  const gzipFailures = logs.filter(row => row.level === "error" && row.details?.requestId === "gzip-members");
  assert.equal(gzipFailures.length, 1);
  const gzipDetails = gzipFailures[0].details;
  assert.equal(gzipDetails.code, "liberty.invalid-gzip");
  assert.equal(gzipDetails.result, "previous-library-retained");
  assert.ok(gzipDetails.error.stack);
  assert.doesNotMatch(JSON.stringify(gzipDetails), /private-member/);
  report.checks.push("multi-member gzip rejected once without changing the active library");
  const errors = logs.filter(row => row.level === "error" && row.details?.requestId === "invalid-direction");
  assert.equal(errors.length, 1);
  const { details, message } = errors[0];
  assert.equal(details.code, "liberty.syntax-error");
  assert.equal(details.operation, "liberty");
  assert.equal(details.result, "previous-library-retained");
  assert.equal(details.error.line, 2);
  assert.equal(details.error.column, 9);
  assert.match(details.error.message, /missing_semicolon\.lib:2:9: Missing semicolon/);
  const invalidRow = page.locator("#processLogList li").filter({ hasText: message }).first();
  await invalidRow.locator("summary").click();
  assert.deepEqual(JSON.parse(await invalidRow.locator("pre").innerText()).error, details.error);
  report.checks.push("missing interface semicolon reports the same location and original error in Log and JSONL");
  const failures = logs.filter(row => row.level === "error" && row.details?.requestId === "broken-liberty");
  assert.equal(failures.length, 1, JSON.stringify(failures));
  const entry = failures[0];
  assert.equal(entry.details.operation, "liberty"); assert.ok(entry.details.code);
  assert.equal(entry.details.result, "previous-library-retained");
  assert.equal(entry.details.fileName, "broken_65.lib"); assert.ok(entry.details.error.stack);
  assert.equal(entry.details.page, target); assert.equal(entry.details.moduleName, "top");
  assert.equal(entry.details.view, "Single"); assert.ok(entry.details.documentId);
  assert.ok(entry.details.documentVersion >= 1);
  assert.match(entry.details.error.message, /broken_65\.lib:\d+:\d+:/);
  assert.equal(logs.filter(row => row.level === "error" && row.details?.requestId === "cancel-liberty").length, 0);
  const row = page.locator("#processLogList li").filter({ hasText: entry.message }).first();
  await row.locator("summary").click();
  const displayed = JSON.parse(await row.locator("pre").innerText());
  assert.equal(displayed.requestId, "broken-liberty"); assert.equal(displayed.error.stack, entry.details.error.stack);
  await page.screenshot({ path: join(dir, "failure_log_details.png") });
  report.checks.push("malformed streamed source retains old library; actual Log details and JSONL preserve one original error");

  await ok("module", "open", "feedback");
  await ok("focus", "replace", "r"); await ok("focus", "depth", "--fanin", "4", "--fanout", "4");
  await ok("view", "focused");
  await page.locator('#schematicMount [data-node-id="cell:r"]').first().waitFor();
  assert.ok(await page.locator('#schematicMount [data-edge-ids*="cell:r:cell:r:q"]').count());
  assert.equal(await page.locator("#layoutProviderSelect").inputValue(), "native-layered");
  await ok("compare", "enter"); await ok("compare", "module", "A", "feedback"); await ok("compare", "module", "B", "feedback_peer");
  await ok("compare", "apply"); await ok("compare", "sync-roots", "on");
  await ok("focus", "replace", "r", "--side", "A"); await ok("view", "focused");
  for (const mount of ["leftSchematicMount", "rightSchematicMount"]) {
    await page.locator(`#${mount} [data-node-id="cell:r"]`).first().waitFor();
    assert.ok(await page.locator(`#${mount} [data-edge-ids*="cell:r:cell:r:q"]`).count());
  }
  assert.equal(await page.locator("#layoutProviderSelect").inputValue(), "native-layered");
  assert.equal(report.raw ?? 0, 0);
  const finalLogs = await exportLog("final_process_log.jsonl");
  assert.equal(finalLogs.filter(row => row.details?.code === "layout.provider-failed").length, 0);
  report.checks.push("Single/Compare Focused DFF self-loop remains visible without provider fallback");
  assert.deepEqual(report.pageErrors, []);
  await page.screenshot({ path: join(dir, "focused_feedback_compare.png") });
} catch (error) { failure = error; }
try { await closeBrowserTestResources({ browser, server }); }
catch (error) { failure = failure ? new AggregateError([failure, error], "Acceptance and cleanup failed") : error; }
await writeFile(join(dir, "report.json"), JSON.stringify({ ...report, failure: failure?.stack || null }, null, 2));
if (failure) throw failure;
console.log(JSON.stringify(report));
