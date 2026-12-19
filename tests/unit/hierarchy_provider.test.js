import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHierarchyProvider } from "../../tools/hierarchy_provider.mjs";
import { startGateIndex } from "../../tools/hierarchy_index.mjs";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";

const token = "private-hierarchy-test";
const scope = { designId: "small chip", rootModuleName: "chip", revision: 1 };
const occurrence = { ...scope, moduleName: "part", occurrencePath: ["u0"] };
const timing = { ...occurrence, scope: "occurrence", corner: "typical", mode: "setup" };

async function open(t, { invalid, timingFactory, earlyListen, indexFactory, notify } = {}) {
  const temp = await mkdtemp(join(tmpdir(), "ngb-service-"));
  let provider;
  t.after(async () => {
    await provider?.close();
    await rm(temp, { recursive: true, force: true });
  });
  const netlist = join(temp, "small chip.v"), liberty = join(temp, "cells.lib");
  await writeFile(netlist, [
    "module chip();", "  part u0 (.A(a), .Y(m));", "  part u1 (.A(m), .Y(z));", "endmodule",
    "module part(A, Y);", "input A;", "output Y;",
    invalid ? "BUF b (.A(A), .A(private_input));" : "BUF b (.A(A), .Z(Y));", "endmodule"
  ].join("\n"));
  await writeFile(liberty, "cell(BUF) { pin(A) { direction : input; } pin(Z) { direction : output; } }");
  const events = [], errors = [];
  const log = { error(event, error, details) { errors.push({ event, error, details }); throw new Error("broken sink"); } };
  provider = await createHierarchyProvider({ temp, token, netlist, top: "chip", liberty, log, earlyListen, indexFactory,
    sdc: timingFactory && "constraints.sdc", timingFactory, notify(status) { events.push(status); notify?.(status); } });
  return { provider, temp, events, errors, ...connect(provider.port) };
}

function connect(port) {
  const base = "http://127.0.0.1:" + port;
  const headers = { authorization: "Bearer " + token };
  let serial = 0;
  async function rpc(method, params = {}) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params });
    const response = await fetch(base + "/rpc", { method: "POST", headers, body });
    assert.equal(response.status, 200);
    return response.json();
  }
  return { base, headers, rpc };
}

test("desktop startup authenticates while indexing, bounds a slow handshake and cancels only its own request", async t => {
  const listening = Promise.withResolvers(), release = Promise.withResolvers();
  let requested;
  const opened = open(t, { earlyListen: true,
    notify({ phase, port }) { if (phase === "listening") listening.resolve(port); },
    indexFactory(inputs) {
      const index = startGateIndex(inputs);
      const held = release.promise.then(() => index.directory);
      return { ...index, get directory() { requested?.(); return held; } };
    }
  });
  try {
    const { base, rpc } = connect(await listening.promise);
    assert.equal((await fetch(base + "/events")).status, 401);
    async function handshake() {
      const started = Promise.withResolvers();
      requested = started.resolve;
      const response = rpc("provider.getCapabilities");
      await started.promise;
      return { response };
    }
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const slow = await handshake();
    t.mock.timers.tick(10000);
    t.mock.timers.reset();
    assert.deepEqual((await slow.response).error.data, { code: "PROVIDER_BUSY", retryAfterMs: 250 });
    const cancelled = await handshake();
    const pending = await handshake();
    assert.deepEqual((await rpc("design.cancelRequest", { requestId: 2 })).result, { cancelled: true });
    assert.equal((await cancelled.response).error.data.code, "CANCELLED");
    release.resolve();
    assert.ok((await pending.response).result.capabilities.includes("lazyModuleGraph"));
    const { errors, events, provider } = await opened;
    await provider.ready;
    assert.deepEqual(events.map(row => row.phase), ["listening", "directory", "indexed", "ready"]);
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await opened;
  }
});

test("raw Verilog starts a scoped directory and a complete index without a manifest or prebuilt database", async t => {
  const { provider, temp, events, errors, base, rpc } = await open(t);
  assert.equal((await fetch(base + "/events")).status, 401);
  const caps = (await rpc("provider.getCapabilities")).result.capabilities;
  assert.ok(caps.includes("lazyModuleGraph") && !caps.includes("timing"));
  const graph = await rpc("design.getModuleGraph", { ...scope, occurrencePath: [], moduleName: "chip", includeLeafCells: false });
  assert.deepEqual(graph.result.cells.map(cell => cell.canonicalId), ["u0", "u1"]);
  assert.deepEqual(graph.result.cells[0].pins.map(pin => pin.direction), ["input", "output"]);
  const full = await rpc("design.getModuleGraph", { ...occurrence, includeLeafCells: true });
  assert.equal(full.result.cells[0].canonicalId, "b");
  assert.deepEqual(full.result.occurrencePath, ["u0"]);
  assert.equal((await provider.ready).expandedCells, 2);
  assert.deepEqual(events.map(event => event.phase), ["directory", "indexed", "ready"]);
  assert.ok(events[0].directoryMs <= events[1].indexMs && events[1].indexMs <= events[2].readyMs);
  assert.deepEqual(errors, []);
  await provider.close();
  assert.deepEqual((await readdir(temp)).sort(), ["cells.lib", "small chip.v"]);
});

