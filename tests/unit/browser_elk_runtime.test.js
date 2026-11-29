import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserElkFactory } from "../../src/platform/elk_runtime.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { installRuntimeErrorHandlers } from "../../src/ui/runtime_error_controller.js";

function fixture() {
  const scripts = [], timers = new Map(), listeners = new Map();
  let nextTimer = 0;
  const environment = {
    document: { head: { appendChild(script) { scripts.push(script); } }, createElement() {
      return { remove() { this.removed = true; } };
    } },
    setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); }
  };
  return { environment, scripts, timers, listeners,
    emit(type, event) { for (const listener of [...listeners.get(type) || []]) listener(event); },
    factory: createBrowserElkFactory(environment) };
}

test("ELK loads lazily once for concurrent callers and reuses the offline constructor", async () => {
  const f = fixture();
  assert.equal(f.scripts.length, 0);
  const first = f.factory(), second = f.factory();
  assert.equal(f.scripts.length, 1);
  assert.match(f.scripts[0].src, /vendor\/elkjs-0\.11\.1\/lib\/elk\.bundled\.js$/);
  assert.equal(f.scripts[0].async, true);
  f.environment.ELK = class Elk {};
  f.scripts[0].onload();
  assert.ok(await first instanceof f.environment.ELK);
  assert.ok(await second instanceof f.environment.ELK);
  assert.ok(await f.factory() instanceof f.environment.ELK);
  assert.equal(f.scripts.length, 1);
  assert.equal(f.scripts[0].removed, true);
  assert.equal(f.timers.size, 0);
});

test("cancelling one ELK waiter leaves the other side's load active", async () => {
  const f = fixture(), controller = new AbortController();
  const first = f.factory({signal:controller.signal}), second = f.factory();
  controller.abort();
  await assert.rejects(first, {name:"AbortError"});
  assert.equal(f.scripts[0].removed, undefined);
  f.environment.ELK = class Elk {};
  f.scripts[0].onload();
  assert.ok(await second instanceof f.environment.ELK);
  await assert.rejects(f.factory({signal:controller.signal}), {name:"AbortError"});
  assert.equal(f.scripts.length, 1);
});

test("ELK resource failures preserve original errors, clean up, and allow an explicit retry", async () => {
  const f = fixture();
  const original = new Error("injected script load failure", {cause:new Error("network lost")});
  const pending = f.factory();
  f.scripts[0].onerror({error:original});
  await assert.rejects(pending, error => {
    assert.equal(error.code, "ELK_RUNTIME_LOAD_FAILED");
    assert.equal(error.cause, original);
    const details = sanitizeLogDetails({error});
    assert.match(details.error.diagnostic.assetPath, /elk\.bundled\.js$/);
    assert.equal(details.error.diagnostic.eventType, "error");
    assert.match(details.error.cause.stack, /injected script load failure/);
    assert.equal(details.error.cause.cause.message, "network lost");
    return true;
  });
  assert.equal(f.scripts[0].removed, true);
  assert.equal(f.timers.size, 0);
  const retry = f.factory();
  f.environment.ELK = class Elk {};
  f.scripts[1].onload();
  await retry;
});

test("managed ELK script failures belong to the operation; unrelated resources remain observable", async () => {
  const f = fixture(), callbacks = new Map(), reported = [];
  const target = { addEventListener(name, callback) { callbacks.set(name, callback); },
    removeEventListener(name) { callbacks.delete(name); } };
  const remove = installRuntimeErrorHandlers({target, report: (...entry) => reported.push(entry)});
  const controller = new AbortController(), pending = f.factory({signal:controller.signal});
  const script = f.scripts[0];
  callbacks.get("error")({target:script});
  assert.equal(reported.length, 0);
  controller.abort();
  await assert.rejects(pending, {name:"AbortError"});
  const nativeEvent = {type:"error", target:script};
  callbacks.get("error")(nativeEvent);
  script.onerror(nativeEvent);
  await Promise.resolve();
  assert.equal(reported.length, 0, "late managed failures must not contaminate the current view");
  callbacks.get("error")({target:{src:"/unrelated.js", tagName:"SCRIPT"}});
  assert.equal(reported.length, 1);
  assert.equal(reported[0][1].fileName, "/unrelated.js");
  remove();
  assert.equal(callbacks.size, 0);
});

