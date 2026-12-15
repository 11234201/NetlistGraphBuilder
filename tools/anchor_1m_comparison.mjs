// Replay one isolated snapshot at a time. Never use a slow retry to fill a
// missing first-pass timing, or count a diagnostic as an on-time completion.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { checkRun } from "./anchor_1m_acceptance.mjs";
import { FIXED_NAMES_SHA, frozenRun, sha256 } from "./anchor_1m_limits.mjs";
import { summarize } from "./anchor_1m_supervisor.mjs";

const stages = ["proc", "coarse", "mapped"];
const slow = ["bht", "640", "620", "572", "16", "15"];
const graphs = ["flat_mapped", "netcard", "flat_coarse", "flat_proc"];
const read = file => readFileSync(file, "utf8");
const id = (stage, name) => stage + "/" + name;
const identity = row => [row.sha, row.provider, row.rawNodes, row.rawEdges, row.nodes, row.edges];

export function mergeRows(target, stage, rows) {
  for (const row of rows) {
    if (!row.ok) continue;
    const key = id(stage, row.name);
    const previous = target.get(key);
    if (previous) assert.ok(isDeepStrictEqual(identity(previous), identity(row)), "Inconsistent duplicate " + key);
    else target.set(key, row);
  }
}

// Successful results before a deadline interruption are independently
// verified. A post-result crash, corrupted log or failed CLI is not salvageable.
export function completedRows(plan, events, stored, status) {
  const report = checkRun(plan, events, stored.exit);
  assert.ok(isDeepStrictEqual(JSON.parse(JSON.stringify(report)), stored), "Inconsistent acceptance report");
  const expected = report.failedProcesses || report.summary.failed ? 1 : 0;
  assert.ok(stored.exit.signal === null && stored.exit.code === expected && status === expected, "Unexpected exit");
  const rows = events.filter(row => row.event === "result" && row.ok);
  if (report.passed) return rows;
  if (plan.group !== "modules") return [];
  for (const p of events.filter(row => row.event === "process" && row.failure)) {
    assert.ok(p.activeName && ["case-timeout", "signal", "rss-limit", "exit"].includes(p.failure), "Unsafe shard recovery");
  }
  return rows;
}

export function pairedRows(fixed, baseline, candidate) {
  const ids = stages.flatMap(stage => fixed.map(name => id(stage, name)));
  const missing = ids.filter(key => !baseline.has(key) || !candidate.has(key));
  const changes = [], mismatches = [];
  let before = 0, after = 0;
  for (const key of ids) {
    const a = baseline.get(key), b = candidate.get(key);
    if (!a || !b) continue;
    if (!isDeepStrictEqual(identity(a), identity(b))) mismatches.push(key);
    before += a.ms;
    after += b.ms;
    changes.push({ key, beforeMs: a.ms, afterMs: b.ms, deltaMs: b.ms - a.ms,
      prepDeltaMs: b.prepMs - a.prepMs, verifyDeltaMs: b.verifyMs - a.verifyMs });
  }
  changes.sort((a, b) => b.deltaMs - a.deltaMs);
  return { total: ids.length, paired: changes.length, missing, mismatches,
    delta: missing.length || mismatches.length || !before ? null : after / before - 1, changes };
}

