import test from "node:test";
import assert from "node:assert/strict";
import { createLiveProviderSession } from "../../src/application/live_provider_session.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { timingOverlayToDataset } from "../../src/domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../../src/timing/timing_freshness.js";
import { createProcessLog } from "../../src/app/processLog.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
const info = { designId: "chip", sourceRevision: 1, topModules: ["top"], moduleCount: 2,
  updatedAt: "2026-12-11T00:00:00Z" };
const view = (extra = {}) => ({ documentId: "doc-1", sourceRevision: 1, moduleName: "top", rootModuleName: "top",
  occurrencePath: [], side: null, sessionId: "single:primary", ...extra });
const capabilities = { capabilities: ["hierarchy", "timing", "revisionEvents"],
  timingContexts: [{ corner: "slow", mode: "functional", unit: "ps" }] };
const event = (newRevision = 2, designId = "chip") => ({ type: "revision.changed", eventId: newRevision, designId, newRevision });
function overlay(params = {}, extra = {}) {
  const moduleName = params.moduleName || "top", occurrencePath = params.occurrencePath || [];
  return { designId: "chip", sourceRevision: 1, moduleName, occurrencePath, rootModuleName: params.rootModuleName || "top",
    staRunId: "sta-1", corner: params.corner || "slow", mode: params.mode || "functional", unit: "ps",
    records: [{ objectRef: { kind: "port", canonicalId: "a", displayName: "Input a", escaped: false,
      moduleName, occurrencePath, signalSpan: null }, slack: -100, arrival: 200, required: 100 }], paths: [], ...extra };
}
const same = (left, right) => left.side === right.side && left.moduleName === right.moduleName &&
  left.rootModuleName === right.rootModuleName && JSON.stringify(left.occurrencePath) === JSON.stringify(right.occurrencePath);
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function harness(options = {}) {
  const h = { view: view(), views: [{ ...view(), dataset: null }], requests: [], applies: [], statuses: [], logs: [], order: [],
    active: true, listener: null, events: null, streamStarts: 0, streamCloses: 0, hierarchyDisposes: 0, unsubscribes: 0,
    modules: [{ name: "top", cells: [] }], processLog: createProcessLog() };
  h.port = {
    readView: () => h.view, readTimingViews: () => h.views,
    async applyTiming(dataset, scope) {
      h.applies.push({ dataset, scope });
      if (!scope.isCurrent()) return { status: "cancelled" };
      const target = h.views.find(row => same(row, scope));
      if (target) target.dataset = dataset;
      return { status: "committed" };
    },
    subscribeView(listener) { h.listener = listener; return () => { h.unsubscribes++; h.listener = null; }; },
    ...options.port
  };
  h.session = createLiveProviderSession({ info, documentId: "doc-1", modules: h.modules, capabilities,
    client: { async request(method, params, context) {
      h.requests.push({ method, params, options: context }); h.order.push(method);
      if (options.request) return options.request(method, params, context, h);
      return method === "events.subscribe" ? { subscribed: true, designId: "chip", sourceRevision: 1 } : overlay(params);
    } },
    port: h.port, isCurrent: () => h.active,
    makeHierarchy(args) { h.hierarchyArgs = args; return { dispose() { h.hierarchyDisposes++; } }; },
    makeEvents(args) { h.events = args; h.order.push("makeEvents"); return {
      start() { h.streamStarts++; h.order.push("SSE.start"); }, close() { h.streamCloses++; }
    }; },
    toTimingDataset: timingOverlayToDataset,
    deriveTimingDataset,
    renderStatus(model) { h.statuses.push(model); },
    logProcess(level, phase, message, details) {
      h.logs.push({ level, phase, message, details }); h.processLog.append({ level, phase, message, details });
    },
    ...options.session
  });
  h.changeView = (value, { replaceTiming = true } = {}) => {
    h.view = value;
    if (replaceTiming) h.views = [{ ...value, dataset: null }];
    h.listener?.();
  };
  return h;
}

const backgroundCapabilities = { ...capabilities, capabilities: [...capabilities.capabilities, "providerStateEvents"] };
const background = (eventId, operation = "hierarchy.timing", state = "idle") => ({
  type: "provider.state", eventId, designId: "chip", operation, state
});
const pendingOverlay = params => overlay(params, { staRunId: "pending", records: [] });
const subscribed = { subscribed: true, designId: "chip", sourceRevision: 1 };

test("idle followed by pending retries once, retires the spinner and still accepts a later ready event", async t => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  let ready = true;
  const h = harness({ session: { capabilities: backgroundCapabilities, activity },
    request: (method, params) => method === "events.subscribe" ? subscribed :
      ready ? overlay(params) : pendingOverlay(params) });
  t.after(() => h.session.dispose());
  await h.session.start();
  await h.events.onEvent(background(1));
  ready = false;
  h.changeView(view({ moduleName: "lane", occurrencePath: ["next"] }));
  await flush();
  assert.equal(h.requests.length, 4);
  assert.equal(activity.snapshot().background, null);
  assert.doesNotMatch(h.statuses.at(-1).timingText, /Preparing/);
  assert.equal(h.views[0].dataset, null);
  ready = true;
  await h.events.onEvent(background(2));
  await flush();
  assert.equal(h.views[0].dataset.providerBinding.moduleName, "lane");
  assert.deepEqual(h.logs, []);
});

