// Optional focused acceptance test; deliberately outside the default npm suite.
import assert from "node:assert/strict";
import test from "node:test";
import { createProcessLog } from "../../../../src/app/processLog.js";
import { createBrowserRpcObserver, isSuccessfulRpcObservation, isCompleteRpcConsumption } from "./browser_rpc_observer.mjs";

const scope = { method: "design.getModuleGraph", revision: 25, moduleName: "$paramod\\child" };
function response({ id = 1, method = scope.method, revision = scope.revision, moduleName = scope.moduleName,
  status = 200, failure = null, finish = async () => null, read = async () => ({ jsonrpc: "2.0", id, result: {} }) } = {}) {
  const request = { postDataJSON: () => ({ jsonrpc: "2.0", id, method,
    params: { designId: "yosys-design", rootModuleName: "adapter_top", revision, moduleName, occurrencePath: ["u_left"], parentOccurrencePath: [] } }),
    failure: () => typeof failure === "function" ? failure() : failure };
  return {
    url: () => "http://127.0.0.1/api/provider/rpc",
    status: () => status,
    request: () => request,
    json: read, finished: finish
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("consumer proof requires a real typed ID, same request, envelope, HTTP status and exact scope", () => {
  const request = { ...scope, requestId: "actual-id", designId: "design", httpStatus: 200, cancelled: true, transportStatus: "failed" };
  const row = { ...request, kind: "consumer-eof", consumerComplete: true, metadataStatus: "decoded", summaryStatus: "decoded",
    envelope: { id: "actual-id", jsonrpc: "2.0", hasResult: true, hasError: false } };
  assert.equal(isCompleteRpcConsumption(row, request, scope), true, "Actual consumer EOF is a separate fact from CDP transport");
  assert.equal(isSuccessfulRpcObservation(request, scope), false, "CDP cancellation remains ineligible as RPC success");
  for (const change of [{ kind: "consumer-error" }, { requestId: undefined, envelope: { ...row.envelope, id: undefined } },
    { requestId: "", envelope: { ...row.envelope, id: "" } }, { metadataStatus: "unavailable" }, { summaryStatus: "invalid-json" },
    { httpStatus: 503 }, { revision: 24 }, { moduleName: "another" }, { envelope: { ...row.envelope, id: "wrong" } },
    { envelope: { ...row.envelope, jsonrpc: "wrong" } }, { envelope: { ...row.envelope, hasError: true } }])
    assert.equal(isCompleteRpcConsumption({ ...row, ...change }, request, scope), false);
  assert.equal(isCompleteRpcConsumption(row, { ...request, requestId: "another" }, scope), false);
  assert.equal(isCompleteRpcConsumption(row, { ...request, httpStatus: 503 }, scope), false);
  assert.equal(isCompleteRpcConsumption(row, request, { ...scope, designId: "other-design" }), false);
});

test("consumer error evidence uses the matching ID's actual envelope code, including RPC zero", () => {
  const request = { ...scope, requestId: 0, httpStatus: 200 };
  const row = { ...request, kind: "consumer-eof", consumerComplete: true, metadataStatus: "decoded", summaryStatus: "decoded",
    envelope: { id: 0, jsonrpc: "2.0", hasResult: false, hasError: true, rpcCode: 0, code: "PROVIDER_BUSY" } };
  assert.equal(isCompleteRpcConsumption(row, request, scope), false);
  assert.equal(isCompleteRpcConsumption(row, request, scope, "PROVIDER_BUSY"), true);
  assert.equal(isCompleteRpcConsumption(row, request, scope, "STALE_REVISION"), false);
  assert.equal(isCompleteRpcConsumption(row, { ...request, requestId: "0" }, scope, "PROVIDER_BUSY"), false);
  assert.equal(isCompleteRpcConsumption({ ...row, envelope: { ...row.envelope, hasResult: true } }, request, scope, "PROVIDER_BUSY"), false);
});

test("body observation failure retains metadata, original exception/cause and bounded redacted JSONL", async () => {
  const secret = "private-observer-secret", pair = "private-pair";
  const cause = Object.assign(new Error("inner " + pair), { code: "CDP_BODY" });
  const error = Object.assign(new Error("body unavailable " + secret, { cause }), { code: "PLAYWRIGHT_BODY" });
  const log = createProcessLog({ capacity: 4 });
  let original;
  const observer = createBrowserRpcObserver({ sanitize: text => text.replaceAll(secret, "[redacted]").replaceAll(pair, "[redacted]"),
    log: { append(entry) { original = entry.details.error; return log.append(entry); }, toJsonLines: () => log.toJsonLines() } });
  const pending = observer.observe(response({ read: async () => { throw error; } }));
  assert.equal(observer.rows.length, 1, "Metadata is synchronous, before the CDP read");
  assert.equal(observer.rows[0].bodyStatus, "pending");
  assert.equal(observer.hasSuccessful(scope), false, "A pending body cannot pass a positive gate");
  await pending; observer.stop(); await observer.drain();
  assert.equal(original, error);
  const row = observer.rows[0];
  assert.equal(row.bodyStatus, "unavailable");
  assert.equal(row.requestId, 1); assert.equal(row.revision, 25); assert.equal(row.moduleName, scope.moduleName); assert.equal(row.httpStatus, 200);
  assert.equal(row.code, undefined, "An observer exception never fabricates a provider code");
  assert.equal(observer.hasSuccessful(scope), true, "Settled metadata remains usable alongside independent UI-ready proof");
  const jsonl = observer.toJsonLines();
  assert.ok(!jsonl.includes(secret) && !jsonl.includes(pair));
  const [record] = jsonl.split("\n").map(JSON.parse);
  assert.equal(record.level, "warning"); assert.equal(record.phase, "runtime");
  assert.equal(record.details.operation, "acceptance.provider.observe-rpc");
  assert.equal(record.details.code, "provider.observer-body-unavailable");
  assert.equal(record.details.requestId, 1); assert.equal(record.details.documentRevision, 25); assert.equal(record.details.moduleName, scope.moduleName);
  assert.equal(record.details.designId, "yosys-design"); assert.equal(record.details.rootModuleName, "adapter_top");
  assert.equal(record.details.providerMethod, scope.method);
  assert.equal(record.details.error.code, "PLAYWRIGHT_BODY"); assert.match(record.details.error.stack, /body unavailable \[redacted\]/);
  assert.equal(record.details.error.cause.code, "CDP_BODY"); assert.match(record.details.error.cause.stack, /inner \[redacted\]/);
  assert.match(record.details.outcome, /metadata retained/);
});

test("expected aborts and actual CANCELLED bodies are isolated and never become positive evidence", async () => {
  for (const options of [
    { read: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); } },
    { failure: { errorText: "net::ERR_ABORTED" }, read: async () => { throw new Error("Protocol body unavailable"); } },
    { read: async () => ({ jsonrpc: "2.0", id: 1, error: { code: -32008, data: { code: "CANCELLED" } } }) },
    { read: async () => ({ jsonrpc: "2.0", id: 1, error: { code: -32008 } }) }
  ]) {
    const observer = createBrowserRpcObserver();
    await observer.observe(response(options));
    assert.equal(observer.rows[0].cancelled, true); assert.equal(observer.hasSuccessful(scope), false);
    assert.equal(observer.toJsonLines(), "", "Expected cancellation does not emit a failure warning/error");
    await observer.observe(response({ id: 2, moduleName: "other" }));
    assert.equal(observer.hasSuccessful({ ...scope, moduleName: "other" }), true);
    assert.equal(observer.hasSuccessful(scope), false, "Another module cannot replace cancelled-scope evidence");
  }
});

