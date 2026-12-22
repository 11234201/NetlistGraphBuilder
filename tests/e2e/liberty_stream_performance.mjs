import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";
import { createFileIrReader } from "../../src/foundation/file_ir_frames.js";

// Reuse a fully materialized source. This test never synthesizes or skips bytes.
const source = resolve(process.env.NGB_LIBERTY_STREAM_SOURCE || "missing-source.lib");
const sourceBytes = (await stat(source)).size;
const useIr = process.env.NGB_EXPERIMENTAL_LIBERTY_IR === "1";
const dataDelayMs = Number(process.env.NGB_LIBERTY_DATA_DELAY_MS || 0);
assert.ok(Number.isFinite(dataDelayMs) && dataDelayMs >= 0);
const python = process.env.NGB_LIBERTY_PYTHON;
if (python && process.env.NGB_LIBERTY_HOST_BINARY) throw new Error("Choose only one benchmark host");
const project = fileURLToPath(new URL("../..", import.meta.url));
const output = process.env.NGB_LIBERTY_STREAM_OUTPUT || join(project, "dc_runs/focused_liberty/review_16g");
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "browser_performance_"));
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const initial = join(dir, "previous.lib"), design = join(dir, "design.v");
await writeFile(initial, 'library(previous){cell(ODD){pin(X){direction:input;}pin(Y){direction:input;}pin(RESULT){direction:output;function:"!(X Y)";}}}');
await writeFile(design, 'module top(input a,b,output z); ODD u(.X(a),.Y(b),.RESULT(z)); endmodule');
const launcher = join(project, python ? "tools/serve.py" : "tools/serve.mjs"), state = join(dir, "host.json");
const hostBinary = resolve(process.env.NGB_LIBERTY_HOST_BINARY || python || process.execPath);
const hostArgs = process.env.NGB_LIBERTY_HOST_BINARY ? [] : [launcher];
const server = spawn(hostBinary, [...hostArgs, "start", "--no-open", "--port", "0", "--no-interactive",
  "--state-file", state, "--browse-root", dir, "--browse-root", dirname(source)],
{ cwd: project, env: { ...process.env, NGB_LOG_DIR: join(dir, "host_logs") } });
server.stderr.on("data", chunk => process.stderr.write(chunk));
const lines = createInterface({ input: server.stdout }), readyLine = once(lines, "line");
const tickHz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
let browser, page, target, failure, sampler, progress, sampling = false;
const report = { source, sourceBytes, artifacts: dir, host: python ? "python" : hostArgs.length ? "node" : "native", hostBinary,
  metadata: { measuredAt: new Date().toISOString(), nodeVersion: process.version,
    hostBinarySha256: execFileSync("sha256sum", [hostBinary], { encoding: "utf8" }).split(/\s+/)[0],
    cpuModel: (await readFile("/proc/cpuinfo", "utf8")).match(/^model name\s*:\s*(.+)$/m)?.[1] },
  useIr, dataDelayMs, transport: {}, pageErrors: [], checks: [] };
