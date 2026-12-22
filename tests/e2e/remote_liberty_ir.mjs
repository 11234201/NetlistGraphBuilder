// Run on the SSH client against a matching checkout and a prebuilt
// writeLargeLiberty fixture on the server. The source is only ever read.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { createFileIrReader } from "../../src/foundation/file_ir_frames.js";
import { withBrowserTestTimeout } from "./browser_test_session.mjs";

const { NGB_SSH_HOST: host, NGB_REMOTE_ROOT: root, NGB_LIBERTY_STREAM_SOURCE: source } = process.env;
assert.ok(host && !/^[-\s]/.test(host), "Set NGB_SSH_HOST");
assert.ok(root?.startsWith("/"), "Set NGB_REMOTE_ROOT to the absolute server checkout");
assert.ok(source?.startsWith("/") && /\.lib$/i.test(source), "Set NGB_LIBERTY_STREAM_SOURCE to the remote synthetic .lib");
const output = process.env.NGB_LIBERTY_STREAM_OUTPUT || "dc_runs";
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "remote_liberty_ir_"));
const report = { platform: process.platform, ssh: true, phase: "setup", rawRequests: 0, localSourceUploads: 0,
  pageErrors: 0, requests: {}, failures: [] };
const sshOptions = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"];
const quote = arg => "'" + String(arg).replaceAll("'", "'\\''") + "'";
const remote = args => "cd " + quote(root) + " && exec " + args.map(quote).join(" ");
const exec = promisify(execFile);
let browser, server, closed, state, env;
const samples = [], frames = [];
const imports = ["small-A", "small-B", "large-B", "shared-A", "shared-B", "reload-A", "survivor-B"];

// Never copy command lines, SSH output, pairing links or model data into reports.
function failure(error, phase = report.phase) {
  const code = String(error.code || "FAILED");
  report.failures.push({ phase, code: /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "FAILED",
    location: error.stack?.match(/remote_liberty_ir\.mjs:\d+:\d+/)?.[0] });
}
async function ssh(...args) {
  const { stdout } = await exec("ssh", [...sshOptions, host, remote(args)], { windowsHide: true, timeout: 130000 });
  return stdout.trim();
}
async function command(tab, ...args) {
  try {
    return JSON.parse(await ssh(...env, "bash", "ngb", "cmd", "--state-file", state, "--page", tab.id, ...args));
  } catch (error) {
    // Waiting can expire without the server job failing. Never retry the import.
    const receipt = error.stdout && JSON.parse(error.stdout);
    if (receipt?.error?.code === "WAIT_TIMEOUT" && receipt.jobStatus === "executing") return receipt;
    if (receipt?.status === "cancelled" && receipt.error?.code === "CANCELLED") return receipt;
    throw error;
  }
}
async function ok(tab, ...args) {
  const reply = await command(tab, ...args);
  assert.equal(reply.status, "committed");
  assert.equal(reply.page, tab.id);
  return reply.result;
}

function monitor(page, role) {
  page.on("pageerror", () => report.pageErrors++);
  page.on("request", request => {
    if (request.method() !== "POST") return;
    if (request.postData()?.includes("module probe_")) report.localSourceUploads++;
    if (!request.url().endsWith("/__ngb/workbench")) return;
    const { op, id } = request.postDataJSON();
    if (op === "input-chunk") report.rawRequests++;
    if (op !== "input-ir") return;
    samples.push((async () => {
      assert.ok(imports.includes(id) && id.endsWith("-" + role));
      const stats = report.requests[id] ??= { role, calls: 0, pending: 0, frames: 0, responseBodyBytes: 0,
        frameResponseBytes: 0, decodedFrameBytes: 0, completed: false };
      stats.calls++;
      const response = await request.response();
      assert.ok(response?.ok());
      const content = await response.body();
      const { frame, pending } = JSON.parse(content);
      const { responseBodySize } = await request.sizes();
      assert.ok(responseBodySize > 0);
      stats.responseBodyBytes += responseBodySize;
      if (pending) stats.pending++;
      if (frame) {
        stats.frameResponseBytes += responseBodySize;
        stats.decodedFrameBytes += content.byteLength;
        stats.frames++;
        stats.completed ||= frame.done;
        if (id === "large-B") frames.push(frame);
      }
    })().catch(error => failure(error, "measure")));
  });
}