test("unexpected target-close and incidental cancel text retain original warnings", async () => {
  const observer = createBrowserRpcObserver();
  for (const error of [new Error("Body text incidentally mentions net::ERR_ABORTED"),
    Object.assign(new Error("Target closed while cancel metadata mentioned net::ERR_ABORTED"), { name: "TargetClosedError" })]) {
    const row = await observer.observe(response({ read: async () => { throw error; } }));
    assert.equal(row.bodyStatus, "unavailable"); assert.equal(row.cancelled, false);
  }
  assert.match(observer.toJsonLines(), /TargetClosedError/);
});

test("real JSON-RPC errors, HTTP failures, invalid envelopes and wrong scopes cannot pass success gates", async () => {
  const observer = createBrowserRpcObserver();
  for (const error of [{ code: -32000, data: { code: "PROVIDER_BUSY" } }, { code: 0 }, { code: -32800 }, { message: "no data code" }]) {
    const row = await observer.observe(response({ read: async () => ({ jsonrpc: "2.0", id: 1, error }) }));
    assert.equal(row.hasRpcError, true); assert.equal(isSuccessfulRpcObservation(row, scope), false);
    assert.equal(row.code, error.data?.code); assert.equal(row.rpcCode, error.code);
    assert.equal(row.cancelled, false, "Other protocols' numeric codes do not fabricate Provider cancellation");
  }
  const wrongId = await observer.observe(response({ read: async () => ({ jsonrpc: "2.0", id: 99, error: { code: -32000, data: { code: "STALE_REVISION" } } }) }));
  assert.equal(wrongId.bodyStatus, "invalid"); assert.equal(wrongId.code, undefined);
  const invalid = await observer.observe(response({ read: async () => ({ result: {} }) }));
  assert.equal(invalid.bodyStatus, "invalid"); assert.equal(isSuccessfulRpcObservation(invalid, scope), false);
  const denied = await observer.observe(response({ status: 503 }));
  assert.equal(isSuccessfulRpcObservation(denied, scope), false);
  const valid = await observer.observe(response());
  assert.equal(isSuccessfulRpcObservation(valid, scope), true);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, revision: 24 }), false);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, moduleName: "other" }), false);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, designId: "another-design" }), false);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, rootModuleName: "another-root" }), false);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, occurrencePath: [] }), false);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, parentOccurrencePath: ["wrong-parent"] }), false);
  assert.equal(isSuccessfulRpcObservation(valid, { ...scope, designId: "yosys-design", rootModuleName: "adapter_top",
    occurrencePath: ["u_left"], parentOccurrencePath: [] }), true);
});