test("a new ready event during the pending retry is consumed once by the active scope", async t => {
  const first = deferred(), retry = deferred();
  let requests = 0;
  const h = harness({ session: { capabilities: backgroundCapabilities },
    request: (method, params) => method === "events.subscribe" ? subscribed :
      ++requests === 1 ? first.promise : requests === 2 ? retry.promise : overlay(params) });
  t.after(() => h.session.dispose());
  const start = h.session.start();
  await flush();
  h.events.onConnected();
  first.resolve(pendingOverlay());
  await flush();
  assert.equal(requests, 2);
  await h.events.onEvent(background(1));
  await h.events.onEvent(background(2));
  retry.resolve(pendingOverlay());
  await start;
  assert.equal(requests, 3);
  assert.equal(h.applies.length, 1);
  assert.equal(h.views[0].dataset.providerBinding.staRunId, "sta-1");
  assert.deepEqual(h.logs, []);
});

test("reconnecting without a new state frame retires a previous stream's busy activity", async t => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const h = harness({ session: { capabilities: backgroundCapabilities, activity } });
  t.after(() => h.session.dispose());
  await h.session.start();
  h.events.onConnected();
  await h.events.onEvent(background(1, "hierarchy.index", "busy"));
  assert.equal(activity.snapshot().background.detail, "Indexing hierarchy");
  h.events.onConnected();
  assert.equal(activity.snapshot().background, null);
  h.events.onDisconnected();
  assert.match(h.statuses.at(-1).error, /interrupted/);
  h.events.onConnected();
  assert.equal(h.statuses.at(-1).error, "");
  assert.deepEqual(h.logs, []);
});

test("an early refresh and an interrupted pending request replay on connection without waiting for SSE data", async t => {
  for (const early of [true, false]) {
    let ready = false;
    const subscription = deferred(), activity = createWorkbenchActivity({ delayMs: 0 });
    const h = harness({ session: { capabilities: backgroundCapabilities, activity },
      request: (method, params) => method === "events.subscribe" ? subscription.promise :
        ready ? overlay(params) : pendingOverlay(params) });
    t.after(() => h.session.dispose());
    const start = h.session.start();
    if (early) await h.session.refreshTiming();
    subscription.resolve(subscribed);
    await start;
    if (!early) {
      await h.events.onEvent(background(1, "hierarchy.timing", "busy"));
      h.events.onFailure(new Error("connection"), { code: "provider.events-disconnected", error: { message: "lost" } });
    }
    ready = true;
    h.events.onConnected();
    await flush();
    assert.equal(h.applies.length, 1);
    assert.equal(activity.snapshot().background, null);
    assert.equal(h.statuses.at(-1).error, "");
    h.events.onConnected();
    await flush();
    assert.equal(h.requests.length, 3);
  }
});

test("cleanup and status exceptions cannot mask a failed request or prevent session disposal", async () => {
  let failing = false, reenter, h;
  const original = new Error("overlay failed", { cause: new Error("worker") });
  const cleanup = new Error("activity finish");
  const status = new Error("status failed");
  const activity = { begin({ signal }) { return { signal, finish() {
    if (reenter) reenter();
    if (failing) throw cleanup;
  }, update() {}, read() { return {}; } }; }, snapshot: () => ({}) };
  h = harness({ session: { activity, capabilities: backgroundCapabilities, renderStatus() { if (failing) throw status; } },
    request(method) { if (method === "events.subscribe") return subscribed; failing = true; throw original; } });
  await assert.rejects(h.session.start(), error => error === original);
  assert.equal(h.logs.filter(entry => entry.details.error === original).length, 1);
  const failure = h.logs.find(entry => entry.details.error === original).details;
  assert.equal(failure.operation, "provider.timing.refresh");
  assert.equal(failure.error.cause.message, "worker");
  assert.ok(h.logs.some(entry => entry.details.error === cleanup));
  assert.ok(h.logs.some(entry => entry.details.error === status));
  failing = false;
  await h.events.onEvent(background(1, "hierarchy.timing", "busy"));
  reenter = () => { reenter = null; h.session.dispose(); };
  failing = true;
  assert.doesNotThrow(() => h.session.dispose());
  assert.deepEqual([h.streamCloses, h.unsubscribes, h.hierarchyDisposes], [1, 1, 1]);
});

test("managed timing distinguishes an unbound definition from an actual chip occurrence", async t => {
  const h = harness({ session: { capabilities: backgroundCapabilities },
    request: (method, params) => method === "events.subscribe" ? subscribed : pendingOverlay(params) });
  t.after(() => h.session.dispose());
  await h.session.start();
  await h.events.onEvent(background(1, "hierarchy.timing", "busy"));
  h.changeView(view({ moduleName: "lane", rootModuleName: "lane" }));
  await flush();
  assert.match(h.statuses.at(-1).timingText, /Select an instance/);
  h.changeView(view({ moduleName: "lane", occurrencePath: ["a"] }));
  await flush();
  assert.equal(h.statuses.at(-1).timingText, "Preparing timing…");
  assert.deepEqual(h.logs, []);
});

