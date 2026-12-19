import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { instrument, samples } from "../../tools/whole_selection_latency.mjs";

function fixture() {
  const trace = {
    commits: [{ id: "g55", input: 1000, dispatch: 1012, time: 1013, armed: 1031, flush: 1094, publish: 1094 }],
    paints: [
      { phase: "callback", start: 998, end: 1008 },
      { phase: "query", start: 998, end: 1001 },
      { phase: "commit", start: 1004, end: 1008 },
      { phase: "callback", start: 1092, end: 1094 }
    ],
    requests: [{ id: "g55", seen: 4100 }],
    tcl: [{ id: 9, localId: "g55", received: 4104 }]
  };
  return { trace, events: [{ node: "cell:g55", id: 9, latencyMs: 101 }] };
}

test("selection diagnosis separates browser and Node clocks and clips paint intervals to queued input", () => {
  const { trace, events } = fixture();
  assert.deepEqual(samples(trace, events), [{ node: "cell:g55", inputQueue: 12, dispatchToCommit: 1,
    commitToTimer: 18, timerToFlush: 63, commitToPublish: 81, flushToPublish: 0,
    paintInQueue: 8, queryInQueue: 1, commitInQueue: 4, paintAtDeadline: 1, requestSeenToTcl: 4, clickToTcl: 101 }]);
  trace.requests[0].seen = 4106;
  assert.equal(samples(trace, events)[0].requestSeenToTcl, -2);
});

test("selection diagnosis rejects missed, misordered or misidentified events and inactive instrumentation", () => {
  for (const alter of [({ events }) => events.pop(), ({ trace }) => trace.requests.pop(),
    ({ trace }) => trace.tcl[0].id++, ({ trace }) => { trace.tcl[0].localId = "other"; },
    ({ trace }) => { trace.commits[0].id = "other"; }, ({ trace }) => { delete trace.commits[0].armed; },
    ({ trace }) => { trace.commits[0].armed = 1095; }, ({ trace }) => { trace.paints = []; },
    ({ trace }) => { trace.paints[0].end = 997; }]) {
    const data = fixture();
    alter(data);
    assert.throws(() => samples(data.trace, data.events), /Missing|Unpaired|Tcl|Published|Reordered/);
  }
});

test("matching duplicate callbacks cannot pass the mixed driver identity check", () => {
  const { trace, events } = fixture();
  for (const list of [trace.commits, trace.requests, trace.tcl, events]) list.push({ ...list[0] });
  assert.throws(() => samples(trace, events), /Duplicate/);
  trace.tcl[1].id = events[1].id = 10;
  assert.throws(() => samples(trace, events), /distinct/);
});

test("selection timing instruments only known renderer and publication landmarks", async () => {
  for (const path of ["app/remote_selection_events.js", "render/canvas/canvas_renderer.js"]) {
    const source = await readFile(new URL("../../src/" + path, import.meta.url), "utf8");
    assert.match(instrument(path, source), /__selectionProbe/);
    assert.throws(() => instrument(path, ""), /landmark/);
    assert.throws(() => instrument(path, source + source), /landmark/);
  }
});