test("pending STA is empty, sends a ready event and validates the occurrence before any timing query", async t => {
  const prepared = Promise.withResolvers();
  let queries = 0, closed = false;
  t.after(() => prepared.resolve());
  const { provider, base, headers, rpc, errors } = await open(t, { async timingFactory({ indexReady }) {
    const index = await indexReady;
    await prepared.promise;
    return { info: { netlistSha256: index.sha256 }, close() { closed = true; }, dispatch(params) {
      queries++;
      const { revision, scope, ...binding } = params;
      return { ...binding, sourceRevision: revision, unit: "ns", staRunId: "run", records: [], paths: [] };
    } };
  } });
  const stream = (await fetch(base + "/events", { headers, signal: AbortSignal.timeout(5000) })).body.getReader();
  const pending = (await rpc("timing.getOverlay", timing)).result;
  assert.equal(pending.staRunId, "pending");
  assert.deepEqual(pending.records, []);
  prepared.resolve();
  await provider.ready;
  let messages = "";
  while (!messages.split("\n\n").some(frame => frame.includes('"state":"idle"') && frame.includes('"hierarchy.timing"')))
    messages += Buffer.from((await stream.read()).value);
  await stream.cancel();
  const rows = messages.split("\n").filter(row => row.startsWith("data: ")).map(row => JSON.parse(row.slice(6)));
  assert.deepEqual(rows.filter(row => row.operation === "hierarchy.timing").map(row => row.state), ["busy", "idle"]);
  assert.equal((await rpc("timing.getOverlay", timing)).result.staRunId, "run");
  const wrong = await rpc("timing.getOverlay", { ...timing, occurrencePath: ["not-a-child"] });
  assert.equal(wrong.error.data.code, "OBJECT_NOT_FOUND");
  assert.equal(queries, 1);
  assert.equal(errors[0].details.providerMethod, "timing.getOverlay");
  await provider.close();
  assert.ok(closed);
});

test("index failure preserves the real hierarchy and logs one bounded Python stack without source", async t => {
  const { provider, rpc, events, errors } = await open(t, { invalid: true });
  await assert.rejects(provider.ready, { code: "hierarchy.index-failed" });
  assert.equal(events.at(-1).phase, "failed");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].details.operation, "hierarchy.index");
  assert.ok(errors[0].error.cause.stack.some(frame => frame.function === "index_netlist"));
  assert.equal(errors[0].error.cause.code, "hierarchy.index-failed");
  const graph = await rpc("design.getModuleGraph", { ...occurrence, includeLeafCells: true });
  assert.equal(graph.error.data.code, "PROVIDER_UNREACHABLE");
  assert.equal(errors[1].details.error.cause, errors[0].error);
  assert.equal(errors[1].details.requestId, graph.id);
  assert.doesNotMatch(JSON.stringify(sanitizeLogDetails(errors)), /private_input|private-hierarchy-test/);
  const page = await rpc("design.getHierarchy", { ...scope, parentOccurrencePath: [], depth: 1, limit: 10, cursor: null });
  assert.equal(page.result.nodes.length, 2);
});

test("a stale timing run cannot publish a successful result for a different netlist", async t => {
  const { provider, errors, events, rpc } = await open(t, {
    timingFactory: () => ({ info: { netlistSha256: "wrong" }, close() {} })
  });
  await assert.rejects(provider.ready, { code: "hierarchy.sta-mismatch" });
  assert.equal(errors[0].details.operation, "hierarchy.timing");
  assert.equal(events.at(-1).phase, "failed");
  assert.equal((await rpc("timing.getOverlay", timing)).error.data.code, "PROVIDER_UNREACHABLE");
  assert.equal(errors[1].error.cause, errors[0].error);
});

