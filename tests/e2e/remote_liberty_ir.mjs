// Run on the SSH client against a matching checkout and a prebuilt
// writeLargeLiberty fixture on the server. The source is only ever read.
// NGB_ADAPTERS defaults to node. For node,python,elf use server paths for
// NGB_FILE_IR_RUNTIME (optional packaged parser override) and NGB_NATIVE_BINARY.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { createFileIrReader } from "../../src/foundation/file_ir_frames.js";
import { withBrowserTestTimeout } from "./browser_test_session.mjs";
import { verifyNetlistPages } from "./netlist_ir_pages.mjs";
import { prepareAttachmentFiles, verifyAttachmentPages } from "./attachment_ir_pages.mjs";

const { NGB_SSH_HOST: host, NGB_REMOTE_ROOT: root, NGB_LIBERTY_STREAM_SOURCE: source } = process.env;
const attachments = process.env.NGB_TEST_ATTACHMENT_IR === "1";
const dense = process.env.NGB_TEST_DENSE_IR === "1";
assert.ok(host && !/^[-\s]/.test(host), "Set NGB_SSH_HOST");
assert.ok(root?.startsWith("/"), "Set NGB_REMOTE_ROOT to the absolute server checkout");
const needsLibrary = !dense && !attachments && process.env.NGB_TEST_NETLIST_IR !== "1" && process.env.NGB_TEST_AIG_IR !== "1";
if (needsLibrary) assert.ok(source?.startsWith("/") && /\.lib$/i.test(source), "Set NGB_LIBERTY_STREAM_SOURCE to the remote synthetic .lib");
const output = process.env.NGB_LIBERTY_STREAM_OUTPUT || "dc_runs";
await mkdir(output, { recursive: true });
const adapters = (process.env.NGB_ADAPTERS || "node").split(",").map(value => value.trim());
assert.ok(adapters.every(adapter => ["node", "python", "elf"].includes(adapter)), "Use node, python or elf");
const sshOptions = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"];
const quote = arg => "'" + String(arg).replaceAll("'", "'\\''") + "'";
const remote = args => "cd " + quote(root) + " && exec " + args.map(quote).join(" ");
const exec = promisify(execFile);
const imports = ["small-A", "small-B", "picker-A", "large-B", "shared-A", "shared-B", "reload-A", "survivor-B"];
const allRoutes = process.env.NGB_TEST_LIBERTY_ROUTES === "1";
const largeInputs = allRoutes ? ["large-B", "batch-B", "picker-B"] : ["large-B"];
imports.push(...largeInputs.slice(1));
// One adapter at a time. Drain every browser observer and close its SSH
// process before measuring the next adapter against the same source.
let report, state, launcher, samples, frames;

// Never copy command lines, SSH output, pairing links or model data into reports.
function failure(error, phase = report.phase) {
  const code = String(error.code || "FAILED");
  report.failures.push({ phase, code: /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "FAILED",
    location: error.stack?.match(/(?:remote_liberty_ir|remote_dense_ir|netlist_ir_pages|attachment_ir_pages|aig_ir_pages)\.mjs:\d+:\d+/)?.[0] });
}
async function ssh(...args) {
  const { stdout } = await exec("ssh", [...sshOptions, host, remote(args)], { windowsHide: true, timeout: 130000 });
  return stdout.trim();
}
async function command(tab, ...args) {
  try {
    return JSON.parse(await ssh(...launcher, "cmd", "--state-file", state, "--page", tab.id, ...args));
  } catch (error) {
    // Waiting can expire without the server job failing. Never retry the import.
    const receipt = error.stdout && JSON.parse(error.stdout);
    if (receipt?.error?.code === "WAIT_TIMEOUT" && receipt.jobStatus === "executing") return receipt;
    if (receipt?.status === "cancelled" && receipt.error?.code === "CANCELLED") return receipt;
    if (receipt?.requestId === "bad-A" && receipt.status === "failed") return receipt;
    if (!needsLibrary && ["failed", "partial"].includes(receipt?.status)) return receipt;
    if (receipt?.error?.code) throw Object.assign(new Error("Command failed"), { code: receipt.error.code });
    throw error;
  }
}
async function ok(tab, ...args) {
  const reply = await command(tab, ...args);
  assert.equal(reply.status, "committed");
  assert.equal(reply.page, tab.id);
  return reply.result;
}