async function openTab(context, url, role, gate, pin, file) {
  const page = await context.newPage();
  monitor(page, role);
  await page.goto(url.href);
  await page.locator("#remotePageLabel").waitFor({ state: "visible" });
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  const tab = { id, page, name: "probe_" + role, instance: "gate_" + role };
  const text = `module ${tab.name}(input a,b,output z); ${gate} ${tab.instance}(.X(a),.Y(b),.${pin}(z)); endmodule`;
  await page.locator("#fileInput").setInputFiles({ name: "same.v", mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.locator(`#schematicMount [data-node-id="cell:${tab.instance}"]`).waitFor({ state: "attached" });
  assert.equal((await ok(tab, "design", "info")).moduleName, tab.name);
  await ok(tab, "--request-id", "small-" + role, "liberty", "load", file);
  await ok(tab, "selection", "set", tab.instance);
  return tab;
}

async function snapshot(tab, file, cells) {
  const { moduleName } = await ok(tab, "design", "info");
  const { selection } = await ok(tab, "selection", "get");
  const status = await ok(tab, "liberty", "status");
  assert.equal(moduleName, tab.name);
  assert.equal(selection?.name, tab.instance);
  assert.equal(status.busy, false);
  assert.equal(status.loaded, Boolean(file));
  assert.equal(status.cellCount, cells);
  assert.equal(status.source, file);
  await tab.page.locator(`#schematicMount [data-node-id="cell:${tab.instance}"].is-selected`).waitFor();
  return { moduleName, selected: selection.name, loaded: status.loaded, cells };
}

// Delay only the application handoff of a fully received real frame. Returning
// it even after abort tests that the importer itself rejects a late result.
async function holdImport(tab, id, file) {
  await tab.page.evaluate(requestId => {
    const send = window.fetch;
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const gate = window.irGate = { release };
    window.fetch = async (url, options) => {
      const packet = url === "/__ngb/workbench" && options?.body && JSON.parse(options.body);
      const response = await send(url, options);
      if (packet?.op === "input-ir" && packet.id === requestId) {
        const read = response.json.bind(response);
        response.json = async () => {
          const value = await read();
          if (value.frame?.done) {
            window.fetch = send;
            gate.connection = packet.connection;
            gate.signal = options.signal;
            await barrier;
          }
          return value;
        };
      }
      return response;
    };
  }, id);
  const reply = await command(tab, "--request-id", id, "--async", "files", "import", file);
  assert.equal(reply.page, tab.id);
  assert.equal(reply.requestId, id);
  await tab.page.waitForFunction(() => Boolean(window.irGate.connection));
  return tab.page.evaluate(() => window.irGate.connection);
}

async function release(tab, cancelled = false) {
  const aborted = await tab.page.evaluate(() => {
    window.irGate.release();
    return window.irGate.signal.aborted;
  });
  assert.equal(aborted, cancelled);
}

// Exercise the service's authenticated input boundary. Neither the request
// identity nor the response body is written to the evidence file.
async function denied(tab, connection, id, expected) {
  const result = await tab.page.evaluate(async request => {
    const response = await fetch("/__ngb/workbench", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(request) });
    const packet = await response.json();
    return { code: packet.error?.code, exposed: response.ok || !!packet.files || !!packet.frame };
  }, { version: 1, op: "inputs", page: tab.id, connection, id });
  assert.deepEqual(result, { code: expected, exposed: false });
  return result.code;
}

async function verifyIsolation(a, b, scratch) {
  report.phase = "overlapping imports";
  const shared = scratch + "/beta.lib.gz";
  const [oldA, liveB] = await Promise.all([holdImport(a, "shared-A", shared), holdImport(b, "shared-B", shared)]);
  assert.notEqual(oldA, liveB);
  const isolation = report.isolation = {};
  isolation.crossRead = await denied(a, oldA, "shared-B", "ACCESS_DENIED");
  assert.equal((await ok(a, "activity", "cancel", "shared-B")).cancelled, false);
  assert.equal((await ok(a, "liberty", "cancel")).cancelled, true);
  await release(a, true);
  const cancelled = await command(a, "job", "wait", "shared-A");
  assert.equal(cancelled.page, a.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.error.code, "CANCELLED");
  assert.deepEqual(await snapshot(a, null, 0), report.final[0]);
  isolation.lateFrameIgnored = true;
  assert.equal((await command(b, "job", "status", "shared-B")).status, "executing");

  report.phase = "reload A while B imports";
  await a.page.reload();
  await a.page.locator("#remotePageLabel").waitFor({ state: "visible" });
  assert.equal(await a.page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page), a.id);
  await release(b);
  const committed = await ok(b, "job", "wait", "shared-B");
  assert.deepEqual(committed.files.map(item => item.status), ["committed"]);
  const [restored, peer] = await Promise.all([snapshot(a, null, 0), snapshot(b, "beta.lib.gz [interface]", 1)]);
  assert.deepEqual(restored, report.final[0]);
  assert.deepEqual(peer, report.before[1]);
  isolation.afterReload = [restored, peer];

  report.phase = "stale connection";
  const newA = await holdImport(a, "reload-A", scratch + "/alpha.lib");
  assert.notEqual(oldA, newA);
  isolation.staleRead = await denied(a, oldA, "reload-A", "PAGE_UNAVAILABLE");
  await release(a);
  await ok(a, "job", "wait", "reload-A");
  assert.deepEqual(await snapshot(a, "alpha.lib", 1), report.before[0]);
  await a.page.close();
  report.phase = "survivor B";
  assert.deepEqual(await ok(b, "job", "status", "shared-B"), committed);
  await ok(b, "--request-id", "survivor-B", "liberty", "load", scratch + "/alpha.lib");
  isolation.survivor = await snapshot(b, "alpha.lib", 1);
}

