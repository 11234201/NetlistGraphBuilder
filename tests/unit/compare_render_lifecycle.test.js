import assert from "node:assert/strict";
import test from "node:test";
import { createCompareRenderLifecycle } from "../../src/app/compare_render_lifecycle.js";

function fixture({ staged = true, current = true, active = true, signal } = {}) {
  const layoutController = new AbortController();
  let owned = true, clears = 0, cancellations = 0;
  const statuses = [], failures = [], mounts = [0, 1].map(index => ({ childNodes: [`old-${index}`],
    replaceChildren(...children) { this.childNodes = children; } }));
  const lifecycle = createCompareRenderLifecycle({ staged, signal, layoutController,
    request: { isCurrent: () => current }, isActive: () => active,
    isLayoutCurrent: () => owned, releaseLayout: () => { owned = false; }, mounts,
    clearWorkspace: () => clears++, updateStatuses: value => statuses.push(value),
    onFailed: error => failures.push(error), onCancelled: () => cancellations++ });
  return { lifecycle, mounts, statuses, failures, layoutController,
    owned: () => owned, clears: () => clears, cancellations: () => cancellations,
    supersede: () => { owned = false; } };
}

test("a committed Compare pair survives explicit cancellation and releases only its request", () => {
  const abort = new AbortController(), h = fixture({ signal: abort.signal });
  abort.abort();
  h.lifecycle.onCancelled(); h.lifecycle.onCancelled();
  assert.deepEqual(h.mounts.map(mount => mount.childNodes), [["old-0"], ["old-1"]]);
  assert.equal(h.clears(), 0);
  assert.equal(h.cancellations(), 1);
  assert.equal(h.layoutController.signal.aborted, true);
  assert.equal(h.owned(), false);
  assert.deepEqual(h.statuses, ["ready"]);
  assert.deepEqual(h.failures, []);
});

test("the first Compare drawing clears cancelled partial panes without reporting a failure", () => {
  const abort = new AbortController(), h = fixture({ staged: false, signal: abort.signal });
  abort.abort();
  h.lifecycle.onCancelled(); h.lifecycle.onCancelled();
  assert.deepEqual(h.mounts.map(mount => mount.childNodes), [[], []]);
  assert.equal(h.clears(), 1);
  assert.equal(h.cancellations(), 1);
  assert.equal(h.layoutController.signal.aborted, true);
  assert.equal(h.owned(), false);
  assert.deepEqual(h.statuses, ["cancelled"]);
  assert.deepEqual(h.failures, []);
});

for (const scope of ["stale", "inactive", "superseded"]) test(`${scope} Compare cancellation cannot clear or relabel the current workspace`, () => {
  const abort = new AbortController();
  const h = fixture({ current: scope !== "stale", active: scope !== "inactive", signal: abort.signal });
  if (scope === "superseded") h.supersede();
  abort.abort(); h.lifecycle.onCancelled();
  assert.deepEqual(h.mounts.map(mount => mount.childNodes), [["old-0"], ["old-1"]]);
  assert.equal(h.clears(), 0);
  assert.deepEqual(h.statuses, []);
  assert.equal(h.cancellations(), 1);
  if (scope === "superseded") assert.equal(h.layoutController.signal.aborted, false, "an unowned controller remains outside this callback's authority");
});

test("Compare failure preserves its original exception and retains the completed pair", () => {
  const h = fixture(), error = new Error("candidate failed", { cause: new Error("source error") });
  h.lifecycle.onFailed(error);
  assert.deepEqual(h.failures, [error]);
  assert.equal(h.failures[0].cause, error.cause);
  assert.equal(h.clears(), 0);
  assert.equal(h.cancellations(), 0);
  assert.deepEqual(h.mounts.map(mount => mount.childNodes), [["old-0"], ["old-1"]]);
  assert.deepEqual(h.statuses, ["ready"]);
  assert.equal(h.owned(), false);
});

test("an unsignalled first-render supersession does not clear a newer partial mount", () => {
  const h = fixture({ staged: false, signal: undefined });
  h.lifecycle.onCancelled();
  assert.equal(h.clears(), 0);
  assert.deepEqual(h.mounts.map(mount => mount.childNodes), [["old-0"], ["old-1"]]);
  assert.deepEqual(h.statuses, []);
});
