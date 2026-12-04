import assert from "node:assert/strict";
import test from "node:test";
import { ROUTE_SEARCH_LIMITS } from "../../src/layout/routeSearchPolicy.js";

test("shared Adjust routing keeps finite immutable search budgets", () => {
  assert.equal(Object.isFrozen(ROUTE_SEARCH_LIMITS), true);
  for (const [name, value] of Object.entries(ROUTE_SEARCH_LIMITS)) {
    assert.ok(Number.isSafeInteger(value) && value > 0, name);
  }
  assert.ok(ROUTE_SEARCH_LIMITS.maximumExpandedLocalCandidateAttempts <= ROUTE_SEARCH_LIMITS.maximumGlobalLaneCandidates);
  assert.ok(ROUTE_SEARCH_LIMITS.maximumOuterLaneAttempts < 1000);
  assert.ok(ROUTE_SEARCH_LIMITS.minimumOuterLaneAttempts < ROUTE_SEARCH_LIMITS.maximumOuterLaneAttempts);
});