async function verify(context, url, scratch) {
  report.phase = "small imports";
  const [a, b] = await Promise.all([openTab(context, url, "A", "ODD", "RESULT", scratch + "/alpha.lib"),
    openTab(context, url, "B", "TAIL", "R", scratch + "/beta.lib.gz")]);
  assert.notEqual(a.id, b.id);
  for (const tab of [a, b]) assert.match(tab.id, /^p\d+$/);
  report.pages = { A: a.id, B: b.id };
  const peer = () => snapshot(b, "beta.lib.gz [interface]", 1);
  report.before = await Promise.all([snapshot(a, "alpha.lib", 1), peer()]);
  report.phase = "unload A";
  await ok(a, "liberty", "unload");
  report.after = await Promise.all([snapshot(a, null, 0), peer()]);
  assert.deepEqual(report.after[1], report.before[1]);

  report.phase = "large import B";
  const started = performance.now();
  let receipt = await command(b, "--request-id", "large-B", "liberty", "load", source);
  report.firstWaitMs = Math.round(performance.now() - started);
  assert.equal(receipt.requestId, "large-B");
  report.waitTimeout = receipt.error?.code === "WAIT_TIMEOUT";
  if (report.waitTimeout) receipt = await command(b, "job", "wait", "large-B");
  report.endToEndMs = Math.round(performance.now() - started);
  assert.equal(receipt.status, "committed");
  assert.equal(receipt.requestId, "large-B");
  assert.equal(receipt.page, b.id);
  report.final = await Promise.all([snapshot(a, null, 0), snapshot(b, posix.basename(source) + " [interface]", 2)]);
  assert.deepEqual(report.final[0], report.after[0]);
  await verifyIsolation(a, b, scratch);

  report.phase = "verify frames";
  await Promise.all(samples);
  assert.equal(report.rawRequests, 0);
  assert.equal(report.localSourceUploads, 0);
  for (const name of imports) {
    const stats = report.requests[name];
    assert.ok(stats.completed && stats.frames >= 1 && stats.calls === stats.frames + stats.pending);
  }
  frames.sort((left, right) => left.index - right.index);
  const read = createFileIrReader({ kind: "liberty", id: frames[0].id });
  let model;
  for (const frame of frames) model = read(frame);
  assert.equal(model.sourceProjection.rawBytes, report.sourceBytes);
  assert.deepEqual(Object.keys(model.cells).sort(), ["ODD", "TAIL"]);
  assert.equal(model.cells.TAIL.pins.R.function, "X ^ Y");
  report.tail = { cell: "TAIL", pin: "R", function: model.cells.TAIL.pins.R.function };
  report.retainedBytes = model.sourceProjection.retainedBytes;
}