test("a pending timing run refreshes each current occurrence once on readiness, including an overtaken reply", async t => {
  for (const race of [false, true]) {
    const first = deferred();
    let queries = 0;
    const h = harness({ session: { capabilities: backgroundCapabilities },
      request: (method, params) => method === "events.subscribe" ? subscribed :
        ++queries === 1 ? first.promise : overlay(params) });
    t.after(() => h.session.dispose());
    const started = h.session.start(); await flush();
    await h.events.onEvent(background(1, "hierarchy.timing", "busy"));
    assert.equal(h.statuses.at(-1).busy, undefined);
    assert.match(h.statuses.at(-1).timingText, /Preparing/);
    if (race) await h.events.onEvent(background(2));
    first.resolve(pendingOverlay());
    await started;
    if (!race) {
      assert.equal(h.applies.length, 0);
      assert.equal(h.statuses.at(-1).loading, false);
      await h.events.onEvent(background(2));
    }
    await flush();
    await h.events.onEvent(background(3)); // reconnect while already ready
    assert.equal(queries, 2);
    assert.equal(h.applies.length, 1);
    assert.equal(h.applies[0].dataset.providerBinding.staRunId, "sta-1");
    assert.equal(h.statuses.at(-1).timingText, "");
    assert.deepEqual(h.logs, []);
  }
});

test("background failure aborts stale timing, reports once on reconnect and preserves log details in JSONL", async t => {
  const first = deferred();
  const h = harness({ session: { capabilities: backgroundCapabilities },
    request: method => method === "events.subscribe" ? subscribed : first.promise });
  t.after(() => h.session.dispose());
  const started = h.session.start(); await flush();
  const signal = h.requests.at(-1).options.signal;
  for (const id of [1, 2]) await h.events.onEvent(background(id, "hierarchy.timing.failed"));
  assert.equal(signal.aborted, true);
  first.resolve(overlay());
  assert.equal((await started).status, "cancelled");
  assert.equal(h.applies.length, 0);
  assert.match(h.statuses.at(-1).error, /Timing analysis failed/);
  assert.equal(h.logs.length, 1);
  const { details } = JSON.parse(h.processLog.toJsonLines().trim());
  assert.equal(details.code, "hierarchy.timing.failed");
  assert.equal(details.operation, "provider.background");
  assert.equal(details.eventId, 1);
  assert.equal(details.documentRevision, 1);
  assert.match(details.error.stack, /live_provider_session/);
  await h.events.onEvent(background(3, "hierarchy.index.failed"));
  await h.events.onEvent(background(4));
  assert.match(h.statuses.at(-1).error, /indexing failed/);
  await h.events.onEvent(background(5, "hierarchy.index"));
  assert.equal(h.statuses.at(-1).error, "");
});

test("indexing progress never blocks the hierarchy, and an index failure stops waiting for STA", async t => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const h = harness({ session: { capabilities: backgroundCapabilities, activity },
    request: (method, params) => method === "events.subscribe" ? subscribed : pendingOverlay(params) });
  t.after(() => h.session.dispose());
  await h.session.start();
  await h.events.onEvent(background(1, "hierarchy.index", "busy"));
  await h.events.onEvent(background(2, "hierarchy.timing", "busy"));
  assert.equal(h.statuses.at(-1).timingText, "Indexing hierarchy…");
  assert.equal(activity.snapshot().background.detail, "Indexing hierarchy");
  assert.equal(activity.snapshot().foreground, null);
  assert.equal(h.statuses.at(-1).loading, false);
  assert.equal(h.statuses.at(-1).busy, undefined);
  await h.events.onEvent(background(3, "hierarchy.index.failed"));
  assert.equal(activity.snapshot().background, null);
  assert.equal(h.statuses.at(-1).timingText, "");
  assert.match(h.statuses.at(-1).error, /indexing failed/);
  await h.events.onEvent(background(4));
  assert.equal(h.requests.length, 2);
  assert.equal(h.applies.length, 0);
  assert.equal(JSON.parse(h.processLog.toJsonLines().trim()).details.code, "hierarchy.index.failed");
});

test("one passive shell wait spans pending, indexing and STA and retires on readiness, disconnect or disposal", async () => {
  for (const outcome of ["idle", "disconnect", "dispose", "revision"]) {
    let ready = false;
    const activity = createWorkbenchActivity({ delayMs: 0 });
    const h = harness({ session: { capabilities: backgroundCapabilities, activity },
      request: (method, params) => method === "events.subscribe" ? subscribed :
        ready ? overlay(params) : pendingOverlay(params) });
    await h.session.start();
    const first = activity.snapshot().background;
    assert.ok(first.showWhenIdle && !first.cancellable);
    assert.equal(first.operation, "provider.background");
    await h.events.onEvent(background(1, "hierarchy.index", "busy"));
    await h.events.onEvent(background(2, "hierarchy.timing", "busy"));
    assert.equal(activity.snapshot().background.detail, "Indexing hierarchy");
    await h.events.onEvent(background(3, "hierarchy.index"));
    assert.equal(activity.snapshot().background.detail, "Preparing timing");
    assert.equal(activity.snapshot().background.activityId, first.activityId);
    if (outcome === "disconnect") {
      h.events.onFailure(new Error("network"), { code: "provider.events-disconnected", error: { message: "interrupted" } });
      assert.match(h.statuses.at(-1).error, /interrupted/);
      assert.equal(activity.snapshot().background, null);
      assert.equal(h.logs.length, 1);
    }
    if (outcome === "revision") await h.events.onEvent(event(4));
    else if (outcome === "dispose") h.session.dispose();
    else {
      ready = true;
      await h.events.onEvent(background(4));
      await flush();
      assert.equal(h.applies.length, 1);
      assert.equal(h.statuses.at(-1).error, "");
    }
    assert.equal(activity.snapshot().background, null);
    assert.equal(activity.snapshot().foreground, null);
    h.session.dispose();
  }
});