function monitor(page, role, picker) {
  page.on("pageerror", () => report.pageErrors++);
  page.on("request", request => {
    if (request.method() !== "POST") return;
    if (request.postData()?.includes("module probe_")) report.localSourceUploads++;
    if (!request.url().endsWith("/__ngb/workbench")) return;
    const { op, id: requestId } = request.postDataJSON();
    if (op === "input-chunk") report.rawRequests++;
    if (op !== "input-ir") return;
    samples.push((async () => {
      // A menu request gets an opaque ID. Record only the stable test label.
      if (picker.active) {
        picker.id ??= requestId;
        assert.equal(requestId, picker.id);
      }
      const id = picker.active ? "picker-" + role : requestId;
      assert.ok((imports.includes(id) || id === "bad-A") && id.endsWith("-" + role));
      const stats = report.requests[id] ??= { role, calls: 0, pending: 0, frames: 0, responseBodyBytes: 0,
        frameResponseBytes: 0, decodedFrameBytes: 0, completed: false };
      stats.calls++;
      const response = await request.response();
      assert.ok(response);
      const content = await response.body();
      const { frame, pending, error } = JSON.parse(content);
      const { responseBodySize } = await request.sizes();
      assert.ok(responseBodySize > 0);
      stats.responseBodyBytes += responseBodySize;
      if (id === "bad-A" && !response.ok()) {
        assert.equal(error?.code, "liberty.syntax-error");
        assert.ok(!frame && !pending);
        stats.failure = error.code;
        return;
      }
      assert.ok(response.ok());
      if (pending) stats.pending++;
      if (frame) {
        stats.frameResponseBytes += responseBodySize;
        stats.decodedFrameBytes += content.byteLength;
        stats.frames++;
        stats.completed ||= frame.done;
        if (largeInputs.includes(id)) frames.get(id).push(frame);
      }
    })().catch(error => failure(error, "measure")));
  });
}

