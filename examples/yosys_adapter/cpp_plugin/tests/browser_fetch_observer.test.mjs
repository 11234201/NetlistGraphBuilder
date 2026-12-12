// Optional focused tests using native Response/ReadableStream; no browser or npm dependency.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { PROVIDER_LIMITS } from "../../../../src/contracts/data_provider.js";
import { LOG_DETAIL_LIMITS } from "../../../../src/foundation/log_details.js";
import { installFetchObserverForTarget, installBrowserFetchObserver } from "./browser_fetch_observer.mjs";

const encoder = new TextEncoder();
const request = (id = "real-id") => ({ method: "POST", headers: { authorization: "private-header" },
  body: JSON.stringify({ jsonrpc: "2.0", id, method: "design.getModuleGraph", params: {
    designId: "real-design", revision: 25, moduleName: "child", rootModuleName: "top", occurrencePath: ["u_left"], parentOccurrencePath: [] } }) });
const body = (id = "real-id") => JSON.stringify({ jsonrpc: "2.0", id, result: { privateGraph: "never-export-this-body" } });
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function fixture({ chunks = [encoder.encode(body())], source, status = 200, onObservation } = {}) {
  const counts = { fetch: 0, getReader: 0, read: 0, cancel: 0, readPromises: [], readResults: [], readers: [], cancelPromises: [] };
  const stream = new ReadableStream(source || { start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
  const response = new Response(stream, { status });
  const getReader = stream.getReader;
  stream.getReader = function (...args) {
    counts.getReader++; const reader = Reflect.apply(getReader, this, args); counts.readers.push(reader);
    const read = reader.read, cancel = reader.cancel;
    reader.read = function (...values) {
      counts.read++; const result = Reflect.apply(read, this, values); counts.readPromises.push(result);
      void result.then(value => counts.readResults.push(value), () => {}); return result;
    };
    reader.cancel = function (...values) { counts.cancel++; const result = Reflect.apply(cancel, this, values); counts.cancelPromises.push(result); return result; };
    return reader;
  };
  response.clone = () => { throw new Error("clone must never be called"); };
  stream.tee = () => { throw new Error("tee must never be called"); };
  const fetchPromise = Promise.resolve(response), events = [];
  const originalFetch = function (...args) { counts.fetch++; counts.fetchThis = this; counts.fetchArgs = args; return fetchPromise; };
  const target = { location: { href: "http://workbench.test/" }, fetch: originalFetch };
  const observer = installFetchObserverForTarget(target, { onObservation: onObservation || (event => events.push(event)) });
  return { target, observer, events, counts, response, stream, fetchPromise, originalFetch };
}
async function consume(response) { const reader = response.body.getReader(); while (!(await reader.read()).done) {} reader.releaseLock(); }

test("original fetch/Response/reader/read promise/result/value are preserved without extra reads", async () => {
  const text = body(), chunks = [encoder.encode(text.slice(0, 7)), encoder.encode(text.slice(7))];
  const value = fixture({ chunks }), receiver = {}, args = ["/api/provider/rpc", request()];
  const fetched = value.target.fetch.apply(receiver, args);
  assert.equal(fetched, value.fetchPromise); assert.equal(await fetched, value.response); assert.equal(value.response.body, value.stream);
  assert.equal(value.counts.fetchThis, receiver); assert.deepEqual(value.counts.fetchArgs, args);
  assert.equal(value.counts.getReader, 0); assert.equal(value.counts.read, 0);
  const reader = value.response.body.getReader(); assert.equal(reader, value.counts.readers[0]);
  for (let index = 0; index < 3; index++) {
    const promise = reader.read(); assert.equal(promise, value.counts.readPromises[index]);
    const result = await promise; assert.equal(result, value.counts.readResults[index]);
    if (!result.done) assert.equal(result.value, chunks[index]);
  }
  reader.releaseLock(); await value.observer.drain();
  assert.equal(value.counts.fetch, 1); assert.equal(value.counts.getReader, 1); assert.equal(value.counts.read, 3);
  const [headers, eof] = value.events;
  assert.equal(headers.kind, "headers"); assert.equal(headers.httpStatus, 200);
  assert.equal(eof.kind, "consumer-eof"); assert.equal(eof.bytes, encoder.encode(text).byteLength);
  assert.equal(eof.consumerComplete, true); assert.equal(eof.summaryStatus, "decoded");
  assert.deepEqual(eof.envelope, { id: "real-id", jsonrpc: "2.0", hasResult: true, hasError: false });
  assert.equal(eof.requestId, "real-id"); assert.equal(eof.designId, "real-design"); assert.equal(eof.revision, 25);
  assert.equal(eof.moduleName, "child"); assert.equal(eof.rootModuleName, "top"); assert.deepEqual(eof.occurrencePath, ["u_left"]);
  const serialized = JSON.stringify(value.events);
  assert.ok(!serialized.includes("private-header") && !serialized.includes("never-export-this-body"));
  assert.ok(!Object.hasOwn(eof, "headers") && !Object.hasOwn(eof, "body") && !Object.hasOwn(eof, "dto"));
});

test("cancel marks before native cancel, preserving its promise and excluding cancel-generated done", async () => {
  let reason;
  const value = fixture({ source: { cancel(value) { reason = value; } } });
  const response = await value.target.fetch("/api/provider/rpc", request()), reader = response.body.getReader();
  const pending = reader.read(), marker = new Error("consumer cancellation");
  const cancelled = reader.cancel(marker);
  assert.equal(cancelled, value.counts.cancelPromises[0]); await cancelled;
  assert.equal(reason, marker); assert.equal((await pending).done, true); await value.observer.drain();
  assert.equal(value.counts.read, 1); assert.equal(value.counts.cancel, 1);
  assert.equal(value.events.filter(event => event.kind === "consumer-eof").length, 0);
  assert.equal(value.events.filter(event => event.kind === "consumer-cancelled").length, 1);
});

test("abort before EOF preserves the original read error and cause without success", async () => {
  let controller;
  const value = fixture({ source: { start(value) { controller = value; } } });
  const response = await value.target.fetch("/api/provider/rpc", request()), reader = response.body.getReader();
  const original = Object.assign(new Error("aborted read", { cause: Object.assign(new Error("inner"), { code: 0 }) }), { name: "AbortError" });
  const pending = reader.read(); controller.error(original);
  await pending.then(() => assert.fail("read must reject"), error => assert.equal(error, original));
  await value.observer.drain();
  const event = value.events.at(-1);
  assert.equal(event.kind, "consumer-error"); assert.equal(event.error.name, "AbortError");
  assert.match(event.error.stack, /aborted read/); assert.equal(event.error.cause.code, 0);
  assert.equal(value.events.some(event => event.consumerComplete), false);
});

test("cancel after natural EOF does not rewrite an already recorded completion", async () => {
  const value = fixture(), response = await value.target.fetch("/api/provider/rpc", request()), reader = response.body.getReader();
  while (!(await reader.read()).done) {} await value.observer.drain();
  const before = JSON.stringify(value.events); await reader.cancel(new Error("late abort")); await value.observer.drain();
  assert.equal(JSON.stringify(value.events), before); assert.equal(value.events.at(-1).kind, "consumer-eof");
});

test("known RPC error codes come only from the actual consumed envelope, including zero", async () => {
  for (const rpcCode of [0, -32003]) {
    const text = JSON.stringify({ jsonrpc: "2.0", id: "real-id", error: { code: rpcCode, message: "CANCELLED STALE_REVISION", data: { code: "PROVIDER_BUSY" } } });
    const value = fixture({ chunks: [encoder.encode(text)] });
    await consume(await value.target.fetch("/api/provider/rpc", request())); await value.observer.drain();
    const event = value.events.at(-1);
    assert.equal(event.envelope.hasError, true); assert.equal(event.envelope.hasResult, false);
    assert.equal(event.envelope.rpcCode, rpcCode); assert.equal(event.envelope.code, "PROVIDER_BUSY");
    assert.equal(event.rpcSuccess, undefined); assert.equal(event.code, undefined);
    assert.ok(!JSON.stringify(event).includes("CANCELLED STALE_REVISION"));
  }
});

test("invalid JSON/UTF8 classification never exposes native parse messages or body text", async () => {
  for (const [chunk, classification] of [[encoder.encode('{"source":"private-invalid-body"'), "invalid-json"], [new Uint8Array([0xff]), "invalid-utf8"]]) {
    const value = fixture({ chunks: [chunk] });
    await consume(await value.target.fetch("/api/provider/rpc", request())); await value.observer.drain();
    const eof = value.events.at(-1); assert.equal(eof.kind, "consumer-eof"); assert.equal(eof.summaryStatus, classification);
    assert.equal(eof.envelope, undefined); assert.equal(eof.error, undefined);
    assert.ok(!JSON.stringify(value.events).includes("private-invalid-body"));
  }
});

test("response byte cap is the shared provider limit and never triggers an extra read", async () => {
  const chunk = new Uint8Array(PROVIDER_LIMITS.maxResponseBytes + 1), value = fixture({ chunks: [chunk] });
  await consume(await value.target.fetch("/api/provider/rpc", request())); await value.observer.drain();
  assert.equal(value.counts.read, 2); assert.equal(value.events.at(-1).bytes, chunk.byteLength);
  assert.equal(value.events.at(-1).summaryStatus, "response-limit"); assert.equal(value.events.at(-1).envelope, undefined);
});

test("sink failures cannot mask a native read rejection or change its identity", async () => {
  for (const sink of [() => { throw new Error("sink failed"); }, async () => { throw new Error("async sink failed"); }]) {
    let controller;
    const value = fixture({ source: { start(value) { controller = value; } }, onObservation: sink });
    const response = await value.target.fetch("/api/provider/rpc", request()), reader = response.body.getReader(), original = new Error("original read error");
    const promise = reader.read(); assert.equal(promise, value.counts.readPromises[0]); controller.error(original);
    await promise.then(() => assert.fail("read must reject"), error => assert.equal(error, original)); await value.observer.drain();
  }
});

test("hostile error getters/functions and cyclic trees stay bounded without changing read failures", async () => {
  let controller, conversions = 0;
  const badFunction = () => {}; badFunction.toString = () => { conversions++; throw new Error("must not stringify"); };
  const original = { get name() { throw new Error("hostile getter"); }, message: badFunction, code: 0 };
  original.cause = { message: badFunction, cause: original };
  const value = fixture({ source: { start(value) { controller = value; } } });
  const reader = (await value.target.fetch("/api/provider/rpc", request())).body.getReader(), promise = reader.read(); controller.error(original);
  await promise.then(() => assert.fail("read must reject"), error => assert.equal(error, original)); await value.observer.drain();
  const snapshot = value.events.at(-1).error;
  assert.equal(snapshot.name, "[Unreadable]"); assert.equal(snapshot.message, "[Function]"); assert.equal(snapshot.code, 0);
  assert.equal(snapshot.cause.message, "[Function]"); assert.equal(snapshot.cause.cause, "[Circular]"); assert.equal(conversions, 0);
  const tree = depth => depth ? Object.fromEntries(["name", "message", "stack", "code", "cause"].map(key => [key, tree(depth - 1)])) : 0;
  let second;
  const bounded = fixture({ source: { start(value) { second = value; } } }), huge = tree(6);
  const read = (await bounded.target.fetch("/api/provider/rpc", request())).body.getReader().read(); second.error(huge);
  await read.catch(() => {}); await bounded.observer.drain();
  const count = value => value && typeof value === "object" ? 1 + Object.values(value).reduce((sum, item) => sum + count(item), 0) : 0;
  assert.ok(count(bounded.events.at(-1).error) <= LOG_DETAIL_LIMITS.nodes);
  assert.ok(JSON.stringify(bounded.events.at(-1).error).includes("[Truncated]"));
});

test("non-RPC fetch remains unobserved, with original body methods and promise", async () => {
  const value = fixture(), before = value.stream.getReader;
  assert.equal(value.target.fetch("/unrelated", request()), value.fetchPromise); await value.observer.drain();
  assert.equal(value.stream.getReader, before); assert.deepEqual(value.events, []); assert.equal(value.counts.read, 0);
});

test("seal admits existing reader completion but restores fetch for new requests, stop isolates late events", async () => {
  let controller;
  const value = fixture({ source: { start(value) { controller = value; } } });
  const response = await value.target.fetch("/api/provider/rpc", request()), reader = response.body.getReader();
  value.observer.seal(); assert.equal(value.target.fetch, value.originalFetch);
  controller.enqueue(encoder.encode(body())); controller.close();
  while (!(await reader.read()).done) {} await value.observer.drain(); assert.equal(value.events.at(-1).kind, "consumer-eof");
  let late;
  const stopped = fixture({ source: { start(value) { late = value; } } });
  const pendingReader = (await stopped.target.fetch("/api/provider/rpc", request())).body.getReader(), pending = pendingReader.read();
  stopped.observer.stop(); const before = stopped.events.length; late.enqueue(encoder.encode(body())); late.close();
  await pending; while (!(await pendingReader.read()).done) {} await stopped.observer.drain();
  assert.equal(stopped.events.length, before);
});

test("native releaseLock rejection and borrowed read receiver behavior are preserved", async () => {
  const value = fixture({ source: {} }), reader = (await value.target.fetch("/api/provider/rpc", request())).body.getReader();
  const release = reader.releaseLock, pending = reader.read(); reader.releaseLock();
  assert.equal(reader.releaseLock, release); await assert.rejects(pending, TypeError); await value.observer.drain();
  await assert.rejects(reader.read.call({}), TypeError);
  assert.equal(value.events.some(event => event.consumerComplete), false);
});

test("envelope ID uses the same canonical string bound as request metadata", async () => {
  const id = "i".repeat(5000), value = fixture({ chunks: [encoder.encode(body(id))] });
  await consume(await value.target.fetch("/api/provider/rpc", request(id))); await value.observer.drain();
  assert.equal(value.events.at(-1).requestId, id); assert.equal(value.events.at(-1).envelope.id, id);
});

test("serialized browser installer has no module closure dependency and drain awaits bindings", async () => {
  const values = [], delivery = deferred();
  const response = new Response(body());
  const realm = vm.createContext({ response, URL, TextDecoder, location: { href: "http://workbench.test/" } });
  // Real window.fetch creates its promise in the page realm; the VM mock must
  // preserve that ordering rather than return an unrelated Node-realm promise.
  vm.runInContext("globalThis.fetch=()=>Promise.resolve(response)", realm);
  const page = {
    async exposeBinding(name, callback) { realm[name] = (...args) => callback({}, ...args); },
    async addInitScript({ content }) { vm.runInContext(content, realm); },
    async evaluate(fn, value) { realm.argument = value; return vm.runInContext(`(${fn.toString()})(argument)`, realm); }
  };
  const observer = await installBrowserFetchObserver(page, { onObservation: event => { values.push(event); return delivery.promise; } });
  const fetchPromise = realm.fetch("/api/provider/rpc", request()); await consume(await fetchPromise);
  let drained = false; const draining = observer.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(drained, false);
  delivery.resolve(); await draining; await observer.seal(); await observer.stop();
  assert.equal(values.at(-1).kind, "consumer-eof"); assert.equal(values.at(-1).envelope.id, "real-id");
});