function snapshot(dir, { ref, goal }, fixed, modulesOnly) {
  const codes = new Map(), runs = [], first = new Map(), covered = new Map();
  for (const line of read(join(dir, "exits")).trimEnd().split("\n")) {
    if (!/^(modules|slow|full)\//.test(line)) continue;
    const [label, code] = line.split(/\s+/);
    assert.ok(!codes.has(label) && /^[01]$/.test(code), "Invalid or duplicate status " + label);
    codes.set(label, Number(code));
  }
  function replay(label, args) {
    const plan = frozenRun(args);
    const file = join(dir, label + ".jsonl");
    const events = read(file).trimEnd().split("\n").map(line => JSON.parse(line));
    const stored = JSON.parse(read(file + ".check.json"));
    const rows = completedRows(plan, events, stored, codes.get(label));
    const failed = events.filter(row => row.event === "interrupted" || row.event === "result" && !row.ok);
    runs.push({ label, group: plan.group, passed: stored.passed, completed: rows.length, processes: stored.processes,
      failures: failed.map(({ name, code }) => ({ name, code })), missing: stored.summary.missing });
    return { rows, plan, passed: stored.passed };
  }
  const modules = {}, totals = {};
  for (const key of stages) {
    const { rows, plan } = replay("modules/" + key, { manifest: join(ref, "dc_runs/inputs.json"), key });
    assert.ok(plan.spec.names.length === 495 && fixed.every(name => plan.spec.names.includes(name)), "Wrong inventory");
    mergeRows(first, key, rows);
    mergeRows(covered, key, rows);
    const names = new Set(fixed);
    const retained = rows.filter(row => names.has(row.name));
    modules[key] = plan;
    totals[key] = summarize(fixed, retained, plan.provider);
  }
  const full = [];
  if (!modulesOnly) {
    for (const key of graphs) {
      const firstTry = replay("full/" + key, { manifest: goal, key });
      const again = firstTry.passed ? replay("full/" + key + "-repeat", { manifest: goal, key }) : null;
      const verified = !!again?.passed && isDeepStrictEqual(identity(firstTry.rows[0]), identity(again.rows[0]));
      full.push({ key, first: firstTry.passed, verified });
    }
    for (const key of stages) for (const retry of slow) {
      const label = "slow/" + key + "." + retry;
      const args = { manifest: join(ref, "b4/dc_runs/ext" + retry + ".json"), key, retry };
      const result = replay(label, args);
      for (const field of ["fileSha256", "librarySha256", "libertySha256", "stage", "top"]) {
        assert.equal(result.plan.spec[field], modules[key].spec[field], "Mismatched " + field);
      }
      mergeRows(covered, key, result.rows);
      if (!result.passed && runs.at(-1).processes.some(p => p.failure === "timeout")) {
        const diagnostic = replay(label + "-diag", { ...args, diagnostic: true });
        mergeRows(covered, key, diagnostic.rows);
      }
    }
    assert.equal(runs.length, codes.size, "Unrecognized runs");
  }
  const missing = stages.flatMap(key => modules[key].spec.names.map(name => id(key, name))).filter(key => !covered.has(key));
  return { first, covered, summary: { dir, runs, first: first.size, covered: covered.size, missing, totals, full } };
}

function main() {
  const { values } = parseArgs({ options: {
    ref: { type: "string" }, goal: { type: "string" }, fixed: { type: "string" },
    baseline: { type: "string" }, candidate: { type: "string" }, "modules-only": { type: "boolean" }
  } });
  const raw = read(values.fixed);
  assert.equal(sha256(raw), FIXED_NAMES_SHA, "Unapproved performance sample");
  const names = raw.trimEnd().split("\n");
  assert.ok(names.length === 483 && new Set(names).size === 483);
  const a = snapshot(values.baseline, values, names, values["modules-only"]);
  const b = values.candidate ? snapshot(values.candidate, values, names, values["modules-only"]) : null;
  const fixed = b && pairedRows(names, a.first, b.first);
  const diff = (from, to) => [...from.keys()].filter(key => !to.has(key));
  const coverage = b && { lost: diff(a.covered, b.covered), gained: diff(b.covered, a.covered),
    mismatches: [...a.covered].filter(([key, row]) => b.covered.has(key) &&
      !isDeepStrictEqual(identity(row), identity(b.covered.get(key)))).map(([key]) => key) };
  console.log(JSON.stringify({ baseline: a.summary, candidate: b?.summary, fixed, coverage }));
  // This is an evidence comparison. Individual target failures remain explicit
  // in the report, including when both versions fail on the same graph.
  if (b && (coverage.lost.length || coverage.mismatches.length || fixed.delta === null)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    process.exitCode = 2;
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "benchmark.anchor-1m.compare",
      code: "invalid-evidence", error })));
  }
}
