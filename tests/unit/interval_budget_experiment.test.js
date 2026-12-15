import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSignalIntervalIndex, SIGNAL_INTERVAL_POLICY } from "../../src/netlist/signal_interval_index.js";
import { comparePairs, intervalVariant, pairs } from "../../tools/interval_budget_experiment.mjs";

const script = fileURLToPath(new URL("../../tools/interval_budget_experiment.mjs", import.meta.url));
const target = new URL("../../src/netlist/signal_interval_index.js", import.meta.url);
const source = readFileSync(target, "utf8");

test("experiment edits only the chosen site and rejects missing, repeated and unknown variants", () => {
  assert.equal(intervalVariant(source, "original"), source);
  for (const limit of [50000, 100000, 200000]) {
    const changed = intervalVariant(source, limit);
    assert.equal(changed, source.replaceAll("\r\n", "\n").replace("maximumRecords: 100000", "maximumRecords: " + limit));
  }
  for (const variant of [50000, "lazy"]) {
    assert.throws(() => intervalVariant(source + source, variant), /repeated/);
    assert.throws(() => intervalVariant("", variant), /Missing/);
  }
  assert.throws(() => intervalVariant(source, 1), /Unknown/);
});

test("lazy buckets validate cold records eagerly and preserve order, provenance and bounded cutoffs", async () => {
  const url = target.href + "?lazy-interval-test";
  const hook = registerHooks({ load(path, context, next) {
    if (path !== url) return next(path, context);
    return { format: "module", source: intervalVariant(source, "lazy"), shortCircuit: true };
  } });
  let lazy;
  try { lazy = (await import(url)).createSignalIntervalIndex; }
  finally { hook.deregister(); }
  const terminal = (id, signalId, left, right) => ({ id, signalId, left, right, endpoint: { pin: id } });
  const range = (signalId, left, right) => ({ signalId, left, right });
  const drivers = [terminal("a", "bus", 7, 0), terminal("b", "bus", 2, 4), terminal("c", "bus", 2, 4),
    terminal("bad", "cold", NaN, 0)];
  for (const reversed of [false, true]) {
    const input = { drivers: structuredClone(reversed ? drivers.toReversed() : drivers),
      aliases: [{ id: "flip", lhs: range("target", 0, 7), rhs: range("bus", 7, 0) }],
      loads: [terminal("q", "target", 0, 7)] };
    const a = createSignalIntervalIndex(input), b = lazy(input);
    assert.deepEqual(b.stats, a.stats);
    assert.equal(b.diagnostics[0].code, "interval.record-invalid");
    input.drivers.forEach(item => { item.left = 900; item.endpoint.pin = "changed"; });
    for (const maximumQuerySteps of [1, 5, 50000]) {
      for (const method of ["queryDrivers", "queryLoads"]) {
        for (const id of ["target", "bus", "missing", "target"]) {
          const args = [range(id, 7, 0), { maximumQuerySteps }];
          const expected = a[method](...args);
          assert.deepEqual(b[method](...args), expected);
          assert.ok(!JSON.stringify(expected).includes("changed"));
        }
      }
    }
  }
  assert.equal(SIGNAL_INTERVAL_POLICY.maximumRecords, 100000);
});

test("the two alternating orders use five distinct pairs and the A/A noise floor", () => {
  const schedule = pairs();
  assert.equal(schedule.length, 15);
  const arm = value => ({ setupMs: value, firstMs: value, repeatMs: Array(36).fill(value), fullScanMs: value, rssKiB: value });
  const rows = schedule.map(({ phase, pair, order }) => {
    if (phase === "AA") assert.deepEqual(order, ["original", "original"]);
    else assert.equal(order[0], (phase === "AB") === (pair % 2 === 0) ? "original" : "lazy");
    return { a: arm(100), b: arm(phase === "AA" ? 100 + pair : phase === "AB" ? 80 : 90) };
  });
  for (const metric of Object.values(comparePairs(rows))) {
    assert.equal(metric.absolute, false);
    assert.equal(metric.noise, 104 / 100 - 1);
    assert.equal(metric.change, 80 / 100 - 1);
    assert.equal(metric.reverse, 90 / 100 - 1);
  }
  assert.throws(() => comparePairs(rows.slice(1)));
  rows[0].b.setupMs = 0;
  assert.deepEqual(comparePairs(rows).setupMs, { absolute: true, noise: 100, change: -20, reverse: -10 });
});

test("real worker isolates the lazy variant and a failed experiment cannot emit done", () => {
  const run = option => spawnSync(process.execPath, [script, option], { encoding: "utf8", windowsHide: true });
  const ok = run("--smoke");
  assert.equal(ok.status, 0, ok.stderr);
  const [config, pair, end] = ok.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(config.mode, "--smoke");
  assert.equal(pair.a.variant, "original");
  assert.notEqual(pair.a.variantSha, pair.b.variantSha);
  assert.equal(pair.a.digest, pair.b.digest);
  assert.equal(pair.a.repeatMs.length, 36);
  assert.equal(end.event, "done");
  const failed = run("--unknown");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  const row = JSON.parse(failed.stderr);
  assert.equal(row.level, "error");
  assert.equal(row.details.operation, "interval-budget.experiment");
  assert.equal(row.details.code, "interval-budget.failed");
  assert.match(row.details.error.stack, /Choose/);
});
