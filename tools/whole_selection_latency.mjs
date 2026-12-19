// Diagnostic only. Run the unchanged mixed gesture driver against one or more
// checkouts, e.g. node tools/whole_selection_latency.mjs ../base . --runs 3
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gestures } from "../tests/e2e/large_shell_gestures.mjs";
import { distribution } from "./whole_canvas_diagnostics.mjs";

const project = fileURLToPath(new URL("..", import.meta.url));
const selection = "app/remote_selection_events.js";
const renderer = "render/canvas/canvas_renderer.js";
const metrics = ["inputQueue", "dispatchToCommit", "commitToTimer", "timerToFlush", "commitToPublish",
  "flushToPublish", "clickToTcl", "paintInQueue", "queryInQueue", "commitInQueue", "paintAtDeadline"];

export function instrument(path, source) {
  function replace(marker, code) {
    assert.equal(source.split(marker).length, 2, "Missing or ambiguous landmark " + marker);
    source = source.replace(marker, code);
  }
  if (path === renderer) {
    const callback = "try { callback(); } catch (error) { onError(error); }";
    replace(callback, `const started = now(); ${callback}
      finally { window.__selectionProbe?.paints.push({ phase: "callback", start: started, end: now() }); }`);
    const query = "const visible = visibleGeometry(scene, view);";
    replace(query, `const queryStart = now(); ${query}
      window.__selectionProbe?.paints.push({ phase: "query", start: queryStart, end: now() });`);
    const commit = "onPaint({ ...view, nodeIndexes, wireIndexes }, nodeCount, wireCount, detail);";
    replace(commit, `{ const copyStart = now(); ${commit}
      window.__selectionProbe?.paints.push({ phase: "commit", start: copyStart, end: now() }); }`);
  } else {
    const commit = "const committed = clock.performance?.now();";
    replace(commit, commit + " window.__selectionProbe?.commit(next.selectedObjectRef?.localId, committed);");
    replace("timer = clock.setTimeout(", "window.__selectionProbe?.mark('armed'); timer = clock.setTimeout(");
    replace("async function flush() {", "async function flush() { window.__selectionProbe?.mark('flush');");
    replace("await publish(item.event);", "window.__selectionProbe?.mark('publish'); await publish(item.event);");
  }
  return source;
}

function start() {
  const commits = [], paints = [];
  let pointer;
  window.addEventListener("pointerdown", event => {
    if (event.isTrusted) pointer = { dispatch: performance.now(), input: event.timeStamp };
  }, true);
  window.__selectionProbe = { commits, paints,
    commit(id, time) { commits.push({ ...pointer, id, time }); },
    mark(key) { commits.at(-1)[key] = performance.now(); }
  };
}

export function samples({ commits, paints, requests, tcl }, events) {
  assert.ok(events.length, "Missing selection samples");
  assert.ok(paints.some(row => row.phase === "callback") && paints.every(({ start, end }) =>
    Number.isFinite(start) && Number.isFinite(end) && end >= start), "Missing or invalid paint intervals");
  for (const list of [commits, requests, tcl]) assert.equal(list.length, events.length, "Unpaired selection samples");
  const targets = new Set();
  return events.map(({ id, node, latencyMs }, i) => {
    const { time, armed, flush, publish, input, dispatch } = commits[i];
    assert.equal(id, tcl[i].id, "Tcl sequence");
    assert.ok(Number.isSafeInteger(id) && (!i || id > tcl[i - 1].id), "Duplicate or reordered Tcl sequence");
    assert.equal(node, "cell:" + tcl[i].localId, "Tcl target");
    assert.ok(!targets.has(node), "Mixed gesture must target distinct cells");
    targets.add(node);
    assert.equal(commits[i].id, requests[i].id, "Published selection");
    assert.ok([node, tcl[i].localId].includes(commits[i].id), "Committed selection");
    const timeline = [input, dispatch, time, armed, flush, publish];
    assert.ok([...timeline, latencyMs, requests[i].seen, tcl[i].received].every(Number.isFinite),
      "Missing selection timestamp");
    assert.ok(timeline.every((value, index) => !index || value >= timeline[index - 1]), "Reordered browser timestamps");
    // Query and commit intervals are included in callback intervals. All
    // overlap measurements stay on the browser's monotonic clock.
    const overlap = (type, a = input, b = dispatch) => paints.reduce((sum, { phase, start, end }) =>
      phase === type ? sum + Math.max(0, Math.min(end, b) - Math.max(start, a)) : sum, 0);
    return { node, inputQueue: dispatch - input, dispatchToCommit: time - dispatch,
      commitToTimer: armed - time, timerToFlush: flush - armed, commitToPublish: publish - time,
      flushToPublish: publish - flush, paintInQueue: overlap("callback"),
      queryInQueue: overlap("query"), commitInQueue: overlap("commit"),
      paintAtDeadline: overlap("callback", time + 80, publish),
      requestSeenToTcl: tcl[i].received - requests[i].seen, clickToTcl: latencyMs };
  });
}

