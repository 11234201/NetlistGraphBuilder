import assert from "node:assert/strict";
import test from "node:test";
import { createProcessLogController } from "../../src/ui/process_log_controller.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { exportProcessLog } from "../../src/application/log_export.js";
import { createProviderClient } from "../../src/platform/provider_client.js";
import { bindRemoteWorkbench } from "../../src/app/remote_workbench.js";

function control(value = "") {
  const listeners = {};
  return {
    value,
    hidden: false,
    checked: false,
    textContent: "",
    innerHTML: "",
    scrollTop: 0,
    scrollHeight: 20,
    attributes: {},
    addEventListener: (type, handler) => { listeners[type] = handler; },
    setAttribute(name, next) { this.attributes[name] = next; },
    fire(type) { return listeners[type]?.({ target: this }); }
  };
}

function setupLog(options = {}) {
  const elements = Object.fromEntries(["toggleButton", "count", "controls", "levelFilter", "phaseFilter", "autoScroll",
    "copyButton", "exportButton", "clearButton", "list", "hiddenError", "restoreFilters", "designWarnings"].map((key) => [key, control()]));
  elements.list.querySelector = () => null;
  elements.list.hidden = true;
  const statuses = [];
  const controller = createProcessLogController({ elements, setStatus: (message) => statuses.push(message),
    copyText: async () => {}, downloadText() {}, ...options });
  return { elements, statuses, controller };
}

test("hidden errors preserve the filters until explicit reveal, with return and eviction", () => {
  const { controller, elements:e } = setupLog({ capacity:2 });
  e.phaseFilter.value = "layout";
  e.levelFilter.value = "warning";
  const sequence = controller.append("warning","parse","partial");
  controller.designWarnings({ sequence, warningCount:2 });
  assert.match(e.designWarnings.textContent, /2/);
  const error = Error("broken");
  controller.append("error","parse","broken", {error});
  controller.append("error","parse","duplicate", {error}, {onlyIfUnreported:true});
  assert.equal(e.hiddenError.hidden, false);
  assert.equal(e.phaseFilter.value, "layout");
  e.hiddenError.fire("click");
  assert.equal(e.levelFilter.value, "error");
  assert.equal(e.phaseFilter.value, "");
  assert.equal(e.restoreFilters.hidden, false);
  assert.match(e.list.innerHTML, /broken/);
  e.restoreFilters.fire("click");
  assert.deepEqual([e.phaseFilter.value, e.levelFilter.value], ["layout", "warning"]);
  controller.append("error","runtime","second");
  assert.equal(e.designWarnings.hidden, true);
  controller.append("info","runtime","later");
  controller.append("info","runtime","later");
  assert.equal(e.hiddenError.hidden, true);
  controller.append("error","runtime","another");
  controller.clear();
  assert.equal(e.hiddenError.hidden, true);
  assert.equal(e.restoreFilters.hidden, true);
});

test("copy reports exactly the JSONL snapshot even if filters and contents change", async () => {
  let done, lines;
  const {controller, elements, statuses} = setupLog({ copyText(text) {
    lines = text.split("\n").map(JSON.parse);
    return new Promise(resolve => { done = resolve; });
  } });
  const first = controller.append("info","parse","one");
  const second = controller.append("warning","parse","two");
  const copying = controller.copy();
  controller.append("info","parse","three");
  elements.levelFilter.value = "error";
  controller.clear();
  done();
  await copying;
  assert.equal(statuses.at(-1), "Copied 2 log entry(s)");
  assert.deepEqual(lines.map(e => e.sequence), [first, second]);
});

test("batch error navigation returns the owning sequence and never opens unrelated rows after eviction", () => {
  const { controller, elements, statuses } = setupLog({ capacity: 1 });
  const error = new Error("parse failed");
  const sequence = controller.append("error", "parse", "original", { error, operation: "import.netlist" });
  const correlated = controller.append("error", "import", "batch", { error }, { onlyIfUnreported: true });
  assert.equal(correlated, sequence);
  assert.equal(sequence, controller.model.entries()[0].sequence);
  controller.append("error", "parse", "replacement", { error: new Error("independent failure") });
  controller.toggle(false);
  controller.revealFailures([sequence]);
  assert.equal(elements.list.hidden, true);
  assert.match(statuses.at(-1), /no longer in Log/);
  controller.dispose();
});