test("explicit refresh waits for STA without replacing a subsequent imported report", async t => {
  for (const replace of [false, true]) {
    let queries = 0;
    const h = harness({ session: { capabilities: backgroundCapabilities },
      request: (method, params) => method === "events.subscribe" ? subscribed :
        ++queries === 1 ? pendingOverlay(params) : overlay(params) });
    t.after(() => h.session.dispose());
    h.views[0].dataset = { source: "manual" };
    await h.session.start();
    assert.equal(queries, 0);
    await h.session.refreshTiming({ foreground: true });
    if (replace) h.views[0].dataset = { source: "newer" };
    await h.events.onEvent(background(1));
    await flush();
    assert.equal(queries, replace ? 1 : 2);
    if (replace) assert.equal(h.views[0].dataset.source, "newer");
    else assert.equal(h.views[0].dataset.providerBinding.staRunId, "sta-1");
    assert.deepEqual(h.logs, []);
  }
});

test("automatic requests track both Compare paths and changing only the inactive pane cancels only its request", async t => {
  const slow = deferred();
  const h = harness({ request: (method, params) => method === "events.subscribe" ? subscribed :
    params.occurrencePath[0] === "old" ? slow.promise : overlay(params) });
  t.after(() => h.session.dispose());
  await h.session.start();
  const left = view({ moduleName: "child", occurrencePath: ["a"], side: "left", sessionId: "compare:left" });
  const right = view({ moduleName: "child", occurrencePath: ["old"], side: "right", sessionId: "compare:right" });
  h.view = left; h.views = [left, right]; h.listener(); await flush();
  const signals = h.requests.slice(-2).map(row => row.options.signal);
  assert.equal(left.dataset.providerBinding.occurrencePath[0], "a");
  assert.equal(right.dataset, undefined);
  h.views[1] = { ...right, occurrencePath: ["b"] }; h.listener(); await flush();
  assert.deepEqual(signals.map(signal => signal.aborted), [false, true]);
  assert.equal(h.views[1].dataset.providerBinding.occurrencePath[0], "b");
  slow.reject(new Error("superseded failure")); await flush();
  h.view = h.views[1]; h.listener(); await flush();
  assert.deepEqual(h.requests.slice(2).map(row => row.params.occurrencePath), [["a"], ["old"], ["b"]]);
  assert.deepEqual(h.logs, []);
});

test("a refresh on one Compare side during subscription does not suppress startup on its peer", async t => {
  const subscription = deferred();
  const h = harness({ request: (method, params) => method === "events.subscribe" ? subscription.promise : overlay(params) });
  t.after(() => h.session.dispose());
  const left = view({ side: "left", occurrencePath: ["a/b"] });
  const right = view({ side: "right", occurrencePath: ["a", "b"] });
  h.view = left;
  h.views = [left, right];
  const start = h.session.start();
  await h.session.refreshTiming({ foreground: true });
  subscription.resolve(subscribed);
  await start;
  assert.deepEqual(h.applies.map(item => item.scope.side), ["left", "right"]);
  const error = new Error("failed right projection");
  h.port.applyTiming = async (_dataset, scope) => {
    if (scope.side === "left") return { status: "cancelled" };
    throw error;
  };
  await assert.rejects(h.events.onEvent(event()), value => value === error);
  assert.deepEqual(h.logs.map(({ details }) => [details.operation, details.side, details.error]),
    [["provider.timing.invalidate", "right", error]]);
});

test("a connected stream with no state replay does not leave a passive wait after pending", async t => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const h = harness({ session: { activity, capabilities: backgroundCapabilities },
    request: (method, params) => method === "events.subscribe" ? subscribed : pendingOverlay(params) });
  t.after(() => h.session.dispose());
  await h.session.start();
  h.events.onConnected();
  await flush();
  assert.equal(activity.snapshot().background, null);
  assert.equal(h.requests.length, 3);
  await h.events.onEvent(background(1, "hierarchy.timing", "busy"));
  assert.equal(activity.snapshot().background.detail, "Preparing timing");
  h.session.dispose();
  assert.equal(activity.snapshot().background, null);
});

test("manual reports beat in-flight and future automatic timing, explicit refresh re-enables live values", async t => {
  const delayed = deferred(), manual = { records: [{ point: "Q", slack: 5 }] };
  let queries = 0;
  const h = harness({ request: (method, params) => method === "events.subscribe" ? subscribed :
    ++queries === 1 ? delayed.promise : overlay(params) });
  t.after(() => h.session.dispose());
  const starting = h.session.start(); await flush();
  h.views[0].dataset = manual;
  delayed.resolve(overlay());
  assert.equal((await starting).status, "cancelled");
  h.changeView(view({ moduleName: "child", occurrencePath: ["b"] }));
  h.views[0].dataset = manual; await flush();
  assert.equal(queries, 1); assert.equal(h.applies.length, 0);
  assert.equal(h.views[0].dataset, manual);
  assert.equal((await h.session.refreshTiming({ foreground: true })).status, "committed");
  assert.deepEqual(h.views[0].dataset.providerBinding.occurrencePath, ["b"]);
  assert.deepEqual(h.logs, []);
});

