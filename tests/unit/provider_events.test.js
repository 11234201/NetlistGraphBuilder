import test from "node:test";
import assert from "node:assert/strict";
import { createProviderEventStream, PROVIDER_EVENT_POLICY } from "../../src/platform/provider_events.js";
import { createProcessLog } from "../../src/app/processLog.js";

const encoder = new TextEncoder(), flush = () => new Promise(resolve => setImmediate(resolve));
const event = (eventId, newRevision = eventId + 1, designId = "chip") => ({ type: "revision.changed", eventId, designId, newRevision });
const frame = value => `id: ${value.eventId}\nevent: revision.changed\ndata: ${JSON.stringify(value)}\n\n`;
function channel() {
  let controller, cancelled = 0;
  const body = new ReadableStream({ start(value) { controller = value; }, cancel() { cancelled++; } });
  return { response: new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
    push(value) { controller.enqueue(typeof value === "string" ? encoder.encode(value) : value); },
    end() { controller.close(); }, error(value) { controller.error(value); }, cancelled: () => cancelled };
}
function manualClock() {
  let timestamp = 0, serial = 0;
  const timers = new Map();
  return { now: () => timestamp, setTimeout(callback, delay) { const id = ++serial; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, timers,
    async tick() { const [id, timer] = timers.entries().next().value || []; assert.ok(timer, "expected reconnect timer"); timers.delete(id); timestamp += timer.delay; timer.callback(); await flush(); return timer.delay; } };
}
async function until(predicate) { for (let index = 0; index < 20; index++) { if (predicate()) return; await flush(); } assert.ok(predicate(), "asynchronous event stream did not settle"); }
function harness(responses, options = {}) {
  const clock = manualClock(), calls = [], events = [], failures = [], log = createProcessLog();
  const stream = createProviderEventStream({ clock, headers: { Authorization: "Bearer PRIVATE_CREDENTIAL" },
    fetch: async (url, init) => { calls.push({ url, init }); const next = responses.shift(); if (next instanceof Error) throw next;
      return typeof next === "function" ? next(init) : next; },
    onEvent: async value => { events.push(value); }, onFailure: (error, details) => {
      failures.push({ error, details }); log.append({ level: "warning", phase: "import", message: details.code, details });
    }, ...options });
  return { stream, clock, calls, events, failures, log };
}

test("split UTF-8 chunks, CRLF and multi-line data produce one normalized immutable event with Bearer authentication", async () => {
  const wire = channel(), h = harness([wire.response]); h.stream.start();
  const value = { ...event(1), changeSummary: "细胞🧬" };
  const text = `: heartbeat\r\nid: 1\r\nevent: revision.changed\r\ndata: ${JSON.stringify(value).slice(0, -1)},\r\ndata: "cellMappingAvailable":false}\r\n\r\n`;
  const bytes = encoder.encode(text);
  for (let index = 0; index < bytes.length; index += 2) wire.push(bytes.slice(index, index + 2));
  await until(() => h.events.length === 1);
  assert.equal(h.events[0].changeSummary, "细胞🧬"); assert.equal(h.events[0].cellMappingAvailable, false);
  assert.ok(Object.isFrozen(h.events[0])); assert.equal(h.calls[0].url, "/api/provider/events");
  assert.equal(h.calls[0].init.headers.get("authorization"), "Bearer PRIVATE_CREDENTIAL");
  assert.equal(h.calls[0].init.headers.get("accept"), "text/event-stream");
  assert.equal(h.calls[0].init.credentials, "same-origin"); assert.deepEqual(h.failures, []);
  h.stream.close(); await flush(); assert.equal(wire.cancelled(), 1);
});

test("event handlers are awaited in order and reconnect resumes only after a successful handler commit", async () => {
  const first = channel(), second = channel(); let release;
  const starts = [], finished = [];
  const h = harness([first.response, second.response], { onEvent: async value => { starts.push(value.eventId);
    if (value.eventId === 1) await new Promise(resolve => { release = resolve; }); finished.push(value.eventId); } });
  h.stream.start(); first.push(frame(event(1)) + frame(event(2))); first.end();
  await until(() => starts.length === 1); assert.deepEqual(finished, []);
  await flush(); assert.deepEqual(starts, [1]); assert.equal(h.clock.timers.size, 0);
  release(); await until(() => h.clock.timers.size === 1);
  assert.deepEqual(finished, [1, 2]); assert.equal(await h.clock.tick(), 1000);
  assert.equal(h.calls[1].init.headers.get("last-event-id"), "2");
  second.push(frame(event(1)) + frame(event(2)) + frame(event(3))); await until(() => starts.length === 3);
  assert.deepEqual(starts, [1, 2, 3]); assert.deepEqual(h.failures, []); h.stream.close();
});

test("connected notification runs once per opened reader and callback failure releases that reader", async () => {
  const first = channel(), second = channel(), error = new Error("connection observer");
  let count = 0;
  const h = harness([first.response, second.response], { onConnected() { if (++count === 2) throw error; } });
  h.stream.start();
  await until(() => count === 1);
  first.end();
  await until(() => h.clock.timers.size === 1);
  await h.clock.tick();
  await until(() => h.failures.length === 1);
  assert.equal(h.failures[0].error, error);
  assert.equal(h.failures[0].details.code, "provider.events-callback-failed");
  assert.equal(second.cancelled(), 1);
  assert.equal(h.clock.timers.size, 0);
});

test("connection state follows EOF and repeated disconnects even while diagnostic messages are limited", async t => {
  const wires = [channel(), channel(), channel(), channel()], changes = [];
  const h = harness(wires.map(wire => wire.response), {
    onConnected() { changes.push(true); }, onDisconnected() { changes.push(false); }
  });
  t.after(() => h.stream.close());
  h.stream.start();
  await until(() => changes.length === 1);
  wires[0].end();
  await until(() => h.clock.timers.size === 1);
  assert.deepEqual(changes, [true, false]);
  assert.deepEqual(h.failures, []);
  for (const wire of wires.slice(1, 3)) {
    await h.clock.tick();
    wire.error(new Error("offline"));
    await until(() => h.clock.timers.size === 1);
  }
  assert.deepEqual(changes, [true, false, true, false, true, false]);
  assert.equal(h.failures.length, 1);
  await h.clock.tick();
  h.stream.close();
  await flush();
  assert.equal(changes.at(-1), true, "closing intentionally never schedules a reconnect");
});

test("a failing disconnect observer stops retrying and exports one sanitized callback failure", async () => {
  const wire = channel(), error = new Error("PRIVATE_CREDENTIAL", { cause: new TypeError("private endpoint") });
  const h = harness([wire.response], { async onDisconnected() { throw error; } });
  h.stream.start();
  wire.end();
  await until(() => h.failures.length === 1);
  assert.equal(h.clock.timers.size, 0);
  assert.equal(h.failures[0].error, error);
  const line = h.log.toJsonLines();
  assert.doesNotMatch(line, /PRIVATE_CREDENTIAL|private endpoint/);
  const { details } = JSON.parse(line);
  assert.equal(details.operation, "provider.events");
  assert.equal(details.code, "provider.events-callback-failed");
  assert.equal(details.error.cause.name, "TypeError");
  assert.ok(details.error.stack);
});

test("state events share the SSE cursor without resetting the last accepted revision", async () => {
  const wire = channel(), h = harness([wire.response]);
  const state = (eventId, state) => `id: ${eventId}\nevent: provider.state\ndata: ${JSON.stringify({
    type: "provider.state", eventId, designId: "chip", state })}\n\n`;
  h.stream.start();
  wire.push(frame(event(1, 7)) + state(2, "busy") + state(2, "busy") + frame(event(3, 6)) + state(4, "idle") + frame(event(5, 8)));
  await until(() => h.events.length === 4);
  assert.deepEqual(h.events.map(row => row.state || row.newRevision), [7, "busy", "idle", 8]);
  assert.deepEqual(h.failures, []);
  h.stream.close();
});

test("a CR-only idle frame dispatches without a heartbeat and older design events cannot rewind the shared cursor", async () => {
  const first = channel(), second = channel(), h = harness([first.response, second.response]);
  h.stream.start();
  const idle = { type: "provider.state", eventId: 7, designId: "A", state: "idle" };
  first.push("id: 7\revent: provider.state\rdata: " + JSON.stringify(idle) + "\r\r");
  await until(() => h.events.length === 1);
  assert.deepEqual(h.events[0], idle);
  first.push(frame(event(2, 2, "B")) + frame(event(3, 2, "B")));
  first.end();
  await until(() => h.clock.timers.size === 1); await h.clock.tick();
  assert.equal(h.calls[1].init.headers.get("last-event-id"), "7");
  assert.deepEqual(h.events.map(value => value.eventId), [7, 2]);
  assert.deepEqual(h.failures, []);
  h.stream.close();
});

test("duplicate and reordered IDs are isolated by design and do not replay already applied revisions", async () => {
  const wire = channel(), h = harness([wire.response]); h.stream.start();
  wire.push(frame(event(3, 10, "A")) + frame(event(2, 9, "A")) + frame(event(3, 10, "A")) +
    frame(event(4, 10, "A")) + frame(event(1, 2, "B")) + frame(event(5, 11, "A")));
  await until(() => h.events.length === 3);
  assert.deepEqual(h.events.map(value => [value.designId, value.eventId]), [["A", 3], ["B", 1], ["A", 5]]);
  h.stream.close();
});

test("empty SSE id resets resume state without rolling back a design revision; a new stream has an independent session", async () => {
  const wire = channel(), retry = channel(), h = harness([wire.response, retry.response]); h.stream.start();
  wire.push(frame(event(9, 10)) + "id:\n\n" + frame(event(1, 9)) + frame(event(2, 11))); wire.end();
  await until(() => h.clock.timers.size === 1); await h.clock.tick();
  assert.deepEqual(h.events.map(value => value.eventId), [9, 2]);
  assert.equal(h.calls[1].init.headers.get("last-event-id"), "2"); h.stream.close();
  const next = channel(), another = harness([next.response]); another.stream.start(); next.push(frame(event(1, 1)));
  await until(() => another.events.length === 1); another.stream.close();
});

test("id-only reset removes Last-Event-ID and incomplete EOF frames are not acknowledged", async () => {
  const first = channel(), second = channel(), h = harness([first.response, second.response]); h.stream.start();
  first.push(frame(event(1)) + "id:\r\r" + `id: 2\ndata: ${JSON.stringify(event(2))}`); first.end();
  await until(() => h.clock.timers.size === 1); await h.clock.tick();
  assert.equal(h.calls[1].init.headers.get("last-event-id"), null);
  assert.deepEqual(h.events.map(value => value.eventId), [1]); h.stream.close();
});

test("normal EOF reconnects without failure noise and error retries use bounded exponential backoff with coalesced failures", async () => {
  const eof = channel(); eof.end();
  const h = harness([eof.response, ...Array.from({ length: 8 }, () => new Error("offline"))]); h.stream.start();
  await until(() => h.clock.timers.size === 1); assert.equal(h.failures.length, 0);
  const delays = [];
  for (let index = 0; index < 7; index++) delays.push(await h.clock.tick());
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.ok(h.failures.length < 7); assert.ok(h.failures.some(value => value.details.suppressed > 0));
  assert.ok(h.failures.every(value => value.details.code === "provider.events-disconnected")); h.stream.close();
});

test("malicious JSON bodies, envelope keys and credential-bearing exceptions never enter safe diagnostic details or JSONL", async () => {
  const bodies = ["PRIVATE_CREDENTIAL PRIVATE_NETLIST_BODY", JSON.stringify({ PRIVATE_NETLIST_BODY: true }),
    JSON.stringify({ ...event(1), newRevision: "PRIVATE_NETLIST_BODY" })];
  for (const body of bodies) {
    const wire = channel(), h = harness([wire.response]); h.stream.start(); wire.push(`id: 1\nevent: revision.changed\ndata: ${body}\n\n`);
    await until(() => h.failures.length === 1);
    assert.ok(h.failures[0].error instanceof Error);
    assert.equal(h.failures[0].details.category, "protocol");
    assert.doesNotMatch(JSON.stringify(h.failures[0].details), /PRIVATE_CREDENTIAL|PRIVATE_NETLIST_BODY/);
    assert.doesNotMatch(h.log.toJsonLines(), /PRIVATE_CREDENTIAL|PRIVATE_NETLIST_BODY/);
    h.stream.close();
  }
  const original = new Error("PRIVATE_CREDENTIAL PRIVATE_NETLIST_BODY"), h = harness([original]); h.stream.start();
  await until(() => h.failures.length === 1); assert.equal(h.failures[0].error, original);
  assert.doesNotMatch(h.log.toJsonLines(), /PRIVATE_CREDENTIAL|PRIVATE_NETLIST_BODY/); h.stream.close();
});

test("invalid UTF-8, stream IDs and SSE/envelope mismatch fail before dispatch", async () => {
  for (const input of [new Uint8Array([0xff]), `id: 2\ndata: ${JSON.stringify(event(1))}\n\n`,
    `id: 9007199254740992\ndata: ${JSON.stringify(event(1))}\n\n`, `id: 1\nevent: other\ndata: ${JSON.stringify(event(1))}\n\n`]) {
    const wire = channel(), h = harness([wire.response]); h.stream.start(); wire.push(input);
    await until(() => h.failures.length === 1); assert.equal(h.events.length, 0);
    assert.equal(h.failures[0].details.lastEventId, null); h.stream.close();
  }
});

test("connection/frame/data-line/design budgets are enforced without keeping unbounded data", async () => {
  for (const [limits, input] of [[{ maximumFrameBytes: 64 }, ":" + "x".repeat(65)],
    [{ maximumConnectionBytes: 16 }, new Uint8Array(17)], [{ maximumDataLines: 1 }, "data: {}\ndata: {}\n\n"],
    [{ maximumDesigns: 1 }, frame(event(1, 1, "A")) + frame(event(2, 1, "B"))]]) {
    const wire = channel(), h = harness([wire.response], { limits }); h.stream.start(); wire.push(input);
    await until(() => h.failures.length === 1); assert.match(h.failures[0].details.reason, /budget/); h.stream.close();
  }
});

test("a handler failure reports the original callback exception once, does not commit its id and stops automatic replay", async () => {
  const wire = channel(), original = new Error("PRIVATE_NETLIST_BODY"), h = harness([wire.response], { onEvent: () => { throw original; } });
  h.stream.start(); wire.push(frame(event(1)) + frame(event(2)));
  await until(() => h.failures.length === 1); await flush();
  assert.equal(h.failures[0].error, original); assert.equal(h.failures[0].details.code, "provider.events-callback-failed");
  assert.equal(h.failures[0].details.lastEventId, null); assert.equal(h.clock.timers.size, 0);
  assert.equal(h.stream.start(), false); assert.equal(wire.cancelled(), 1);
  assert.doesNotMatch(h.log.toJsonLines(), /PRIVATE_NETLIST_BODY/);
});

test("closing UI scope during an asynchronous handler prevents later commits, callbacks, diagnostics and reconnect", async () => {
  let current = true, release, count = 0;
  const wire = channel(), h = harness([wire.response], { isCurrent: () => current, onEvent: () => {
    count++; return new Promise((resolve, reject) => { release = reject; });
  } });
  assert.equal(h.stream.start(), true); assert.equal(h.stream.start(), false); wire.push(frame(event(1)) + frame(event(2)));
  await until(() => count === 1); current = false; h.stream.close(); release(new Error("old callback failed"));
  await flush(); assert.equal(count, 1); assert.equal(h.failures.length, 0); assert.equal(h.clock.timers.size, 0);
  assert.equal(wire.cancelled(), 1); assert.equal(h.calls[0].init.signal.aborted, true);
});

test("close aborts pending transport and retry waits; late responses cannot subscribe", async () => {
  let release;
  const wire = channel(), h = harness([() => new Promise(resolve => { release = resolve; })]); h.stream.start();
  h.stream.close(); release(wire.response); await flush();
  assert.equal(wire.cancelled(), 1); assert.equal(h.calls.length, 1); assert.equal(h.clock.timers.size, 0);
  const retrying = harness([new Error("offline")]); retrying.stream.start(); await until(() => retrying.clock.timers.size === 1);
  retrying.stream.close(); await flush(); assert.equal(retrying.clock.timers.size, 0); assert.equal(retrying.calls.length, 1);
});

test("diagnostic callback failures do not mask transport behavior or create unhandled rejections", async () => {
  const h = harness([new Error("offline")], { onFailure: async () => { throw new Error("sink failed"); } }); h.stream.start();
  await until(() => h.clock.timers.size === 1); h.stream.close(); await flush();
});

test("header and currentness callbacks fail once as callback errors rather than retrying broken application code", async () => {
  const original = new Error("PRIVATE_CREDENTIAL");
  const badHeaders = harness([], { headers: () => { throw original; } }); badHeaders.stream.start();
  await until(() => badHeaders.failures.length === 1);
  assert.equal(badHeaders.failures[0].error, original); assert.equal(badHeaders.failures[0].details.code, "provider.events-callback-failed");
  assert.equal(badHeaders.calls.length, 0); assert.equal(badHeaders.clock.timers.size, 0);
  const asynchronous = harness([], { isCurrent: async () => true });
  assert.equal(asynchronous.stream.start(), false); assert.equal(asynchronous.failures.length, 1);
  assert.equal(asynchronous.failures[0].details.code, "provider.events-callback-failed");
  assert.equal(asynchronous.calls.length, 0);
});

test("the owned resume header overrides caller headers and rejects non-SSE content without reading its body", async () => {
  let cancelled = 0;
  const h = harness([{ ok: true, headers: new Headers({ "content-type": "text/event-streaming" }),
    body: { cancel: async () => { cancelled++; }, getReader() { assert.fail("must not read the wrong representation"); } } }],
  { headers: { authorization: "Bearer PRIVATE_CREDENTIAL", "last-event-id": "PRIVATE_CREDENTIAL" } });
  h.stream.start(); await until(() => h.failures.length === 1);
  assert.equal(h.calls[0].init.headers.get("last-event-id"), null); assert.equal(cancelled, 1);
  assert.doesNotMatch(h.log.toJsonLines(), /PRIVATE_CREDENTIAL/); h.stream.close();
});

test("invalid constructor policies and token-bearing URLs are rejected before any connection", () => {
  for (const endpoint of ["http://outside/events", "//outside/events", "/api/provider/events?token=secret", "/events#secret"])
    assert.throws(() => createProviderEventStream({ endpoint, onEvent() {} }), TypeError);
  assert.throws(() => createProviderEventStream({ onEvent() {}, limits: { maximumFrameBytes: PROVIDER_EVENT_POLICY.maximumFrameBytes + 1 } }), TypeError);
});
