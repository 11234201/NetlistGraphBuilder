import test from "node:test";
import assert from "node:assert/strict";
import { createProviderSnapshotCompare } from "../../src/application/provider_snapshot_compare.js";
import { createProcessLog } from "../../src/app/processLog.js";

const from = Object.freeze({ designId: "chip", sourceRevision: 1, moduleName: "top", rootModuleName: "top", occurrencePath: Object.freeze([]) });
const to = Object.freeze({ ...from, sourceRevision: 2 });
const options = () => ({ from, to, context: { documentId: "single-doc", documentRevision: 1, requestId: "command:7", page: "p1" } });
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; }
function harness(overrides = {}) {
  const h = { loads: [], released: [], prepared: [], transactions: [], logs: [], processLog: createProcessLog() };
  h.snapshot = (scope, tag = String(scope.sourceRevision), extra = {}) => Object.freeze({
    document: Object.freeze({ documentId: "snapshot:" + tag, sourceRevision: scope.sourceRevision, model: Object.freeze({ modules: [] }) }),
    scope, release() { h.released.push(tag); }, ...extra
  });
  h.load = overrides.loadSnapshot || ((scope, request) => h.snapshot(scope));
  h.prepare = overrides.preparePair || (() => ({ install: () => true, discard() {} }));
  h.manager = createProviderSnapshotCompare({
    loadSnapshot(scope, request) { h.loads.push({ scope, request }); return h.load(scope, request); },
    ...(overrides.loadMapping && { loadMapping: overrides.loadMapping }),
    port: { preparePair(pair, request) { h.prepared.push({ pair, request }); const result = h.prepare(pair, request); h.transactions.push(result); return result; } },
    logProcess(level, phase, message, details) {
      h.logs.push({ level, phase, message, details }); h.processLog.append({ level, phase, message, details });
      overrides.logProcess?.(level, phase, message, details);
    }, wasReported: overrides.wasReported
  });
  return h;
}

test("both snapshots load concurrently and retain canonical names, immutable scope and separate documents through the paired transaction", async () => {
  const first = deferred(), second = deferred(), calls = [];
  const h = harness({ loadSnapshot: scope => scope.sourceRevision === 1 ? first.promise : second.promise,
    loadMapping(pair, request) { calls.push("mapping"); assert.equal(request.context.requestId, "command:7"); return { ...pair, version: 1, groups: [] }; },
    preparePair(pair, request) {
      calls.push("prepare"); assert.equal(request.isCurrent(), true); assert.equal(pair.left.document.documentId, "snapshot:left");
      assert.equal(pair.right.document.documentId, "snapshot:right"); assert.equal(pair.left.scope.moduleName, pair.right.scope.moduleName);
      assert.ok(Object.isFrozen(pair.from)); assert.ok(Object.isFrozen(pair.from.occurrencePath));
      return { install() { calls.push("install"); return true; }, discard() { calls.push("discard"); } };
    } });
  const before = JSON.stringify(options()), opening = h.manager.open(options());
  assert.equal(h.loads.length, 2); assert.deepEqual(calls, []);
  first.resolve(h.snapshot(from, "left")); await turn(); assert.deepEqual(calls, []);
  second.resolve(h.snapshot(to, "right"));
  assert.deepEqual(await opening, { status: "committed" }); assert.deepEqual(calls, ["mapping", "prepare", "install"]);
  assert.deepEqual(h.released, []); assert.equal(JSON.stringify(options()), before);
  assert.equal(h.loads[0].request.isCurrent(), true, "installed lease survives its open request");
  await h.manager.close(); assert.deepEqual(h.released, ["left", "right"]); assert.equal(h.loads[0].request.isCurrent(), false);
});

test("a replacement releases the previous active leases only after its successful atomic installation", async () => {
  const calls = [], h = harness();
  h.load = scope => h.snapshot(scope, "first:" + scope.sourceRevision, { release() { calls.push("release:first:" + scope.sourceRevision); } });
  await h.manager.open(options()); const previous = h.loads[0].request;
  h.load = scope => h.snapshot(scope, "second:" + scope.sourceRevision);
  h.prepare = () => ({ install() { assert.equal(previous.isCurrent(), true); assert.deepEqual(calls, []); calls.push("installed"); return true; }, discard() {} });
  assert.deepEqual(await h.manager.open(options()), { status: "committed" });
  assert.deepEqual(calls, ["installed", "release:first:1", "release:first:2"]); assert.equal(previous.isCurrent(), false);
  await h.manager.dispose(); assert.deepEqual(h.released, ["second:1", "second:2"]);
});