test("an advertised busy event keeps the current timing until the revision event invalidates it", async t => {
  const h = harness({ session: { capabilities: { ...capabilities, capabilities: [...capabilities.capabilities, "providerStateEvents"] } } });
  t.after(() => h.session.dispose());
  await h.session.start();
  const before = h.views[0].dataset;
  const busy = { type: "provider.state", designId: "chip", eventId: 1, state: "busy", operation: "opt", retryAfterMs: 2000 };
  await h.events.onEvent(busy);
  assert.deepEqual(h.statuses.at(-1).busy, busy);
  assert.equal(h.views[0].dataset, before);
  await h.events.onEvent(event(2));
  assert.match(h.statuses.at(-1).timingText, /Stale timing/);
  await h.events.onEvent({ type: "provider.state", designId: "chip", eventId: 3, state: "idle" });
  assert.equal(h.statuses.at(-1).busy, undefined);
  assert.equal(h.statuses.at(-1).availableRevision, 2);
  assert.equal(h.statuses.at(-1).displayedRevision, 1);
});

test("a delayed subscription cannot supersede explicit timing issued during lazy startup", async t => {
  const subscribed = deferred(), timing = deferred(), activity = createWorkbenchActivity({ delayMs: 0 });
  const h = harness({ session: { activity }, request: method =>
    method === "events.subscribe" ? subscribed.promise : timing.promise });
  t.after(() => h.session.dispose());
  const starting = h.session.start();
  const foreground = h.session.refreshTiming({ foreground: true });
  const { signal } = h.requests.at(-1).options;
  subscribed.resolve({ subscribed: true, designId: "chip", sourceRevision: 1 });
  await flush();
  assert.equal(signal.aborted, false);
  assert.equal(h.requests.length, 2);
  assert.equal(activity.snapshot().foreground.operation, "provider.timing.refresh");
  timing.resolve(overlay());
  assert.equal((await foreground).status, "committed");
  assert.equal((await starting).status, "started");
  assert.equal(h.applies.length, 1);
  assert.deepEqual(h.logs, []);
});

test("automatic timing is background work and explicit refresh cancels presentation with the fetch signal", async t => {
  const activity = createWorkbenchActivity({ delayMs: 0 }), phases = [];
  const h = harness({ session: { activity } });
  t.after(() => h.session.dispose());
  activity.subscribe(({ background }) => { if (background) phases.push(background.phase); });
  await h.session.start();
  assert.deepEqual(phases, ["connecting", "fetching", "timing"]);
  assert.equal(activity.snapshot().background, null);
  const started = deferred(), gate = deferred();
  h.port.applyTiming = async (_dataset, scope) => {
    scope.onProgress({ phase: "render", detail: "Rendering timing" });
    started.resolve(scope);
    return gate.promise;
  };
  const pending = h.session.refreshTiming({ foreground: true });
  const scope = await started.promise;
  assert.equal(activity.snapshot().foreground.phase, "render");
  assert.equal(scope.signal, h.requests.at(-1).options.signal);
  activity.cancelChannel();
  assert.equal(scope.signal.aborted, true);
  gate.reject(new Error("late projection failure"));
  assert.deepEqual(await pending, { status: "cancelled" });
  assert.equal(h.statuses.at(-1).loading, false);
  assert.deepEqual(h.logs, []);
});

test("automatic timing waits for an active foreground view without cancelling it", async t => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const h = harness({ session: { activity } });
  t.after(() => h.session.dispose());
  const view = activity.begin({ operation: "view.single", title: "Switching view" });
  const pending = h.session.refreshTiming();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.applies.length, 0);
  assert.equal(view.isCurrent(), true);
  view.finish();
  assert.equal((await pending).status, "committed");
  assert.equal(h.applies.length, 1);
  assert.equal(activity.snapshot().background, null);
});

test("one source session subscribes once before SSE and auto-loads timing through the shared presentation port", async () => {
  const before = JSON.stringify({ info, capabilities }), h = harness();
  assert.equal(h.requests.length, 0); assert.equal(h.hierarchyArgs.modules, h.modules);
  assert.equal(h.hierarchyArgs.context.documentRevision, 1);
  const first = h.session.start(); assert.equal(h.session.start(), first);
  assert.deepEqual(await first, { status: "started" });
  assert.deepEqual(h.order, ["events.subscribe", "makeEvents", "SSE.start", "timing.getOverlay"]);
  assert.deepEqual(h.requests[0].params, { designId: "chip", sinceRevision: 1 });
  assert.deepEqual(h.requests[1].params, { designId: "chip", revision: 1, moduleName: "top", rootModuleName: "top",
    occurrencePath: [], scope: "module", corner: "slow", mode: "functional" });
  assert.equal(h.applies.length, 1); assert.equal(h.applies[0].dataset.records[0].slack, -0.1);
  assert.equal(h.applies[0].dataset.providerBinding.unit, "ps"); assert.equal(h.applies[0].dataset.freshness.status, "fresh");
  assert.equal(h.applies[0].scope.documentRevision, 1); assert.equal(h.applies[0].scope.sessionId, "single:primary");
  assert.equal(h.statuses.at(-1).canRefreshTiming, true); assert.equal(h.statuses.at(-1).loading, false);
  assert.equal(JSON.stringify({ info, capabilities }), before); assert.deepEqual(h.logs, []);
  h.session.dispose(); h.session.dispose();
  assert.equal(h.streamCloses, 1); assert.equal(h.hierarchyDisposes, 1); assert.equal(h.unsubscribes, 1);
  assert.equal(h.hierarchyArgs.signal.aborted, true);
});