test("Process Log emits bounded classifications across clearing, duplicate reporting and observer failures", () => {
  const events = [];
  const windowTarget = {
    addEventListener() {}, removeEventListener() {},
    CustomEvent: class { constructor(type, { detail }) { Object.assign(this, { type, detail }); } },
    dispatchEvent({type, detail}) {
      assert.equal(type, "ngb:process-log");
      events.push(detail);
      if (detail.level === "warning") throw new Error("broken sink");
    }
  };
  const { controller } = setupLog({ windowTarget });
  const error = new Error("sensitive source data");
  controller.append("info", "layout", "ordinary message");
  controller.append("warning", "layout", "partial", { error, code: "layout.partial", documentId: "private" });
  controller.append("error", "runtime", "same failure", { error }, { onlyIfUnreported: true });
  assert.equal(controller.model.entries().at(-1).details.error.stack, error.stack);
  controller.clear();
  controller.append("error", "runtime", "new", { code: "invalid code with user data" });
  assert.deepEqual(events, [
    { level: "info", code: "log.ready" },
    { level: "warning", code: "layout.partial" },
    { level: "error", code: "unclassified" }
  ]);
  assert.equal(controller.model.entries().length, 1);
  controller.dispose();
});

test("JSONL export pins filtered rows while foreground changes, and cancellation skips download", async () => {
  const activity = createWorkbenchActivity({delayMs: 0}), downloads = [];
  const { controller, elements } = setupLog({ exportLog: options => exportProcessLog(activity, options),
    downloadText: (...args) => downloads.push(args) });
  const primary = activity.begin({ operation: "view.single" });
  elements.levelFilter.value = "warning";
  const issue = new Error("prior failure");
  controller.append("warning", "layout", "kept", {error:issue});
  controller.append("info", "layout", "filtered out");
  const pending = controller.export();
  assert.equal(activity.snapshot().export.operation, "export.log");
  activity.cancelChannel("export");
  await pending;
  assert.equal(downloads.length, 0);
  assert.equal(primary.isCurrent(), true);
  assert.equal(controller.model.entries({ level:"error" }).length, 0);
  const retry = controller.export();
  controller.append("error", "runtime", "remote", {error:issue,requestId:"later"}, { onlyIfUnreported:true });
  controller.clear();
  await retry;
  assert.equal(downloads.length, 1);
  const row = JSON.parse(downloads[0][0]);
  assert.equal(row.message, "kept");
  assert.equal(row.details.error.stack, issue.stack);
  assert.equal(row.details.requestId, undefined);
  assert.equal(activity.snapshot().export, null);
  primary.finish();
});

test("JSONL failures retain the original download error and the export activity context", async () => {
  const activity = createWorkbenchActivity({delayMs: 0});
  const failure = new Error("cannot download", {cause:new Error("denied")});
  const { controller } = setupLog({ exportLog: options => exportProcessLog(activity, options),
    downloadText() { throw failure; } });
  await controller.export();
  const [entry] = controller.model.entries();
  assert.equal(entry.details.code, "export.log-failed");
  assert.equal(entry.details.phase, "save");
  assert.equal(entry.details.error.stack, failure.stack);
  const result = await controller.export({ capture:true });
  assert.equal(JSON.parse(result.text).details.error.cause.message, "denied");
  assert.equal(activity.snapshot().export, null);
});

test("remote receipts enrich the owner error in place and preserve the original cause", () => {
  const {controller} = setupLog();
  const error = new Error("layout failed", {cause:new Error("worker failed")});
  controller.append("error","layout","layout failed",{error,operation:"aig.layout",graphId:"g1"});
  const scope = {error,operation:"module open",requestId:"r1",page:"p1",graphId:"g2",documentVersion:3};
  controller.append("error","navigation","layout failed",scope,{onlyIfUnreported:true});
  controller.append("error","navigation","layout failed",{...scope,requestId:"r2"},{onlyIfUnreported:true});
  assert.equal(controller.model.size,1);
  const {details} = JSON.parse(controller.model.toJsonLines());
  assert.equal(details.graphId,"g1");
  assert.equal(details.operation,"aig.layout");
  assert.equal(details.command,"module open");
  assert.equal(details.requestId,"r1");
  assert.equal(details.page,"p1");
  assert.equal(details.error.cause.message,"worker failed");
});

