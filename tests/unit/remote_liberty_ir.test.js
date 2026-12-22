import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { createWorkbenchFiles } from "../../tools/workbench_files.mjs";
import { createLibertyIrPool, libraryInputError } from "../../tools/liberty_ir_job.mjs";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { createBroker, catalogue, parseCommand } from "../../tools/workbench_broker.mjs";
import { classifyFileInput, fileCommandKinds } from "../../src/contracts/file_input.js";
import { checkInputFiles, createRemoteInputSource, requestInputFrame } from "../../src/app/remote_input_source.js";
import { createLibertyLibraryService } from "../../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";

const sample = 'library(corner){cell(__proto__){pin(A){direction:input;}pin(Y){direction:output;function:"!A";timing(){values("98765.4321");}}}}';
const service = () => createLibertyLibraryService({ execute: runCooperativeTask });

test("all file verbs and aliases have a shared input classification policy", () => {
  const commands = catalogue.commands.filter(row => row.inputStart !== undefined);
  assert.deepEqual(commands.map(row => row.name).sort(), Object.keys(fileCommandKinds).sort());
  for (const row of commands) {
    assert.equal(row.inputStart, row.name === "compare design" ? 1 : 0);
    assert.equal(classifyFileInput(row.name, "input.v", ""), fileCommandKinds[row.name] ?? "netlist");
  }
  for (const alias of ["open", "add", "add-timing"])
    assert.equal(parseCommand([alias, "file"]).name, catalogue.aliases[alias]);
  assert.equal(classifyFileInput("files import", "table.csv", "ci,newCiLv\nn1,2"), "level");
  assert.equal(classifyFileInput("files import", "table.csv", "ci,1,2,-1"), "timing");
  assert.throws(() => classifyFileInput("unknown", "file.v", ""));
});

async function fixture(t, { brokenLog = false, wrapFiles = files => files } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ngb-test-ir-"));
  const files = wrapFiles(await createWorkbenchFiles([root], path => basename(path) === "private.lib"));
  const logs = [];
  const broker = createBroker({ files, log: { error(...args) {
    logs.push(args);
    if (brokenLog) throw new Error("log unavailable");
  } } });
  t.after(async () => { broker.close(); await rm(root, { recursive: true, force: true }); });
  const joinPage = (fileIr, resume) => broker.handle({
    version: 1, op: "join", token: broker.pair, fileIr, ...resume
  }, false);
  const page = await joinPage(1);
  const peer = await joinPage(1);
  const send = (op, fields = {}, who = page) => broker.handle({ version: 1, ...who, op, ...fields }, false);
  const command = (argv, who = page) => broker.handle({ version: 1, op: "command", cwd: root, page: who.page, argv }, true);
  async function queue(argv) {
    const accepted = await command(argv);
    assert.equal(accepted.status, "queued", JSON.stringify(accepted));
    const id = accepted.requestId;
    const { job } = await send("poll", { context: { documentVersion: 1 } });
    assert.deepEqual(job.args, []);
    const { files: [file] } = await send("inputs", { id });
    const wire = JSON.stringify({ job, file });
    assert.ok(!wire.includes("98765.4321") && !wire.includes(JSON.stringify(root).slice(1,-1)));
    assert.equal(file.source.version, 1);
    const inputId = file.source.id;
    const pull = (index, who) => send("input-ir", { id, inputId, index }, who);
    const source = createRemoteInputSource(file, id, async fields => {
      const packet = await send("input-ir", fields);
      const json = JSON.stringify(packet);
      assert.equal(json.includes("98765.4321"), false);
      return JSON.parse(json);
    });
    return { id, inputId, source, name: file.name, pull };
  }
  return { root, send, queue, logs, command, joinPage, page, peer };
}