try {
  const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
  // Generate only small attachments. Keep the input fixture in its original directory.
  const setup = JSON.parse(await ssh("node", "--input-type=module", "-e", `
    import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
    import { gzipSync } from "node:zlib";
    const bytes = (await stat(process.argv[1])).size;
    await mkdir("dc_runs", { recursive: true });
    const scratch = await mkdtemp(process.cwd() + "/dc_runs/remote_liberty_ir_");
    const alpha = 'library(a){cell(ODD){pin(X,Y){direction:input;}pin(RESULT){direction:output;function:"X & Y";}}}';
    const beta = 'library(b){cell(TAIL){pin(X,Y){direction:input;}pin(R){direction:output;function:"X | Y";}}}';
    await writeFile(scratch + "/alpha.lib", alpha, {flag:"wx"});
    await writeFile(scratch + "/beta.lib.gz", gzipSync(beta), {flag:"wx"});
    console.log(JSON.stringify({ node:process.version, scratch, bytes }));`, source));
  assert.ok(setup.bytes > 64 * 1024 ** 2, "Use a large writeLargeLiberty fixture");
  report.node = setup.node;
  report.sourceBytes = setup.bytes;
  const scratch = setup.scratch;
  report.remoteRun = posix.basename(scratch);
  state = scratch + "/state.json";
  env = ["env", "NGB_RUNTIME=node", "NGB_EXPERIMENTAL_LIBERTY_IR=1", "NGB_LOG_DIR=" + scratch + "/logs"];
  const port = randomInt(20000, 31000), local = randomInt(32000, 46000);
  const launch = [...env, "bash", "ngb", "start", "--no-open", "--interactive", "--port", port,
    "--state-file", state, "--browse-root", scratch, "--browse-root", posix.dirname(source)];
  report.phase = "SSH startup";
  server = spawn("ssh", [...sshOptions, "-o", "ExitOnForwardFailure=yes", "-L",
    `127.0.0.1:${local}:127.0.0.1:${port}`, host, remote(launch)], { windowsHide: true });
  server.stderr.resume();
  server.stdin.on("error", error => failure(error, "SSH stdin"));
  closed = once(server, "close");
  const lines = createInterface({ input: server.stdout });
  const [line] = await withBrowserTestTimeout(() => Promise.race([once(lines, "line"), closed]), 18000, "Startup");
  const ready = JSON.parse(line);
  assert.equal(ready.event, "ready");
  const url = new URL(ready.pairUrl);
  url.port = String(local);
  browser = await chromium.launch({ headless:true, executablePath: process.env.NGB_CHROME_BINARY || process.env.NGB_CHROME });
  report.chrome = browser.version();
  const context = await browser.newContext({ viewport:{ width:1600, height:1000 } });
  await verify(context, url, scratch);
} catch (error) {
  failure(error);
} finally {
  await browser?.close().catch(error => failure(error, "close browser"));
  if (server) {
    try {
      if (server.exitCode === null) server.stdin.end("quit\n");
      const [code] = await withBrowserTestTimeout(() => closed, 10000, "SSH shutdown");
      report.sshExit = code;
      assert.equal(code, 0);
      await ssh("test", "!", "-e", state);
    } catch (error) {
      failure(error, "SSH shutdown");
      await ssh(...env, "bash", "ngb", "stop", "--state-file", state)
        .catch(error => failure(error, "stop service"));
      if (server.exitCode === null) server.kill();
    }
  }
  report.phase = report.failures.length || report.pageErrors ? "failed" : "passed";
  await writeFile(join(dir, "report.json"), JSON.stringify(report, null, 2));
  console.log(posix.basename(dir.replaceAll("\\", "/")), JSON.stringify(report));
  if (report.phase !== "passed") process.exitCode = 1;
}