test("mapping transport failure warns once and installs the heuristic fallback without discarding valid snapshots", async () => {
  const error = new Error("mapping unavailable", { cause: new Error("original mapping cause") });
  const h = harness({ loadMapping() { throw error; } });
  assert.deepEqual(await h.manager.open(options()), { status: "committed" });
  assert.equal(h.prepared[0].pair.cellMapping, null); assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].level, "warning"); assert.equal(h.logs[0].details.code, "compare.mapping-partial");
  assert.equal(h.logs[0].details.outcome, "heuristic-fallback"); assert.equal(h.logs[0].details.error, error);
  assert.match(h.processLog.toJsonLines(), /original mapping cause/); assert.deepEqual(h.released, []); await h.manager.dispose();
});

test("missing mapping is an ordinary heuristic comparison and another pair's mapping is a recoverable warning", async () => {
  const plain = harness(); assert.deepEqual(await plain.manager.open(options()), { status: "committed" });
  assert.equal(plain.prepared[0].pair.cellMapping, null); assert.deepEqual(plain.logs, []); await plain.manager.dispose();
  const h = harness({ loadMapping: () => ({ from: { ...from, sourceRevision: 4 }, to, version: 1, groups: [] }) });
  assert.equal((await h.manager.open(options())).status, "committed"); assert.equal(h.prepared[0].pair.cellMapping, null);
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.code, "compare.mapping-partial"); await h.manager.dispose();
});

test("failed loading aborts its peer and releases both acquired and late ignored-abort leases exactly once", async () => {
  const first = deferred(), second = deferred(), error = new Error("snapshot unavailable", { cause: new Error("source reader failed") });
  const h = harness({ loadSnapshot: scope => scope.sourceRevision === 1 ? first.promise : second.promise });
  const opening = h.manager.open(options()); first.reject(error);
  const result = await opening;
  assert.deepEqual(result, { status: "failed", error, reported: true }); assert.equal(h.loads[1].request.signal.aborted, true);
  second.resolve(h.snapshot(to, "late")); await turn(); assert.deepEqual(h.released, ["late"]);
  assert.equal(h.prepared.length, 0); assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, error);
  assert.equal(h.logs[0].details.documentId, "single-doc"); assert.equal(h.logs[0].details.fromRevision, 1); assert.equal(h.logs[0].details.toRevision, 2);
  assert.match(h.processLog.toJsonLines(), /source reader failed/); await h.manager.dispose(); assert.deepEqual(h.released, ["late"]);
});

test("an already fulfilled snapshot is released when its peer fails, and a cancelled mapping cannot become a heuristic success", async () => {
  const second = deferred(), h = harness({ loadSnapshot: scope => scope.sourceRevision === 1 ? h.snapshot(scope, "fulfilled") : second.promise });
  const opening = h.manager.open(options()); await turn();
  const error = new Error("peer failed"); second.reject(error);
  assert.equal((await opening).error, error); assert.deepEqual(h.released, ["fulfilled"]); await h.manager.dispose();
  const mapping = deferred(), signal = new AbortController(), cancelled = harness({ loadMapping: () => mapping.promise });
  const loading = cancelled.manager.open({ ...options(), signal: signal.signal }); await turn(); signal.abort();
  assert.deepEqual(await loading, { status: "cancelled" }); mapping.reject(new Error("late mapping failure")); await turn();
  assert.equal(cancelled.prepared.length, 0); assert.equal(cancelled.released.length, 2); assert.deepEqual(cancelled.logs, []); await cancelled.manager.dispose();
});

