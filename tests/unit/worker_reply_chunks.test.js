import test from "node:test";
import assert from "node:assert/strict";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { createWorkerReplyReader, workerReplyChunks } from "../../src/foundation/worker_reply_chunks.js";
import { requestWorker, serveWorker } from "../../src/foundation/worker_request.js";

test("reply chunks preserve dictionary identity, sparse slots and arbitrary net names across boundaries", () => {
  const name = "网\uD800".repeat(300000);
  const shared = { id: name, points: [NaN, -0, Infinity, undefined, null] };
  const sparse = new Array(11);
  sparse[6] = shared;
  sparse.note = "sparse";
  const root = { shared, [name]: shared, ["__proto__"]: shared, sparse, members: Array(140000).fill(name),
    map: new Map([[undefined, shared], [name, shared]]), set: new Set([shared]) };
  shared.owner = root;
  const iterator = workerReplyChunks(root);
  const read = createWorkerReplyReader();
  let actual, text = 0, index = 0;
  while (true) {
    const { done, value: { tokens } } = iterator.next();
    const characters = tokens.reduce((n, token) => n + (typeof token === "string" ? token.length : 0), 0);
    assert.ok(characters <= 256 * 1024);
    assert.ok(tokens.length <= 65536);
    text += characters;
    actual = read(structuredClone({ index: index++, done, tokens }));
    if (done) break;
    assert.equal(actual, undefined);
  }
  assert.ok(index > 4);
  assert.ok(text < name.length + 256, "the repeated identifier is transmitted only once");
  assert.equal(actual.shared.owner, actual);
  assert.equal(actual[name], actual.shared);
  assert.equal(actual.__proto__, actual.shared);
  assert.equal(Object.getPrototypeOf(actual), Object.prototype);
  assert.equal(actual.map.get(undefined), actual.shared);
  assert.ok(actual.set.has(actual.shared));
  assert.equal(actual.sparse[6], actual.shared);
  assert.equal(0 in actual.sparse, false);
  assert.equal(actual.sparse.note, "sparse");
  assert.equal(actual.members.at(-1), name);
  assert.deepEqual(actual.shared.points, shared.points);
});

// Use a real structured clone in both directions. Keep a hook before delivery
// so cancellation and partial transfer failures can be reproduced exactly.
function pair(run, beforeSend = () => {}) {
  const sent = [], requests = [];
  const port = { postMessage(data, transfer) {
    beforeSend(data);
    const copy = structuredClone(data, { transfer });
    sent.push(copy);
    queueMicrotask(() => worker.onmessage?.({ data: copy }));
  } };
  const worker = {
    postMessage(data) {
      requests.push(data);
      queueMicrotask(() => port.onmessage({ data: structuredClone(data) }));
    },
    terminate() { this.terminated = true; }
  };
  serveWorker(port, run, { replyPlan: () => ({ stream: false, transfer: [] }) });
  return { worker, sent, requests };
}

test("a rejected inline reply streams read-only collections and reuses the same Worker", async () => {
  const snapshot = immutableSnapshot({ map: new Map([["clock", { fanout: 90 }]]), set: new Set(["q"]) });
  const { worker, sent } = pair(request => request === 1 ? snapshot : "ok");
  const copy = await requestWorker(worker, 1, { keepAlive: true });
  assert.ok(sent[0].chunk.done);
  assert.equal(copy.map.get("clock").fanout, 90);
  assert.ok(copy.set.has("q"));
  assert.equal(await requestWorker(worker, 2), "ok");
  assert.equal(sent[1].result, "ok");
});

test("failed reply after a partial transfer reports the Worker exception and stops pulling", async () => {
  const { worker, requests } = pair((_, report) => {
    report({ phase: "scene" });
    return { text: "q".repeat(700000) };
  }, data => {
    if (data.result) throw new DOMException("out of memory", "DataCloneError");
    if (data.chunk?.index === 1) throw new Error("failed on second chunk", { cause: new Error("transport") });
  });
  await assert.rejects(requestWorker(worker, {}, { keepAlive: true }), error => {
    assert.equal(error.workerPhase, "scene");
    assert.match(error.stack, /failed on second chunk/);
    assert.equal(error.cause.message, "transport");
    assert.equal(error.diagnostic.chunkIndex, 1);
    assert.equal(error.diagnostic.initialError.name, "DataCloneError");
    return true;
  });
  assert.equal(worker.terminated, true);
  assert.deepEqual(requests.map(r => r.nextChunk), [undefined, 1]);
});

test("abort discards the partial reply, and malformed or stale chunks cannot commit", async () => {
  for (const action of ["abort", "out-of-order", "truncated"]) {
    const controller = new AbortController();
    const { worker, requests } = pair(() => ({ text: "x".repeat(700000) }), data => {
      if (data.result) throw new DOMException("too large", "DataCloneError");
      if (!data.chunk) return;
      if (action === "abort") controller.abort();
      if (action === "out-of-order") data.chunk.index++;
      if (action === "truncated") data.chunk.done = true;
    });
    const pending = requestWorker(worker, {}, { signal: controller.signal, keepAlive: true });
    const late = worker.onmessage;
    late({ data: { id: requests[0].id - 1, chunk: { done: true, tokens: [] } } });
    await assert.rejects(pending, action === "abort" ? { name: "AbortError" } : /Invalid Worker response chunk/);
    late({ data: { id: requests[0].id, error: { message: "stale" } } });
    assert.equal(requests.length, 1);
    assert.equal(worker.terminated, true);
  }
});
