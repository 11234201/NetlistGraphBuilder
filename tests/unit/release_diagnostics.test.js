import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { collectDiagnostics } from "../../tools/release_diagnostics.mjs";
import { diagnosticMismatch, expectedDiagnostics } from "../../tools/release_diagnostic_policy.mjs";
import { readAdapterRequestFailures } from "../e2e/acceptance_diagnostics.mjs";
import { observeFileIrAcceptance } from "../e2e/file_ir_acceptance.mjs";

test("adapter waits for both complete request records and exposes extras to the strict count", () => {
  const record = (operation, message) => JSON.stringify({ level: "error", details: {
    operation, code: "adapter.failed", error: { name: "ValueError", message, stack: "trace" }
  } }) + "\n";
  const first = record("provider.request", "ordered path") + record("provider.other", "unrelated");
  const second = record("provider.request", "cursor");
  for (let n = 0; n < second.length; n++) {
    assert.equal(readAdapterRequestFailures(first + second.slice(0, n), 2), null);
  }
  const failures = readAdapterRequestFailures(first + second, 2);
  assert.deepEqual(failures.map(row => row.details.error.message), ["ordered path", "cursor"]);
  assert.equal(readAdapterRequestFailures(first + second + second, 2).length, 3);
  assert.throws(() => readAdapterRequestFailures(first + "PRIVATE_NETLIST_SENTINEL\n", 2),
    error => error.code === "malformed-json" && !error.message.includes("PRIVATE_NETLIST_SENTINEL"));
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ngb-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "suite");
  mkdirSync(path);
  writeFileSync(path + ".log", "passed\n");
  return path;
}

test("all three channels retain scope through cleanup and discard payloads", async t => {
  const path = fixture(t);
  const old = process.env.NGB_RELEASE_AUDIT;
  process.env.NGB_RELEASE_AUDIT = path + ".diagnostics.jsonl";
  // Import the observer with a private destination and restore the environment immediately.
  const observer = await import("../e2e/acceptance_diagnostics.mjs?release-test").finally(() => {
    if (old === undefined) delete process.env.NGB_RELEASE_AUDIT;
    else process.env.NGB_RELEASE_AUDIT = old;
  });
  const page = new EventEmitter(), child = { stderr: new PassThrough() };
  page.addInitScript = () => {};
  page.exposeFunction = (name, callback) => { page[name] = callback; };
  await observer.observePage(page, "live");
  observer.observeBackend(child, "owner");
  page.__ngbObserveLog({ level: "info", code: "log.ready" });
  observer.diagnosticStep(page, "busy");
  page.__ngbObserveLog({ level: "warning", code: "provider.busy", error: "secret" });
  observer.diagnosticStep(page, null);
  page.emit("console", { type: () => "warning", text: () => "secret", location: () => ({}) });
  page.emit("pageerror", new Error("secret"));
  page.emit("close");
  observer.diagnosticStep(child, "injection");
  child.stderr.write("ngb.warning operation test code events.disconnected details secret\n");
  observer.diagnosticStep(child, null);
  const closed = once(child.stderr, "end");
  child.stderr.end('{"runtime":"yosys-adapter","event":"adapter.failed","level":"error","message":"secret"}\n');
  await closed;
  const actual = await collectDiagnostics("live_provider", path);
  assert.deepEqual(actual, {
    "backend/runner/info/checked": 1, "backend/owner/info/attached": 1, "backend/owner/info/closed": 1,
    "backend/owner/injection/warning/events.disconnected": 1, "backend/owner/error/adapter.failed": 1,
    "console/live/info/attached": 1, "console/live/info/closed": 1, "console/live/warning/console.warning": 1,
    "console/live/error/pageerror": 1, "process/live/info/log.ready": 1, "process/live/busy/warning/provider.busy": 1
  });
  assert.match(diagnosticMismatch("live_provider", actual), /expected/);
  assert.ok(!JSON.stringify(actual).includes("secret"));
});

test("rotated launcher records count once per original event and runner warnings fail an otherwise normal test", async t => {
  const path = fixture(t);
  const directory = join(path, "logs-elf");
  mkdirSync(directory);
  const row = '{"level":"error","details":{"code":"INVALID_ARGUMENT","message":"secret"}}\n';
  writeFileSync(join(directory, "host.run.jsonl.1"), row);
  writeFileSync(join(directory, "host.run.jsonl"), row + '{"level":"warning","event":"http.response","details":{"status":403}}\n');
  writeFileSync(join(directory, "host.error.jsonl"), row);
  const actual = await collectDiagnostics("remote_protocol", path);
  assert.equal(actual["backend/elf/error/INVALID_ARGUMENT"], 2);
  assert.equal(actual["backend/elf/warning/http.403"], 1);
  assert.equal(actual["backend/elf/info/terminal"], 1);
  assert.ok(!JSON.stringify(actual).includes("secret"));
  const other = fixture(t);
  assert.deepEqual(await collectDiagnostics("native_events", other), expectedDiagnostics("native_events"));
  for (const warning of ["warning: unexpected fallback", "(node:123) [DEP1234] DeprecationWarning: deprecated",
    "runner.py:76: RuntimeWarning: ignored", "1: Warning: duplicate"]) {
    writeFileSync(other + ".log", warning + "\npassed\n");
    assert.match(diagnosticMismatch("native_events", await collectDiagnostics("native_events", other)), /warning\/unstructured/);
  }
});

