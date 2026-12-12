import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserElkFactory } from "../../src/platform/elk_runtime.js";
import { serializeWorkerError } from "../../src/foundation/worker_error.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";

function fixture() {
  const workers = [], timers = new Set();
  const environment = {
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(id) { timers.delete(id); },
    get document() { throw new Error("No DOM access allowed"); }
  };
  const createWorker = () => {
    const worker = {
      terminated: 0,
      postMessage({ id, request }) {
        this.input = structuredClone(request);
        const receive = this.onmessage;
        this.reply = data => receive({ data: { id, ...data } });
      },
      terminate() { this.terminated++; }
    };
    workers.push(worker);
    return worker;
  };
  return { workers, timers, factory: createBrowserElkFactory(environment, { createWorker, timeoutMs: 1200 }) };
}

test("ELK starts lazily and terminates only the cancelled Compare side", async () => {
  const { factory, workers, timers } = fixture();
  const controller = new AbortController(), progress = [];
  const first = await factory({ signal: controller.signal, onProgress: p => progress.push(p) });
  const second = await factory({ onProgress() { throw new Error("progress observer"); } });
  assert.equal(workers.length, 0);
  const left = first.layout({ id: "A" }), right = second.layout({ id: "B" });
  assert.deepEqual(workers.map(worker => worker.input.id), ["A", "B"]);
  const stage = { phase: "layout.elk", detail: "Running ELK" };
  for (const worker of workers) worker.reply({ progress: stage });
  assert.equal(timers.size, 0, "the load timer must stop before calculation");
  controller.abort();
  assert.deepEqual(workers.map(w => w.terminated), [1, 0]);
  workers[0].reply({ progress: stage });
  workers[0].reply({ error: { message: "stale failure" } });
  workers[1].reply({ result: { id: "B", children: [] } });
  await assert.rejects(left, { name: "AbortError" });
  assert.deepEqual(await right, { id: "B", children: [] });
  assert.deepEqual(progress, [stage]);
  assert.deepEqual(workers.map(w => w.terminated), [1, 1]);
  await assert.rejects(factory({ signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(first.layout({}), { name: "AbortError" });
  assert.equal(workers.length, 2);
});

test("ELK load deadline stops the worker and a late message cannot contaminate the retry", async () => {
  const { workers, factory, timers } = fixture();
  const pending = (await factory()).layout({});
  [...timers][0]();
  assert.equal(workers[0].terminated, 1);
  await assert.rejects(pending, { code: "ELK_RUNTIME_LOAD_TIMEOUT" });
  const retry = (await factory()).layout({});
  workers[0].reply({ error: { message: "late" } });
  workers[1].reply({ result: { width: 42 } });
  assert.deepEqual(await retry, { width: 42 });
  assert.equal(timers.size, 0);
});

test("ELK reports original load and execution failures with offline source diagnostics", async () => {
  for (const type of ["NetworkError", "SyntaxError", "Error"]) {
    const { workers, factory, timers } = fixture();
    const pending = (await factory()).layout({});
    const cause = new Error("original vendor failure", { cause: new Error("root") });
    cause.name = type;
    cause.stack = type + ": vendor failure\n    at elk.bundled.js:12:34";
    workers[0].reply({ error: serializeWorkerError(cause) });
    await assert.rejects(pending, error => {
      assert.equal(error.code, type === "NetworkError" ? "ELK_RUNTIME_LOAD_FAILED" : "ELK_RUNTIME_EXECUTION_FAILED");
      assert.match(error.diagnostic.assetPath, /vendor\/elkjs-0\.11\.1\/lib\/elk\.bundled\.js$/);
      assert.equal(error.diagnostic.line, 12);
      assert.equal(error.cause.stack, cause.stack);
      assert.equal(error.cause.cause.message, "root");
      return true;
    });
    assert.equal(workers[0].terminated, 1);
    assert.equal(timers.size, 0);
  }
});

test("ELK calculation error is not reclassified as a startup failure", async () => {
  const { workers, factory } = fixture();
  const pending = (await factory()).layout({});
  const cause = Object.assign(new Error("route failed", { cause: new Error("invalid port") }), { code: "ELK_LAYOUT" });
  workers[0].reply({ progress: { phase: "layout.elk" } });
  workers[0].reply({ error: serializeWorkerError(cause) });
  await assert.rejects(pending, error => {
    assert.equal(error.code, "ELK_LAYOUT");
    assert.equal(error.workerPhase, "layout.elk");
    assert.equal(error.cause.message, "invalid port");
    return true;
  });
  assert.equal(workers[0].terminated, 1);
});

test("ELK startup failure keeps the original exception and cancellation wins at handoff", async () => {
  const cause = new Error("worker creation blocked");
  const factory = createBrowserElkFactory(globalThis, { createWorker() { throw cause; } });
  await assert.rejects((await factory()).layout({}), error => {
    assert.equal(error.code, "ELK_RUNTIME_LOAD_FAILED");
    assert.equal(error.cause, cause);
    return true;
  });
  const f = fixture();
  const controller = new AbortController();
  const pending = (await f.factory({ signal: controller.signal })).layout({});
  f.workers[0].reply({ result: { width: 20 } });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(f.workers[0].terminated, 1);
});

test("workspace dispatches either registered provider to the offline pipeline", () => {
  const compute = createWorkspaceComputeRuntime(() => assert.fail("support queries must not start a worker"));
  const module = { name: "top" };
  for (const id of ["native-layered", "elk-layered"]) {
    assert.equal(compute.supports({ module, layoutProvider: getLayoutProvider(id) }), true);
  }
  assert.equal(compute.supports({ module, layoutProvider: { id: "simple-layered", executionMode: "async" } }), false);
});
