import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteDesignCommands } from "../../src/app/remote_design_commands.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { createTimingDisplayController } from "../../src/ui/timing_display_controller.js";

function fixture() {
  let policy = { metrics: ["rt"], threshold: 0, pendingThreshold: 50 };
  const commits = [];
  const thresholdInput = { value: "", addEventListener() {} };
  const timing = createTimingDisplayController({
    elements: { thresholdInput, metricSelect: { value: "rt", addEventListener() {} } },
    getPolicy: () => policy,
    onCommit(value) {
      // Check the string written by the command before the controller resyncs it.
      commits.push(thresholdInput.value);
      policy = value;
    }
  });
  const execute = createRemoteDesignCommands({
    completed: createRemoteRenderCompletion().run,
    settings: () => ({ timing }),
    getElements: () => ({ timingSlackThresholdInput: thresholdInput })
  });
  const set = value => execute({ name: "timing threshold", args: [value] });
  return { set, commits, thresholdInput, read: () => policy };
}

test("remote timing thresholds are valid number input strings before commit", async () => {
  const { set, commits, read } = fixture();
  for (const [raw, threshold] of [["+0.05", 0.05], ["  -0.10 ", -0.1], ["+2e-2", 0.02], ["0", 0]]) {
    assert.deepEqual(await set(raw), { metrics: ["rt"], threshold });
    assert.equal(read().threshold, threshold);
    assert.equal(commits.at(-1), String(threshold));
  }
  assert.equal(commits.length, 4);
});

test("invalid remote timing thresholds preserve the pending value and propagate INVALID_ARGUMENT to the command logger", async () => {
  const { set, commits, read, thresholdInput } = fixture();
  const previous = read();
  for (const raw of ["", "  \t", "abc", "0.05ns", "NaN", "Infinity", "1e999"]) {
    await assert.rejects(set(raw), {
      code: "INVALID_ARGUMENT", message: "Expected a finite timing threshold"
    });
  }
  assert.equal(read(), previous);
  assert.equal(thresholdInput.value, "");
  assert.deepEqual(commits, []);
});