test("server parses gzip after grant, binds the result to a page and retransmits only IR", async t => {
  const f = await fixture(t);
  const bytes = gzipSync(sample);
  await writeFile(join(f.root, "cell.lib.gz"), bytes);
  const { id, inputId, source, name, pull } = await f.queue(["files", "import", "cell.lib.gz"]);
  await assert.rejects(pull(0), { code: "INVALID_STATE" });
  assert.deepEqual(await f.send("grant", { id }), { granted: true });
  assert.deepEqual(await f.send("grant", { id }), { granted: true });
  const retry = ["files", "import", "cell.lib.gz", "--request-id", id];
  assert.equal((await f.command(retry)).status, "executing");
  await assert.rejects(f.command(retry, f.peer), { code: "REQUEST_CONFLICT" });
  await assert.rejects(f.command(["liberty", "load", "cell.lib.gz", "--request-id", id]), { code: "REQUEST_CONFLICT" });
  await assert.rejects(f.send("input-chunk", { id, inputId, offset: 0 }), { code: "INVALID_STATE" });
  await assert.rejects(pull(0, f.peer), { code: "ACCESS_DENIED" });
  await assert.rejects(pull(1), { code: "INVALID_ARGUMENT" });
  const current = await service().importText(null, { source, name });
  const expected = await service().importText(null, { name, source: {
    size: bytes.length, compressed: true, async *open() { yield bytes; }
  } });
  assert.deepEqual(current, expected);
  assert.equal(Object.getPrototypeOf(current.cells), null);
  assert.equal(current.cells.__proto__.pins.Y.function, "!A");
  assert.ok(Object.isFrozen(current.cells.__proto__.pins));
  assert.deepEqual(await pull(0), await pull(0));
  const receipt = await f.send("ack", { id, result: { loaded: true } });
  assert.deepEqual(await f.send("ack", { id, result: { loaded: false } }), receipt);
  assert.deepEqual((await f.command(retry)).result, { loaded: true });
  await assert.rejects(pull(0), { code: "INVALID_STATE" });
  assert.equal(f.logs.length, 0);
});

test("invalid gzip members revoke the result, log once and retain the previous library", async t => {
  const valid = gzipSync(sample);
  for (const bytes of [Buffer.concat([gzipSync(""), valid]), Buffer.concat([valid, gzipSync("/*more*/")]),
    Buffer.concat([valid, Buffer.alloc(1)]), valid.subarray(0, -1)]) {
    const f = await fixture(t);
    const active = service();
    const previous = await active.importText("library(previous){}");
    await writeFile(join(f.root, "bad.lib.gz"), bytes);
    const { id, source, name, pull } = await f.queue(["liberty", "load", "bad.lib.gz"]);
    await f.send("grant", { id });
    await assert.rejects(active.importText(null, { source, name }), error => {
      assert.equal(error.code, "liberty.invalid-gzip");
      assert.match(error.inputDiagnostic.stack, /single_member_gzip\.mjs/);
      assert.doesNotMatch(JSON.stringify(error.inputDiagnostic), /98765\.4321|file:\/\/\//);
      return true;
    });
    await assert.rejects(pull(0), { code: "ACCESS_DENIED" });
    assert.equal(active.read(), previous);
    assert.equal(f.logs.length, 1);
    assert.equal(f.logs[0][0], "workbench.input_failed");
    assert.equal(f.logs[0][2].requestId, id);
  }
});

test("retiring file results on acknowledgement does not shorten ten-minute receipt retention", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "cell.lib"), sample);
  const { id, name, source, pull } = await f.queue(["liberty", "load", "cell.lib"]);
  await f.send("grant", { id });
  await service().importText(null, { source, name });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const receipt = await f.send("ack", { id, result: { loaded: true } });
  await assert.rejects(pull(0), { code: "INVALID_STATE" });
  now += 600000;
  assert.deepEqual(await f.command(["job", "status", id]), receipt);
  now++;
  await assert.rejects(f.command(["job", "status", id]), { code: "REQUEST_EXPIRED" });
});

test("unsupported modes refuse text fallback and inline libraries never enter control payloads", async t => {
  const f = await fixture(t);
  const old = await f.joinPage(undefined);
  assert.equal(f.page.fileInput, "ir-v1");
  assert.equal(old.fileInput, undefined);
  for (const [args, who] of [
    [["liberty", "load", "x.lib"], old], [["design", "open", "x.v"],old], [["files", "import", "x.v"],old]
  ]) assert.equal((await f.command(args, who)).error.code, "UNAVAILABLE");
  const { id, source, name } = await f.queue(["liberty", "load", "--text", sample, "--name", "inline.lib"]);
  await f.send("grant", { id });
  const model = await service().importText(null, { name, source });
  assert.equal(model.cellCount, 1);
  assert.equal(model.sourceName, "inline.lib");
});