async function openTab(context, url, role, gate, pin, file) {
  const page = await context.newPage();
  const picker = {};
  monitor(page, role, picker);
  await page.goto(url.href);
  await page.locator("#remotePageLabel").waitFor({ state: "visible" });
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  const tab = { id, page, picker, name: "probe_" + role, instance: "gate_" + role };
  const text = `module ${tab.name}(input a,b,output z); ${gate} ${tab.instance}(.X(a),.Y(b),.${pin}(z)); endmodule`;
  await page.locator("#fileInput").setInputFiles({ name: "same.v", mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.locator(`#schematicMount [data-node-id="cell:${tab.instance}"]`).waitFor({ state: "attached" });
  assert.equal((await ok(tab, "design", "info")).moduleName, tab.name);
  const verb = role === "A" ? ["liberty", "load"] : ["files", "import"];
  await ok(tab, "--request-id", "small-" + role, ...verb, file);
  await ok(tab, "selection", "set", tab.instance);
  return tab;
}

async function openFromServer({ page, id, picker }, large = false) {
  report.phase = "Open from server";
  const button = page.locator("#serverFiles");
  for (const menu of await button.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(item => item.open)) await menu.locator(":scope > summary").click();
  }
  await button.click();
  const dialog = page.locator("dialog[open]").filter({ has: page.locator("[data-action]") });
  if (large) await dialog.locator("[data-roots]").selectOption(posix.dirname(source));
  await dialog.getByLabel(large ? posix.basename(source) : "alpha.lib", { exact: true }).check();
  picker.active = true;
  const started = performance.now();
  const [response] = await Promise.all([
    page.waitForResponse(reply => reply.url().endsWith("/__ngb/workbench") &&
      reply.request().method() === "POST" && reply.request().postDataJSON().op === "import"),
    dialog.locator("[data-submit]").click()
  ]);
  const { argv } = response.request().postDataJSON();
  assert.deepEqual(argv.slice(0, 2), ["files", "import"]);
  assert.match(argv[2], /^ngb-file:/);
  const accepted = await response.json();
  assert.equal(accepted.page, id);
  await dialog.waitFor({ state: "hidden" });
  picker.active = false;
  assert.ok(picker.id && picker.id === accepted.requestId);
  return Math.round(performance.now() - started);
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

async function records(tab) {
  const [download] = await Promise.all([tab.page.waitForEvent("download"), ok(tab, "log", "export", "--download")]);
  try {
    const data = await readFile(await download.path(), "utf8");
    return data.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
  } finally { await download.delete(); }
}

async function diagnostics(a, b, scratch) {
  report.phase = "malformed library";
  const failed = await command(a, "--request-id", "bad-A", "liberty", "load", scratch + "/invalid.lib");
  assert.equal(failed.status, "failed");
  assert.equal(failed.page, a.id);
  const [first, peer] = await Promise.all([records(a), records(b)]);
  const errors = first.filter(row => row.level === "error" && row.details?.requestId === "bad-A");
  assert.equal(errors.length, 1);
  assert.ok(!peer.some(row => row.details?.requestId === "bad-A"));
  const [{ details, sequence }] = errors;
  assert.equal(details.page, a.id);
  assert.equal(details.moduleName, a.name);
  assert.equal(details.result, "previous-library-retained");
  assert.equal(details.code, "liberty.syntax-error");
  assert.deepEqual([details.error.line, details.error.column], [2, 9]);
  assert.match(details.error.stack, /liberty_lexer\.js:[1-9]\d*:[1-9]\d*/);
  assert.ok(!JSON.stringify(details).includes(root) && !/file:\/\/\//i.test(details.error.stack));
  await ok(a, "log", "detail", String(sequence));
  const displayed = await a.page.locator("[data-log-sequence='" + sequence + "'] details[open] pre").innerText();
  assert.deepEqual(JSON.parse(displayed).error, details.error);
  await ok(a, "ui", "panel", "log", "close");
  report.diagnostic = { code: details.code, line: 2, column: 9, jsonlErrors: errors.length, detailMatched: true };
  assert.deepEqual(await Promise.all([snapshot(a, "alpha.lib", 1), snapshot(b, "beta.lib.gz [interface]", 1)]),
    report.before);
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

  report.phase = "disconnect A while B imports";
  // Explicitly invalidate A before reloading. A reload alone can race the
  // unload beacon and never exercise a server-observed disconnect.
  const left = await a.page.evaluate(async identity => {
    const response = await fetch("/__ngb/workbench", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, op: "leave", ...identity }) });
    return response.ok;
  }, { page: a.id, connection: oldA });
  assert.equal(left, true);
  const { status, result: online } = await command(b, "page", "list");
  assert.equal(status, "committed");
  assert.ok(online.some(item => item.id === b.id) && !online.some(item => item.id === a.id));
  isolation.disconnected = true;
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
  await diagnostics(a, b, scratch);
  report.phase = "unload A";
  await ok(a, "liberty", "unload");
  report.after = await Promise.all([snapshot(a, null, 0), peer()]);
  assert.deepEqual(report.after[1], report.before[1]);
  await openFromServer(a);
  report.picker = await Promise.all([snapshot(a, "alpha.lib", 1), peer()]);
  assert.deepEqual(report.picker, report.before);
  await ok(a, "liberty", "unload");

  report.phase = "large import B";
  const started = performance.now();
  let receipt = await command(b, "--request-id", "large-B", "liberty", "load", source);
  report.firstWaitMs = Math.round(performance.now() - started);
  assert.equal(receipt.requestId, "large-B");
  report.waitTimeout = receipt.error?.code === "WAIT_TIMEOUT";
  for (let waits = 0; receipt.error?.code === "WAIT_TIMEOUT" && waits < 3; waits++) {
    assert.equal(receipt.jobStatus, "executing");
    receipt = await command(b, "job", "wait", "large-B");
  }
  report.endToEndMs = Math.round(performance.now() - started);
  assert.equal(receipt.status, "committed");
  assert.equal(receipt.requestId, "large-B");
  assert.equal(receipt.page, b.id);
  report.final = await Promise.all([snapshot(a, null, 0), snapshot(b, posix.basename(source) + " [interface]", 2)]);
  assert.deepEqual(report.final[0], report.after[0]);
  if (allRoutes) {
    const verifyPair = async () => assert.deepEqual(await Promise.all([
      snapshot(a, null, 0), snapshot(b, posix.basename(source) + " [interface]", 2)
    ]), report.final);
    report.phase = "files import with short wait";
    await ok(b, "liberty", "unload");
    const start = performance.now();
    const waiting = await command(b, "--request-id", "batch-B", "--timeout", "1000", "files", "import", source);
    assert.equal(waiting.error?.code, "WAIT_TIMEOUT");
    assert.equal(waiting.jobStatus, "executing");
    assert.equal(waiting.requestId, "batch-B");
    report.batchWaitMs = Math.round(performance.now() - start);
    const result = await ok(b, "job", "wait", waiting.requestId);
    report.batchMs = Math.round(performance.now() - start);
    assert.deepEqual(result.files.map(file => file.status), ["committed"]);
    await verifyPair();
    await ok(b, "liberty", "unload");
    report.pickerMs = await openFromServer(b, true);
    await verifyPair();
  }
  await verifyIsolation(a, b, scratch);

  report.phase = "verify frames";
  await Promise.all(samples);
  assert.equal(report.rawRequests, 0);
  assert.equal(report.localSourceUploads, 0);
  assert.equal(report.requests["bad-A"]?.failure, "liberty.syntax-error");
  for (const name of imports) {
    const stats = report.requests[name];
    assert.ok(stats.completed && stats.frames >= 1 && stats.calls === stats.frames + stats.pending);
  }
  for (const input of largeInputs) verifyModel(frames.get(input).sort((left, right) => left.index - right.index));
}