test("Golden rejection keeps its owner and caller through file and command correlation", () => {
  const {controller} = setupLog();
  const error = Object.assign(new Error("Golden belongs to another source"),{code:"GOLDEN_SOURCE_MISMATCH"});
  controller.append("error","import",error.message,{error,operation:"import.golden",recovery:"retained-previous-view"});
  const scope = {error,requestId:"r1",page:"p1",documentVersion:2,code:error.code};
  for (const details of [{...scope,operation:"import.remote-attachment",command:"golden load",fileIndex:0},
    {...scope,operation:"golden load"}]) {
    controller.append("error","import",error.message,details,{onlyIfUnreported:true});
  }
  assert.equal(controller.model.size,1);
  const {details} = JSON.parse(controller.model.toJsonLines());
  assert.equal(details.operation,"import.golden");
  assert.equal(details.command,"golden load");
  assert.equal(details.fileIndex,0);
  assert.equal(details.commandRequestId,"r1");
  assert.equal(details.page,"p1");
  assert.equal(details.recovery,"retained-previous-view");
  assert.equal(details.error.stack,error.stack);
  controller.dispose();
});

test("a real Provider busy warning retains ownership when the remote command reports the same failure", async () => {
  const downloads = [], { controller, elements } = setupLog({ downloadText: (...args) => downloads.push(args) });
  const client = createProviderClient({
    fetch: async (_url, init) => new Response(JSON.stringify({ jsonrpc:"2.0", id:JSON.parse(init.body).id,
      error:{ code:-32003, message:"busy", data:{ code:"PROVIDER_BUSY" } } }), { headers:{ "content-type":"application/json" } }),
    logProcess: (...args) => controller.append(...args)
  });
  let original;
  try {
    await assert.rejects(client.request("design.getInfo", {}, { context:{ documentId:"doc", documentRevision:3,
      moduleName:"core", occurrencePath:["u_core"], side:"A" } }), error => { original = error; return error.code === "provider.busy"; });
    const owner = controller.model.entries()[0];
    controller.append("error", "navigation", original.message, { error:original, operation:"focus replace", code:original.code,
      requestId:"shell-command-1", documentId:"doc", page:"p1", side:"A", token:"DO_NOT_EXPORT" }, { onlyIfUnreported:true });
    controller.append("error", "navigation", original.message, { error:original, operation:"focus replace",
      requestId:"shell-command-2" }, { onlyIfUnreported:true });
    assert.equal(controller.model.size, 1);
    const [saved] = controller.model.entries();
    assert.equal(saved.level, "warning"); assert.equal(saved.phase, "import");
    assert.equal(saved.details.operation, "provider.request"); assert.equal(saved.details.code, "provider.busy");
    assert.equal(saved.details.requestId, owner.details.requestId);
    assert.equal(saved.details.command, "focus replace"); assert.equal(saved.details.commandRequestId, "shell-command-1");
    assert.equal(saved.details.documentRevision, 3); assert.equal(saved.details.moduleName, "core");
    assert.equal(saved.details.side, "A"); assert.equal(saved.details.page, "p1");
    assert.equal(saved.details.error.stack, owner.details.error.stack);
    assert.deepEqual(saved.details.error.cause, owner.details.error.cause);
    assert.equal(original.cause.data.code, "PROVIDER_BUSY", "correlation must not modify the propagated original failure");
    assert.equal(elements.list.hidden, true, "correlating a warning must not open the error panel");
    controller.export(); assert.equal(downloads.length, 1);
    const [exported] = downloads[0][0].trim().split("\n").map(JSON.parse);
    assert.deepEqual(exported, saved); assert.doesNotMatch(downloads[0][0], /DO_NOT_EXPORT/);
  } finally { client.close(); controller.dispose(); }
});

test("the workbench correlates a failed Focus receipt with the original Provider warning", async t => {
  const { controller } = setupLog();
  const client = createProviderClient({
    fetch: async () => new Response(null, { status: 503 }),
    logProcess: controller.append
  });
  t.after(() => { client.close(); controller.dispose(); });
  const job = { id: "focus-3", name: "focus replace", args: ["u_core"], opts: {} };
  const receipts = [];
  const element = { append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => element };
  const document = { body: element, createElement: () => element, getElementById: () => element };
  const windowTarget = {
    location: { hash: "#ngb=token" }, history: { replaceState() {} }, performance: { getEntriesByType: () => [] },
    setInterval: () => 0, clearInterval() {}, addEventListener() {},
    async fetch(_url, { body }) {
      const request = JSON.parse(body);
      if (request.op === "ack") receipts.push(request);
      const replies = { join: { page: "p1", connection: "c" }, grant: { granted: true },
        poll: receipts.length ? { stopping: true } : { job }, ack: {}, leave: {} };
      return Response.json(replies[request.op]);
    }
  };
  await bindRemoteWorkbench({ document, windowTarget, domainWorkbench: { context: () => ({}) },
    readNetlist: () => ({ mode: "Single", documentId: "doc", moduleName: "core" }),
    navigation: () => client.request("design.getInfo", {}, { context: { documentId: "doc", documentRevision: 3 } }),
    logProcess: controller.append, setStatus() {}
  });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].error.code, "provider.busy");
  assert.equal(controller.model.size, 1);
  const { level, details } = JSON.parse(controller.model.toJsonLines());
  assert.equal(level, "warning");
  assert.equal(details.operation, "provider.request");
  assert.equal(details.command, job.name);
  assert.equal(details.commandRequestId, receipts[0].id);
  assert.ok(details.requestId && details.requestId !== job.id);
  assert.equal(details.page, "p1");
  assert.equal(details.documentRevision, 3);
  assert.ok(details.error.stack && details.error.cause);
});