test("ELK missing constructor, timeout and synchronous insertion failure are explicit failures", async () => {
  for (const type of ["missing", "timeout", "insertion"]) {
    const f = fixture();
    const original = new Error("injected DOM error");
    if (type === "insertion") f.environment.document.head.appendChild = () => { throw original; };
    const pending = f.factory();
    if (type === "missing") f.scripts[0].onload();
    if (type === "timeout") [...f.timers.values()][0]();
    await assert.rejects(pending, error => {
      assert.equal(error.code, type === "timeout" ? "ELK_RUNTIME_LOAD_TIMEOUT" : "ELK_RUNTIME_LOAD_FAILED");
      if (type === "insertion") assert.equal(error.cause, original);
      return true;
    });
    assert.equal(f.timers.size, 0);
    assert.equal(f.listeners.get("error")?.size || 0, 0);
  }
});

test("script execution errors retain their original cause once, regardless of listener order", async () => {
  for (const observerFirst of [true, false]) {
    const f = fixture(), reported = [];
    const observe = () => installRuntimeErrorHandlers({ target:f.environment, report:(...entry) => reported.push(entry) });
    let dispose;
    if (observerFirst) dispose = observe();
    const pending = f.factory();
    if (!observerFirst) dispose = observe();
    f.emit("error", {target:f.environment, filename:"/unrelated.js", error:new Error("unrelated")});
    assert.equal(reported.length, 1);
    const original = new SyntaxError("injected parse failure", {cause:new Error("original cause")});
    const event = {target:f.environment, filename:f.scripts[0].src, lineno:7, colno:12, error:original};
    f.emit("error", event);
    await assert.rejects(pending, error => {
      assert.equal(error.code, "ELK_RUNTIME_EXECUTION_FAILED");
      assert.equal(error.cause, original);
      const saved = sanitizeLogDetails({error}).error;
      assert.equal(saved.cause.cause.message, "original cause");
      assert.equal(saved.diagnostic.line, 7);
      assert.equal(saved.diagnostic.column, 12);
      return true;
    });
    assert.equal(reported.length, 1, "owned execution error is not duplicated");
    assert.equal(f.timers.size, 0);
    assert.equal(f.scripts[0].removed, true);
    f.emit("error", {...event, error:new Error("later independent error")});
    assert.equal(reported.length, 2, "the URL claim is released after completion");
    dispose();
    assert.equal(f.listeners.get("error").size, 0);
  }
});

test("a timed-out script's late exception neither pollutes global logs nor fails a retry", async () => {
  const f = fixture(), reported = [];
  const dispose = installRuntimeErrorHandlers({target:f.environment, report:(...entry) => reported.push(entry)});
  const first = f.factory(), oldScript = f.scripts[0];
  [...f.timers.values()][0]();
  await assert.rejects(first, {code:"ELK_RUNTIME_LOAD_TIMEOUT"});
  assert.equal(oldScript.removed, true);
  f.environment.document.currentScript = oldScript;
  f.emit("error", {target:f.environment, filename:oldScript.src, error:new Error("late execution")});
  assert.equal(reported.length, 0);
  const second = f.factory();
  f.emit("error", {target:f.environment, filename:oldScript.src, error:new SyntaxError("old script parse failure")});
  f.environment.document.currentScript = null;
  f.environment.ELK = class Elk {};
  f.scripts[1].onload();
  assert.ok(await second instanceof f.environment.ELK);
  assert.equal(reported.length, 0);
  dispose();
  assert.equal(f.listeners.get("error").size, 0);
});
