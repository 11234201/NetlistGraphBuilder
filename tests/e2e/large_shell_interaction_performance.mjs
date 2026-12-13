import assert from "node:assert/strict";
import { cmd, literal, p95, scenario, until, whole } from "./large_shell_probe.mjs";
import { calls, focused, submit, wait } from "./large_shell_navigation.mjs";
import { gestures } from "./large_shell_gestures.mjs";

// 50 independent chains, each 200 gates. Matches the procedural hotspot
// without asking the pre-lazy loader to enumerate a million cells.
function synthetic() {
  const rows = Array.from({ length: 50 }, (_, i) => i);
  const lines = ["module hotspot(" + rows.map(i => "input a" + i + ", output y" + i).join(", ") + ");"];
  for (const row of rows) {
    const gates = Array.from({ length: 200 }, (_, j) => row * 200 + j);
    lines.push("wire " + gates.slice(1).map(j => "n" + j).join(",") + ";");
    for (const i of gates) {
      const input = i === gates[0] ? "a" + row : "n" + i;
      const output = i === gates.at(-1) ? "y" + row : "n" + (i + 1);
      lines.push("BUF_X1 g" + i + " (.A(" + input + "), .Z(" + output + "));");
    }
  }
  return lines.join("\n") + "\nendmodule\n";
}

async function baseline(context) {
  const { open, report, run, paints } = context;
  await open();
  if (report.fixture === "synthetic") await run(cmd + " design info");
  await whole(context, report.fixture === "synthetic" ? 10000 : 2001);
  const ids = await gestures(context);
  const started = performance.now();
  const root = ids[0];
  await run("gui_focus " + literal(root) + " -fanin 2 -fanout 2");
  report.focusReturnMs = performance.now() - started;
  const paint = await until(() => paints.find(p => p.received > started && p.roots?.includes(root)), "focus paint");
  report.focusPaintMs = paint.received - started;
  const second = await until(() => paints.find(p => p.sequence > paint.sequence && p.roots?.includes(root)), "depth paint");
  report.depthPaintMs = second.received - started;
  // Unlike the post-change case, the legacy asynchronous queue drains
  // every request. Measure its tail separately from command startup cost.
  const burst = report.burst = [];
  for (const id of [...ids.slice(1, 3), root, ...ids.slice(1, 3)]) {
    const start = performance.now();
    const requestId = await run("dict get [" + cmd + " --async focus replace " + literal(id) + "] requestId");
    burst.push({ id, requestId, start, returnMs: performance.now() - start });
  }
  let sequence = second.sequence;
  for (const sample of burst) {
    await run(cmd + " job wait " + literal(sample.requestId));
    const visible = await until(() => paints.find(p => p.sequence > sequence && p.received > sample.start &&
      p.roots?.includes(sample.id)), "queued focus paint");
    sequence = visible.sequence;
    sample.paintMs = visible.received - sample.start;
  }
  report.queueTailMs = burst.at(-1).start + burst.at(-1).paintMs - burst[0].start;
}

async function interaction(context) {
  const { open, run, page, server, report, paints } = context;
  await open();
  await whole(context, 10000);
  const wholeReads = () => calls(server, "design.getModuleGraph").filter(r => r.includeLeafCells !== false).map(r => r.moduleName);
  assert.deepEqual(wholeReads(), ["top"]);
  await run("set ::pipes 0\nproc countPipe {args} {incr ::pipes}\ntrace add execution ::ngb::RunCommand enter countPipe");
  await gestures(context);
  const selected = context.shell.selections.at(-1);
  assert.equal(await run("dict get [gui_get_selection -cached -raw] objectRef localId"), selected.localId);
  const jobs = report.navigation = [];
  for (let i = 0; i < 5; i++) {
    const root = "cell:g" + (99 + i);
    const focus = await submit(context, "gui_focus " + root + " -fanin 2 -fanout 2");
    jobs.push({ kind: "focus", ...focus });
    const first = await focused(context, jobs.at(-1), root);
    assert.ok(first.nodes >= 5, "Focus must include both sides");
    const start = "cell:g" + (i * 200), end = "cell:g" + (i * 200 + 199);
    const path = await submit(context, "gui_show_path -from " + start + " -to " + end);
    jobs.push({ kind: "path", ...path });
    await wait(context, path);
    const drawn = await until(() => paints.find(p => p.received > path.started && p.mode === "provider-path"), "path paint");
    assert.ok(drawn.path && drawn.nodes >= 200 && drawn.nodes < 512 && drawn.edges >= 199);
    assert.equal(drawn.provider, report.provider);
    assert.ok(await page.evaluate(ids => ids.every(id => window.largeProbe.graph().nodes.some(node =>
      node.id === id || "cell:" + node.ref?.instance === id)), [start, end]), "Path endpoints must be visible");
    jobs.at(-1).paintMs = drawn.received - path.started;
  }
  report.commandPipelines = Number(await run("set ::pipes"));
  assert.equal(report.commandPipelines, 0, "Interactive calls must not fork a launcher");
  assert.deepEqual(wholeReads(), ["top"], "ROI navigation must not refetch a full graph");
  assert.deepEqual(calls(server, "design.traceSubgraph").map(row => row.queryKind),
    jobs.map(job => job.kind === "focus" ? "cone" : "path"), "One matching ROI trace per navigation");
  report.submitMaxMs = Math.max(...jobs.map(job => job.returnMs));
  report.roiP95Ms = p95(jobs.map(job => job.paintMs));
  const { frameP95Ms, blockingMs, selectionP95Ms } = report.gestures;
  const checks = { submitMaxMs: [report.submitMaxMs, 30], roiP95Ms: [report.roiP95Ms, 400],
    frameP95Ms: [frameP95Ms, 20], blockingMs: [blockingMs, 50], selectionP95Ms: [selectionP95Ms, 100] };
  report.violations = Object.entries(checks).filter(([, [ms, limit]]) =>
    !Number.isFinite(ms) || ms < 0 || ms >= limit).map(([field]) => field);
  assert.deepEqual(report.violations, [], "Interaction performance thresholds exceeded");
}

if (process.argv.includes("--baseline")) {
  if (process.argv.includes("--only")) assert.ok(process.argv.includes("synthetic") || process.argv.includes("yosys"));
  for (const fixture of ["synthetic", "yosys"]) {
    if (process.argv.includes("--only") && !process.argv.includes(fixture)) continue;
    await scenario("interaction", fixture, baseline, { baseline: true, source: fixture === "synthetic" ? synthetic() : null });
  }
} else await scenario("interaction", "mock", interaction);
