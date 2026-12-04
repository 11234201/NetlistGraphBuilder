import assert from "node:assert/strict";
import test from "node:test";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID, getNextLayoutProviderId } from "../../src/layout/providerDefaults.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createSessionSnapshot, getSessionLayoutProviderId } from "../../src/app/sessionState.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";

test("retired Simple preferences migrate regardless of preference version and ELK choices survive", () => {
  assert.equal(getSessionLayoutProviderId(null), DEFAULT_LAYOUT_PROVIDER_ID);
  for (const layoutProviderPreferenceVersion of [undefined, 1, 2]) {
    assert.equal(getSessionLayoutProviderId({ layoutProviderId: "simple-layered", layoutProviderPreferenceVersion }), DEFAULT_LAYOUT_PROVIDER_ID);
  }
  assert.equal(getSessionLayoutProviderId({ layoutProviderId: "invalid" }), DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(getSessionLayoutProviderId({ layoutProviderId: "elk-layered" }), "elk-layered");
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.layoutProviderId = "simple-layered";
  assert.equal(getSessionLayoutProviderId(createSessionSnapshot(state)), DEFAULT_LAYOUT_PROVIDER_ID);
  state.layoutProviderId = "elk-layered";
  state.layoutFallbackFromProviderId = DEFAULT_LAYOUT_PROVIDER_ID;
  assert.equal(getSessionLayoutProviderId(createSessionSnapshot(state)), DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(getNextLayoutProviderId(DEFAULT_LAYOUT_PROVIDER_ID), "elk-layered");
  for (const id of ["elk-layered", "simple-layered", "unknown"]) assert.equal(getNextLayoutProviderId(id), null);
});

for (const compare of [false, true]) {
  test("shared failure boundary stops after ELK and keeps original errors, compare=" + compare, () => {
    const state = createAppState(DEFAULT_LAYOUT_POLICY);
    state.compare.active = compare;
    Object.assign(state.compare, { leftModuleName: "design-A", rightModuleName: "design-B" });
    state.currentModule = { name: "top", displayName: "top" };
    state.design = { modules: [state.currentModule] };
    const calls = [], logs = [], rejected = [], elements = { layoutProviderSelect: {} };
    const services = {
      ...createTestViewBridges(state), logProcess: (...args) => logs.push(args), setStatus() {},
      renderCompareGraphs: () => calls.push("compare"),
      getCurrentLayoutProvider: () => getLayoutProvider(state.layoutProviderId),
      renderGeneration: { begin: () => ({ id: 1, isCurrent: () => true }) },
      workspaceExecution: { execute: () => calls.push("single") }
    };
    const controller = createWorkspaceRenderController({ state, elements, services });
    let cancelled = 0;
    controller.handleLayoutFailure({ name: "AbortError", message: "cancelled" }, { onCancelled: () => cancelled++ });
    assert.equal(cancelled, 1);
    assert.deepEqual(logs, []);
    assert.deepEqual(calls, []);
    for (const [index, provider] of [DEFAULT_LAYOUT_PROVIDER_ID, "elk-layered"].entries()) {
      const failure = new Error("provider failed", { cause: new Error("original cause") });
      failure.diagnostic = { phase: "p5", invariant: "orthogonal", entityIds: ["cell:u"] };
      controller.handleLayoutFailure(failure, { requestId: 17, onFailed: error => rejected.push(error) });
      const details = logs.filter(([level]) => level === "error").at(-1)[3];
      assert.equal(details.error, failure);
      assert.equal(details.provider, provider);
      assert.equal(details.fallbackProvider, index === 0 ? "elk-layered" : null);
      assert.equal(details.outcome, index === 0 ? "fallback" : "failed");
      assert.equal(details.requestId, 17);
      assert.equal(details.view, compare ? "compare" : "single");
      if (compare) {
        assert.equal(details.leftModule, "design-A");
        assert.equal(details.rightModule, "design-B");
        assert.equal(details.moduleName, undefined);
      } else assert.equal(details.moduleName, "top");
      assert.equal(state.layoutProviderId, "elk-layered");
      assert.equal(state.layoutFallbackFromProviderId, DEFAULT_LAYOUT_PROVIDER_ID);
      if (index === 1) assert.deepEqual(rejected, [failure]);
    }
    assert.deepEqual(calls, [compare ? "compare" : "single"]);
    assert.equal(logs.filter(([level]) => level === "error").length, 2);
    assert.match(logs.at(-1)[2], /no fallback remains/);
    assert.equal(getSessionLayoutProviderId(createSessionSnapshot(state)), DEFAULT_LAYOUT_PROVIDER_ID);
  });
}

test("terminal provider rejection retains its original value when reporting fails", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.compare.active = true;
  const statuses = [], attempts = [];
  const services = {
    setStatus: message => statuses.push(message),
    logProcess(level, phase, message, details) { attempts.push(details); throw new Error("log unavailable"); },
    renderCompareGraphs() { attempts.push(state.layoutProviderId); }
  };
  const controller = createWorkspaceRenderController({ state, elements: { layoutProviderSelect: {} }, services });
  controller.handleLayoutFailure(null, { requestId: 7 });
  assert.deepEqual(attempts.map(value => value?.code || value), ["layout.provider-failed", "elk-layered"]);
  assert.equal(attempts[0].error, null);
  assert.match(statuses[0], /null/);
  controller.handleLayoutFailure("provider stopped", { onFailed: value => attempts.push(value) });
  assert.equal(attempts.at(-1), "provider stopped");
  assert.equal(attempts.at(-2).fallbackProvider, null);
  assert.match(statuses.at(-1), /provider stopped/);
});