test("capability absence and legacy default/default analysis are explicit normal states", async () => {
  const empty = harness({ session: { capabilities: { capabilities: ["hierarchy"] } } });
  assert.deepEqual(await empty.session.start(), { status: "started" }); assert.deepEqual(empty.requests, []);
  assert.equal(empty.statuses.at(-1).hasTiming, false); assert.equal(empty.statuses.at(-1).canRefreshTiming, false);
  assert.deepEqual(await empty.session.refreshTiming(), { status: "unsupported" }); empty.session.dispose();
  const legacy = harness({ session: { capabilities: { capabilities: ["timing"] } } });
  await legacy.session.start(); assert.equal(legacy.requests[0].params.corner, "default"); assert.equal(legacy.requests[0].params.mode, "default");
  assert.equal(legacy.applies[0].dataset.freshness.status, "fresh"); legacy.session.dispose();
});

test("view notifications coalesce only canonical module/root/path/side changes and ignore projection feedback", async () => {
  const h = harness(); await h.session.start();
  for (let index = 0; index < 3; index++) { h.view = { ...h.view, selection: [index], sessionRevision: index, viewport: { x: index } }; h.listener(); }
  await flush(); assert.equal(h.requests.length, 2);
  h.changeView(view({ moduleName: "child", occurrencePath: ["u/left[1]"] }));
  h.changeView(view({ moduleName: "child", rootModuleName: "second", occurrencePath: ["u/left[1]"], side: "left", sessionId: "compare:left" }));
  await flush(); assert.equal(h.requests.length, 3);
  assert.deepEqual(h.requests.at(-1).params.occurrencePath, ["u/left[1]"]);
  assert.equal(h.requests.at(-1).params.rootModuleName, "second"); assert.equal(h.requests.at(-1).params.scope, "occurrence");
  assert.equal(h.applies.at(-1).scope.side, "left");
  h.listener(); await flush(); assert.equal(h.requests.length, 3); h.session.dispose();
});

test("a queued view notification cannot supersede explicit timing for that same occurrence", async t => {
  const h = harness();
  t.after(() => h.session.dispose());
  await h.session.start();
  h.changeView(view({ moduleName: "child", occurrencePath: ["u0"] }));
  const explicit = h.session.refreshTiming({ foreground: true });
  const request = h.requests.at(-1);
  assert.equal((await explicit).status, "committed");
  await flush();
  assert.equal(request.options.signal.aborted, false);
  assert.equal(h.requests.length, 3);
  assert.equal(h.applies.length, 2);
  assert.deepEqual(h.logs, []);
});

test("a superseded timing request is aborted and cannot replace the new occurrence or log its old error", async () => {
  const pending = deferred(); let query = 0;
  const h = harness({ request(method, params) {
    if (method === "events.subscribe") return { subscribed: true, designId: "chip", sourceRevision: 1 };
    return ++query === 1 ? pending.promise : overlay(params);
  } });
  const start = h.session.start(); await flush(); const old = h.requests[1];
  h.changeView(view({ moduleName: "child", occurrencePath: ["u/a"] })); await flush();
  assert.equal(old.options.signal.aborted, true); assert.equal(h.applies.length, 1);
  const original = new Error("old source failed"); pending.reject(original);
  assert.deepEqual(await start, { status: "cancelled" }); assert.deepEqual(h.logs, []);
  assert.equal(h.views[0].dataset.providerBinding.moduleName, "child"); h.session.dispose();
});

test("revision events update availability and invalidate both timing sides without changing source or invoking layout", async () => {
  const h = harness(); await h.session.start();
  const left = view({ side: "left", sessionId: "compare:left" }), right = view({ side: "right", moduleName: "child",
    rootModuleName: "second", occurrencePath: ["u/right"], sessionId: "compare:right" });
  const leftData = h.views[0].dataset, rightData = timingOverlayToDataset(overlay(right), { rootModuleName: "second" });
  h.view = left; h.views = [{ ...left, dataset: leftData }, { ...right, dataset: rightData }];
  const sourceBefore = JSON.stringify({ info, leftData, rightData }), requestsBefore = h.requests.length;
  await h.events.onEvent(event(2));
  assert.equal(h.session.availableRevision(), 2); assert.equal(h.requests.length, requestsBefore);
  assert.equal(h.view.sourceRevision, 1); assert.equal(h.applies.length, 3);
  for (const row of h.views) {
    assert.equal(row.dataset.freshness.status, "stale"); assert.equal(row.dataset.records.length, 0);
    assert.equal(row.dataset.allowCriticalHighlight, false); assert.equal(row.dataset.sourceTiming.records.length, 1);
  }
  assert.equal(JSON.stringify({ info, leftData, rightData }), sourceBefore);
  assert.equal(h.statuses.at(-1).displayedRevision, 1); assert.equal(h.statuses.at(-1).availableRevision, 2);
  assert.equal(h.statuses.at(-1).canRefreshTiming, false);
  assert.equal(h.statuses.at(-1).timingText, "Stale timing (rev 1 ≠ current rev 2)");
  assert.equal(h.logs.length, 2); assert.ok(h.logs.every(item => item.level === "warning" && item.details.code === "timing.stale-revision"));
  assert.equal(h.logs[0].details.unit, "ps"); assert.equal(h.logs[0].details.staRunId, "sta-1");
  assert.equal(h.logs[0].details.documentId, "doc-1"); assert.equal(h.logs[0].details.documentRevision, 1);
  assert.deepEqual(await h.session.refreshTiming(), { status: "stale" }); assert.equal(h.requests.length, requestsBefore);
  await h.events.onEvent(event(2)); await h.events.onEvent(event(1)); await h.events.onEvent(event(9, "other"));
  assert.equal(h.applies.length, 3); assert.equal(h.logs.length, 2);
  assert.doesNotMatch(h.processLog.toJsonLines(), /"records"|"objectRef"|"graphs"/); h.session.dispose();
});

