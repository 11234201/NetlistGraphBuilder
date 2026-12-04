import assert from "node:assert/strict";
import test from "node:test";
import { findNearestFreeY } from "../../src/layout/nodePlacementShared.js";

test("shared Focused placement finds a nearby free slot without changing its inputs", () => {
  const moving = { id: "moving", x: 100, y: 20, width: 80, height: 40 };
  const blocker = { id: "blocker", x: 110, y: 0, width: 80, height: 40 };
  const before = structuredClone({ moving, blocker });
  assert.equal(findNearestFreeY(moving, 20, [blocker], new Set(), 0, 12), 52);
  assert.equal(findNearestFreeY(moving, 20, [blocker], new Set(["blocker"]), 0, 12), 20);
  assert.equal(findNearestFreeY(moving, 20, [{ ...blocker, x: 500 }], new Set(), 0, 12), 20);
  assert.deepEqual({ moving, blocker }, before);
});