function verifyModel(frames) {
  const read = createFileIrReader({ kind: "liberty", id: frames[0].id });
  let model;
  for (const frame of frames) model = read(frame);
  assert.equal(model.sourceProjection.rawBytes, report.sourceBytes);
  assert.deepEqual(Object.keys(model.cells).sort(), ["ODD", "TAIL"]);
  assert.equal(model.cells.TAIL.pins.R.function, "X ^ Y");
  report.tail = { cell: "TAIL", pin: "R", function: model.cells.TAIL.pins.R.function };
  report.retainedBytes = model.sourceProjection.retainedBytes;
}

async function prepare(adapter) {
  // The ELF and Python tests need no server-side Node, including fixture setup.
  const [scratch, size] = (await ssh("bash", "-ec", `
    mkdir -p dc_runs
    scratch=$(mktemp -d "$PWD/dc_runs/remote_liberty_ir_XXXXXX")
    echo "$scratch"
    if [ -z "$1" ]; then exit 0; fi
    printf '%s' 'library(a){cell(ODD){pin(X,Y){direction:input;}pin(RESULT){direction:output;function:"X & Y";}}}' > "$scratch/alpha.lib"
    printf '%s' 'library(b){cell(TAIL){pin(X,Y){direction:input;}pin(R){direction:output;function:"X | Y";}}}' | gzip -c > "$scratch/beta.lib.gz"
    printf '%s\\n' 'library(t){cell(C){pin(Y){direction:output' 'function:"A";}}}' > "$scratch/invalid.lib"
    stat -c %s -- "$1"`, "fixture", needsLibrary ? source : "")).split(/\r?\n/);
  if (needsLibrary) {
    report.sourceBytes = Number(size);
    assert.ok(report.sourceBytes > 64 * 1024 ** 2, "Use a large writeLargeLiberty fixture");
  }
  assert.match(posix.basename(scratch), /^remote_liberty_ir_[A-Za-z0-9]{6}$/);
  report.remoteRun = posix.basename(scratch);
  state = scratch + "/state.json";
  launcher = ["env", "NGB_LOG_DIR=" + scratch + "/logs"];
  if (adapter === "elf") {
    const binary = process.env.NGB_NATIVE_BINARY || root + "/build/native/ngb";
    assert.ok(binary.startsWith("/"));
    await ssh("cp", "--", binary, scratch + "/ngb");
    launcher.push(scratch + "/ngb");
  } else {
    if (adapter === "python" && process.env.NGB_FILE_IR_RUNTIME) {
      assert.ok(process.env.NGB_FILE_IR_RUNTIME.startsWith("/"));
      launcher.push("NGB_FILE_IR_RUNTIME=" + process.env.NGB_FILE_IR_RUNTIME);
    }
    if (adapter === "node") {
      const version = await ssh("node", "--version");
      assert.match(version, /^v\d+\.\d+\.\d+$/);
      report.node = version;
    } else launcher.push("PYTHONDONTWRITEBYTECODE=1");
    launcher.push("NGB_RUNTIME=" + adapter, "bash", "ngb");
  }
  return scratch;
}