async function measure(context, root, whole, duration) {
  const { page, open, report, shell } = context;
  for (const path of [selection, renderer]) {
    const body = instrument(path, await readFile(join(root, "src", path), "utf8"));
    await page.route("**/" + path, route => route.fulfill({ body, contentType: "text/javascript" }));
  }
  await open();
  await whole(context, 10000);
  for (const path of [selection, renderer]) await page.unroute("**/" + path);
  const requests = [], first = shell.selections.length;
  page.on("request", request => {
    const seen = performance.now();
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const { op, event } = request.postDataJSON();
    if (op === "events-publish" && event?.topic === "selection") requests.push({ seen, id: event.objectRef?.localId });
  });
  await page.evaluate(start);
  await gestures(context, { duration });
  const trace = report.latency = await page.evaluate(() => {
    const { commits, paints } = window.__selectionProbe;
    return { commits, paints };
  });
  Object.assign(trace, { requests, tcl: shell.selections.slice(first), checkout: root,
    clocks: "Browser time from trusted pointer timestamp to publish. Node time for click-to-Tcl and request observation to Tcl. Request observation is asynchronous." });
  const rows = trace.samples = samples(trace, report.gestures.events);
  trace.summary = Object.fromEntries(metrics.map(key => [key, distribution(rows.map(row => row[key]))]));
  // CDP can notify Node after the Tcl callback. Report that race separately,
  // retaining the original signed offsets for every event.
  trace.tclBeforeRequestObservation = rows.filter(row => row.requestSeenToTcl < 0).length;
  if (!trace.tclBeforeRequestObservation) trace.summary.requestSeenToTcl = distribution(rows.map(row => row.requestSeenToTcl));
  console.table(rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, typeof value === "number" ? Number(value.toFixed(2)) : value]))));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    runs: { type: "string", default: "1" }, duration: { type: "string", default: "3000" }
  } });
  const runs = Number(values.runs), duration = Number(values.duration);
  assert.ok(Number.isSafeInteger(runs) && runs > 0 && Number.isSafeInteger(duration) && duration >= 3000);
  assert.ok(!process.env.NGB_LARGE_LAUNCHER, "Run each checkout with its own launcher");
  process.env.NGB_LARGE_EVIDENCE ||= join(project, "dc_runs", "whole_selection");
  const roots = positionals.length ? positionals.map(path => resolve(path)) : [project];
  for (let run = 1; run <= runs; run++) {
    for (const root of roots) {
      console.log("Selection round", run, root);
      const { scenario, whole } = await import(pathToFileURL(join(root, "tests/e2e/large_shell_probe.mjs")));
      await scenario("selection-" + run, "mock", context => measure(context, root, whole, duration));
    }
    roots.reverse();
  }
}
