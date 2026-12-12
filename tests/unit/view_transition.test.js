import test from "node:test";
import assert from "node:assert/strict";
import { previewQueryCommands, createViewTransition } from "../../src/application/view_transition.js";
import { createViewControlsController } from "../../src/app/view_controls_controller.js";

test("preview runs canonical depth and mode reducers, stopping at rejected root without changing live query", () => {
  const session = Object.freeze({ sessionId: "s", viewMode: "whole", focusedRootRefs: [], coneDepth: 3 });
  const preview = previewQueryCommands(session, [
    { type: "view.coneDepth.set", coneDepth: 7 }, { type: "view.mode.set", viewMode: "focused" },
    { type: "view.coneDepth.set", coneDepth: 1 }
  ]);
  assert.equal(preview.session.coneDepth, 7);
  assert.equal(preview.result.rejected, "focused-root-missing");
  assert.equal(session.coneDepth, 3);
});

test("cancelled and superseded candidates discard once, successful candidate publishes once", () => {
  for (const outcome of ["abort", "stale", "success"]) {
    const controller = new AbortController();
    const events = [];
    const candidate = createViewTransition({ signal: controller.signal, isCurrent: () => outcome !== "stale",
      commit: value => events.push(value), discard: () => events.push("discard") });
    if (outcome === "abort") controller.abort();
    assert.equal(candidate.publish("new"), outcome === "success");
    assert.equal(candidate.publish("late"), false);
    controller.abort();
    assert.deepEqual(events, [outcome === "success" ? "new" : "discard"]);
  }
});

test("publication preserves original failure and never retries a partially applied command", () => {
  const original = new Error("session changed");
  const candidate = createViewTransition({ commit() { throw original; } });
  assert.throws(() => candidate.publish(), error => error === original);
  assert.equal(candidate.publish(), false);
});

test("alias setting stays pending until commit and its control rolls back on abort or failure", () => {
  for (const active of [false, true]) {
    const state = { compare: { active }, showAliases: false };
    const elements = { showAliasesInput: { checked: true } };
    let pending;
    const queue = options => { pending = options; };
    const controls = createViewControlsController({ state, elements,
      services: { renderCurrentModuleGraph: queue, renderCompareGraphs: queue } });
    for (const method of ["onCancelled", "onFailed"]) {
      elements.showAliasesInput.checked = true;
      controls.handleAliasVisibilityChange({ target: elements.showAliasesInput });
      assert.equal(state.showAliases, false);
      assert.equal(pending.viewCandidate[active ? "compare" : "single"].showAliases, true);
      pending[method]();
      assert.equal(elements.showAliasesInput.checked, false);
    }
    elements.showAliasesInput.checked = true;
    controls.handleAliasVisibilityChange({ target: elements.showAliasesInput });
    pending.viewCandidate.commit();
    assert.equal(state.showAliases, true);
  }
});