test("warning correlation expires with its entry and does not merge independent scoped failures", () => {
  const { controller, elements } = setupLog({ capacity:2 });
  const error = new Error("busy", { cause:new Error("write lock") });
  const append = (failure, documentId, requestId) => controller.append("warning", "import", "Provider request failed",
    { error:failure, operation:"provider.request", code:"provider.busy", documentId, requestId });
  const receipt = (failure, requestId) => controller.append("error", "navigation", "busy",
    { error:failure, operation:"focus replace", requestId }, { onlyIfUnreported:true });
  append(error, "doc-A", "rpc-A");
  const peer = new Error("busy", { cause:new Error("write lock") }); append(peer, "doc-B", "rpc-B");
  receipt(error, "command-A"); receipt(peer, "command-B");
  assert.deepEqual(controller.model.entries().map(row => [row.level, row.details.documentId, row.details.commandRequestId]),
    [["warning", "doc-A", "command-A"], ["warning", "doc-B", "command-B"]]);
  controller.append("info", "render", "progress");
  receipt(error, "command-A-after-eviction");
  assert.equal(controller.model.entries().at(-1).level, "error", "an evicted warning cannot suppress a later report");
  elements.clearButton.fire("click"); append(error, "doc-A", "rpc-A-again"); receipt(error, "command-A-again");
  assert.equal(controller.model.size, 1); assert.equal(controller.model.entries()[0].level, "warning");
  assert.equal(controller.model.entries()[0].details.requestId, "rpc-A-again");
  controller.dispose();
});

function eventTarget() {
  const listeners = new Map();
  return { listeners,
    addEventListener(type, callback, capture) { listeners.set(type, { callback, capture }); },
    removeEventListener(type, callback, capture) {
      assert.deepEqual(listeners.get(type), { callback, capture });
      listeners.delete(type);
    },
    fire(type, event) { listeners.get(type)?.callback(event); }
  };
}

test("global exceptions and arbitrary rejections reach the real log with diagnostics and native reporting intact", () => {
  const windowTarget = eventTarget();
  const { elements, controller } = setupLog({ windowTarget });
  const error = new Error("global failure");
  error.diagnostic = { phase: "p3", invariant: "valid-order" };
  const event = { error, target: windowTarget, filename: "http://localhost/main.js?token=hidden", lineno: 8, colno: 2,
    preventDefault() { assert.fail("must not suppress native errors"); } };
  windowTarget.fire("error", event);
  const saved = controller.model.entries()[0];
  assert.equal(saved.phase, "runtime");
  assert.equal(saved.details.error.stack, error.stack);
  assert.equal(saved.details.line, 8);
  assert.equal(saved.details.fileName, "http://localhost/main.js");
  assert.equal(elements.list.hidden, false);
  assert.match(elements.list.innerHTML, /global failure/);
  windowTarget.fire("unhandledrejection", { reason: error });
  assert.equal(controller.model.size, 1, "already reported error objects must not be logged again by global handlers");
  for (const reason of ["plain reason", null, 7, { message: "object reason", diagnostic: { phase: "p0" } }]) {
    windowTarget.fire("unhandledrejection", { reason });
  }
  assert.equal(controller.model.size, 5);
  windowTarget.fire("unhandledrejection", { reason: Object.assign(new Error("cancelled"), { name: "AbortError" }) });
  assert.equal(controller.model.size, 5);
  elements.phaseFilter.value = "runtime";
  controller.render();
  assert.match(elements.list.innerHTML, /object reason/);
  controller.dispose();
  assert.equal(windowTarget.listeners.size, 0);
});

