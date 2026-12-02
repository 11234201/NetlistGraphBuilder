import assert from "node:assert/strict";
import test from "node:test";
import { createQuickInputController } from "../../src/ui/quick_input_controller.js";
import { createLibertyController } from "../../src/ui/liberty_controller.js";
import { createQuickInputElements } from "../../src/ui/workbench_elements.js";
import { createLibertyLibraryService } from "../../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createProcessLog } from "../../src/app/processLog.js";

function target() {
  const listeners = new Map();
  return {
    value: "", focus() {}, setSelectionRange() {},
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    async emit(type, event = {}) {
      await Promise.all((listeners.get(type) || []).map((listener) => listener(event)));
    }
  };
}

async function setup({ execute = runCooperativeTask, refresh = async () => {} } = {}) {
  const service = createLibertyLibraryService({ execute });
  await service.importText("library(old){}", { name: "old.lib" });
  const elements = {
    libertyInput: target(), cancelLibertyButton: target(), clearLibertyButton: target(),
    netlistTextInput: target(), netlistTextForm: target(), netlistTextDialog: { open: false }
  };
  const statuses = [], summary = {}, loadedDesigns = [];
  const log = createProcessLog();
  const logProcess = (level, phase, message, details) => log.append({ level, phase, message, details });
  const library = createLibertyController({ elements: {
    summary, diagnostics: {}, cancelButton: elements.cancelLibertyButton, clearButton: elements.clearLibertyButton
  }, read: service.read, importText: service.importText, clear: service.clear, cancel: service.cancel,
  refresh, setStatus: (status) => statuses.push(status), logProcess });
  const quick = createQuickInputController({ elements: createQuickInputElements(elements, {}), windowTarget: target(),
    importRequests: createImportRequests(),
    loadText: (text, options) => options.kind === "liberty" ? library.load(text, options) : loadedDesigns.push(text),
    setStatus: (status) => statuses.push(status), logProcess });
  return { service, elements, quick, library, statuses, summary, loadedDesigns, log };
}

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

const ambiguousLibraries = () => ["fast", "slow"].map((name) => ({
  name: `${name}.lib`, text: async () => `library(${name}){}`
}));

test("an older import cancellation cannot overwrite the latest batch rejection", async () => {
  const entered = deferred(), release = deferred();
  let pause = false;
  const { service, quick, statuses, log } = await setup({ execute: (steps, options) => runCooperativeTask(steps, {
    ...options, yieldControl: async () => { if (pause) { entered.resolve(); await release.promise; } }
  }) });
  const original = service.read();
  pause = true;
  const pending = quick.loadFiles([{ name: "pending.lib", text: async () => "library(pending){}" }]);
  await entered.promise;
  await quick.loadFiles(ambiguousLibraries());
  const rejected = statuses.at(-1);
  assert.match(rejected, /one Liberty file per batch/i);
  release.resolve();
  await pending;
  assert.equal(service.read(), original);
  assert.equal(statuses.at(-1), rejected);
  assert.equal(log.entries({ level: "error" }).length, 1, "cancelled imports do not add stale errors");
});

test("an older refresh completion cannot overwrite the latest batch rejection", async () => {
  const entered = deferred(), release = deferred();
  const { service, quick, statuses } = await setup({ refresh: async () => {
    entered.resolve(); await release.promise;
  } });
  const pending = quick.loadFiles([{ name: "prepared.lib", text: async () => "library(prepared){}" }]);
  await entered.promise;
  const committed = service.read();
  await quick.loadFiles(ambiguousLibraries());
  const rejected = statuses.at(-1);
  assert.match(rejected, /one Liberty file per batch/i);
  release.resolve();
  await pending;
  assert.equal(service.read(), committed);
  assert.equal(statuses.at(-1), rejected);
});

test("a batch with multiple Liberty files is rejected before mutating library or design, in either order", async () => {
  for (const reversed of [false, true]) {
    const { service, quick, statuses, loadedDesigns } = await setup();
    const original = service.read();
    let fullReads = 0;
    const libraries = ["slow", "fast"].map((corner) => ({ name: `${corner}.lib`, async text() {
      fullReads += 1;
      return `library(${corner}){cell(C){pin(A){direction:input;}pin(Z){direction:output;function:${corner === "slow" ? '"!A"' : 'A'};}}}`;
    } }));
    if (reversed) libraries.reverse();
    await quick.loadFiles([{ name: "new.v", text: async () => "module new; endmodule" }, ...libraries]);
    assert.equal(service.read(), original);
    assert.deepEqual(loadedDesigns, []);
    assert.equal(fullReads, 0);
    assert.match(statuses.at(-1), /one Liberty file per batch/i);
    await quick.loadFiles([libraries[0]]);
    assert.equal(service.read().sourceName, libraries[0].name);
  }
});

test("multiple content-detected Liberty files cannot silently replace one another", async () => {
  const { service, quick, statuses } = await setup();
  const original = service.read();
  await quick.loadFiles(["first", "second"].map((name) => ({ name: `${name}.txt`,
    slice: () => ({ text: async () => `library(${name}){}` }),
    text: async () => { throw new Error("Ambiguous batch must not read complete libraries"); }
  })));
  assert.equal(service.read(), original);
  assert.match(statuses.at(-1), /one Liberty file per batch/i);
});