test("failed prepare or install keeps the previous pair and releases every candidate while retaining the original exception", async () => {
  for (const stage of ["prepare", "install"]) {
    const h = harness(); await h.manager.open(options()); const previous = h.loads[0].request;
    const error = new Error(stage + " failed", { cause: new Error("original " + stage) }); let discarded = 0;
    h.load = scope => h.snapshot(scope, "candidate:" + scope.sourceRevision);
    h.prepare = () => {
      if (stage === "prepare") throw error;
      return { install() { throw error; }, discard() { discarded++; } };
    };
    const result = await h.manager.open(options());
    assert.equal(result.status, "failed"); assert.equal(result.error, error); assert.equal(previous.isCurrent(), true);
    assert.deepEqual(h.released, ["candidate:1", "candidate:2"]); assert.equal(discarded, stage === "install" ? 1 : 0);
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, error); assert.equal(h.logs[0].details.stage, stage);
    await h.manager.dispose(); assert.deepEqual(h.released, ["candidate:1", "candidate:2", "1", "2"]);
  }
});

test("a rejected install is normal cancellation, discards once and leaves the active sources alive", async () => {
  const h = harness(); await h.manager.open(options()); const previous = h.loads[0].request; let discarded = 0;
  h.load = scope => h.snapshot(scope, "candidate:" + scope.sourceRevision);
  h.prepare = () => ({ install: () => false, discard() { discarded++; } });
  assert.deepEqual(await h.manager.open(options()), { status: "cancelled" });
  assert.equal(discarded, 1); assert.equal(previous.isCurrent(), true); assert.deepEqual(h.logs, []);
  assert.deepEqual(h.released, ["candidate:1", "candidate:2"]); await h.manager.dispose();
});

test("pre-abort and superseded mapping work never report or install, and a late prepared transaction is discarded", async () => {
  const aborted = new AbortController(); aborted.abort(); const early = harness();
  assert.deepEqual(await early.manager.open({ ...options(), signal: aborted.signal }), { status: "cancelled" });
  assert.deepEqual(early.loads, []); assert.deepEqual(early.logs, []);
  const prepared = deferred(), h = harness(); let discarded = 0;
  h.prepare = () => prepared.promise;
  const opening = h.manager.open(options()); await turn();
  h.prepare = () => ({ install: () => true, discard() {} });
  assert.equal((await h.manager.open(options())).status, "committed");
  assert.deepEqual(await opening, { status: "cancelled" });
  prepared.resolve({ install() { throw new Error("late install must not run"); }, discard() { discarded++; } }); await turn();
  assert.equal(discarded, 1); assert.equal(h.released.length, 2); assert.deepEqual(h.logs, []); await h.manager.dispose();
});

test("AbortSignal cancellation settles without waiting for uncooperative loading and late resources are released", async () => {
  const first = deferred(), second = deferred(), signal = new AbortController();
  const h = harness({ loadSnapshot: scope => scope.sourceRevision === 1 ? first.promise : second.promise });
  const opening = h.manager.open({ ...options(), signal: signal.signal }); signal.abort();
  assert.deepEqual(await opening, { status: "cancelled" }); assert.equal(h.loads[0].request.signal.aborted, true);
  first.resolve(h.snapshot(from, "late-left")); second.resolve(h.snapshot(to, "late-right")); await turn();
  assert.deepEqual(h.released, ["late-left", "late-right"]); assert.deepEqual(h.logs, []); await h.manager.dispose();
});

test("lost caller scope cancels normally while a thrown scope callback is an owned original failure", async () => {
  let valid = true; const h = harness({ loadSnapshot(scope) { valid = false; return h.snapshot(scope); } });
  assert.deepEqual(await h.manager.open({ ...options(), isCurrent: () => valid }), { status: "cancelled" });
  assert.deepEqual(h.logs, []); assert.equal(h.released.length, 1, "lost scope does not start the peer request");
  const error = new Error("scope query failed", { cause: new Error("scope original cause") }), broken = harness();
  const result = await broken.manager.open({ ...options(), isCurrent() { throw error; } });
  assert.equal(result.status, "failed"); assert.equal(result.error, error); assert.equal(broken.logs.length, 1);
  assert.equal(broken.logs[0].details.error, error); assert.deepEqual(broken.loads, []); await h.manager.dispose(); await broken.manager.dispose();
});