test("drain waits for late actual errors and stopping observation rejects new events", async () => {
  const body = deferred(), observer = createBrowserRpcObserver();
  const task = observer.observe(response({ read: () => body.promise }));
  assert.equal(observer.hasSuccessful(scope), false);
  observer.stop();
  let drained = false;
  const drain = observer.drain().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false);
  body.resolve({ jsonrpc: "2.0", id: 1, error: { code: -32000, data: { code: "STALE_REVISION" } } });
  await task; await drain;
  assert.equal(observer.rows[0].code, "STALE_REVISION"); assert.equal(observer.hasSuccessful(scope), false);
  await observer.observe(response({ id: 2 })); assert.equal(observer.rows.length, 1);
});

test("scope paths are snapshots while body observation is pending", async () => {
  const body = deferred(), observer = createBrowserRpcObserver();
  const params = { ...scope, occurrencePath: ["u_left"], parentOccurrencePath: [] };
  const value = response({ read: () => body.promise });
  value.request = () => ({ postDataJSON: () => ({ id: 1, method: scope.method, params }), failure: () => null });
  const task = observer.observe(value);
  params.occurrencePath[0] = "changed"; params.parentOccurrencePath.push("changed");
  assert.deepEqual(observer.rows[0].occurrencePath, ["u_left"]);
  assert.deepEqual(observer.rows[0].parentOccurrencePath, []);
  body.resolve({ jsonrpc: "2.0", id: 1, result: {} }); await task;
});