test("negotiated IR accepts only versioned descriptors and never falls back to a raw file", () => {
  const source = { kind: "liberty", version: 1, size: 5, id: "r", compressed: false };
  const name = "x.lib";
  for (const protocol of [undefined, "ir-v2"])
    assert.throws(() => checkInputFiles(protocol, [{name, source}]), {code:"UNAVAILABLE"});
  checkInputFiles("ir-v1", [{name, source}]);
  assert.throws(() => checkInputFiles("legacy", [{name, text:"..."}]), {code:"UNAVAILABLE"});
  for (const file of [{name, text:"..."}, {name, source, text:"..."},
    ...[{kind:"other"}, {version:2}, {size:-1}, {id:""}, {text:"..."}, {chunkBytes:10}]
      .map(fields => ({name, source:{...source,...fields}}))])
    assert.throws(() => checkInputFiles("ir-v1", [file]), {code:"INVALID_INPUT_SOURCE"});
});

test("transient frame loss retries only the identical index, aborts and host errors stop immediately", async () => {
  const request = { id:"job", inputId:"file", index:3 };
  const signal = new AbortController();
  const calls = [];
  const retry = async action => requestInputFrame(async fields => {
    calls.push(fields);
    return action();
  }, request, signal.signal, async () => {});
  assert.deepEqual(await retry(() => {
    if (calls.length === 1) throw new TypeError("Lost response");
    if (calls.length === 2) throw new SyntaxError("Truncated JSON");
    return { frame: "ok" };
  }), { frame: "ok" });
  assert.deepEqual(calls, [request, request, request]);
  const failure = Object.assign(new TypeError("Read failed"), {workbenchResponse:true});
  await assert.rejects(retry(() => { throw failure; }), error => error === failure);
  assert.equal(calls.length, 4);
  await assert.rejects(retry(() => { throw new TypeError("Offline"); }), /Offline/);
  assert.equal(calls.length, 7);
  signal.abort();
  await assert.rejects(retry(() => {}), {name:"AbortError"});
  assert.equal(calls.length, 7);
});

test("preflight denial and pre-grant cancellation release every open library without publishing inputs", async t => {
  let open = 0;
  const f = await fixture(t, { wrapFiles: files => ({ ...files, async openSource(path, browser, limits) {
    const source = await files.openSource(path, browser, { ...limits, maxBytes: Buffer.byteLength(sample) });
    ++open;
    return { ...source, close() { --open; return source.close(); } };
  } }) });
  for (const name of ["ok.lib", "private.lib", "large.lib"])
    await writeFile(join(f.root, name), name === "large.lib" ? sample + " " : sample);
  for (const [name, code] of [["private.lib", "ACCESS_DENIED"], ["large.lib", "FILE_LIMIT"]]) {
    const result = await f.send("import", { argv: ["files", "import", "ok.lib", name] });
    assert.equal(result.status, "failed");
    assert.equal(result.error.code, code);
    assert.equal(open, 0);
    assert.equal((await f.send("poll")).job, undefined);
  }
  const { requestId: id } = await f.command(["files", "import", "ok.lib"]);
  assert.equal(open, 1);
  assert.equal((await f.command(["job", "cancel", id])).status, "cancelled");
  assert.equal(open, 0);
  await assert.rejects(f.send("inputs", { id }), { code: "INVALID_STATE" });
  assert.equal(f.logs.length, 2);
});

test("a parser failure revokes one result and preserves its worker diagnostic", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "bad.lib"), "library(bad){");
  const { id, source, name, pull } = await f.queue(["liberty", "load", "bad.lib"]);
  await f.send("grant", { id });
  await assert.rejects(service().importText(null, { source, name }), error => {
    assert.match(error.inputDiagnostic.stack, /ngb:\/src\/parser\/liberty_\w+\.js:\d+:\d+/);
    assert.doesNotMatch(error.inputDiagnostic.stack, /file:\/\/\//);
    return error.message.includes("bad.lib");
  });
  await assert.rejects(pull(0), { code: "ACCESS_DENIED" });
  assert.equal(f.logs.length, 1);
  const [event, cause, details] = f.logs[0];
  assert.equal(event, "workbench.input_failed");
  assert.equal(details.operation, "input-ir");
  assert.equal(details.requestId, id);
  assert.ok(cause.stack.includes(new URL("../../", import.meta.url).href));
});

