import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { comparison, distribution, frameStats, phaseStats, schedule } from "../../tools/whole_canvas_diagnostics.mjs";
import { instrumentRenderer, traceEntry } from "../../tools/whole_canvas_probe.mjs";

test("Whole uses nearest ranks and counts the 20 ms boundary independent of 50 ms TBT", () => {
  const gaps = Array.from({ length: 20 }, (_, i) => 25 - i);
  assert.deepEqual(frameStats(gaps, [49, 50, 56, 62]),
    { count: 20, p50: 15, p95: 24, max: 25, over: 6, overFraction: .3, tbt: 18 });
  assert.equal(gaps[0], 25);
  for (const samples of [[], [NaN], [1, Infinity], [-.01]]) assert.throws(() => distribution(samples), /samples/);
  assert.throws(() => frameStats([1], [-1]), /duration/);
});

test("Whole alternates fresh checkouts, preserves failed runs and excludes warm-ups from summaries", () => {
  const options = { runs: 3, warmup: 1, baseline: "before", candidate: "after" };
  const plan = schedule(options);
  assert.deepEqual(plan.map(row => row.directory), ["after", "before", "before", "after", "after", "before", "before", "after"]);
  assert.deepEqual(schedule({ ...options, reverse: true }).map(row => row.directory),
    plan.map(row => row.directory === "before" ? "after" : "before"));
  assert.throws(() => schedule({ ...options, runs: 0 }), /positive/);
  assert.throws(() => schedule({ ...options, warmup: -1 }), /nonnegative/);
  const runs = plan.map((entry, i) => ({ ...entry, summary: { pan: { frame: frameStats([entry.warmup ? 1000 : i], []) } } }));
  runs[5].failure = { operation: "diagnostic.whole" };
  const [before, after] = comparison(runs);
  assert.deepEqual([before.phase, before.runs, before.max], ["pan/baseline", 2, 6]);
  assert.deepEqual([after.phase, after.runs, after.p95, after.worstP95], ["pan/candidate", 3, 4, 7]);
  assert.ok(runs[5].failure);
});

function samples() {
  const frame = { scale: 1, x: 0, y: 0 };
  const phase = { inputs: [], frames: [0, 16, 32, 80].map(time => ({ time, ...frame })), startCamera: frame,
    started: 0, endOfDriver: 32, tasks: [{ startTime: 2, duration: 55 }, { startTime: 70, duration: 60 }],
    paints: [], cancelled: [], workspaceCommits: 0, observer: { workerCalls: 0, svgReplacements: 0, recoveries: [], selections: [] },
    tcl: [] };
  const report = { gestures: { events: [] }, clicks: [] };
  return { report, phase };
}

test("Whole keeps recovery samples separate from active frames and reports stale paint and empty layers", () => {
  const { phase, report } = samples();
  const idle = phaseStats("idle", phase, report);
  assert.equal(idle.frame.count, 2);
  assert.equal(idle.frame.max, 16);
  assert.equal(idle.frame.tbt, 5);
  assert.deepEqual(idle.render, { count: 0, p50: null, p95: null, max: null });
  phase.inputs = Array.from({ length: 39 }, () => ({ type: "wheel" }));
  assert.throws(() => phaseStats("wheel", phase, report), /wheel/);
  phase.inputs.push({ type: "wheel" });
  assert.throws(() => phaseStats("wheel", phase, report), /missing zoom/);
  phase.frames[1].scale = 2;
  phase.paints.push({ callbacks: [{ ms: 3 }, { ms: 5 }], queryMs: 1, commit: { ms: 2, stale: true } });
  phase.observer.recoveries.push({ fromLastInputMs: 90 });
  const wheel = phaseStats("wheel", phase, report);
  assert.deepEqual([wheel.zooms, wheel.render.p95, wheel.commit.max, wheel.stale, wheel.recovery.p95], [2, 5, 2, 1, 90]);
  phase.inputs.length = 0;
  phase.frames.length = 0;
  assert.throws(() => phaseStats("idle", phase, report), /missing frames/);
});