test("body-unavailable metadata waits for the real successful transport terminal", async () => {
  const terminal = deferred(), observer = createBrowserRpcObserver();
  const task = observer.observe(response({ finish: () => terminal.promise, read: async () => { throw new Error("CDP resource unavailable"); } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.rows[0].transportStatus, "pending"); assert.equal(observer.hasSuccessful(scope), false);
  terminal.resolve(null); await task;
  assert.equal(observer.rows[0].transportStatus, "finished"); assert.equal(observer.rows[0].bodyStatus, "unavailable");
  assert.equal(observer.hasSuccessful(scope), true);
});

test("late requestfailed abort cannot turn an unavailable body into positive evidence", async () => {
  const terminal = deferred(), observer = createBrowserRpcObserver();
  let failure = null;
  const value = response({ failure: () => failure, finish: () => terminal.promise, read: async () => { throw new Error("ordinary CDP body failure"); } });
  const task = observer.observe(value);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.hasSuccessful(scope), false);
  failure = { errorText: "net::ERR_ABORTED" }; observer.observeRequestFailed(value.request());
  await task; observer.stop(); await observer.drain();
  assert.equal(observer.rows[0].cancelled, true); assert.equal(observer.rows[0].transportStatus, "failed");
  assert.equal(observer.hasSuccessful(scope), false); assert.equal(observer.toJsonLines(), "");
  terminal.resolve(null); await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.rows[0].transportStatus, "failed", "A late success callback cannot replace the failed terminal");
});

test("late transport rejection retains original errors and remains ineligible", async () => {
  const terminal = deferred(), observer = createBrowserRpcObserver();
  const bodyError = new Error("body unavailable", { cause: new Error("body original cause") });
  const terminalError = new Error("Target closed before transport terminal");
  const task = observer.observe(response({ finish: () => terminal.promise, read: async () => { throw bodyError; } }));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(observer.hasSuccessful(scope), false);
  terminal.reject(terminalError); await task;
  assert.equal(observer.rows[0].transportStatus, "failed"); assert.equal(observer.hasSuccessful(scope), false);
  const records = observer.toJsonLines().split("\n").map(JSON.parse);
  assert.equal(records.length, 2);
  assert.equal(records[0].details.error.cause.message, "body original cause");
  assert.match(records[1].details.error.stack, /Target closed before transport terminal/);
});

test("a precise terminal AbortError suppresses ordinary CDP body warnings", async () => {
  const observer = createBrowserRpcObserver();
  const row = await observer.observe(response({ read: async () => { throw new Error("ordinary CDP body failure"); },
    finish: async () => { throw Object.assign(new Error("terminal aborted"), { name: "AbortError" }); } }));
  assert.equal(row.cancelled, true); assert.equal(row.transportStatus, "failed");
  assert.equal(observer.hasSuccessful(scope), false); assert.equal(observer.toJsonLines(), "");
});

test("non-abort requestfailed is an actual failed transport, never metadata-only success", async () => {
  const terminal = deferred(), body = deferred(), observer = createBrowserRpcObserver();
  let failure = null;
  const value = response({ failure: () => failure, finish: () => terminal.promise, read: () => body.promise });
  const task = observer.observe(value);
  failure = { errorText: "net::ERR_CONNECTION_RESET" }; observer.observeRequestFailed(value.request());
  await task;
  assert.equal(observer.rows[0].transportStatus, "failed"); assert.equal(observer.rows[0].cancelled, false);
  assert.equal(observer.hasSuccessful(scope), false);
  assert.equal(JSON.parse(observer.toJsonLines()).details.error.errorText, "net::ERR_CONNECTION_RESET");
  body.resolve({ jsonrpc: "2.0", id: 1, result: {} }); terminal.resolve(null);
});