test("failed logging cannot hide a preflight error or leak a filesystem path", async t => {
  const f = await fixture(t, { brokenLog: true });
  const result = await f.command(["liberty", "load", "missing.lib"]);
  assert.equal(result.error.code, "ENOENT");
  assert.match(result.error.message, /missing\.lib/);
  const invalid = await f.command(["liberty", "load", join(f.root, "bad\0path.lib")]);
  assert.equal(invalid.error.code, "INVALID_ARGUMENT");
  const batch = await f.command(["files", "import", "missing.lib"]);
  assert.equal(batch.status, "queued");
  const { job } = await f.send("poll");
  const { files } = await f.send("inputs", { id: job.id });
  assert.equal(files[0].error.code, "ENOENT");
  assert.deepEqual(f.logs.map(([event]) => event), ["workbench.prepare_failed", "workbench.prepare_failed", "workbench.read_failed"]);
  const details = f.logs.map(([, error]) => [error.message, sanitizeLogDetails(error)]);
  const wire = JSON.stringify([result, invalid, files, details]);
  assert.ok(!wire.includes(JSON.stringify(f.root).slice(1,-1)));
});

test("a bounded diagnostic drops even a truncated native path inside a cause", () => {
  const path = "/private-directory/" + "x".repeat(5000);
  const cause = Object.assign(new Error("open " + path), { path, code: "ENOENT" });
  const error = Object.assign(new Error("File changed", { cause }), { code: "FILE_CHANGED" });
  const { inputDiagnostic } = libraryInputError(error, "changed.lib");
  assert.equal(inputDiagnostic.cause.code, "ENOENT");
  assert.match(inputDiagnostic.cause.message, /changed\.lib/);
  assert.doesNotMatch(JSON.stringify(inputDiagnostic), /private-directory|file:\/\/\//);
  assert.doesNotMatch(JSON.stringify(sanitizeLogDetails(error)), /private-directory|file:\/\/\//);
  assert.equal(cause.message, "open " + path);
});

test("picker selections are page-bound and replacing or cancelling one drops its in-flight result", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "pick.lib"), sample);
  const { entries: [{ handle }] } = await f.send("list");
  const argv = ["files", "import", handle];
  const foreign = await f.send("import", { argv }, f.peer);
  assert.equal(foreign.error.code, "ACCESS_DENIED");
  await assert.rejects(f.send("import", { argv: [...argv, "--page", f.peer.page] }), { code: "ACCESS_DENIED" });
  await assert.rejects(f.send("import", { argv: ["liberty", "load", "--text", sample] }), { code: "ACCESS_DENIED" });
  const { requestId: id } = await f.command(["files", "submit"]);
  assert.equal((await f.send("poll")).job.id, id);
  await f.send("grant", { id });
  async function select() {
    const { files: [file] } = await f.send("picker-files", { id, argv });
    assert.equal(file.name, "pick.lib");
    return () => f.send("input-ir", { id, inputId: file.source.id, index: 0 });
  }
  const before = await select();
  const replacing = assert.rejects(before(), { code: "CANCELLED" });
  const after = await select();
  await replacing;
  await assert.rejects(before(), { code: "ACCESS_DENIED" });
  const cancelling = assert.rejects(after(), { code: "CANCELLED" });
  const receipt = await f.send("ack", { id, error: { code: "CANCELLED", message: "Stopped" } });
  await cancelling;
  assert.equal(receipt.status, "cancelled");
  await assert.rejects(after(), { code: "INVALID_STATE" });
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0][2].page, f.peer.page);
});

test("a stalled pull expires independently of its page and cannot pin or restart a worker", async () => {
  let closed = 0;
  const attach = createLibertyIrPool({ idleMs: 15 });
  const job = attach({
    name: "idle.lib", size: 1, readBytes: () => new Promise(() => {}),
    close() { ++closed; }
  }, "idle", false);
  try {
    const stalled = assert.rejects(job.readFrame(0), { code: "INPUT_EXPIRED" });
    await assert.rejects(job.readFrame(0), { code: "INVALID_STATE" });
    await stalled;
    await assert.rejects(job.readFrame(0), { code: "INPUT_EXPIRED" });
    assert.equal(closed, 1);
  } finally { job.close(); }
  assert.equal(closed, 1);
});

test("an empty block cannot spin a library worker indefinitely", async () => {
  let reads = 0;
  const job = createLibertyIrPool()({
    name: "empty.lib", size: 1, async readBytes() {
      assert.equal(++reads, 1);
      return new Uint8Array();
    }, close() {}
  }, "empty", false);
  try {
    await assert.rejects(async () => {
      while ((await job.readFrame(0)).pending) { /* Wait for the first frame. */ }
    }, { code: "INVALID_INPUT_CHUNK" });
  } finally { job.close(); }
});