async function run(adapter) {
  const dir = await mkdtemp(join(output, "remote_liberty_ir_"));
  report = { adapter, platform: process.platform, ssh: true, phase: "setup", rawRequests: 0, localSourceUploads: 0,
    pageErrors: 0, requests: {}, failures: [] };
  samples = [];
  frames = new Map(largeInputs.map(id => [id, []]));
  let browser, server, closed;
  try {
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
    const scratch = await prepare(adapter);
    async function put(name, text) {
      const file = posix.join(scratch, name);
      await ssh("bash", "-ec", 'printf "%s" "$1" > "$2"', "fixture", text, file);
      return file;
    }
    const files = attachments && await prepareAttachmentFiles(put);
    const port = randomInt(20000, 31000), local = randomInt(32000, 46000);
    const launch = [...launcher, "start", "--no-open", "--no-interactive", "--port", port,
      "--state-file", state, "--browse-root", scratch, ...(attachments ? files.args : needsLibrary ? ["--browse-root", posix.dirname(source)] : [])];
    report.phase = "SSH startup";
    server = spawn("ssh", [...sshOptions, "-o", "ExitOnForwardFailure=yes", "-L",
      `127.0.0.1:${local}:127.0.0.1:${port}`, host, remote(launch)], { windowsHide: true });
    server.stderr.resume();
    server.stdin.end();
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
    if (attachments) {
      const plain = new URL(ready.url);
      plain.port = String(local);
      await verifyAttachmentPages({context, url:plain.href, pairUrl:url.href, report, command, files});
    } else if (dense) {
      const {verifyDenseInputs} = await import("./remote_dense_ir.mjs");
      await verifyDenseInputs({context, url:url.href, command, report, scratch, ssh});
    } else if (process.env.NGB_TEST_AIG_IR === "1") {
      const {verifyAigPages} = await import("./aig_ir_pages.mjs");
      await verifyAigPages({context, url:url.href, report, command, put});
    } else if (process.env.NGB_TEST_NETLIST_IR === "1") {
      await verifyNetlistPages({context, url:url.href, report, command, put});
    } else await verify(context, url, scratch);
  } catch (error) {
    failure(error);
  } finally {
    await browser?.close().catch(error => failure(error, "close browser"));
    await Promise.all(samples);
    if (server) {
      try {
        await ssh(...launcher, "stop", "--state-file", state);
        const [code] = await withBrowserTestTimeout(() => closed, 10000, "SSH shutdown");
        report.sshExit = code;
        assert.equal(code, 0);
        await ssh("test", "!", "-e", state);
      } catch (error) {
        failure(error, "SSH shutdown");
        await ssh(...launcher, "stop", "--state-file", state)
          .catch(error => failure(error, "stop service"));
        if (server.exitCode === null) server.kill();
      }
    }
    report.phase = report.failures.length || report.pageErrors ? "failed" : "passed";
    await writeFile(join(dir, "report.json"), JSON.stringify(report, null, 2));
    console.log(posix.basename(dir.replaceAll("\\", "/")), JSON.stringify(report));
    if (report.phase !== "passed") process.exitCode = 1;
  }
}

for (const adapter of adapters) await run(adapter);