test("resource failures are captured and a failing logger does not recurse", () => {
  const windowTarget = eventTarget();
  const { controller, elements } = setupLog({ windowTarget });
  assert.equal(windowTarget.listeners.get("error").capture, true);
  windowTarget.fire("error", { target: { tagName: "SCRIPT", src: "http://localhost/missing.js?token=private" } });
  assert.match(controller.model.toJsonLines(), /Resource load failed/);
  assert.doesNotMatch(controller.model.toJsonLines(), /private/);
  Object.defineProperty(elements.list, "innerHTML", { set() {
    windowTarget.fire("unhandledrejection", { reason: new Error("recursive") });
    throw new Error("broken DOM");
  } });
  assert.doesNotThrow(() => windowTarget.fire("unhandledrejection", { reason: new Error("original") }));
  assert.equal(controller.model.size, 2);
  assert.doesNotMatch(controller.model.toJsonLines(), /recursive/);
});

test("global deduplication expires when the original log entry is evicted or cleared", () => {
  const windowTarget = eventTarget();
  const { controller } = setupLog({ windowTarget, capacity: 2 });
  const error = new Error("recurring failure");
  controller.append("error", "import", error.message, { error });
  windowTarget.fire("unhandledrejection", { reason: error });
  assert.equal(controller.model.size, 1, "a retained local error suppresses its global duplicate");
  controller.append("info", "render", "first progress");
  controller.append("info", "render", "second progress");
  windowTarget.fire("unhandledrejection", { reason: error });
  assert.equal(controller.model.entries({ level: "error" }).length, 1, "recurrence must be visible after eviction");
  controller.model.clear();
  windowTarget.fire("unhandledrejection", { reason: error });
  assert.equal(controller.model.entries({ level: "error" }).length, 1);
});

test("copy and export failures are recorded with stacks and persistence filtering works", async () => {
  const error = new Error("download blocked");
  const { controller, elements } = setupLog({ copyText: async () => { throw error; }, downloadText() { throw error; } });
  await controller.copy();
  controller.export();
  assert.equal(controller.model.entries({ phase: "export", level: "error" }).length, 2);
  const [copy, download] = controller.model.toJsonLines().split("\n").map(JSON.parse);
  assert.equal(copy.details.error.stack, error.stack);
  assert.equal(copy.details.operation, "copy-log");
  assert.equal(copy.details.code, "export.copy-log-failed");
  assert.equal(copy.details.recovery, "retained-log");
  assert.equal(download.details.code, "export.log-failed");
  controller.append("error", "persistence", "save failed", { operation: "save-session" });
  elements.phaseFilter.value = "persistence";
  controller.render();
  assert.match(elements.list.innerHTML, /save failed/);
  assert.doesNotMatch(elements.list.innerHTML, /download blocked/);
});

test("process log controller owns filtering, disclosure and export interactions", async () => {
  const elements = {
    toggleButton: control(), count: control(), controls: control(), levelFilter: control(""),
    phaseFilter: control(""), autoScroll: control(), copyButton: control(), exportButton: control(),
    clearButton: control(), list: control()
  };
  elements.list.hidden = true;
  const statuses = [];
  const copied = [];
  const downloads = [];
  const controller = createProcessLogController({
    elements,
    setStatus: (message) => statuses.push(message),
    copyText: async (text) => copied.push(text),
    downloadText: (...args) => downloads.push(args)
  });
  controller.append("info", "layout", "started");
  assert.equal(elements.count.textContent, "1");
  elements.toggleButton.fire("click");
  assert.equal(elements.list.hidden, false);
  assert.match(elements.list.innerHTML, /started/);
  await elements.copyButton.fire("click");
  assert.match(copied[0], /started/);
  elements.exportButton.fire("click");
  assert.equal(downloads[0][1], "netlist-process-log.jsonl");
  controller.append("error", "layout", "failed");
  assert.equal(elements.toggleButton.attributes["aria-expanded"], "true");
  elements.clearButton.fire("click");
  assert.equal(controller.model.size, 0);
  assert.equal(statuses.at(-1), "Process Log cleared");
});

test("process log controller contains download failures at its port boundary", () => {
  const elements = {
    toggleButton: control(), count: control(), controls: control(), levelFilter: control(""),
    phaseFilter: control(""), autoScroll: control(), copyButton: control(), exportButton: control(),
    clearButton: control(), list: control()
  };
  const statuses = [];
  const controller = createProcessLogController({
    elements,
    setStatus: (message) => statuses.push(message),
    copyText: async () => {},
    downloadText: () => { throw new Error("blocked"); }
  });
  controller.append("info", "export", "ready");
  controller.export();
  assert.match(statuses.at(-1), /Export log failed: blocked/);
});
