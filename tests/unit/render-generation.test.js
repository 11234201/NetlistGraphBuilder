import assert from "node:assert/strict";
import test from "node:test";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";

test("render generations invalidate older progressive DOM completions", () => {
  const generations = createRenderGeneration();
  const first = generations.begin();
  let cancelled = 0;
  first.signal.addEventListener("abort", () => { cancelled += 1; });
  const second = generations.begin();

  assert.equal(first.isCurrent(), false);
  assert.equal(second.isCurrent(), true);
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(cancelled, 1);
  assert.equal(first.guard(() => "stale")(), undefined);
  assert.equal(second.guard(() => "current")(), "current");
});

test("captured render generation stays valid until the next workspace commit", () => {
  const generations = createRenderGeneration();
  const first = generations.begin();
  const captured = generations.current();

  assert.equal(captured.id, first.id);
  assert.equal(captured.signal, first.signal);
  assert.equal(captured.isCurrent(), true);
  generations.begin();
  assert.equal(captured.isCurrent(), false);
});
