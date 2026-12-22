import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";
import { writeLargeLiberty } from "./liberty_stream_fixture.mjs";
import { verifyNetlistPages } from "./netlist_ir_pages.mjs";
import { prepareAttachmentFiles, verifyAttachmentPages } from "./attachment_ir_pages.mjs";
import { observeBackend } from "./acceptance_diagnostics.mjs";
import { observeFileIrAcceptance } from "./file_ir_acceptance.mjs";

// NGB_ADAPTERS=node,python,elf node tests/e2e/workbench_page_isolation.mjs
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const project = fileURLToPath(new URL("../..", import.meta.url));
const launchers = {
  node: [process.execPath, join(project, "tools/serve.mjs")],
  python: [process.env.NGB_PYTHON || "python3", join(project, "tools/serve.py")],
  elf: [resolve(process.env.NGB_NATIVE_BINARY || join(project, "build/native/ngb"))],
  windows: [process.env.NGB_WINDOWS_EXE]
};
const attachments = process.env.NGB_TEST_ATTACHMENT_IR === "1";
const scenario = attachments ? "attachment" : process.env.NGB_TEST_AIG_IR === "1" ? "aig" :
  process.env.NGB_TEST_NETLIST_IR === "1" ? "netlist" : "standard";
const evidence = process.env.NGB_RELEASE_EVIDENCE;
const adapters = (process.env.NGB_ADAPTERS || "node,python").split(",").map(value => value.trim());
for (const name of adapters) assert.ok(Object.hasOwn(launchers, name), "Unknown adapter: " + name);
if (adapters.includes("windows")) assert.ok(launchers.windows[0], "Set NGB_WINDOWS_EXE to the offline launcher");
const output = join(project, "dc_runs");
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "page_isolation_"));
const shared = join(dir, "shared.lib");
const malformed = join(dir, "invalid.lib");
const large = scenario === "standard" ? await writeLargeLiberty(shared, 65 * 1024 ** 2) : undefined;
await writeFile(malformed, 'library(t){cell(C){pin(Y){direction:output\nfunction:"A";}}}');

// Identical basenames make page- or path-insensitive result reuse observable.
async function inputs(name, slack, cells) {
  const root = join(dir, name), instance = "gate_" + name;
  await mkdir(root);
  const design = join(root, "design.v"), timing = join(root, "timing.rpt"), library = join(root, "cells.lib");
  await writeFile(design, `module ${name}(input a,b,output z); ODD ${instance}(.X(a),.Y(b),.RESULT(z)); endmodule`);
  await writeFile(timing, `@module ${name}\npoint at rt slack\n${instance}/X 0.25 ${0.25 + slack} ${slack}\n`);
  const definitions = Array.from({ length: cells }, (_, index) =>
    `cell(${index ? "EXTRA_" + index : "ODD"}){pin(X,Y){direction:input;}pin(RESULT){direction:output;function:"X ^ Y";}}`);
  await writeFile(library, `library(${name}){${definitions.join("")}}`);
  return { name, instance, slack, cells, design, timing, library };
}
const alpha = await inputs("alpha", 0.125, 1);
const beta = await inputs("beta", -0.125, 3);
const replacement = await inputs("replacement", 0.375, 1);