const cpuByPid = new Map(), initialCpu = new Map();
const responses = [];
let peakParserRss = 0;
async function parserChildren(pid) {
  const root = "/proc/" + pid + "/task";
  const children = new Set();
  const { readdir } = await import("node:fs/promises");
  for (const thread of await readdir(root)) {
    const group = await readFile(root + "/" + thread + "/children", "utf8").catch(() => "");
    for (const child of group.trim().split(/\s+/)) if (child) children.add(Number(child));
  }
  return Promise.all([...children].map(async id => ({ id, ...await processStats(id) })));
}
let peakBrowserRss = 0, peakBrowserMainRss = 0, peakRendererRss = 0, peakHostRss = 0, peakCombinedRss = 0, peakRendererHeap = 0;
async function run(args, timeout) {
  const child = spawn(hostBinary, [...hostArgs, "cmd", "--state-file", state, "--page", target,
    ...(timeout ? ["--timeout", String(timeout)] : []), ...args], { cwd: project });
  const output = [], errors = [];
  child.stdout.on("data", chunk => output.push(chunk)); child.stderr.on("data", chunk => errors.push(chunk)); child.stdin.end();
  try { await withBrowserTestTimeout(() => once(child, "close"), (timeout || 90000) + 10000, args.join(" ")); }
  catch (error) { child.kill(); throw error; }
  const text = Buffer.concat(output).toString();
  assert.ok(text.trim(), Buffer.concat(errors).toString());
  return JSON.parse(text);
}
async function ok(...args) { const result = await run(args); assert.equal(result.status, "committed", JSON.stringify(result)); return result.result; }
async function until(check, label) {
  const end = Date.now() + 20000;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 40)); }
  throw new Error("Timed out " + label);
}
async function processStats(pid) {
  try {
    const [status, record] = await Promise.all([readFile(`/proc/${pid}/status`, "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
    const fields = record.slice(record.lastIndexOf(")") + 2).trim().split(/\s+/);
    return { rss: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024,
      cpuSeconds: (Number(fields[11]) + Number(fields[12])) / tickHz };
  } catch { return { rss: 0, cpuSeconds: 0 }; }
}
try {
  const ready = JSON.parse((await withBrowserTestTimeout(() => readyLine, 20000, "Workbench host startup"))[0]);
  browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME_BINARY, args: ["--no-sandbox"] });
  report.metadata.chromeVersion = browser.version();
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on("pageerror", error => report.pageErrors.push(error.message));
  page.on("request", request => {
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const packet = request.postDataJSON();
    if (packet.id === "complete-source" && ["input-ir", "input-chunk"].includes(packet.op)) {
      responses.push((async () => {
        const response = await request.response();
        assert.ok(response?.ok());
        const frame = packet.op === "input-ir" ? (await response.json()).frame : undefined;
        const sizes = await request.sizes();
        return { frame, sizes };
      })().catch(error => ({ error })));
    }
    if (packet.op === "input-ir") {
      const sample = report.transport[packet.id] ||= { requests: 0 };
      sample.requests++;
    } else if (packet.op === "input-chunk") {
      const sample = report.transport[packet.id] ||= { requests: 0, lastOffset: 0 };
      sample.requests++; sample.lastOffset = packet.offset;
    }
  });
  await page.goto(ready.pairUrl); await page.locator("#remotePageLabel").waitFor({ state: "visible" });
  target = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  await page.evaluate(delay => {
    const send = window.fetch;
    window.libertyMeasurements = { raw: 0, frames: 0, decodedBytes: 0 };
    window.fetch = async (url, options) => {
      const body = url === "/__ngb/workbench" && options?.body ? JSON.parse(options.body) : null;
      if (!body || !["input-ir", "input-chunk"].includes(body.op)) return send(url, options);
      const metrics = window.libertyMeasurements;
      if (body.op === "input-chunk" && body.id === "complete-source") metrics.raw++;
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const response = await send(url, options);
      if (body.id === "complete-source" && body.op === "input-ir") {
        const bytes = await response.clone().arrayBuffer();
        const packet = JSON.parse(new TextDecoder().decode(bytes));
        if (packet.frame) {
          metrics.frames++;
          metrics.decodedBytes += bytes.byteLength;
        }
      }
      return response;
    };
  }, dataDelayMs);
  if (useIr) {
    await page.locator("#fileInput").setInputFiles(design);
    await page.locator('#schematicMount [data-node-id="cell:u"]').first().waitFor({state:"attached"});
  } else await ok("design", "open", design);
  await ok("liberty", "load", initial);
  const timeoutCheck = await run(["--request-id", "cancel-after-timeout", "liberty", "load", source], 1000);
  assert.equal(timeoutCheck.error?.code, "WAIT_TIMEOUT");
  assert.equal(timeoutCheck.jobStatus, "executing");
  const cancelledAt = performance.now(); await ok("liberty", "cancel");
  report.cancelMs = performance.now() - cancelledAt;
  assert.match((await ok("liberty", "status")).source, /previous\.lib/);
  report.cancelJob = await run(["job", "status", "cancel-after-timeout"]);
  assert.equal(report.cancelJob.status, "cancelled");
  report.checks.push("CLI wait timeout leaves import executing; cancellation retains previous library");

  const browserCdp = await browser.newBrowserCDPSession();
  const pageCdp = await page.context().newCDPSession(page); await pageCdp.send("Performance.enable");
  async function sample() {
    if (sampling) return; sampling = true;
    try {
      const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
      const rss = await Promise.all(processInfo.map(item => processStats(item.id)));
      const browserRss = rss.reduce((sum, item) => sum + item.rss, 0);
      peakBrowserRss = Math.max(peakBrowserRss, browserRss);
      const byType = type => rss.reduce((sum, item, index) => sum + (processInfo[index].type === type ? item.rss : 0), 0);
      peakBrowserMainRss = Math.max(peakBrowserMainRss, byType("browser"));
      peakRendererRss = Math.max(peakRendererRss, byType("renderer"));
      for (const item of processInfo) cpuByPid.set(item.id, Math.max(cpuByPid.get(item.id) || 0, item.cpuTime));
      const host = await processStats(server.pid), children = await parserChildren(server.pid);
      const childRss = children.reduce((sum, item) => sum + item.rss, 0);
      for (const item of children) cpuByPid.set("parser-" + item.id, item.cpuSeconds);
      peakParserRss = Math.max(peakParserRss, childRss);
      peakHostRss = Math.max(peakHostRss, host.rss);
      peakCombinedRss = Math.max(peakCombinedRss, host.rss + childRss + browserRss);
      cpuByPid.set("host", Math.max(cpuByPid.get("host") || 0, host.cpuSeconds));
      const metrics = await pageCdp.send("Performance.getMetrics");
      peakRendererHeap = Math.max(peakRendererHeap, metrics.metrics.find(item => item.name === "JSHeapUsedSize")?.value || 0);
    } finally { sampling = false; }
  }
  await sample(); for (const [pid, seconds] of cpuByPid) initialCpu.set(pid, seconds);
  await page.evaluate(() => {
    const data = window.ngbStreamMetrics = { ticks: 0, maximumGapMs: 0, gaps: [], longTasks: 0, longestTaskMs: 0, totalTaskMs: 0 };
    let last = performance.now();
    data.timer = setInterval(() => { const now = performance.now(), gap = now - last; last = now;
      data.ticks++; data.maximumGapMs = Math.max(data.maximumGapMs, gap); if (data.gaps.length < 20000) data.gaps.push(gap);
    }, 50);
    data.observer = new PerformanceObserver(entries => { for (const item of entries.getEntries()) {
      data.longTasks++; data.longestTaskMs = Math.max(data.longestTaskMs, item.duration); data.totalTaskMs += item.duration;
    } }); data.observer.observe({ type: "longtask" });
  });
  sampler = setInterval(() => { void sample().catch(error => { report.samplingError ||= error.message; }); }, 1000);
  const started = performance.now();
  progress = setInterval(() => console.log(JSON.stringify({ kind: "liberty-browser-progress", elapsedMs: performance.now() - started,
    transport: report.transport["complete-source"], peakHostRss, peakBrowserRss, peakRendererHeap })), 10000);
  const firstWait = run(["--request-id", "complete-source", "liberty", "load", source],
    process.env.NGB_LIBERTY_SHORT_WAIT === "1" ? 1000 : undefined);
  await until(() => report.transport["complete-source"]?.requests >= 2, "full source transport");
  const interacting = performance.now();
  await page.locator("#settingsMenu > summary").click(); await page.locator("#libertyMenuSummary").click();
  await page.locator("#libertyPanel").waitFor({ state: "visible" });
  assert.equal(await page.locator("#cancelLibertyButton").isEnabled(), true);
  report.menuInteractionMs = performance.now() - interacting; await page.keyboard.press("Escape");
  let receipt = await firstWait;
  report.initialCliReceipt = { status: receipt.status, code: receipt.error?.code, jobStatus: receipt.jobStatus,
    elapsedMs: performance.now() - started };
  if (receipt.error?.code === "WAIT_TIMEOUT") {
    assert.equal(receipt.jobStatus, "executing");
    const end = Date.now() + 2 * 60 * 60 * 1000;
    do {
      await new Promise(resolve => setTimeout(resolve, 1000));
      receipt = await run(["job", "status", "complete-source"]);
    } while (["queued", "reading", "executing", "delivered"].includes(receipt.status) && Date.now() < end);
  }
  report.endToEndMs = performance.now() - started;
  clearInterval(progress); progress = null; clearInterval(sampler); sampler = null;
  await until(() => !sampling, "last resource sample"); await sample();
  assert.equal(receipt.status, "committed", JSON.stringify(receipt));
  const loaded = await ok("liberty", "status"); assert.equal(loaded.cellCount, 2);
  assert.ok(loaded.source.includes(basename(source)));
  const transport = report.transport["complete-source"];
  report.data = await page.evaluate(() => window.libertyMeasurements);
  const received = await Promise.all(responses);
  assert.equal(received.length, transport.requests);
  for (const item of received) if (item.error) throw item.error;
  report.data.responseBodyBytes = received.reduce((sum, item) => sum + item.sizes.responseBodySize, 0);
  report.data.dataExchangeBytes = received.reduce((sum, item) => sum + Object.values(item.sizes).reduce((a,b) => a+b, 0), 0);
  if (useIr) {
    assert.equal(report.data.raw, 0);
    const frames = received.filter(item => item.frame);
    report.data.frameBodyBytes = frames.reduce((sum, item) => sum + item.sizes.responseBodySize, 0);
    assert.ok(frames.length && frames.length === report.data.frames);
    const read = createFileIrReader({ kind: "liberty", id: frames[0].frame.id });
    const model = frames.map(item => read(item.frame)).at(-1);
    assert.deepEqual(Object.keys(model.cells).sort(), ["ODD", "TAIL"]);
    assert.equal(model.cells.TAIL.pins.R.function, "X ^ Y");
    report.data.tail = true;
  } else {
    assert.equal(transport.requests, Math.ceil(sourceBytes / 1024 ** 2));
    assert.equal(transport.lastOffset, Math.floor((sourceBytes - 1) / 1024 ** 2) * 1024 ** 2);
  }
  report.cpu = { hostSeconds: cpuByPid.get("host") - initialCpu.get("host"),
    parserSeconds: [...cpuByPid].filter(([pid]) => String(pid).startsWith("parser-")).reduce((sum, [,s]) => sum+s, 0),
    browserSeconds: [...cpuByPid].filter(([pid]) => typeof pid === "number").reduce((sum, [pid, seconds]) => sum + seconds - (initialCpu.get(pid) || 0), 0) };
  report.memory = { peakHostRss, peakParserRss, peakBrowserMainRss, peakRendererRss, peakBrowserRss, peakCombinedRss, peakRendererHeap,
    note: "One-second RSS sampling; browser and combined totals include shared pages; OS file cache not cleared; same-host loopback" };
  report.ui = await page.evaluate(() => {
    const { timer, observer, ...data } = window.ngbStreamMetrics; clearInterval(timer); observer.disconnect();
    const sorted = data.gaps.sort((a, b) => a - b); delete data.gaps;
    return { ...data, gapP95Ms: sorted[Math.floor(sorted.length * 0.95)] };
  });
  assert.deepEqual(report.pageErrors, []); assert.equal(report.samplingError, undefined);
  report.checks.push("Complete library parsed, two cells including final tail, UI heartbeat and menu remained active");
  await page.screenshot({ path: join(dir, "completed.png") });
} catch (error) { failure = error; }
clearInterval(progress); clearInterval(sampler);
try { await closeBrowserTestResources({ browser, server }); }
catch (error) { failure = failure ? new AggregateError([failure, error], "Performance and cleanup failed") : error; }
await writeFile(join(dir, "report.json"), JSON.stringify({ ...report, failure: failure?.stack || null }, null, 2));
if (failure) throw failure;
console.log(JSON.stringify({ kind: "liberty-browser-performance", ...report }));