test("a cancelled batch cannot publish a late multiple-library error", async () => {
  const { service, quick, elements, statuses } = await setup();
  let finishRead, markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const pending = quick.loadFiles([
    { name: "first.lib", text: async () => "library(first){}" },
    { name: "second.txt", slice: () => ({ text: () => new Promise((resolve) => {
      finishRead = resolve; markStarted();
    }) }) }
  ]);
  await started;
  await elements.clearLibertyButton.emit("click");
  const unloaded = statuses.at(-1);
  finishRead("library(second){}");
  await pending;
  assert.equal(service.read(), null);
  assert.equal(statuses.at(-1), unloaded);
});

for (const input of ["file", "drop", "prefix"]) {
  for (const action of ["unload", "cancel"]) {
    test(`${action} invalidates a pending Liberty ${input} read and allows the next import`, async () => {
      const { service, elements, quick, statuses, summary } = await setup();
      const original = service.read();
      let finishRead;
      const file = { name: input === "prefix" ? "stale.txt" : "stale.lib",
        text: () => new Promise((resolve) => { finishRead = resolve; }) };
      const pending = input === "file"
        ? elements.libertyInput.emit("change", { target: { files: [file], value: file.name } })
        : quick.loadFiles([file]);
      assert.equal(typeof finishRead, "function");
      await elements[action === "unload" ? "clearLibertyButton" : "cancelLibertyButton"].emit("click");
      const status = statuses.at(-1);
      finishRead("library(stale){}");
      await pending;
      assert.equal(service.read(), action === "unload" ? null : original);
      assert.equal(statuses.at(-1), status);
      assert.doesNotMatch(summary.textContent, /stale/);
      await quick.loadFiles([{ name: "fresh.lib", text: async () => "library(fresh){}" }]);
      assert.equal(service.read().sourceName, "fresh.lib");
    });
  }
}

test("Liberty import, refresh and unload failures retain error details without replacing the library on parse failure", async () => {
  const failure = new Error("refresh failed");
  failure.diagnostic = { phase: "render", invariant: "prepared-scene" };
  const { service, elements, quick, log } = await setup({ refresh: async () => { throw failure; } });
  const original = service.read();
  await quick.loadFiles([{ name: "invalid.lib", text: async () => "not a library" }]);
  assert.equal(service.read(), original);
  const importError = log.entries({ phase: "import", level: "error" }).find((entry) => entry.message.startsWith("Liberty import failed"));
  assert.ok(importError.details.error.stack);
  assert.equal(importError.details.fileName, "invalid.lib");
  await quick.loadFiles([{ name: "new.lib", text: async () => "library(new){}" }]);
  assert.equal(service.read().sourceName, "new.lib");
  const refreshError = log.entries({ phase: "render", level: "error" }).at(-1);
  assert.equal(refreshError.details.code, "liberty.refresh-failed");
  assert.equal(refreshError.details.result, "library-committed");
  assert.equal(refreshError.details.error.stack, failure.stack);
  assert.equal(refreshError.details.error.diagnostic.invariant, "prepared-scene");
  await elements.clearLibertyButton.emit("click");
  assert.equal(service.read(), null);
  assert.match(log.entries({ phase: "render", level: "error" }).at(-1).message, /unload refresh failed/);
  assert.equal(log.entries({ phase: "render", level: "error" }).at(-1).details.result, "library-unloaded");
});

test("a committed remote Liberty refresh failure keeps its request and workspace in the log and JSONL", async () => {
  const cause = new Error("routing failed");
  const failure = Object.assign(new Error("view refresh failed", { cause }), { code: "layout.failed" });
  const { library, service, log } = await setup({ refresh: async () => { throw failure; } });
  const diagnosticContext = { page: "p3", documentId: "design-8", documentVersion: 4, view: "Compare", moduleName: "top" };
  assert.equal(await library.load("library(updated){}", {
    label: "updated.lib", requestId: "library-job-42", diagnosticContext
  }), "liberty");
  assert.equal(service.read().sourceName, "updated.lib", "a refresh failure must not undo the committed library");
  const errors = log.entries({ level: "error" });
  assert.equal(errors.length, 1);
  for (const entry of [errors[0], ...log.toJsonLines().split("\n").filter(Boolean).map(JSON.parse).filter(item => item.level === "error")]) {
    assert.equal(entry.phase, "render");
    assert.equal(entry.details.operation, "liberty");
    assert.equal(entry.details.code, "layout.failed");
    assert.equal(entry.details.requestId, "library-job-42");
    assert.equal(entry.details.result, "library-committed");
    assert.equal(entry.details.error.stack, failure.stack);
    assert.equal(entry.details.error.cause.stack, cause.stack);
    for (const [key, value] of Object.entries(diagnosticContext)) assert.equal(entry.details[key], value);
  }
});

test("a superseded remote Liberty refresh failure cannot log against a newer request", async () => {
  const entered = deferred(), release = deferred();
  let first = true;
  const { library, service, log, statuses } = await setup({ refresh: async () => {
    if (!first) return;
    first = false; entered.resolve(); await release.promise;
    throw new Error("late old refresh failure");
  } });
  const pending = library.load("library(first){}", { label: "first.lib", requestId: "old-request" });
  await entered.promise;
  await library.load("library(second){}", { label: "second.lib", requestId: "new-request" });
  const status = statuses.at(-1);
  release.resolve(); await pending;
  assert.equal(service.read().sourceName, "second.lib");
  assert.equal(statuses.at(-1), status);
  assert.equal(log.entries({ level: "error" }).length, 0);
});
