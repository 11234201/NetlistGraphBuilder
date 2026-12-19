// Diagnostic only. This never replaces large_shell_interaction_performance.
// NGB_CHROME and NGB_PLAYWRIGHT_MODULE select the same runner as that gate.
// node tools/whole_canvas_diagnostics.mjs --baseline ../before --candidate . --warmup 1 --runs 5
// Use --reverse for a second batch, --plain for the original mixed driver
// without extra probes, or --trace in a separate run for attribution.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { runProbe } from "./whole_canvas_probe.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const positive = value => Number.isFinite(value) && value >= 0;

export function distribution(samples) {
  assert.ok(samples.length && samples.every(positive), "Missing or invalid timing samples");
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = fraction => sorted[Math.ceil(fraction * samples.length) - 1];
  return { count: samples.length, p50: rank(.5), p95: rank(.95), max: sorted.at(-1) };
}

function optional(samples) {
  return samples.length ? distribution(samples) : { count: 0, p50: null, p95: null, max: null };
}

export function frameStats(gaps, tasks) {
  assert.ok(tasks.every(positive), "Invalid long task duration");
  const over = gaps.filter(ms => ms >= 20).length;
  return { ...distribution(gaps), over, overFraction: over / gaps.length,
    tbt: tasks.reduce((total, ms) => total + Math.max(ms - 50, 0), 0) };
}

function verifySelection(phase, expected) {
  const { selections } = phase.observer;
  assert.equal(selections.length, expected.length, "Incomplete local selection samples");
  assert.equal(phase.tcl.length, expected.length, "Unexpected Tcl callback count");
  for (const [i, event] of expected.entries()) {
    const selected = selections[i], received = phase.tcl[i];
    assert.equal(selected.id, event.node, "Wrong selected node");
    assert.ok(selected.highlighted && selected.details, "Missing highlight or Inspector details for " + selected.id);
    assert.equal(received.id, event.id, "Wrong Tcl event order");
    assert.equal(received.localId, event.localId, "Wrong Tcl identity");
  }
  return { highlight: distribution(selections.map(row => row.ms)), tcl: distribution(expected.map(row => row.latencyMs)) };
}

export function phaseStats(name, phase, { gestures, clicks }) {
  assert.ok(phase, "Missing phase " + name);
  const { inputs, frames, paints, observer } = phase;
  const counts = { pointerdown: 0, pointerup: 0, pointermove: 0, drag: 0, wheel: 0 };
  for (const input of inputs) counts[input.type === "pointermove" && input.buttons ? "drag" : input.type]++;
  const rounds = gestures.events.length;
  const expected = {
    idle: { pointermove: 0 }, hover: { pointermove: 60 }, pan: { pointerdown: 1, drag: 60 },
    release: { pointerdown: 8, drag: 48 }, wheel: { wheel: 40 }, intermittent: { wheel: 40 },
    takeover: { pointerdown: 8, drag: 48, wheel: 8 }, click: { pointerdown: 20 },
    mixed: { pointerdown: 2 * rounds, drag: 6 * rounds, wheel: 3 + 4 * rounds }
  };
  for (const [key, count] of Object.entries(expected[name])) assert.equal(counts[key], count, name + " " + key);
  assert.equal(counts.pointerdown, counts.pointerup, name + " unreleased pointer");
  let pans = 0, zooms = 0, last = phase.startCamera;
  const gaps = [];
  for (const frame of frames) {
    if (frame.scale !== last.scale) zooms++;
    else if (frame.x !== last.x || frame.y !== last.y) pans++;
    if (last.time !== undefined && frame.time <= phase.endOfDriver) gaps.push(frame.time - last.time);
    last = frame;
  }
  if (counts.drag) assert.ok(pans, name + " missing pan changes");
  if (counts.wheel) assert.ok(zooms, name + " missing zoom changes");
  assert.ok(gaps.length, name + " missing frames");
  assert.equal(phase.workspaceCommits, 0, name + " unexpected graph commit");
  assert.equal(observer.workerCalls, 0, name + " unexpected Worker computation");
  assert.equal(observer.svgReplacements, 0, name + " unexpected remount");
  const commits = paints.flatMap(paint => paint.commit || []);
  const callbacks = paints.flatMap(paint => paint.callbacks);
  const metrics = {
    frame: name === "mixed" ? frameStats(gestures.gaps, gestures.longTasks) :
      frameStats(gaps, phase.tasks.filter(task => task.startTime >= phase.started && task.startTime <= phase.endOfDriver)
        .map(task => task.duration)),
    render: optional(callbacks.map(callback => callback.ms)),
    query: optional(paints.flatMap(paint => paint.queryMs ?? [])),
    commit: optional(commits.map(commit => commit.ms)),
    stale: commits.filter(commit => commit.stale).length, cancelled: phase.cancelled.length,
    cancelledTasks: paints.filter(paint => paint.cancelled === "task").length,
    previewFrames: frames.filter(frame => frame.preview).length,
    recovery: optional(observer.recoveries.map(recovery => recovery.fromLastInputMs)),
    inputs: counts, pans, zooms
  };
  if (name === "mixed") {
    Object.assign(metrics, verifySelection(phase,
      gestures.events.map(event => ({ ...event, localId: event.node.slice("cell:".length) }))));
  }
  if (name === "click") {
    assert.equal(clicks.length, 20);
    Object.assign(metrics, verifySelection(phase,
      clicks.map(hit => ({ node: hit.id, id: hit.tcl.id, localId: hit.localId, latencyMs: hit.latencyMs }))));
  }
  return metrics;
}

