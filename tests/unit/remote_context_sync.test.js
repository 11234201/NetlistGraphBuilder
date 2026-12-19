import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteContextSync } from "../../src/app/remote_context_sync.js";
import { createRemoteActivity } from "../../src/app/remote_activity.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { parseFocusDepths, parseNavigationList, parseOccurrence } from "../../src/contracts/remote_navigation.js";
import { previewQueryCommands } from "../../src/application/view_transition.js";
import { createViewSession } from "../../src/application/view_session_store.js";
import { createObjectRef } from "../../src/contracts/object_ref.js";

test("view commits publish the projected occurrence on the next task even if selection changes", async () => {
  let version = 1, sub, timer;
  const calls = [], clock = {
    setTimeout(run, delay) { return timer = { run, delay }; },
    clearTimeout(id) { assert.equal(id, timer); timer = null; }
  };
  const sync = createRemoteContextSync({ clock, subscribe(fn) { sub = fn; },
    context: () => ({ documentVersion: version }), publish: scope => calls.push(scope.documentVersion) });
  const first = { documentId: "doc", unitId: "leaf", computationRevision: 7 };
  const second = { ...first, computationRevision: 8 };
  sub({ ...first, viewport: {} }, first);
  assert.equal(timer, undefined);
  sub({ ...first, selectedObjectRef: {} }, first);
  assert.equal(timer.delay, 50);
  sub(second, first);
  const immediate = timer;
  assert.equal(timer.delay, 0);
  sub({ ...second, selectedObjectRef: {} }, second);
  assert.equal(timer, immediate);
  version++;
  await timer.run();
  assert.deepEqual(calls, [2]);
  sub({ ...second, selectedObjectRef: {} }, second);
  sync.dispose();
  assert.equal(timer, null);
});

test("context publication coalesces commits, isolates failures, backs off and stops on page close", async () => {
  let version = 1, sub, timer, reject, fail = true;
  const calls = [], logs = [], clock = {
    setTimeout(run, delay) { return timer = { run, delay }; },
    clearTimeout(id) { assert.equal(id, timer); timer = null; }
  };
  const error = Object.assign(new Error("network down"), { code: "OFFLINE" });
  const sync = createRemoteContextSync({ clock,
    subscribe(fn) { sub = fn; return () => { sub = null; }; },
    context: () => ({ page: "p1", documentVersion: version, documentId: "doc" + version, sourceRevision: 7 }),
    async publish(scope) {
      calls.push(scope.documentVersion);
      if (fail) throw error;
      if (version === 5) await new Promise((_, no) => { reject = no; });
    },
    logProcess(...args) { logs.push(args); throw Error("log sink"); }
  });
  sub(); await timer.run();
  assert.deepEqual(calls, []);
  version++; sub(); version++; sub();
  assert.equal(timer.delay, 50);
  await timer.run();
  assert.equal(timer.delay, 1500);
  await timer.run();
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].slice(0, 2), ["warning", "launcher"]);
  assert.deepEqual(logs[0][3], { error, code: "OFFLINE", operation: "workbench.context",
    page: "p1", documentId: "doc3", documentVersion: 3, documentRevision: 7, moduleName: undefined });
  fail = false; version++; sub(); await timer.run();
  assert.deepEqual(calls, [3, 3, 4]);
  version++; sub(); const beforeClose = timer.run();
  sync.dispose(); reject(error); await beforeClose;
  assert.equal(sub, null);
  assert.equal(logs.length, 1);
});

test("supersede aborts only the original command, with the replacement ID even across delayed work", async () => {
  const events = [], activity = createWorkbenchActivity({ onCancelled: detail => events.push(detail) });
  const remote = createRemoteActivity(activity, "page");
  let handle;
  const first = remote.execute({ id: "one", name: "focus replace" }, ({runActivity}) =>
    runActivity(() => { handle = activity.begin({ operation: "focus.replace", title: "Focus" }); return new Promise(() => {}); }));
  const interrupt = id => remote.execute({ name: "activity cancel", args: [id], opts: { supersededBy: "two" } });
  assert.equal((await interrupt("other")).cancelled, false);
  assert.equal((await interrupt("one")).cancelled, true);
  await assert.rejects(first, {name: "AbortError"});
  assert.ok(handle.signal.aborted);
  assert.equal(events.length, 1);
  assert.equal(events[0].code, "focus.replace.superseded");
  assert.equal(events[0].supersededBy, "two");
  const lookup = remote.execute({ id: "lookup", name: "path apply" }, () => new Promise(() => {}));
  assert.equal((await interrupt("lookup")).cancelled, true);
  await assert.rejects(lookup, {name: "AbortError"});
});

test("atomic focus preserves canonical occurrence and previews both depths in one render", () => {
  const unitId = "unit:0", documentId = "doc", domainId = "netlist";
  const occurrencePath = parseOccurrence('["x/y","u[1]"]');
  const ref = createObjectRef({ unitId, documentId, domainId, occurrencePath, kind:"cell", localId:"g#1" });
  const source = createViewSession({ unitId, documentId, domainId, sessionId: "single" });
  const operation = { type: "focus.replace", objectRefs: [ref], ...parseFocusDepths({fanin:"0",fanout:"4"}) };
  const { session, results } = previewQueryCommands(source, [operation]);
  assert.equal(results.length, 1);
  assert.equal(session.viewMode, "focused");
  assert.deepEqual(session.focusedRootRefs[0].occurrencePath, occurrencePath);
  assert.deepEqual([session.faninDepth,session.fanoutDepth], [0,4]);
  assert.equal(source.viewMode, "whole");
  const changed = previewQueryCommands(session, [{ ...operation, fanoutDepth: 3 }]);
  assert.equal(changed.result.effects.layout, true);
  assert.throws(() => parseFocusDepths({fanin:"1.2"}), {code:"INVALID_ARGUMENT"});
  assert.throws(() => parseOccurrence("top/a"), {code:"INVALID_ARGUMENT"});
  assert.deepEqual(parseNavigationList('["g#1","u[3:0]"]'), ["g#1","u[3:0]"]);
  assert.throws(() => parseNavigationList(JSON.stringify(Array(33).fill("a"))), {code:"INVALID_ARGUMENT"});
});
