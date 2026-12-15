import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareMeasurementArms, instrumentMeasurement } from "../../tools/measurement_lifetime_experiment.mjs";

const script = fileURLToPath(new URL("../../tools/measurement_lifetime_experiment.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", windowsHide: true });

test("only the local snapshot commit differs and ambiguous hook sites fail closed", () => {
  const legacy = readFileSync(new URL("../../src/layout/legacy_measurement.js", import.meta.url), "utf8");
  const snapshot = readFileSync(new URL("../../src/contracts/measured_graph.js", import.meta.url), "utf8");
  const retain = instrumentMeasurement(legacy, snapshot, "retain");
  const release = instrumentMeasurement(legacy, snapshot, "release");
  assert.equal(release.legacy, retain.legacy);
  const clear = "      measurements.nodes.set(__key, null);\n";
  assert.ok(release.snapshot.includes(clear));
  assert.equal(release.snapshot.replace(clear, ""), retain.snapshot);
  assert.throws(() => instrumentMeasurement(legacy, snapshot, "other"), /Unknown/);
  for (const [a, b] of [["", snapshot], [legacy + legacy, snapshot], [legacy, ""], [legacy, snapshot + snapshot]]) {
    assert.throws(() => instrumentMeasurement(a, b, "release"), /Missing or ambiguous/);
  }
});

test("separate arms retain keys and match frozen geometry, real diagnostics and verified routed layout", () => {
  const result = run("--cells=8");
  assert.equal(result.status, 0, result.stderr);
  const [config, pair, done] = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(config.diagnosticGc, false);
  assert.equal(done.event, "done");
  const { retain, release } = pair;
  assert.notEqual(retain.pid, release.pid);
  assert.deepEqual(pair.order, ["retain", "release"]);
  assert.equal(pair.matched, true);
  assert.equal(retain.samples.at(-1).pending.slots, 10);
  assert.deepEqual(release.samples.at(-1).pending, { slots: 0, ports: 0 });
  assert.equal(release.samples.at(-1).keys, 10);
  assert.ok(release.samples.at(-1).frozen.ports > 0);
  assert.equal(release.evidence.errors[0].code, "invalid-node-spacing");
  assert.match(release.evidence.errors[1].message, /Invalid measured node id/);
  assert.deepEqual(release.evidence, retain.evidence);
  for (const corrupt of [
    row => row.evidence.layoutSha = "0".repeat(64),
    row => row.evidence.errors.pop(),
    row => row.samples[2].pending.slots++,
    row => row.samples[3].converted--,
    row => row.samples[4].rss = 0,
    row => row.samples.pop()
  ]) {
    const changed = structuredClone(release);
    corrupt(changed);
    assert.throws(() => compareMeasurementArms(retain, changed));
  }
});

test("invalid sample sizes produce a scoped log and no experiment success", () => {
  const result = run("--cells=1");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const row = JSON.parse(result.stderr);
  assert.equal(row.level, "error");
  assert.equal(row.details.operation, "measurement-lifetime.experiment");
  assert.equal(row.details.code, "measurement-lifetime.failed");
  assert.match(row.details.error.stack, /measurement_lifetime_experiment/);
});