test("same-design and returned-scope checks happen before presenting and reject foreign snapshots without mutation", async () => {
  const h = harness(); const result = await h.manager.open({ ...options(), to: { ...to, designId: "another" } });
  assert.equal(result.status, "failed"); assert.equal(result.error.path, "$.to.designId"); assert.deepEqual(h.loads, []);
  h.logs.length = 0; h.load = scope => h.snapshot({ ...scope, sourceRevision: 99 });
  assert.equal((await h.manager.open(options())).status, "failed"); assert.equal(h.prepared.length, 0);
  assert.equal(h.released.length, 2); assert.equal(h.logs.length, 1); await h.manager.dispose();
});

test("already reported client errors and broken log sinks never duplicate or replace the original failure", async () => {
  const error = new Error("client failed"), known = harness({ loadSnapshot() { throw error; }, wasReported: value => value === error });
  assert.deepEqual(await known.manager.open(options()), { status: "failed", error, reported: true }); assert.deepEqual(known.logs, []);
  const broken = harness({ loadSnapshot() { throw error; }, wasReported() { throw new Error("report query failed"); }, logProcess() { throw new Error("sink failed"); } });
  assert.equal((await broken.manager.open(options())).error, error); assert.equal(broken.logs.length, 1);
  await known.manager.dispose(); await broken.manager.dispose();
});

test("diagnostics keep request/scope context before bounded errors and never copy arbitrary opaque context or snapshots", async () => {
  const error = new Error("reader failed", { cause: new Error("original bounded cause") });
  const h = harness({ loadSnapshot() { throw error; } });
  const input = options(); input.context = { ...input.context, token: "PAIR_TOKEN_SENTINEL", rawText: "NETLIST_SENTINEL", graph: { nodes: ["PRIVATE_GRAPH_SENTINEL"] } };
  await h.manager.open(input);
  const details = h.logs[0].details;
  assert.equal(details.error, error); assert.equal(details.requestId, "command:7"); assert.equal(details.documentId, "single-doc");
  const jsonl = h.processLog.toJsonLines(); assert.match(jsonl, /original bounded cause/);
  assert.doesNotMatch(jsonl, /PAIR_TOKEN_SENTINEL|NETLIST_SENTINEL|PRIVATE_GRAPH_SENTINEL|"modules"|"release"/);
  assert.ok(Object.keys(details).indexOf("documentId") < Object.keys(details).indexOf("error")); await h.manager.dispose();
});

test("cleanup failures cannot mask an install failure or prevent other candidate leases from being released", async () => {
  const error = new Error("install original"), secondary = new Error("discard secondary"); let releases = 0;
  const h = harness({ loadSnapshot(scope) { return h.snapshot(scope, "x", { release() { releases++; throw new Error("release secondary"); } }); },
    preparePair: () => ({ install() { throw error; }, discard() { throw secondary; } }) });
  const result = await h.manager.open(options()); assert.equal(result.status, "failed"); assert.equal(result.error, error);
  assert.equal(releases, 2); assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, error); assert.equal(h.logs[0].details.cleanupErrorCount, 3);
  await h.manager.dispose(); assert.equal(releases, 2);
});

test("a failed candidate superseded while awaiting resource cleanup becomes cancellation and cannot log against its replacement", async () => {
  const released = deferred(), error = new Error("old prepare failed"), h = harness();
  h.load = scope => h.snapshot(scope, "old", { release: () => released.promise });
  h.prepare = () => { throw error; };
  const old = h.manager.open(options()); await turn();
  h.load = scope => h.snapshot(scope, "replacement:" + scope.sourceRevision);
  h.prepare = () => ({ install: () => true, discard() {} });
  assert.equal((await h.manager.open(options())).status, "committed");
  released.resolve(); assert.deepEqual(await old, { status: "cancelled" }); assert.deepEqual(h.logs, []); await h.manager.dispose();
});

test("releasing the previous pair after a commit cannot turn the installed replacement into a failure", async () => {
  const error = new Error("old lease release failed"), h = harness();
  h.load = scope => h.snapshot(scope, "old", { release() { throw error; } }); await h.manager.open(options());
  h.load = scope => h.snapshot(scope, "new:" + scope.sourceRevision);
  const result = await h.manager.open(options());
  assert.deepEqual(result, { status: "committed", partial: true, error, reported: true });
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.code, "compare.snapshot-release-failed");
  assert.equal(h.loads[2].request.isCurrent(), true); await h.manager.dispose(); assert.deepEqual(h.released, ["new:1", "new:2"]);
});