test("body error preceding non-abort requestfailed retains original stack/cause in one owner warning", async () => {
  const terminal = deferred(), observer = createBrowserRpcObserver();
  const original = new Error("original CDP body error", { cause: Object.assign(new Error("original cause"), { code: "CDP_BODY" }) });
  let failure = null;
  const value = response({ failure: () => failure, finish: () => terminal.promise, read: async () => { throw original; } });
  const task = observer.observe(value);
  await new Promise(resolve => setImmediate(resolve));
  failure = { errorText: "net::ERR_CONNECTION_RESET" }; observer.observeRequestFailed(value.request());
  await task; observer.stop(); await observer.drain();
  const records = observer.toJsonLines().split("\n").map(JSON.parse);
  assert.equal(records.length, 1);
  assert.match(records[0].details.error.stack, /original CDP body error/);
  assert.equal(records[0].details.error.cause.code, "CDP_BODY");
  assert.equal(records[0].details.transportFailure.errorText, "net::ERR_CONNECTION_RESET");
  assert.equal(observer.hasSuccessful(scope), false);
  terminal.resolve(null);
});

test("bounded cleanup settles pending observations and consumes late CDP rejections", async () => {
  const body = deferred(), terminal = deferred();
  const observer = createBrowserRpcObserver();
  const task = observer.observe(response({ read: () => body.promise, finish: () => terminal.promise }));
  await Promise.resolve(); observer.stop(); observer.cancelPending(); await observer.drain(); await task;
  assert.equal(observer.rows[0].bodyStatus, "stopped"); assert.equal(observer.hasSuccessful(scope), false);
  body.reject(new Error("late CDP close")); terminal.reject(new Error("late terminal close"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.toJsonLines(), "", "A stopped observation does not attach a late error to another scope");
});

test("consumer EOF can stop only its own pending CDP observation without fabricating RPC success", async () => {
  const firstBody = deferred(), firstTerminal = deferred(), otherBody = deferred();
  const observer = createBrowserRpcObserver();
  const first = observer.observe(response({ id: 1, read: () => firstBody.promise, finish: () => firstTerminal.promise }));
  const other = observer.observe(response({ id: 2, read: () => otherBody.promise }));
  const cancelled = await observer.observe(response({ id: 3, failure: { errorText: "net::ERR_ABORTED" } }));
  observer.stopConsumed([1, 3]); await first;
  assert.equal(observer.rows[0].bodyStatus, "stopped");
  assert.equal(observer.rows[0].observationStoppedReason, "consumer-eof-observed");
  assert.equal(observer.rows[1].bodyStatus, "pending", "Another request ID remains independent");
  assert.equal(cancelled.cancelled, true); assert.equal(cancelled.transportStatus, "failed");
  assert.equal(observer.hasSuccessful(scope), false, "Consumer proof never changes CDP evidence into RPC success");
  firstBody.reject(new Error("late stopped body")); firstTerminal.reject(new Error("late stopped terminal"));
  otherBody.resolve({ jsonrpc: "2.0", id: 2, result: {} }); await other;
  await observer.drain(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.rows[0].transportStatus, "stopped"); assert.equal(observer.rows[1].transportStatus, "finished");
  assert.equal(observer.toJsonLines(), "");
});

test("broken diagnostic sinks cannot mask the original body outcome", async () => {
  const error = new Error("original body failure", { cause: new Error("original cause") });
  let original;
  const observer = createBrowserRpcObserver({ log: {
    append(entry) { original = entry.details.error; throw new Error("sink failed"); },
    toJsonLines() { throw new Error("export sink failed"); }
  } });
  const row = await observer.observe(response({ read: async () => { throw error; } }));
  observer.stop(); await observer.drain();
  assert.equal(original, error); assert.equal(original.cause.message, "original cause");
  assert.equal(row.bodyStatus, "unavailable"); assert.equal(observer.toJsonLines(), "");
});

test("metadata read errors are reported once without an unhandled observer rejection", async () => {
  const observer = createBrowserRpcObserver(), error = new Error("postDataJSON unavailable");
  const value = response(); value.request = () => ({ postDataJSON() { throw error; } });
  await observer.observe(value); observer.stop(); await observer.drain();
  assert.deepEqual(observer.rows, []);
  const [record] = observer.toJsonLines().split("\n").map(JSON.parse);
  assert.equal(record.details.code, "provider.observer-metadata-unavailable");
  assert.match(record.details.error.stack, /postDataJSON unavailable/);
});