test("Whole verifies each identity, Inspector update and Tcl callback before admitting click timings", () => {
  const { phase, report } = samples();
  for (let i = 0; i < 20; i++) {
    const localId = "gate" + i, id = "cell:" + localId;
    phase.inputs.push({ type: "pointerdown" }, { type: "pointerup" });
    phase.observer.selections.push({ id, ms: 10, highlighted: true, details: true });
    phase.tcl.push({ id: i, localId });
    report.clicks.push({ id, localId, tcl: { id: i }, latencyMs: 45 });
  }
  const read = () => phaseStats("click", phase, report);
  assert.equal(read().highlight.p95, 10);
  assert.equal(read().tcl.p95, 45);
  phase.tcl[1].localId = "wrong";
  assert.throws(read, /Tcl identity/);
  phase.tcl[1].id = 0;
  assert.throws(read, /Tcl event order/);
  phase.observer.selections[0].details = false;
  assert.throws(read, /Inspector/);
  phase.observer.selections[0].id = "wrong";
  assert.throws(read, /selected node/);
  phase.observer.selections.length = 0;
  assert.throws(read, /Incomplete/);
});

test("Whole counts invalidated recovery tasks once, even when old callbacks run after a new request", async () => {
  const url = new URL("../../src/render/canvas/canvas_renderer.js", import.meta.url);
  const source = instrumentRenderer(await readFile(url, "utf8"))
    .replace(/from "([^"]+)"/g, (_, path) => 'from "' + new URL(path, url).href + '"');
  const { phase, report } = samples();
  const probe = { cancelled: phase.cancelled, beginPaint() {
    const sample = { callbacks: [] };
    phase.paints.push(sample);
    return sample;
  }, commit(sample) { sample.commit = { ms: 1, stale: false }; } };
  const module = "export const window = {};\n" + source;
  const api = await import("data:text/javascript;base64," + Buffer.from(module).toString("base64"));
  api.window.__wholePhase = probe;
  const frames = [], tasks = [];
  const renderer = api.createCanvasRenderer({
    scene: { nodes: Array(6100).fill({}), wireItems: [], bounds: { x: 0, y: 0, width: 1, height: 1 } },
    context: { canvas: {}, setTransform() {}, clearRect() {} }, painter: { drawNode() {} },
    now: () => 0, onPaint() {}, onError: assert.fail,
    requestFrame: callback => frames.push(callback), cancelFrame: () => frames.pop(),
    postTask: async callback => { tasks.push(callback); }
  });
  const paint = () => renderer.paint({ projection: { x: 0, y: 0, scale: 1 }, width: 100, height: 100,
    dpr: 1, recovery: true, isCurrent: () => true });
  paint();
  frames.shift()();
  paint();
  tasks.shift()();
  paint();
  frames.shift()();
  tasks.shift()();
  renderer.cancel();
  assert.deepEqual(phase.paints.map(paint => paint.cancelled), ["task", "frame", undefined]);
  const result = phaseStats("idle", phase, report);
  assert.deepEqual([result.cancelled, result.cancelledTasks, result.commit.count], [2, 1, 1]);
});

test("Whole renderer instrumentation is guarded against ambiguous landmarks and trace arguments are stripped", async () => {
  const source = await readFile(new URL("../../src/render/canvas/canvas_renderer.js", import.meta.url), "utf8");
  const instrumented = instrumentRenderer(source);
  assert.match(instrumented, /sample\?\.callbacks\.push/);
  assert.match(instrumented, /phase\?\.commit/);
  assert.throws(() => instrumentRenderer(""), /landmark/);
  assert.throws(() => instrumentRenderer(source + source), /landmark/);
  const input = { name: "RasterTask", cat: "cc", ph: "X", pid: 1, tid: 2, ts: 3, dur: 4 };
  assert.deepEqual(traceEntry({ ...input, args: { url: "private", stackTrace: "private" } }), input);
  assert.equal(traceEntry({ ...input, name: "file#ngb=private" }), null);
});
