import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { scenario, until } from "./large_shell_probe.mjs";
import { assertLazy, calls, focused, submit, verifyLog, wait } from "./large_shell_navigation.mjs";

async function storm(context, result, roots, inFlight) {
  const { server, page, paints } = context;
  const traceStart = calls(server, "design.traceSubgraph").length;
  const cancelStart = calls(server, "design.cancelRequest").length;
  const jobs = result.jobs = [];
  const sequence = await page.evaluate(() => window.largeProbe.commits);
  const started = performance.now();
  for (const root of roots) {
    jobs.push(await submit(context, "gui_focus " + root + " -fanin 2 -fanout 2"));
    if (inFlight && jobs.length < roots.length) {
      await until(() => calls(server, "design.traceSubgraph").length === traceStart + jobs.length, "in-flight trace", 1500);
    }
  }
  result.burstMs = performance.now() - started;
  for (const job of jobs.slice(0, -1)) await assert.rejects(wait(context, job), { code: "CANCELLED" });
  result.cancelledJobs = jobs.slice(0, -1).map(job => job.id);
  assert.equal(new Set(jobs.map(job => job.id)).size, jobs.length, "Superseded job identifiers must be unique");
  const last = await focused(context, jobs.at(-1), roots.at(-1));
  await sleep(900);
  const traces = calls(server, "design.traceSubgraph").slice(traceStart);
  result.traces = traces.map(row => row.requestId);
  result.cancelled = calls(server, "design.cancelRequest").slice(cancelStart).map(row => row.requestId);
  assert.ok(traces.length >= 1 && traces.length <= 5);
  if (inFlight) assert.equal(traces.length, 5);
  assert.ok(result.traces.every(Boolean) && new Set(result.traces).size === result.traces.length);
  assert.deepEqual([...result.cancelled].sort(), result.traces.slice(0, -1).sort());
  const commits = await page.evaluate(after => window.largeProbe.history.filter(item =>
    item.sequence > after && item.mode === "focused").map(item => item.roots), sequence);
  assert.ok(commits.length && commits.every(ids => ids?.length === 1 && ids[0] === roots.at(-1)),
    "A superseded root was committed between frames");
  assert.ok(paints.filter(p => p.received >= started && p.mode === "focused").every(p =>
    p.roots?.length === 1 && p.roots[0] === roots.at(-1)), "A superseded root reached the canvas");
  assert.ok(await page.evaluate(id => window.largeProbe.graph().view?.rootNodeIds?.includes(id), roots.at(-1)));
  assert.equal(paints.at(-1).sequence, last.sequence);
}

async function abortPathWorker(context) {
  const { page, report, paints } = context;
  // The trace and Worker stages are serial. Supersede one path after its
  // real projection request has crossed the Worker boundary.
  await page.evaluate(() => {
    const worker = Worker.prototype;
    const { postMessage, terminate } = worker;
    const ids = new WeakMap();
    const sample = window.largeProbe.worker = { path: null, stopped: [] };
    worker.postMessage = function (message, ...rest) {
      const result = postMessage.call(this, message, ...rest);
      if (message?.request?.kind === "workspace" && message.request.options?.providerTrace?.params?.queryKind === "path") {
        sample.path = message.id;
        ids.set(this, message.id);
      }
      return result;
    };
    worker.terminate = function () {
      const result = terminate.call(this);
      if (ids.has(this)) sample.stopped.push(ids.get(this));
      return result;
    };
  });
  const path = await submit(context, "gui_show_path -from cell:g0 -to cell:g199");
  await until(() => page.evaluate(() => window.largeProbe.worker.path), "path in Worker");
  const replacement = await submit(context, "gui_focus cell:g110 -fanin 2 -fanout 2");
  await assert.rejects(wait(context, path), { code: "CANCELLED" });
  await focused(context, replacement, "cell:g110");
  const worker = await page.evaluate(() => window.largeProbe.worker);
  report.worker = { ...worker, pathJob: path, replacement };
  assert.deepEqual(worker.stopped, [worker.path]);
  assert.ok(!await page.evaluate(() => window.largeProbe.history.some(p => p.path)),
    "Superseded path was committed between frames");
  assert.ok(!paints.some(p => p.received > path.started && p.path), "Superseded path reached the canvas");
}

await scenario("supersede", "mock", async context => {
  const { open, server, report } = context;
  await open();
  // Rapid submission can cancel queued commands before they reach the RPC
  // layer. Exercise that case and also force four real in-flight aborts.
  await storm(context, report.rapid = {}, ["cell:g10", "cell:g30", "cell:g50", "cell:g70", "cell:g90"], false);
  await storm(context, report.inFlight = {}, ["cell:g20", "cell:g40", "cell:g60", "cell:g80", "cell:g100"], true);
  await abortPathWorker(context);
  const { rows } = await verifyLog(context, "navigation.module.superseded");
  for (const [i, id] of report.inFlight.cancelledJobs.entries()) {
    const records = rows.filter(r => r.details?.code === "navigation.module.superseded" && r.details.requestId === id);
    assert.equal(records.length, 1);
    assert.equal(records[0].level, "debug");
    assert.equal(records[0].details.supersededBy, report.inFlight.jobs[i + 1].id);
  }
  assertLazy(server);
  assert.ok(!rows.some(row => row.details?.code === "STALE_DOCUMENT" || row.level === "error"));
  assert.ok(report.rapid.burstMs < 500, "Five navigations must be submitted within 500 ms");
}, { mock: { traceDelayMs: 800 } });