test("close/dispose are idempotent and a disposed manager cannot load or install further snapshots", async () => {
  const h = harness(); await h.manager.open(options());
  assert.deepEqual(await h.manager.close(), { status: "closed" }); await h.manager.close();
  assert.deepEqual(h.released, ["1", "2"]); assert.deepEqual(await h.manager.dispose(), { status: "disposed" });
  assert.deepEqual(await h.manager.open(options()), { status: "cancelled" }); assert.equal(h.loads.length, 2);
  const pending = deferred(), late = harness({ loadSnapshot: () => pending.promise });
  const opening = late.manager.open(options()); await late.manager.dispose(); assert.deepEqual(await opening, { status: "cancelled" });
  pending.resolve(late.snapshot(from, "late")); await turn(); assert.equal(late.released.length, 2); assert.deepEqual(late.logs, []);
});

test("a reentrant replacement requested by install begins after that atomic commit owns its leases", async () => {
  const h = harness(); let replacement, installCount = 0;
  h.load = scope => h.snapshot(scope, "generation:" + h.loads.length);
  h.prepare = () => ({ install() {
    installCount++;
    if (installCount === 1) replacement = h.manager.open(options());
    else {
      assert.deepEqual(h.released, []);
      assert.equal(h.loads[0].request.isCurrent(), true, "previous installation remains alive until replacement commits");
    }
    return true;
  }, discard() {} });
  assert.equal((await h.manager.open(options())).status, "committed");
  assert.equal((await replacement).status, "committed");
  assert.equal(h.released.length, 2); assert.equal(h.loads[2].request.isCurrent(), true);
  assert.deepEqual(h.logs, []); await h.manager.dispose(); assert.equal(h.released.length, 4);
});

test("closing from an install callback releases an adopted pair once after the synchronous commit", async () => {
  const h = harness(); let closing;
  h.prepare = () => ({ install() { closing = h.manager.close(); return true; }, discard() { assert.fail("installed transaction is never discarded"); } });
  assert.equal((await h.manager.open(options())).status, "committed");
  assert.deepEqual(await closing, { status: "closed" }); assert.deepEqual(h.released, ["1", "2"]);
  assert.equal(h.loads[0].request.isCurrent(), false); await h.manager.dispose(); assert.deepEqual(h.released, ["1", "2"]);
});

test("close and dispose report real cleanup exceptions once with the captured source scope after it leaves the active view", async () => {
  for (const operation of ["close", "dispose"]) {
    const error = new Error("release original", { cause: new Error("original release cause") }); let current = true, releases = 0;
    const h = harness({ loadSnapshot(scope) { return h.snapshot(scope, "old", { release() { releases++; throw error; } }); },
      logProcess() { throw new Error("sink cannot mask cleanup"); } });
    const input = options(); input.isCurrent = () => current;
    await h.manager.open(input); input.context.documentId = "new-unrelated-document"; current = false;
    assert.deepEqual(await h.manager[operation](), { status: operation === "close" ? "closed" : "disposed", partial: true, error, reported: true });
    assert.equal(releases, 2); assert.equal(h.logs.length, 1, "same exception identity is recorded once");
    const details = h.logs[0].details;
    assert.equal(h.logs[0].level, "warning"); assert.equal(details.error, error); assert.equal(details.documentId, "single-doc");
    assert.equal(details.fromRevision, 1); assert.equal(details.toRevision, 2); assert.equal(details.operation, "compare.snapshot." + operation);
    assert.equal(details.code, "compare.snapshot-cleanup-failed"); assert.match(h.processLog.toJsonLines(), /original release cause/);
    assert.doesNotMatch(h.processLog.toJsonLines(), /new-unrelated-document/);
    await h.manager.dispose(); assert.equal(h.logs.length, 1);
  }
});

