import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { bitVariant } from "../../tools/bit_budget_experiment.mjs";
import { DEFAULT_MAXIMUM_MATERIALIZED_BITS } from "../../src/netlist/connection_resolver.js";
import { MAXIMUM_PROJECTION_BITS, MAXIMUM_LABEL_BITS } from "../../src/domains/netlist/netlist_bus_projection.js";

test("isolated bit experiments vary one budget and keep physical width separate", () => {
  for (const [axis, bits] of [["resolver", 8192], ["projection", 2048]]) {
    const child = spawnSync(process.execPath, ["tools/bit_budget_experiment.mjs", "--axis", axis,
      "--bits", String(bits), "--synthetic"], { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const [config, boundary, summary] = child.stdout.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual([config.resolverBits, config.projectionBits], axis === "resolver" ? [8192, 4096] : [4096, 2048]);
    assert.deepEqual([config.labelBits, config.segmentLimit], [4096, 4096]);
    assert.deepEqual(boundary.rows.filter(row => row.width > 65534).map(row => row.endpoints), [1, 1, 1]);
    assert.equal(boundary.split.find(row => row.demand === config.projectionBits + 1).omittedSplitAdapters, 1);
    assert.equal(summary.passed, true);
  }
  assert.deepEqual([DEFAULT_MAXIMUM_MATERIALIZED_BITS, MAXIMUM_PROJECTION_BITS, MAXIMUM_LABEL_BITS], [4096, 4096, 4096]);
  assert.throws(() => bitVariant("projection", 4097), /Invalid bit experiment/);
  const bad = spawnSync(process.execPath, ["tools/bit_budget_experiment.mjs", "--axis", "other", "--bits", "4096"],
    { encoding: "utf8" });
  assert.equal(bad.status, 1);
  const failure = JSON.parse(bad.stderr);
  assert.equal(failure.operation, "benchmark.bit-budget");
  assert.match(failure.error.stack, /bitVariant/);
});
