import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { checkJoin, newJoinCounts } from "../../tools/anchor_1m_local_route.mjs";

async function exercise(enabled) {
  const { default: assert } = await import("node:assert/strict");
  const { registerHooks } = await import("node:module");
  const { createHash } = await import("node:crypto");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const { checkJoin } = await import("./tools/anchor_1m_local_route.mjs");
  const details = globalThis.__anchor1mDetails = createDetails();
  const hooks = enabled && registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith(".js") || !url.includes("/src/")) return module;
    return { ...module, source: instrumentDetails(url, String(module.source).replaceAll("\r\n", "\n")) };
  } });
  const { selectLocalOrthogonalRoute } = await import("./src/layout/localOrthogonalRouter.js");
  const { createNodeSpatialIndex, RouteSegmentIndex } = await import("./src/layout/spatialIndex.js");
  if (hooks) hooks.deregister();

  const source = { id: "s", x: 0, y: 40, width: 80, height: 28 };
  const target = { id: "t", x: 200, y: 40, width: 100, height: 60 };
  const start = { x: 80, y: 54 }, end = { x: 200, y: 54 };
  const results = [];
  function run(segments, extras = [], reuseCandidateScores = true, reuseDetourColumns = false) {
    const nodes = [source, target, ...extras];
    const context = { start, end, source, target, nodes, margin: 16, net: "net",
      nodeIndex: createNodeSpatialIndex(nodes), reservedSegments: new RouteSegmentIndex(segments),
      reuseCandidateScores, reuseDetourColumns };
    const route = () => selectLocalOrthogonalRoute(context);
    const id = "edge" + results.length;
    const result = enabled ? details.join(() => details.routeEdge(id, route), []) : route();
    results.push([id, result.status, result.kind, result.points, result.diagnostics]);
    return result;
  }

  const crossing = { start: { x: 140, y: 20 }, end: { x: 140, y: 80 }, net: "other" };
  const overlap = { start, end, net: "other" };
  assert.equal(run([]).kind, "direct");
  if (enabled) {
    const { local } = details.snapshot().join;
    assert.equal(local.calls, 1);
    assert.equal(local.firstZeroSum, 1);
    assert.equal(local.counts.generated, 1);
    assert.equal(local.byKind.direct.scores, 1);
    assert.equal(local.counts.nodeQueries, 1);
    assert.equal(local.counts.validationQueries, 1);
    assert.equal(local.counts.scoreQueries, 1);
  }
  assert.equal(run([crossing]).kind, "local-detour");
  assert.equal(run([{ ...overlap, net: "net" }]).kind, "direct");
  // The overlap starts on the source terminal. A legal departure would
  // also need the already occupied horizontal segment.
  assert.equal(run([overlap]).status, "unroutable");
  const box = [{ x: -17, y: 9 }, { x: 139, y: 9 }, { x: 139, y: 103 }, { x: -17, y: 103 }];
  const fence = box.map((p, i) => ({ start: p, end: box[(i + 1) % box.length], net: "foreign" }));
  const retained = run(fence);
  const before = details.snapshot().join?.local.byKind.direct.scores;
  assert.deepEqual(retained, run(fence, [], false));
  if (enabled) assert.ok(details.snapshot().join.local.byKind.direct.scores > before + 1);
  const outside = [{ id: "extents", x: 900, y: -300, width: 10, height: 900 }];
  const crossings = [...fence, ...[-15, -20, -35].map(y =>
    ({ start: { x: 130, y }, end: { x: 150, y }, net: "foreign" }))];
  const reference = run(crossings, outside);
  assert.deepEqual(run(crossings, outside, true, true), reference);
  if (enabled) {
    const row = details.snapshot().join.local.byKind["local-detour"];
    assert.ok(row.columnQueries > 0 && row.columnBuilds > 0 && row.columnBuilds <= 2);
    // The left side of the fence is outside the detour query box.
    assert.equal(row.columnVisits, row.columnBuilds * (crossings.length - 1));
    assert.equal(row.columnConflicts, row.columnVisits);
    assert.ok(row.columnConflicts > row.columnCollinear && row.columnCollinear >= row.columnParallel);
    assert.ok(row.columnParallel > 0 && row.columnEntries > 0);
  }
  const blocked = run([], [{ id: "blocked", x: 70, y: 10, width: 60, height: 90 }]);
  assert.equal(blocked.status, "unroutable");
  assert.equal(blocked.diagnostics[0].code, "local-route-unroutable");
  if (enabled) {
    const { local } = details.snapshot().join;
    const expected = createHash("sha256");
    for (const result of results) expected.update(JSON.stringify(result) + "\n");
    assert.equal(local.choiceSha, expected.digest("hex"));
    const { counts } = local;
    assert.equal(local.slow.length, 6);
    assert.equal(local.unroutable, 2);
    assert.equal(local.calls, results.length);
    assert.equal(counts.generated, counts.validations);
    assert.equal(counts.usable + counts.rejected, counts.generated);
    assert.ok(counts.scores > counts.usable);
    for (const key of ["nodeTests", "validationSameNet", "validationCollinear", "scoreConflicts",
      "laneNodeQueries", "laneReservedQueries", "nodeRepeated", "scoreRepeated"]) {
      assert.ok(counts[key] > 0, key);
    }
    assert.ok(counts.reasons.node > 0 && counts.reasons.reserved > 0);
    assert.ok(counts.exactScores > 0 && counts.verticalScores > 0);
    const sample = details.snapshot().join;
    sample.invalidated = sample.routeCalls;
    checkJoin(sample);
    for (const change of [
      row => { delete row.byKind.direct.exactMs; },
      row => { row.byKind.direct.otherMs += 1; },
      row => { row.counts.otherMs += 1; },
      row => { row.counts.verticalHits++; },
      row => { row.slow.pop(); },
      row => { row.slow[0].firstZero = 0; },
      row => { row.slow[0].ms = NaN; },
      row => { row.unroutable = row.calls + 1; }
    ]) {
      const damaged = structuredClone(sample);
      change(damaged.local);
      assert.throws(() => checkJoin(damaged), /Incomplete local/);
    }
    for (const kind of ["direct", "channel", "local-detour", "outer-lane"]) {
      assert.ok(local.byKind[kind].generated > 0);
    }
    const error = new Error("routing failed", { cause: new Error("index") });
    assert.throws(() => details.join(() => details.routeEdge("fail", () => { throw error; }), []),
      thrown => thrown === error);
    assert.throws(() => details.join(() => details.routeEdge("bad", () => {
      for (const candidate of details.local.iterate([{ kind: "direct" }])) {
        details.local.current.validations++;
        details.local.current.reject = "node";
        details.local.tested(false);
        return { ...candidate, points: [], status: "routed" };
      }
    }), []), /Incomplete local route/);
    assert.equal(details.local.current, null);
    assert.deepEqual(details.snapshot().join.local, local);
    details.reset();
    assert.deepEqual(details.snapshot(), {});
    assert.equal(run([]).kind, "direct");
    assert.equal(details.snapshot().join.local.calls, 1);
    results.pop();
  }
  console.log(JSON.stringify(results));
}

test("offline Join route probes count actual work without changing selected paths or no-route diagnostics", () => {
  function run(enabled) {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
      "await (" + exercise + ")(" + enabled + ")"], { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    return JSON.parse(child.stdout);
  }
  assert.deepEqual(run(true), run(false));
});

test("incomplete Join and route counts fail at the measurement boundary", () => {
  const base = newJoinCounts();
  for (const key of Object.keys(base)) {
    assert.throws(() => checkJoin({ ...base, [key]: undefined }), /Incomplete Join/);
  }
  for (const field of ["routeCalls", "invalidated", "incidentRejected", "budgetRejected", "discardedCalls"]) {
    assert.throws(() => checkJoin({ ...base, [field]: 1 }), /Incomplete Join/);
  }
});