test("ordinary cancelled cleanup remains silent, including shutdown of pending work", async () => {
  const abort = Object.assign(new Error("expected cancelled resource"), { name: "AbortError" });
  const h = harness({ loadSnapshot(scope) { return h.snapshot(scope, "cancelled", { release() { throw abort; } }); } });
  await h.manager.open(options()); assert.deepEqual(await h.manager.close(), { status: "closed" }); assert.deepEqual(h.logs, []);
  const pending = deferred(), waiting = harness({ preparePair: () => pending.promise });
  const opening = waiting.manager.open(options()); await turn();
  assert.deepEqual(await waiting.manager.dispose(), { status: "disposed" }); assert.deepEqual(await opening, { status: "cancelled" });
  pending.resolve({ install() { assert.fail("cancelled candidate"); }, discard() {} }); await turn(); assert.deepEqual(waiting.logs, []);
});

test("an uncooperative load completing after dispose still reports its real release failure against the captured operation", async () => {
  const pending = deferred(), error = new Error("late release failed"), h = harness({ loadSnapshot: () => pending.promise });
  const input = options(), opening = h.manager.open(input);
  assert.deepEqual(await h.manager.dispose(), { status: "disposed" }); assert.deepEqual(await opening, { status: "cancelled" });
  input.context.documentId = "unrelated-view";
  pending.resolve(h.snapshot(from, "late", { release() { throw error; } })); await turn();
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, error); assert.equal(h.logs[0].details.documentId, "single-doc");
  assert.equal(h.logs[0].details.operation, "compare.snapshot.dispose"); assert.doesNotMatch(h.processLog.toJsonLines(), /unrelated-view/);
});

test("cancel stops only pending work while the previous active pair and source leases remain current", async () => {
  const h = harness(); await h.manager.open(options()); const active = h.loads[0].request;
  const pending = deferred(); h.load = () => pending.promise;
  const opening = h.manager.open(options()); assert.deepEqual(await h.manager.cancel(), { status: "cancelled" });
  assert.deepEqual(await opening, { status: "cancelled" }); assert.equal(active.isCurrent(), true); assert.deepEqual(h.released, []);
  pending.resolve(h.snapshot(from, "cancelled-candidate")); await turn();
  assert.deepEqual(h.released, ["cancelled-candidate", "cancelled-candidate"]); assert.equal(active.isCurrent(), true);
  assert.deepEqual(h.logs, []); await h.manager.cancel(); assert.equal(active.isCurrent(), true);
  await h.manager.close(); assert.deepEqual(h.released, ["cancelled-candidate", "cancelled-candidate", "1", "2"]);
});

test("an atomic install's post-commit warning remains an explicit partial result without releasing the installed sources", async () => {
  const error = new Error("post-install refresh failed", { cause: new Error("original presentation cause") }); let warning;
  const h = harness({ preparePair: () => ({ get warning() { return warning; }, install() { warning = error; return true; },
    discard() { assert.fail("installed source cannot be discarded"); } }) });
  assert.deepEqual(await h.manager.open(options()), { status: "committed", partial: true, error, reported: true });
  assert.deepEqual(h.released, []); assert.equal(h.loads[0].request.isCurrent(), true); assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].details.error, error); assert.equal(h.logs[0].details.code, "compare.snapshot-presentation-partial");
  assert.equal(h.logs[0].details.outcome, "committed"); assert.match(h.processLog.toJsonLines(), /original presentation cause/);
  await h.manager.close(); assert.deepEqual(h.released, ["1", "2"]);
});