export function schedule({ baseline, candidate, runs, warmup, reverse }) {
  assert.ok(Number.isSafeInteger(runs) && runs >= 1 && Number.isSafeInteger(warmup) && warmup >= 0,
    "Expected a positive integer --runs and nonnegative integer --warmup");
  const order = [];
  for (let i = 1 - warmup; i <= runs; i++) {
    const entries = Object.entries(baseline ? { baseline, candidate } : { candidate });
    if (Boolean(i % 2 === 0) !== Boolean(reverse)) entries.reverse();
    for (const [label, directory] of entries) order.push({ label, directory, round: i, warmup: i <= 0 });
  }
  return order;
}

function summarize(report, plain) {
  const { gestures } = report;
  if (plain) return { mixed: { frame: frameStats(gestures.gaps, gestures.longTasks),
    tcl: distribution(gestures.events.map(event => event.latencyMs)), pans: gestures.pans, zooms: gestures.zooms } };
  const summary = {};
  for (const name of ["idle", "hover", "pan", "release", "wheel", "intermittent", "takeover", "click", "mixed"]) {
    summary[name] = phaseStats(name, report.phases[name], report);
  }
  assert.ok(summary.release.render.count, "Missing renderer instrumentation");
  return summary;
}

export function comparison(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (run.warmup || run.failure) continue;
    for (const [name, stats] of Object.entries(run.summary)) {
      const key = name + "/" + run.label;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(stats);
    }
  }
  const rows = [];
  for (const [phase, group] of groups) {
    const median = read => optional(group.map(read).filter(value => value != null)).p50;
    const p95 = distribution(group.map(value => value.frame.p95));
    rows.push({ phase, runs: group.length, p50: median(s => s.frame.p50), p95: p95.p50, worstP95: p95.max,
      max: Math.max(...group.map(s => s.frame.max)), overPct: median(s => 100 * s.frame.overFraction),
      tbt: median(s => s.frame.tbt), renderP95: median(s => s.render?.p95), recoveryP95: median(s => s.recovery?.p95),
      highlightP95: median(s => s.highlight?.p95), tclP95: median(s => s.tcl?.p95) });
  }
  return rows.sort((a, b) => a.phase.localeCompare(b.phase));
}

async function diagnose(options) {
  const { baseline, candidate, plain, trace } = options;
  assert.ok(!process.env.NGB_LARGE_LAUNCHER, "Use the launcher inside each checkout for this comparison");
  assert.ok(!(plain && trace), "Use a separate run for --trace");
  const plan = schedule({ ...options, runs: Number(options.runs), warmup: Number(options.warmup) });
  const parent = join(root, "dc_runs", "whole_canvas");
  await mkdir(parent, { recursive: true });
  const output = await mkdtemp(join(parent, trace ? "trace-" : plain ? "plain-" : "measure-"));
  console.log("Whole diagnostic output", output);
  const runs = [];
  for (const entry of plan) {
    const checkout = resolve(entry.directory);
    const current = { ...entry };
    runs.push(current);
    try {
      process.env.NGB_LARGE_EVIDENCE = output;
      const { whole, scenario } = await import(pathToFileURL(join(checkout, "tests/e2e/large_shell_probe.mjs")));
      await scenario("whole-" + entry.label + "-" + entry.round, "mock", async context => {
        const { report } = context;
        current.raw = join(basename(context.output), "report.json");
        report.diagnostic = { ...entry, plain, trace };
        await runProbe(context, { root: checkout, whole, plain, trace });
        current.graphics = report.graphics;
        current.browser = report.browser;
        current.summary = report.summary = summarize(report, plain);
      });
    } catch (error) {
      current.failure = { operation: "diagnostic.whole", code: error.code || "whole.failed", error: sanitizeLogDetails(error) };
      console.error(current.failure);
      process.exitCode = 1;
    }
    await writeFile(join(output, "summary.json"), JSON.stringify({
      baseline, candidate, plain, trace, plan, runs, comparison: comparison(runs),
      units: "ms. Nearest rank within each run. Table shows medians across successful non-warmup runs, except maxima. overPct counts gaps >= 20 ms.",
      clocks: "Browser callback gaps through driver completion. Mixed uses original driver clock. Renderer samples include recovery and preparation. Tcl latency uses Node only."
    }, null, 2));
  }
  console.table(comparison(runs));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    baseline: { type: "string" }, candidate: { type: "string", default: root },
    runs: { type: "string", default: "1" }, warmup: { type: "string", default: "0" },
    plain: { type: "boolean", default: false }, trace: { type: "boolean", default: false },
    reverse: { type: "boolean", default: false }
  } });
  await diagnose(values);
}
