import test from "node:test";
import assert from "node:assert/strict";
import { screenComparison } from "../../tools/research/aig_fast_layout/comparison.mjs";
const clean = { incomplete: false, curveNodeCollisionCount: 0, arrowNodeCollisionCount: 0,
  nodeBoundingBoxOverlapCount: 0, selfCrossingCount: 0, overlapAmbiguityCount: 0, crossingCount: 2, totalCurveLength: 100 };
test("candidate screening distinguishes computation success from visual acceptance", () => {
  assert.equal(screenComparison(clean, clean).status, "requires-visual-review");
  assert.equal(screenComparison(clean, clean).acceptedReplacement, false);
  assert.equal(screenComparison(clean, null).status, "reference-unavailable");
  assert.equal(screenComparison({ ...clean, incomplete: true, crossingCount: null }, clean).status, "rejected-by-screening");
  assert.equal(screenComparison({ ...clean, crossingCount: 3 }, clean).crossingDelta, 1);
  assert.equal(screenComparison({ ...clean, curveNodeCollisionCount: 1 }, clean).status, "rejected-by-screening");
  assert.equal(screenComparison({ ...clean, overlapAmbiguityCount: 1 }, clean).status, "rejected-by-screening");
});
