import test from "node:test";
import assert from "node:assert/strict";
import { createModuleWorker } from "../helpers/module_worker.js";
import { feedbackBuses } from "../helpers/feedback_buses.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { immutableSnapshot, adoptWorkerSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { requestWorker } from "../../src/foundation/worker_request.js";
import { createWorkerMessageReader } from "../../src/foundation/worker_reply_chunks.js";

const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
function createNodeWorker(messages) {
  return createModuleWorker(entry, messages);
}

function input() {
  const moduleLibrary = parseVerilog(`module top(input [1:0] a, output [1:0] y);
    BUF u0(.A(a[0]), .Y(y[0])); BUF u1(.A(a[1]), .Y(y[1])); endmodule`).modules;
  return { module: moduleLibrary[0], moduleLibrary, layoutProvider: getLayoutProvider(),
    artifactIdentity: { documentId: "design", sourceRevision: 1, sessionId: "single" },
    presentationPolicy: { connectionMode: "bus" }, nodePositions: immutableSnapshot(new Map()) };
}

test("Whole streams shared-clock feedback buses without changing wiring or Scene hit geometry", async t => {
  const moduleLibrary = parseVerilog(feedbackBuses(16, 16)).modules;
  const options = { ...input(), moduleLibrary, module: moduleLibrary[0], viewMode: "whole" };
  const messages = [], pulls = [];
  const compute = createWorkspaceComputeRuntime(() => {
    const worker = createNodeWorker(messages);
    const post = worker.postMessage;
    worker.postMessage = data => {
      if (data.nextChunk) pulls.push(data.nextChunk);
      post(data);
    };
    return worker;
  });
  t.after(() => compute.dispose());
  const actual = await compute.build(options);
  assert.ok(pulls.length > 1, "large result was sent in multiple chunks");
  assert.deepEqual(pulls, pulls.map((_, i) => i + 1));
  const expected = await buildModuleWorkspace(options);
  assert.deepEqual(actual.fullGraph, expected.fullGraph);
  assert.deepEqual(actual.sourceGraph, expected.sourceGraph);
  assert.deepEqual(actual.graph, expected.graph);
  assert.equal(actual.autoGraph, actual.graph);
  assert.ok(Object.isFrozen(actual.graph.wireRoutes[0].segments));
  assert.equal(renderSvgScene(actual.scene), renderSvgScene(expected.scene));
  const { x, y } = actual.graph.nodes[0];
  const hit = scene => getSceneSpatialIndex(scene.readDisplayScene()).queryViewport({ x, y, width: 120, height: 100 });
  assert.deepEqual(hit(actual.scene), hit(expected.scene));
  const next = await compute.build({ ...options, viewMode: "search-first" });
  assert.equal(next.graph.nodes.length, 0);
  assert.equal(messages[1].sources, undefined);
});

test("DOM-free Worker matches the in-process pipeline, reuses IR by revision and reroutes adjustments", async t => {
  const messages = [], phases = [];
  const compute = createWorkspaceComputeRuntime(() => createNodeWorker(messages));
  t.after(() => compute.dispose());
  const options = input();
  const actual = await compute.build({ ...options, onProgress: p => phases.push(p.phase) });
  const expected = await buildModuleWorkspace(options);
  assert.deepEqual(actual.graph, expected.graph);
  assert.equal(renderSvgScene(actual.scene), renderSvgScene(expected.scene));
  for (const phase of ["query", "layout.labels", "layout.wires", "layout.validate", "layout.joins", "scene"]) {
    assert.ok(phases.includes(phase), phase);
  }
  assert.throws(() => { actual.graph.nodes[0].x = -20; }, TypeError);
  const next = await compute.build({ ...options, viewMode: "search-first" });
  assert.equal(next.graph.nodes.length, 0);
  assert.ok(messages[0].sources);
  assert.equal(messages[1].sources, undefined);
  assert.equal(messages[1].options.module, undefined);
  await compute.build({ ...options, artifactIdentity: { ...options.artifactIdentity, sourceRevision: 2 } });
  assert.ok(messages[2].sources);
  const adjusted = await compute.adjust({ autoGraph: actual.autoGraph, nodePositions: new Map([["cell:u0", { x: 222, y: 333 }]]) });
  assert.equal(adjusted.graph.nodes.find(n => n.id === "cell:u0").x, 222);
  assert.notEqual(adjusted.graph, actual.graph);
  assert.ok(renderSvgScene(adjusted.scene).includes("<svg"));
});