test("one side failing to present stale timing cannot leave the other side's critical metrics enabled", async t => {
  const original = new Error("left projection failed"), h = harness();
  t.after(() => h.session.dispose());
  await h.session.start();
  const left = view({ side: "left", sessionId: "compare:left" });
  const right = view({ side: "right", sessionId: "compare:right" });
  const dataset = h.views[0].dataset;
  h.view = left;
  h.views = [{ ...left, dataset }, { ...right, dataset }];
  const apply = h.port.applyTiming;
  h.port.applyTiming = async (data, scope) => {
    if (scope.side === "left") throw original;
    return apply(data, scope);
  };
  await assert.rejects(h.events.onEvent(event(2)), error => error === original);
  assert.equal(h.views[1].dataset.allowCriticalHighlight, false);
  assert.equal(h.views[1].dataset.records.length, 0);
  const errors = h.logs.filter(row => row.level === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].details.error, original);
  assert.equal(errors[0].details.operation, "provider.timing.invalidate");
  assert.equal(errors[0].details.side, "left");
  assert.equal(errors[0].details.documentRevision, 1);
  assert.match(h.processLog.toJsonLines(), /left projection failed/);
  assert.doesNotMatch(h.processLog.toJsonLines(), /"records"|"objectRef"|"graphs"/);
});

test("an advanced subscription acknowledgement invalidates old metrics before any timing RPC", async () => {
  const h = harness({ request(method, params) {
    return method === "events.subscribe" ? { subscribed: true, designId: "chip", sourceRevision: 4 } : overlay(params);
  } });
  h.views[0].dataset = timingOverlayToDataset(overlay());
  await h.session.start(); assert.equal(h.session.availableRevision(), 4);
  assert.deepEqual(h.requests.map(row => row.method), ["events.subscribe"]); assert.equal(h.streamStarts, 1);
  assert.equal(h.views[0].dataset.freshness.status, "stale"); h.session.dispose();
});

test("late timing results are cancelled when a new source revision becomes available", async () => {
  const pending = deferred(), h = harness({ request(method) {
    return method === "events.subscribe" ? { subscribed: true, designId: "chip", sourceRevision: 1 } : pending.promise;
  } });
  const started = h.session.start(); await flush();
  await h.events.onEvent(event()); assert.equal(h.requests[1].options.signal.aborted, true);
  pending.resolve(overlay()); assert.deepEqual(await started, { status: "cancelled" });
  assert.deepEqual(h.applies, []); assert.deepEqual(h.logs, []); h.session.dispose();
});

test("timing and ordinary port errors preserve the old valid data and log the original exception once", async () => {
  const original = new Error("conversion failed", { cause: new Error("original cause") });
  let broken = false;
  const h = harness({ session: { toTimingDataset(...args) { if (broken) throw original; return timingOverlayToDataset(...args); } } });
  await h.session.start(); const previous = h.views[0].dataset; broken = true;
  await assert.rejects(h.session.refreshTiming(), error => error === original);
  assert.equal(h.views[0].dataset, previous); assert.equal(h.applies.length, 1); assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].details.error, original); assert.equal(h.logs[0].details.operation, "provider.timing.refresh");
  assert.match(h.processLog.toJsonLines(), /original cause/); assert.match(h.processLog.toJsonLines(), /live_provider_session\.test\.js/);
  assert.equal(h.statuses.at(-1).loading, false); assert.equal(h.statuses.at(-1).error, "Could not refresh timing");
  h.session.dispose();
});

test("client-owned errors and already-reported presentation failures are not logged twice", async () => {
  const original = Object.assign(new Error("request original"), { code: "provider.timeout" });
  const h = harness({ request() { throw original; }, session: { wasReported: error => error === original } });
  await assert.rejects(h.session.start(), error => error === original); assert.deepEqual(h.logs, []); h.session.dispose();
  const presented = new Error("present original"), p = harness({ port: { async applyTiming() { return { status: "failed", error: presented, reported: true }; } } });
  await assert.rejects(p.session.start(), error => error === presented); assert.deepEqual(p.logs, []); p.session.dispose();
});

test("a committed presentation partial failure stays explicit with its original error", async () => {
  const original = new Error("post commit refresh failed"), h = harness({ port: {
    async applyTiming() { return { status: "committed", partial: true, error: original, reported: true }; }
  } });
  const result = await h.session.start(); assert.equal(result.status, "started"); assert.equal(result.partial, true);
  assert.equal(result.error, original); assert.deepEqual(h.logs, []);
  assert.match(h.statuses.at(-1).error, /incomplete/); h.session.dispose();
});

test("SSE failures use only transport's safe snapshot in Process Log details and JSONL", async () => {
  const h = harness(); await h.session.start();
  const original = new SyntaxError("PRIVATE_TOKEN PRIVATE_NETLIST_SENTINEL"), snapshot = {
    name: "SyntaxError", message: "Provider event body omitted", stack: "SyntaxError: body omitted\n at provider_events.js:20:3"
  };
  h.events.onFailure(original, { operation: "provider.events", code: "provider.events-disconnected", category: "protocol", error: snapshot });
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, snapshot);
  const output = h.processLog.toJsonLines(); assert.match(output, /provider.events-disconnected/); assert.match(output, /SyntaxError/);
  assert.doesNotMatch(output, /PRIVATE_TOKEN|PRIVATE_NETLIST_SENTINEL/);
  h.active = false; h.events.onFailure(original, { error: snapshot }); assert.equal(h.logs.length, 1); h.session.dispose();
});