test("file IR diagnostics scope multiple parallel tabs and launcher files to one host and scenario", async t => {
  const path = fixture(t);
  const old = process.env.NGB_RELEASE_AUDIT;
  process.env.NGB_RELEASE_AUDIT = path + ".diagnostics.jsonl";
  const observer = await import("../e2e/acceptance_diagnostics.mjs?ir-test").finally(() => {
    if (old === undefined) delete process.env.NGB_RELEASE_AUDIT;
    else process.env.NGB_RELEASE_AUDIT = old;
  });
  const context = new EventEmitter();
  context.addInitScript = () => {};
  context.exposeFunction = (name, callback) => { context[name] = callback; };
  await observer.observeContext(context, "python-netlist");
  for (let i = 0; i < 2; i++) {
    const page = new EventEmitter();
    context.emit("page", page);
    context.__ngbObserveLog({level:"info", code:"log.ready"});
    if (i) context.__ngbObserveLog({level:"error", code:"FILE_CHANGED", message:"private"});
    page.emit("close");
  }
  for (const host of ["python", "elf"]) {
    const dir = join(path, "netlist", host, "logs");
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir, "server.run.jsonl"), '{"level":"error","details":{"code":"FILE_CHANGED","message":"private"}}\n');
  }
  const actual = await collectDiagnostics("server_file_ir", path);
  assert.equal(actual["console/python-netlist/info/closed"], 2);
  assert.equal(actual["process/python-netlist/info/log.ready"], 2);
  assert.equal(actual["process/python-netlist/error/FILE_CHANGED"], 1);
  assert.equal(actual["backend/python-netlist/error/FILE_CHANGED"], 1);
  assert.equal(actual["backend/elf-netlist/error/FILE_CHANGED"], 1);
  assert.doesNotMatch(JSON.stringify(actual), /private/);
  assert.match(diagnosticMismatch("server_file_ir", actual), /expected/);
});

test("file IR wire audit separates progress from frames and counts uploads, raw reads and unreadable responses", async t => {
  const path = fixture(t);
  for (const [key,value] of Object.entries({NGB_RELEASE_EVIDENCE:path,
    NGB_RELEASE_COMMIT:"a".repeat(40), NGB_RELEASE_AUDIT:path + ".diagnostics.jsonl"})) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const report = {}, context = new EventEmitter();
  context.addInitScript = context.exposeFunction = context.route = context.unroute = () => {};
  const finish = await observeFileIrAcceptance({context, adapter:"node", scenario:"standard", report});
  const browserFrame = {};
  function post(op, packet, extra = {}) {
    const data = {op, inputId:"private-id", index:0, ...extra};
    const request = {method:() => "POST", url:() => "http://localhost/__ngb/workbench",
      frame:() => browserFrame, postDataJSON:() => data, postData:() => JSON.stringify(data)};
    context.emit("request", request);
    context.emit("response", { request:() => request, body:async () => Buffer.from(JSON.stringify(packet)) });
  }
  post("input-chunk", {}, {text:"private_local_comment_351"});
  post("inputs", {files:[{text:"private-source"}]});
  post("input-ir", {pending:true, progress:{phase:"read"}});
  post("input-ir", {frame:{version:1, kind:"liberty", done:true, tokens:[1], index:0, id:"private-id"}}, {id:"shared-A"});
  post("restore-ir", {error:{code:"FILE_CHANGED"}});
  post("startup-ir", {frame:{index:20}});
  post("input-ir", undefined);
  await finish();
  const ir = report.ir;
  assert.deepEqual([ir.rawRequests, ir.leaked, ir.uploads, ir.unreadable, ir.cancelledFrames], [1,1,1,2,1]);
  assert.deepEqual(ir.channels, {"input-ir":1, "restore-ir":0, "startup-ir":0});
  assert.deepEqual(ir.completed, {liberty:1});
  assert.ok(ir.bytes > 0);
  assert.doesNotMatch(JSON.stringify(report), /private|shared-A/);
});

test("malformed evidence fails closed without disclosing its content", async t => {
  const path = fixture(t);
  for (const line of ['{"value":"secret"', '{"level":"warning","source":"process","scope":"live","code":"secret value"}']) {
    writeFileSync(path + ".diagnostics.jsonl", line);
    await assert.rejects(collectDiagnostics("live_provider", path), error =>
      error.code === "release.invalid-diagnostic" && !error.message.includes("secret"));
  }
});