test("timing uploads capture badge edits before yielding between graph fragments", async t => {
  const read = createWorkerMessageReader("request");
  let received, chunks = 0;
  const compute = createWorkspaceComputeRuntime(() => ({
    postMessage({ id, requestChunk }) {
      chunks++;
      received = read(requestChunk);
      queueMicrotask(() => this.onmessage({ data: received
        ? { id, error: { name: "Error", message: "Captured request" } }
        : { id, nextRequestChunk: requestChunk.index + 1 } }));
    },
    terminate() {}
  }));
  t.after(() => compute.dispose());
  const timingOptions = { badgeChoices: { q: 1 }, badgePositions: { q: { x: 5, y: 8 } } };
  const graph = { edges: Array(140000).fill("a") };
  const pending = compute.timing({ graph, autoGraph: graph, timingOptions });
  timingOptions.badgeChoices.q = 2;
  delete timingOptions.badgePositions.q;
  await assert.rejects(pending, /Captured request/);
  assert.ok(chunks > 1);
  assert.equal(received.options.graph, received.options.autoGraph);
  assert.deepEqual(received.options.timingOptions, { badgeChoices: { q: 1 }, badgePositions: { q: { x: 5, y: 8 } } });
});

test("cancel terminates the resident Worker and ignores stale progress and errors", async () => {
  const calls = [], progress = [];
  let late;
  const compute = createWorkspaceComputeRuntime(() => ({
    postMessage() { late = this.onmessage; }, terminate() { calls.push("terminate"); }
  }));
  const controller = new AbortController();
  const pending = compute.build({ ...input(), signal: controller.signal, onProgress: p => progress.push(p) });
  controller.abort();
  late({ data: { error: { message: "old" } } });
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(calls, ["terminate"]);
  assert.deepEqual(progress, []);
});

test("Worker crashes and malformed responses terminate without losing context", async () => {
  for (const kind of ["onerror", "onmessageerror", "onmessage"]) {
    let count = 0;
    const original = new Error("transport");
    const worker = { postMessage({ id }) {
      this.onmessage({ data: { id, progress: { phase: "query" } } });
      this[kind]({ error: original, message: "worker crashed", filename: "compute.js", lineno: 8, data: { id } });
    }, terminate() { count++; } };
    await assert.rejects(requestWorker(worker, {}, { onProgress() { throw new Error("observer"); } }), error => {
      assert.equal(error.workerPhase, "query");
      if (kind === "onerror") {
        assert.equal(error.cause, original);
        assert.equal(error.diagnostic.line, 8);
      } else assert.match(error.message, /Invalid Worker/);
      return true;
    });
    assert.equal(count, 1);
  }
});

test("sliced snapshot preserves cycles, aliases and immutable collections", async () => {
  const entry = { id: 1 };
  const root = { entry, map: new Map([["k", entry]]), set: new Set([entry]) };
  entry.owner = root;
  const snapshot = await adoptWorkerSnapshot(root);
  assert.equal(snapshot.map.get("k").owner, snapshot);
  assert.ok(snapshot.set.has(entry));
  assert.throws(() => snapshot.map.set("k", {}), /read-only/);
  assert.throws(() => snapshot.set.clear(), /read-only/);
  assert.equal(immutableSnapshot(snapshot), snapshot);
  await assert.rejects(adoptWorkerSnapshot({}, { signal: AbortSignal.abort() }), { name: "AbortError" });
});