test("an event presentation failure is original, once reported, and does not masquerade as an applied event", async () => {
  const original = new Error("projection failed"), h = harness(); await h.session.start();
  h.port.applyTiming = async () => { throw original; };
  await assert.rejects(h.events.onEvent(event()), error => error === original);
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, original);
  h.events.onFailure(original, { code: "provider.events-callback-failed", error: { name: "Error", message: "safe" } });
  assert.equal(h.logs.length, 1); assert.equal(h.session.availableRevision(), 2); h.session.dispose();
});

test("source disposal, foreign documents and aborted parent lifetime cannot submit or report late work", async () => {
  for (const stop of [h => h.session.dispose(), h => { h.active = false; }, h => h.parent.abort()]) {
    const pending = deferred(), parent = new AbortController();
    const h = harness({ request(method) { return method === "events.subscribe" ? { subscribed: true, designId: "chip", sourceRevision: 1 } : pending.promise; },
      session: { signal: parent.signal } }); h.parent = parent;
    const start = h.session.start(); await flush(); stop(h); pending.reject(new Error("late transport failure"));
    assert.deepEqual(await start, { status: "cancelled" }); assert.deepEqual(h.applies, []); assert.deepEqual(h.logs, []); h.session.dispose();
  }
  const h = harness(); h.view = view({ documentId: "another" });
  await h.session.start(); assert.deepEqual(h.requests.map(row => row.method), ["events.subscribe"]);
  assert.equal(h.statuses.at(-1).canRefreshTiming, false); h.session.dispose();
});

test("pre-aborted construction disposes the hierarchy and never starts subscriptions", async () => {
  const parent = new AbortController(); parent.abort();
  const h = harness({ session: { signal: parent.signal } });
  assert.equal(h.hierarchyDisposes, 1); assert.equal(h.hierarchyArgs.signal.aborted, true);
  assert.deepEqual(await h.session.start(), { status: "cancelled" });
  assert.deepEqual(h.requests, []); assert.equal(h.listener, null); h.session.dispose();
});

test("a normal presentation cancellation clears the loading state without an error", async () => {
  const h = harness({ port: { async applyTiming() { return { status: "cancelled" }; } } });
  assert.deepEqual(await h.session.start(), { status: "cancelled" });
  assert.equal(h.statuses.at(-1).loading, false); assert.deepEqual(h.logs, []); h.session.dispose();
});

test("a throwing currentness callback in view notifications is owned once instead of escaping the microtask", async () => {
  const original = new Error("scope query failed"); let broken = false;
  const h = harness({ session: { isCurrent() { if (broken) throw original; return true; } } });
  await h.session.start(); broken = true;
  assert.doesNotThrow(() => h.listener()); await flush();
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].details.error, original);
  h.listener(); await flush(); assert.equal(h.logs.length, 1); h.session.dispose();
});

test("a broken status callback cannot prevent derived stale data from replacing effective metrics", async () => {
  const original = new Error("status render failed"); let broken = false;
  const h = harness({ session: { renderStatus() { if (broken) throw original; } } });
  await h.session.start(); broken = true;
  await assert.rejects(h.events.onEvent(event()), error => error === original);
  assert.equal(h.views[0].dataset.freshness.status, "stale"); assert.equal(h.views[0].dataset.records.length, 0);
  assert.equal(h.session.availableRevision(), 2);
  assert.equal(h.logs.filter(item => item.level === "error").length, 1); h.session.dispose();
});

test("an obsolete asynchronous stale presentation rejection is cancelled without attaching its error to the new view", async () => {
  const pending = deferred(), h = harness(); await h.session.start();
  let captured;
  h.port.applyTiming = async (dataset, scope) => { captured = scope; return pending.promise; };
  const advancing = h.events.onEvent(event()); await flush();
  h.changeView(view({ documentId: "another" })); await flush();
  assert.equal(captured.signal.aborted, true);
  pending.reject(new Error("old stale projection failed"));
  assert.deepEqual(await advancing, { status: "cancelled" });
  assert.deepEqual(h.logs, []); h.session.dispose();
});

test("a still-current cancelled stale presentation returns cancellation and never claims a commit or warning", async () => {
  const h = harness(); await h.session.start();
  h.port.applyTiming = async () => ({ status: "cancelled" });
  const previous = h.views[0].dataset;
  assert.deepEqual(await h.events.onEvent(event()), { status: "cancelled" });
  assert.equal(h.views[0].dataset, previous); assert.deepEqual(h.logs, []);
  assert.equal(h.statuses.at(-1).canRefreshTiming, false); h.session.dispose();
});

test("a pending timing presentation receives a generation signal and cannot commit after an occurrence switch", async () => {
  const pending = deferred(); let first = true, captured;
  const h = harness();
  const install = h.port.applyTiming;
  h.port.applyTiming = async (dataset, scope) => {
    if (first) { first = false; captured = scope; await pending.promise; }
    return install(dataset, scope);
  };
  const started = h.session.start(); await flush();
  h.changeView(view({ moduleName: "child", rootModuleName: "second", occurrencePath: ["u/slash"] })); await flush();
  assert.equal(captured.signal.aborted, true); assert.equal(captured.isCurrent(), false);
  pending.resolve(); assert.deepEqual(await started, { status: "cancelled" });
  assert.equal(h.views[0].dataset.providerBinding.moduleName, "child"); assert.deepEqual(h.logs, []); h.session.dispose();
});