test("a reloaded tab invalidates the old connection and cannot adopt a previous worker result", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "old.lib"), sample);
  const { id, inputId, pull } = await f.queue(["files", "import", "old.lib"]);
  await f.send("grant", { id });
  const inFlight = pull(0);
  const next = await f.joinPage(1, { page: f.page.page, resume: f.page.resume, reload: true });
  assert.equal(next.page, f.page.page);
  assert.notEqual(next.connection, f.page.connection);
  await assert.rejects(inFlight, { code: "CANCELLED" });
  assert.equal((await f.send("status", { id }, next)).status, "unknown");
  await assert.rejects(pull(0), { code: "PAGE_UNAVAILABLE" });
  // Same page, expired job. A different page is rejected before the job-state check.
  await assert.rejects(f.send("input-ir", { id, inputId, index: 0 }, next), { code: "INVALID_STATE" });
  await assert.rejects(pull(0, f.peer), { code: "ACCESS_DENIED" });
  assert.deepEqual(await f.send("pulse", {}, f.peer), {});
  assert.equal(f.logs.length, 0);
});

async function writeMany(root) {
  const cells = Array.from({ length: 210 }, (_, index) =>
    `cell(C${index}){pin(A){direction:input;}pin(Z){direction:output;function:"A";}}`);
  await writeFile(join(root, "many.lib"), "library(test){" + cells.join("") + "}");
  return cells.length;
}

test("multiple result frames are replayable without advancing the worker twice", async t => {
  const f = await fixture(t);
  const cellCount = await writeMany(f.root);
  const { id, pull, name, source } = await f.queue(["liberty", "load", "many.lib"]);
  await f.send("grant", { id });
  const received = [];
  const replay = { ...source, async readFrame(index, signal) {
    const packet = await source.readFrame(index, signal);
    if (packet.frame) {
      assert.equal(index, received.length);
      received.push(index);
      assert.deepEqual(await pull(index), packet);
      if (index) await assert.rejects(pull(index - 1), { code: "INVALID_ARGUMENT" });
    }
    return packet;
  } };
  const current = await service().importText(null, { source: replay, name });
  assert.ok(received.length > 1);
  assert.equal(current.cellCount, cellCount);
  assert.equal(current.cells.C209.pins.Z.function, "A");
  await f.send("ack", { id, result: { loaded: true } });
});

test("removing a fully read file before the final frame aborts publication and preserves the old model", async t => {
  const f = await fixture(t, { brokenLog: true });
  await writeMany(f.root);
  const { id, pull, name, source } = await f.queue(["liberty", "load", "many.lib"]);
  await f.send("grant", { id });
  const library = service();
  const old = await library.importText(sample, { name: "before.lib" });
  const changing = { ...source, async readFrame(index, signal) {
    const packet = await source.readFrame(index, signal);
    if (!index && packet.frame) {
      assert.equal(packet.frame.done, false);
      await unlink(join(f.root, name));
    }
    return packet;
  } };
  await assert.rejects(library.importText(null, { source: changing, name }), error => {
    assert.equal(error.code, "FILE_CHANGED");
    assert.equal(error.inputDiagnostic.cause.code, "ENOENT");
    assert.ok(!JSON.stringify(error.inputDiagnostic).includes(JSON.stringify(f.root).slice(1,-1)));
    return true;
  });
  assert.equal(library.read(), old);
  await assert.rejects(pull(0), { code: "ACCESS_DENIED" });
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0][2].code, "FILE_CHANGED");
});

test("mismatched, malformed and unrecognised fields cannot replace a previous attachment", async () => {
  const library = service(), saved = await library.importText(sample, { name: "before.lib" });
  const cell = saved.cells.__proto__;
  const pins = { ...cell.pins, A: { ...cell.pins.A, direction: "bad" } };
  for (const model of [
    { ...saved, sourceName: "other.lib" }, { ...saved, sourceText: sample },
    { ...saved, cells: { __proto__: null, ["__proto__"]: { ...cell, pins } } }
  ]) {
    const frame = [...encodeFileIrFrames(model, { id: "test", kind: "liberty" })][0];
    const source = { id: "test", size: sample.length, compressed: false, readFrame: async () => ({ frame }) };
    await assert.rejects(library.importText(null, { name: "before.lib", source }), { code: "liberty.invalid-model" });
    assert.equal(library.read(), saved);
  }
});