async function exerciseLocal(context, url, cli, report) {
  // Start before pairing. Both tabs share origin storage, but neither has a
  // workbench token. Observe context-wide requests including worker traffic.
  const uploads = [];
  function observe(request) {
    if (!/^https?:/.test(request.url())) return;
    if (!["GET", "HEAD"].includes(request.method()) || request.postDataBuffer() ||
        /local_(?:alpha|beta|replacement)|__ngb\/workbench/.test(decodeURIComponent(request.url()))) {
      uploads.push({ method: request.method(), type: request.resourceType() });
    }
  }
  context.on("request", observe);
  const [a, b] = await Promise.all([context.newPage(), context.newPage()]);
  for (const page of [a, b]) {
    page.on("pageerror", error => report.pageErrors.push(error.message));
    page.on("websocket", () => uploads.push({ type: "websocket" }));
  }
  const selected = (page, cell) => page.locator('#schematicMount .is-selected[data-node-id="cell:' + cell + '"]');
  async function search(page, cell) {
    await page.locator("#searchInput").fill(cell);
    await page.locator("#searchResults .search-result").filter({ hasText: cell }).first()
      .locator("[data-search-index]").click();
    await selected(page, cell).waitFor();
  }
  async function choose(page, name) {
    const source = `module local_${name}(input a, output y); wire n;
      BUF first_local_${name}(.A(a),.Y(n)); BUF last_local_${name}(.A(n),.Y(y)); endmodule`;
    await page.locator("#fileInput").setInputFiles({ name: "same.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator('#schematicMount [data-node-id="cell:first_local_' + name + '"]').waitFor();
    await search(page, "first_local_" + name);
  }
  const view = page => page.evaluate(() => ({
    module: document.querySelector("#moduleHierarchyCurrent").textContent,
    cell: document.querySelector("#schematicMount .is-selected[data-node-id]")?.dataset.nodeId,
    query: document.querySelector("#searchInput").value,
    transform: document.querySelector("#schematicMount .schematic-content").getAttribute("transform"),
    back: document.querySelector("#moduleBackButton").disabled,
    forward: document.querySelector("#moduleForwardButton").disabled
  }));
  await Promise.all([a, b].map(async page => {
    await page.goto(url);
    await page.locator("#schematicMount .schematic-content").waitFor();
    assert.ok(await page.locator("#remotePageLabel").isHidden());
  }));
  await Promise.all([choose(a, "alpha"), choose(b, "beta")]);
  assert.deepEqual((await cli("page", "list")).result, []);
  const initial = await view(b);
  await b.locator("#schematicMount").hover();
  await b.mouse.wheel(0, 180);
  await b.waitForFunction(before => !document.querySelector(".is-view-interacting") &&
    document.querySelector("#schematicMount .schematic-content").getAttribute("transform") !== before, initial.transform);
  const peer = await view(b);
  assert.equal(peer.query, "first_local_beta");
  assert.equal(peer.cell, "cell:first_local_beta");
  // Search locates without adding history. Record two actual canvas selections.
  await a.locator("#fitButton").click();
  for (const name of ["last_local_alpha", "first_local_alpha"]) {
    await a.locator('#schematicMount [data-node-id="cell:' + name + '"] .node-shape').first().click();
    await selected(a, name).waitFor();
  }
  await a.locator("#moduleBackButton").click();
  await selected(a, "last_local_alpha").waitFor();
  await a.locator("#moduleForwardButton").click();
  await selected(a, "first_local_alpha").waitFor();
  assert.deepEqual(await view(b), peer);
  await choose(a, "replacement");
  await a.reload();
  await selected(a, "first_local_replacement").waitFor();
  assert.deepEqual(await view(b), peer);
  await a.close();
  assert.deepEqual(await view(b), peer);
  await b.reload();
  await selected(b, "first_local_beta").waitFor();
  assert.deepEqual(await view(b), { ...peer, back: true, forward: true });
  await b.close();
  context.off("request", observe);
  assert.deepEqual(uploads, []);
  assert.deepEqual(report.pageErrors, []);
  report.checks.push("Unpaired file pickers, search, history, zoom and reload stay per tab with zero uploads");
}

async function openTab(context, url, cli, report) {
  const page = await context.newPage();
  page.on("pageerror", error => report.pageErrors.push(error.message));
  await page.goto(url);
  await page.locator("#remotePageLabel").waitFor({ state: "visible" });
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  const send = (...argv) => cli("--page", id, ...argv);
  async function ok(...argv) {
    const reply = await send(...argv);
    assert.equal(reply.status, "committed", JSON.stringify(reply));
    assert.equal(reply.page, id);
    return reply.result;
  }
  return { id, page, send, ok };
}

async function load(tab, input) {
  // Deliberately reverse dependency order. Receipts must retain caller order.
  const batch = await tab.ok("files", "import", input.timing, input.design, input.library);
  assert.deepEqual(batch.files.map(file => [file.kind, file.status]),
    [["timing", "committed"], ["netlist", "committed"], ["liberty", "committed"]]);
  await tab.ok("selection", "set", input.instance);
  return snapshot(tab, input);
}

async function snapshot(tab, input, library = "cells.lib", cells = input.cells) {
  const info = await tab.ok("design", "info");
  const { selection } = await tab.ok("selection", "get");
  const timing = await tab.ok("timing", "show", input.instance + "/X");
  const status = await tab.ok("liberty", "status");
  assert.equal(info.moduleName, input.name);
  assert.equal(selection.name, input.instance);
  assert.deepEqual(timing.map(record => record.slack), [input.slack]);
  assert.equal(status.busy, false);
  assert.equal(status.loaded, Boolean(library));
  assert.equal(status.cellCount, cells);
  if (library) {
    assert.ok(status.source.includes(library), status.source);
    const properties = Object.fromEntries((await tab.ok("inspect", "show", input.instance)).properties);
    assert.equal(properties.Inference, "library");
    assert.ok(properties["Library file"].includes(library));
  }
  const selected = tab.page.locator('#schematicMount .is-selected[data-node-id="cell:' + input.instance + '"]');
  await selected.first().waitFor({ state: "attached" });
  return { info, selection, timing, status };
}

// Pause delivery of the first real data response after grant, independent of file
// encoding. Control, pulse and interrupt traffic must continue unimpeded. No
// fake response or sleep determines whether the two imports overlap.
async function beginSharedRead(tab, id) {
  await tab.page.evaluate(requestId => {
    const original = window.fetch;
    let release, granted = false;
    const barrier = new Promise(resolve => { release = resolve; });
    const gate = window.sharedReadGate = { held: false, release };
    window.fetch = async (url, options) => {
      if (url === "/__ngb/workbench" && typeof options?.body === "string") {
        const packet = JSON.parse(options.body);
        if (packet.id === requestId) {
          if (packet.op === "grant") granted = true;
          else if (granted && !["ack", "pulse"].includes(packet.op)) {
            window.fetch = original;
            const response = await original.call(window, url, options);
            if (!response.ok) return response;
            // Hold a complete real response. Aborting after headers alone can
            // discard the body before the browser transport audit sees it.
            await response.clone().arrayBuffer();
            gate.held = true;
            await barrier;
            options.signal?.throwIfAborted();
            return response;
          }
        }
      }
      return original.call(window, url, options);
    };
  }, id);
  const accepted = await tab.send("--request-id", id, "--async", "liberty", "load", shared);
  assert.equal(accepted.requestId, id);
  assert.equal(accepted.page, tab.id);
  assert.ok(["reading", "queued", "delivered", "executing"].includes(accepted.status), JSON.stringify(accepted));
  await tab.page.waitForFunction(() => window.sharedReadGate.held);
  assert.equal((await tab.send("job", "status", id)).status, "executing");
  return () => tab.page.evaluate(() => window.sharedReadGate.release());
}

async function logRecords(tab, adapter) {
  const path = join(dir, adapter + "-" + tab.id + ".jsonl");
  await tab.ok("log", "export", "--out", path);
  return (await readFile(path, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
}

async function exercise(context, url, cli, report) {
  const frames = [];
  report.transport = { rawRequests: 0, irRequests: 0 };
  const packet = request => request.method() === "POST" && request.url().endsWith("/__ngb/workbench")
    ? request.postDataJSON() : {};
  context.on("request", request => {
    const { op } = packet(request);
    if (op === "input-chunk") report.transport.rawRequests++;
    if (op === "input-ir") report.transport.irRequests++;
  });
  context.on("response", response => {
    const { id, op } = packet(response.request());
    if (op === "input-ir" && id === "shared-B" && response.ok())
      frames.push(response.json().catch(error => ({ error })));
  });
  const [a, b] = await Promise.all([openTab(context, url, cli, report), openTab(context, url, cli, report)]);
  assert.notEqual(a.id, b.id);
  report.pages = [a.id, b.id];
  const [beforeA, beforeB] = await Promise.all([load(a, alpha), load(b, beta)]);
  report.checks.push("Two tabs on one host retain separate designs, timings, libraries and selections");

  const [releaseA, releaseB] = await Promise.all([beginSharedRead(a, "shared-A"), beginSharedRead(b, "shared-B")]);
  // A later query on B must stay behind B's import while either interrupt
  // lane can still make progress. Both tabs can legitimately use the same file.
  const queued = await b.send("--request-id", "after-B", "--async", "liberty", "status");
  assert.ok(["reading", "queued"].includes(queued.status), JSON.stringify(queued));
  assert.equal((await b.ok("activity", "cancel", "shared-A")).cancelled, false);
  assert.equal((await a.ok("activity", "cancel", "shared-B")).cancelled, false);
  assert.equal((await a.send("job", "cancel", "shared-A")).error?.code, "ALREADY_EXECUTING");
  assert.equal((await a.ok("liberty", "cancel")).cancelled, true);
  await releaseA();
  const cancelled = await a.send("job", "wait", "shared-A");
  assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
  assert.equal(cancelled.page, a.id);
  assert.equal(cancelled.error.code, "CANCELLED");
  assert.deepEqual(await snapshot(a, alpha), beforeA);
  assert.equal((await b.send("job", "status", "shared-B")).status, "executing");
  assert.equal((await b.send("job", "status", "after-B")).status, "queued");
  await releaseB();
  const loaded = await b.ok("job", "wait", "shared-B");
  assert.equal(loaded.files[0].status, "committed");
  const afterB = await snapshot(b, beta, "shared.lib", 2);
  assert.deepEqual(await b.ok("job", "wait", "after-B"), afterB.status);
  assert.deepEqual(afterB.timing, beforeB.timing);
  assert.deepEqual(afterB.selection, beforeB.selection);
  assert.deepEqual(await snapshot(a, alpha), beforeA);
  report.checks.push("Same file, overlapping imports, scoped cancellation and per-page FIFO completion");

  const bad = await a.send("--request-id", "bad-A", "liberty", "load", malformed);
  assert.equal(bad.status, "failed");
  assert.equal(bad.page, a.id);
  assert.deepEqual(await snapshot(a, alpha), beforeA);
  const [logsA, logsB] = await Promise.all([logRecords(a, report.adapter), logRecords(b, report.adapter)]);
  const failures = logsA.filter(row => row.level === "error" && row.details?.requestId === "bad-A");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].phase, "import");
  const [{ details, sequence }] = failures;
  assert.equal(details.page, a.id);
  assert.equal(details.moduleName, alpha.name);
  assert.equal(details.code, "liberty.syntax-error");
  assert.equal(details.result, "previous-library-retained");
  assert.ok(details.error.stack);
  assert.equal(details.error.line, 2);
  assert.ok(!logsA.some(row => row.level === "error" && row.details?.requestId === "shared-A"));
  assert.ok(!logsB.some(row => ["shared-A", "bad-A"].includes(row.details?.requestId)));
  await a.ok("log", "detail", String(sequence));
  const shown = a.page.locator(`[data-log-sequence="${sequence}"] details[open] pre`);
  const displayed = JSON.parse(await shown.innerText());
  for (const record of [details, displayed]) {
    assert.equal(record.fileIndex, 0);
    const { stack, line, column } = record.error;
    assert.deepEqual([line, column], [2, 9]);
    assert.ok(/liberty_lexer\.js:[1-9]\d*:[1-9]\d*/.test(stack), "Expected lexer frame with line and column");
    assert.ok(!/file:\/\/\//i.test(JSON.stringify(record)) && !stack.includes(project),
      "Liberty diagnostic exposed an absolute server path");
  }
  assert.deepEqual(displayed.error, details.error);
  await a.ok("ui", "panel", "log", "close");
  assert.deepEqual(await snapshot(b, beta, "shared.lib", 2), afterB);
  report.checks.push("Malformed library retained previous state and one scoped Log / JSONL failure");

  await load(a, replacement);
  assert.deepEqual(await snapshot(b, beta, "shared.lib", 2), afterB);
  await a.ok("liberty", "unload");
  await snapshot(a, replacement, null, 0);
  assert.deepEqual(await snapshot(b, beta, "shared.lib", 2), afterB);
  await a.page.reload();
  await a.page.locator("#remotePageLabel").waitFor({ state: "visible" });
  assert.equal((await a.ok("design", "info")).moduleName, replacement.name);
  assert.equal((await a.ok("selection", "get")).selection.name, replacement.instance);
  assert.deepEqual(await snapshot(b, beta, "shared.lib", 2), afterB);
  await a.page.close();
  await withBrowserTestTimeout(async () => {
    while ((await cli("page", "list")).result.some(page => page.id === a.id))
      await new Promise(resolve => setTimeout(resolve, 100));
  }, 15000, "Closed tab disconnected");
  assert.deepEqual(await snapshot(b, beta, "shared.lib", 2), afterB);
  assert.deepEqual(await b.ok("job", "status", "shared-B"), loaded);
  await b.ok("liberty", "load", beta.library);
  assert.deepEqual(await snapshot(b, beta), beforeB);
  report.checks.push("Replacement, unload, reload and close preserve peer results, receipt and ability to import");
  assert.equal(report.transport.rawRequests, 0);
  assert.ok(report.transport.irRequests > 0);
  const replies = await Promise.all(frames);
  for (const reply of replies) assert.ok(!reply.error && (reply.frame || reply.pending === true));
  const received = replies.map(reply => reply.frame).filter(Boolean);
  report.transport.sharedFrames = received.length;
  assert.ok(received.some(frame => frame.done && frame.kind === "liberty" && frame.tokens.length > 0));
  report.checks.push("Surviving page received a complete Liberty IR without raw file requests");
  assert.deepEqual(report.pageErrors, []);
}

async function verify(adapter) {
  const [exe, ...prefix] = launchers[adapter];
  const state = join(dir, adapter + ".state");
  const outputDir = evidence ? join(evidence, adapter) : dir;
  if (evidence) await mkdir(outputDir, {recursive:true});
  const logs = join(outputDir, evidence ? "logs" : adapter + "-logs");
  const options = { cwd: project, windowsHide: true, env: { ...process.env, NGB_LOG_DIR: logs } };
  async function put(name, text) {
    const file = join(dir, name);
    await writeFile(file, text);
    return file;
  }
  const files = attachments && await prepareAttachmentFiles(put);
  const server = spawn(exe, [...prefix, "start", "--no-open", "--port", "0", "--no-interactive",
    "--state-file", state, "--browse-root", dir, ...(files?.args || [])], options);
  const lines = createInterface({ input: server.stdout });
  if (evidence) observeBackend(server, adapter + "-" + scenario);
  else server.stderr.on("data", data => process.stderr.write(data));
  const report = { adapter, large, checks: [], pageErrors: [] };
  async function cli(...args) {
    const child = spawn(exe, [...prefix, "cmd", "--state-file", state, ...args], options);
    let output = "", errors = "";
    child.stdout.setEncoding("utf8").on("data", text => { output += text; });
    child.stderr.setEncoding("utf8").on("data", text => { errors = (errors + text).slice(-1000); });
    child.stdin.end();
    try { await withBrowserTestTimeout(() => once(child, "close"), 100000, "Workbench CLI"); }
    catch (error) { child.kill(); throw error; }
    assert.ok(output.trim(), "No command receipt. " + errors);
    return JSON.parse(output);
  }
  let browser, failure, finish;
  try {
    const startup = new Promise((resolve, reject) => {
      server.once("error", reject);
      server.once("exit", code => reject(new Error(`${adapter} exited before ready (${code})`)));
      lines.once("line", resolve);
    });
    const ready = JSON.parse(await withBrowserTestTimeout(() => startup, 30000, adapter + " startup"));
    assert.equal(ready.event, "ready");
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"],
      executablePath: process.env.NGB_CHROME_BINARY || process.env.NGB_CHROME });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    finish = await observeFileIrAcceptance({context, adapter, scenario, report});
    context.setDefaultTimeout(20000);
    const command = ({id}, ...args) => cli("--page", id, ...args);
    if (attachments) {
      await verifyAttachmentPages({context, url:ready.url, pairUrl:ready.pairUrl, report, command, files});
      report.checks.push("Startup authorization, refresh, isolated attachments and partial import over IR");
    } else if (scenario === "aig") {
      const {verifyAigPages} = await import("./aig_ir_pages.mjs");
      await verifyAigPages({context, url:ready.pairUrl, report, command, put});
      report.checks.push("AIG collection, Level pairing, recovery and tab isolation over IR");
    } else if (scenario === "netlist") {
      await verifyNetlistPages({context, url:ready.pairUrl, report, command, put});
      report.checks.push("Server netlists, Compare, mixed recovery and changed-file refusal across two pages");
    } else {
      await exerciseLocal(context, ready.url, cli, report);
      await exercise(context, ready.pairUrl, cli, report);
    }
    await finish();
    finish = null;
    await closeBrowserTestResources({ browser });
    browser = null;
    await promisify(execFile)(exe, [...prefix, "stop", "--state-file", state], { ...options, timeout: 15000 });
    if (server.exitCode === null && !server.signalCode)
      await withBrowserTestTimeout(() => once(server, "exit"), 10000, "Workbench host exit");
    assert.equal(server.exitCode, 0, "Unexpected host termination: " + server.signalCode);
  } catch (error) { failure = error; }
  if (finish) await finish().catch(error => { failure ??= error; });
  try { await closeBrowserTestResources({ browser, server }); }
  catch (error) { failure = failure ? new AggregateError([failure, error], "Test and cleanup failed") : error; }
  if (attachments && failure) {
    const location = failure.stack?.match(/(?:attachment_ir_pages|workbench_page_isolation)\.mjs:\d+:\d+/)?.[0];
    failure = new Error([report.phase, failure.name, location].filter(Boolean).join(" "));
  }
  report.failure = failure?.message || null;
  await writeFile(join(outputDir, evidence ? "acceptance.json" : adapter + ".json"), JSON.stringify(report, null, 2) + "\n");
  if (failure) throw failure;
  console.log(adapter, report.checks);
}

console.log("Page isolation artifacts", dir);
for (const adapter of adapters) await verify(adapter);