test("STA failure is visible before the full index opens and its later success cannot replace the failure", async t => {
  const gate = Promise.withResolvers();
  const cause = Object.assign(new Error("native failure " + token), { code: "WORKER_EXIT" });
  const failure = Object.assign(new Error("OpenSTA failed", { cause }), { code: "PROVIDER_UNREACHABLE" });
  const { provider, rpc, errors, events, base, headers } = await open(t, {
    indexFactory(inputs) {
      const job = startGateIndex(inputs);
      return { ...job, indexed: Promise.all([job.indexed, gate.promise]).then(([index]) => index) };
    },
    timingFactory() { throw failure; }
  });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.at(-1).phase, "failed");
    await assert.rejects(provider.ready, error => error === failure);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].details.operation, "hierarchy.timing");
    assert.equal(errors[0].details.error, failure);
    const stream = (await fetch(base + "/events", { headers, signal: AbortSignal.timeout(5000) })).body.getReader();
    let messages = "";
    while (!messages.includes('"hierarchy.timing.failed"')) messages += Buffer.from((await stream.read()).value);
    await stream.cancel();
    assert.match(messages, /"hierarchy.index".*"busy"/);
    assert.equal((await rpc("timing.getOverlay", timing)).error.data.code, "PROVIDER_UNREACHABLE");
    const detail = sanitizeLogDetails(errors[1].details);
    assert.equal(detail.error.cause.name, "Error");
    assert.equal(detail.error.cause.cause.code, "WORKER_EXIT");
    assert.match(detail.error.cause.cause.message, /native failure/);
    assert.ok(detail.error.cause.stack && detail.error.cause.cause.stack);
    assert.doesNotMatch(JSON.stringify([detail, messages, events]), /private-hierarchy-test/);
  } finally { gate.resolve(); }
  const graph = await rpc("design.getModuleGraph", { ...occurrence, includeLeafCells: true });
  assert.equal(graph.result.cells[0].canonicalId, "b");
  assert.deepEqual(events.map(event => event.phase), ["directory", "failed"]);
});

test("invalid requests keep the RPC identity and never quote the malformed payload in diagnostics", async t => {
  const { provider, rpc, errors, base, headers } = await open(t);
  await provider.ready;
  const bad = await rpc("timing.getOverlay", { ...timing, occurrencePath: null });
  assert.equal(bad.id, 1);
  assert.equal(bad.error.code, -32602);
  assert.equal(errors[0].details.error.code, "provider.invalid-dto");
  assert.equal(errors[0].details.error.path, "$.params.occurrencePath");
  assert.equal(errors[0].details.providerMethod, "timing.getOverlay");
  assert.equal((await rpc("not.a.method")).error.code, -32601);
  const post = async body => (await fetch(base + "/rpc", { method: "POST", headers, body })).json();
  assert.equal((await post("[]")).error.code, -32600);
  assert.equal((await post("private_input" + token)).error.code, -32700);
  const info = sanitizeLogDetails(errors.at(-1).details);
  assert.equal(info.error.cause.name, "SyntaxError");
  assert.ok(info.error.cause.stack);
  assert.doesNotMatch(JSON.stringify(info), /private_input|private-hierarchy-test/);
  assert.equal((await post(" ".repeat(1024 * 1024 + 1))).error.data.code, "BUDGET_EXCEEDED");
});

test("index startup failure and timeout remove the private database directory without exposing the executable", async t => {
  let parent;
  await assert.rejects(open(t, { indexFactory(inputs) {
    parent = join(inputs.output, "..");
    return startGateIndex({ ...inputs, python: join(inputs.output, "private-interpreter") });
  } }), error => {
    assert.equal(error.code, "hierarchy.index-failed");
    assert.equal(error.cause.code, "ENOENT");
    const detail = sanitizeLogDetails(error);
    assert.ok(detail.cause.message && detail.cause.stack);
    assert.doesNotMatch(JSON.stringify(detail), /private-interpreter|ngb-service-/);
    return true;
  });
  assert.deepEqual((await readdir(parent)).sort(), ["cells.lib", "small chip.v"]);
  await assert.rejects(open(t, { indexFactory(inputs) {
    parent = join(inputs.output, "..");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const job = startGateIndex(inputs);
    t.mock.timers.tick(120000);
    t.mock.timers.reset();
    return job;
  } }), { code: "hierarchy.index-failed", message: "Indexing deadline exceeded" });
  assert.deepEqual((await readdir(parent)).sort(), ["cells.lib", "small chip.v"]);
});

test("shutdown drains a cancelled request before releasing the timing worker and database", async t => {
  const active = Promise.withResolvers(), sequence = [];
  const { provider, rpc, temp, errors } = await open(t, {
    async timingFactory({ indexReady }) {
      const index = await indexReady;
      return { info: { netlistSha256: index.sha256 }, close() { sequence.push("close"); },
        async dispatch(params, signal) {
          active.resolve();
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          await new Promise(resolve => setImmediate(resolve));
          sequence.push("drained");
        } };
    }
  });
  await provider.ready;
  const result = rpc("timing.getOverlay", timing).catch(() => null);
  await active.promise;
  await Promise.all([provider.close(), provider.close(), result]);
  assert.deepEqual(sequence, ["drained", "close"]);
  assert.deepEqual(errors, []);
  assert.deepEqual((await readdir(temp)).sort(), ["cells.lib", "small chip.v"]);
});