test("superseding a pending pair reports cleanup failures once in the old scope and preserves its committed replacement", async () => {
  const ready=deferred(),releaseError=new Error("old release failed",{cause:new Error("old release cause")}),discardError=new Error("late discard failed"),
    h=harness({logProcess(){throw new Error("Cleanup diagnostic sink cannot mask a replacement");}});
  h.load=(scope,request)=>request.requestId==="old-request"?h.snapshot(scope,"old",{release(){throw releaseError;}}):h.snapshot(scope,"new:"+scope.sourceRevision);
  h.prepare=(_pair,request)=>request.requestId==="old-request"?ready.promise:{install:()=>true,discard(){}};
  const input={...options(),context:{documentId:"old-document",requestId:"old-request",page:"old-page"}};
  const old=h.manager.open(input);await turn();input.context.documentId="unrelated-current-document";
  assert.equal((await h.manager.open({...options(),context:{documentId:"new-document",requestId:"new-request"}})).status,"committed");
  assert.deepEqual(await old,{status:"cancelled"});await turn();
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].details.error,releaseError);
  ready.resolve({install(){assert.fail("Obsolete prepared work cannot install");},discard(){throw discardError;}});await turn();
  assert.equal(h.logs.length,2);
  for(const entry of h.logs){assert.equal(entry.level,"warning");assert.equal(entry.details.operation,"compare.snapshot.supersede");
    assert.equal(entry.details.code,"compare.snapshot-cleanup-failed");assert.equal(entry.details.documentId,"old-document");assert.equal(entry.details.requestId,"old-request");}
  assert.equal(h.logs[1].details.error,discardError);assert.equal(h.loads[2].request.isCurrent(),true);
  assert.match(h.processLog.toJsonLines(),/old release cause/);assert.doesNotMatch(h.processLog.toJsonLines(),/unrelated-current-document|new-document/);
  await h.manager.dispose();assert.equal(h.logs.length,2);
});

test("a late lease after supersession reports release errors against its abandoned request only", async () => {
  const left=deferred(),right=deferred(),error=new Error("late source release failed"),h=harness();
  h.load=(scope,request)=>request.requestId==="old-request"?(scope.sourceRevision===1?left.promise:right.promise):h.snapshot(scope,"replacement:"+scope.sourceRevision);
  const old=h.manager.open({...options(),context:{documentId:"old-document",requestId:"old-request"}});await turn();
  assert.equal((await h.manager.open(options())).status,"committed");assert.deepEqual(await old,{status:"cancelled"});
  const extra={release(){throw error;}};left.resolve(h.snapshot(from,"late-left",extra));right.resolve(h.snapshot(to,"late-right",extra));await turn();
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].details.error,error);assert.equal(h.logs[0].details.documentId,"old-document");
  assert.equal(h.logs[0].details.operation,"compare.snapshot.supersede");assert.equal(h.loads[2].request.isCurrent(),true);
  await h.manager.dispose();
});

test("a rejected install keeps the previous pair and warns only for real release or discard exceptions", async () => {
  for(const abortOnly of [false,true]){
    const error=abortOnly?Object.assign(new Error("expected cancelled release"),{name:"AbortError"}):new Error("rejected install cleanup failed"),h=harness();
    await h.manager.open(options());const previous=h.loads[0].request;
    h.load=scope=>h.snapshot(scope,"candidate",{release(){throw error;}});
    h.prepare=()=>({install:()=>false,discard(){throw error;}});
    assert.deepEqual(await h.manager.open(options()),{status:"cancelled"});assert.equal(previous.isCurrent(),true);
    assert.equal(h.logs.length,abortOnly?0:1);
    if(!abortOnly){const entry=h.logs[0];assert.equal(entry.level,"warning");assert.equal(entry.details.operation,"compare.snapshot.cancel");
      assert.equal(entry.details.error,error);assert.equal(entry.details.requestId,"command:7");assert.equal(entry.details.code,"compare.snapshot-cleanup-failed");}
    await h.manager.dispose();assert.deepEqual(h.released,["1","2"]);
  }
});

test("external AbortSignal cancellation stays cancelled while owned cleanup failures retain the captured scope", async () => {
  const ready=deferred(),controller=new AbortController(),error=new Error("cancelled source cleanup failed"),h=harness();
  h.load=scope=>h.snapshot(scope,"candidate",{release(){throw error;}});h.prepare=()=>ready.promise;
  const input=options(),opening=h.manager.open({...input,signal:controller.signal});await turn();controller.abort();
  assert.deepEqual(await opening,{status:"cancelled"});assert.equal(h.logs.length,1);
  assert.equal(h.logs[0].details.error,error);assert.equal(h.logs[0].details.operation,"compare.snapshot.cancel");assert.equal(h.logs[0].details.documentId,"single-doc");
  ready.resolve({install(){assert.fail("Cancelled prepared work cannot install");},discard(){throw error;}});await turn();
  assert.equal(h.logs.length,1);await h.manager.dispose();assert.equal(h.logs.length,1);
});
