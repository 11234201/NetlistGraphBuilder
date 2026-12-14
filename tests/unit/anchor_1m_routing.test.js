import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { instrumentDetails } from "../../tools/anchor_1m_details.mjs";
import { routingMeter } from "../../tools/anchor_1m_routing.mjs";

// Keep the instrumented P5 dependency graph out of the shared runner's cache.
async function exercise(enabled) {
  const { default: assert } = await import("node:assert/strict");
  const { registerHooks } = await import("node:module");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const { createCanonicalGraph } = await import("./src/layout/anchor_layered/ir.js");
  const { buildProperGraph } = await import("./src/layout/anchor_layered/proper_graph.js");
  const stages = [];
  let interrupt;
  const details = globalThis.__anchor1mDetails = createDetails(undefined, { onStage(name, progress) {
    if (name !== "routeEdges") return;
    stages.push(progress);
    interrupt?.(progress);
  } });
  const hooks = enabled && registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.includes("/src/layout/anchor_layered/") || !url.endsWith(".js")) return module;
    return { ...module, source: instrumentDetails(url, String(module.source).replaceAll("\r\n", "\n")) };
  } });
  const { routeEdges } = await import("./src/layout/anchor_layered/p5_routing.js");
  const { validateP4 } = await import("./src/layout/anchor_layered/validate_p4.js");
  const { createRoutingBoundaries } = await import("./src/layout/anchor_layered/routing_segments.js");
  const { restoreLogicalEdges } = await import("./src/layout/anchor_layered/restore_edges.js");
  const { buildDependencies } = await import("./src/layout/anchor_layered/routing_dependencies.js");
  if (hooks) hooks.deregister();

  function fixture(left, right, shared = false) {
    const nodes = [left, right].map((ys, i) => ({
      id: "n" + i, width: 40, height: 260,
      ports: ys.map((y, j) => ({ id: (i ? "t" : "s") + j, side: i ? "WEST" : "EAST", x: i ? 0 : 40, y }))
    }));
    const edges = left.map((_, i) => ({ id: "e" + i, physicalNetId: shared ? "net" : "net" + i,
      sourcePortId: "s" + i, targetPortId: "t" + i }));
    const graph = createCanonicalGraph({ nodes, edges });
    const proper = buildProperGraph({ ...graph, phaseData: { objectiveWeightedSpan: edges.length },
      layers: nodes.map(({ id }, index) => ({ index, nodeIds: [id] })),
      nodes: graph.nodes.map((node, layer) => ({ ...node, layer, y: 0, order: 0 })) });
    return { ...proper, phase: "p4" };
  }

  const outputs = [];
  function check(input, observe = false) {
    details.reset();
    stages.length = 0;
    const routed = routeEdges(input, { observe, physicalAnchors: true });
    const restored = restoreLogicalEdges(routed);
    outputs.push([routed, restored]);
    if (!enabled) return {};
    assert.equal(details.arcAccess, null);
    assert.equal(details.routeWork, null);
    const { p5, routingCost, restoreCost } = details.snapshot();
    for (const row of [p5, routingCost, restoreCost]) assert.equal(row.components, 1);
    assert.deepEqual(stages.map(x => x.step), ["validateProper", "validateIndex", "validateCoordinates", "validateMs",
      "endpointNodes", "endpointIndexMs", "groupEdgesMs",
      "prepared", "prepared", "prepared", "edgeIndexMs", "alignmentMs", "boundary", "boundary"]);
    for (const { step, partialMs } of stages.filter(x => "partialMs" in x)) {
      const total = step === "endpointNodes" ? routingCost.endpointIndexMs : routingCost.validateMs;
      assert.ok(partialMs >= 0 && partialMs <= total);
    }
    for (const { step, ms } of stages.filter(x => x.step.endsWith("Ms"))) {
      assert.equal(ms, routingCost[step]);
    }
    const prepared = stages.filter(x => x.step === "prepared");
    assert.deepEqual(prepared.map(x => [x.prepared, x.total, x.groupedEdges]), [[1, 3, 0], [2, 3, 2], [3, 3, 2]]);
    for (const key of ["adjacencyMs", "anchorsMs", "segmentsMs", "thresholdMs"]) {
      assert.equal(prepared.at(-1)[key], routingCost[key]);
    }
    assert.deepEqual(stages.filter(x => x.step === "boundary").map(x => x.completed), [1, 2]);
    for (const key of ["dependenciesMs", "splitMs", "slotsMs", "junctionMs", "edgeWriteMs", "freezeMs"]) {
      assert.ok(routingCost[key] >= 0);
    }
    for (const key of ["segmentIndexMs", "chainsMs", "translateMs", "freezeMs"]) assert.ok(restoreCost[key] >= 0);
    return { p5, cost: routingCost };
  }

  const input = fixture([20, 100], [100, 20]);
  const compact = check(input);
  const observed = check(input, true);
  const regular = check(fixture([20, 100], [160, 240]));
  const fan = check(fixture([80, 80], [20, 140], true));
  if (enabled) {
    function expect(row, counts) {
      for (const [key, value] of Object.entries(counts)) assert.equal(row[key], value, key);
    }
    expect(compact.p5, { boundaries: 3, pairs: 1, arcs: 2, splits: 1, rebuiltArcs: 0,
      forcedArcs: 2, afterSplitArcs: 2, peakArcs: 2, peakAfterSplitArcs: 2 });
    expect(compact.cost, { activeSegments: 2, endpointEntries: 4, nearbyQueries: 4, nearbyHits: 4,
      initialVisits: 4, initialHits: 4, intervalNodes: 4, intervalQueries: 4, intervalVisits: 8, intervalHits: 8,
      candidatePairs: 1, storedArcs: 2, arcBlocks: 1, arcSlots: 2, arcBytes: 34,
      splitArcVisits: 4, splitAdjacentVisits: 4, arcVisits: 4, adjacentVisits: 4,
      restores: 1, restoredArcs: 2, removedArcs: 2, connections: 2 });
    assert.deepEqual(observed.p5, compact.p5);
    expect(observed.cost, { arcBytes: 0, storedArcs: 0, arcVisits: 0, restoredArcs: 0, removedArcs: 2 });
    // One unused tail slot. Here compact storage survives until slot assignment.
    expect(regular.cost, { storedArcs: 1, arcSlots: 2, arcBytes: 34, restores: 0,
      splitArcVisits: 1, arcVisits: 3, splitAdjacentVisits: 0, adjacentVisits: 2 });
    expect(fan.cost, { aliases: 1, links: 1, junctionTests: 4, serialized: 2, junctions: 1 });

    // Opposite endpoints coincide. The two open bounds invert at zero padding.
    const segments = [0, 100, 0, 100].map((y, i) =>
      ({ id: String(i), start: 0, end: 100, incoming: [y], outgoing: [100 - y] }));
    details.arcAccess = details.newArcAccess();
    const result = buildDependencies(segments, 0, 0, { compact: true });
    assert.equal(result.dependencies.length, 12);
    expect(details.arcAccess, { nearbyQueries: 8, nearbyHits: 0, intervalHits: 16,
      candidatePairs: 6, arcBlocks: 3, arcSlots: 12, storedArcs: 12, arcBytes: 204 });
    const initial = details.boundary(0, result);
    details.checkArcAccess(details.arcAccess, initial, true, 0);
    for (const change of [{ arcBytes: 203 }, { intervalVisits: 15 }, { intervalQueries: 3 }, { candidatePairs: 5 },
      { nearbyQueries: 0 }, { storedArcs: 11 }, { storedArcs: 13 }, { arcVisits: 1 }, { restoredArcs: 1 }]) {
      assert.throws(() => details.checkArcAccess({ ...details.arcAccess, ...change }, initial, true, 0), /Inconsistent routing arc/);
    }
    details.reset();

    const cause = new Error("storage");
    const failure = new Error("P5 source", { cause });
    const stack = failure.stack;
    const original = error => error === failure && error.stack === stack && error.cause === cause;
    const poison = { get field() { throw failure; } };
    function unpublished(run, expected) {
      assert.throws(run, expected);
      assert.equal(details.arcAccess, null);
      assert.equal(details.routeWork, null);
      assert.deepEqual(details.snapshot(), {});
    }
    unpublished(() => routeEdges({ get nodes() { throw failure; } }), original);
    stages.length = 0;
    const invalid = { ...input, nodes: input.nodes.map(node => ({ ...node, y: NaN })) };
    unpublished(() => routeEdges(invalid), error => error.code === "invalid-coordinate");
    assert.deepEqual(stages.map(x => x.step), ["validateProper", "validateIndex"]);
    stages.length = 0;
    validateP4(input);
    createRoutingBoundaries(input);
    assert.deepEqual(stages, []);
    interrupt = row => { if (row.prepared === 2) throw failure; };
    unpublished(() => routeEdges(input), original);
    interrupt = undefined;
    assert.deepEqual(stages.map(x => x.step), ["validateProper", "validateIndex", "validateCoordinates", "validateMs",
      "endpointNodes", "endpointIndexMs", "groupEdgesMs", "prepared", "prepared"]);
    assert.equal(stages.at(-1).segments, 2);
    stages.length = 0;
    // Cancel with an active, populated scratch table, after the first empty boundary.
    const signal = { get aborted() { return details.arcAccess?.storedArcs > 0; } };
    unpublished(() => routeEdges(input, { observe: false, signal }), { name: "AbortError" });
    assert.deepEqual(stages.filter(x => x.step === "boundary").map(x => x.completed), [1]);
    unpublished(() => routeEdges({ ...input, poison }), original);
    const routed = outputs[0][0];
    unpublished(() => restoreLogicalEdges({ ...routed, poison }), original);
    unpublished(() => restoreLogicalEdges(routed, { signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.deepEqual(check(input).p5, compact.p5);
    outputs.pop();
  }
  console.log(JSON.stringify(outputs));
}

test("1M routing probes preserve P5 and restoration and isolate aborted or failed runs", () => {
  function run(enabled) {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "await (" + exercise + ")(" + enabled + ")"],
      { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    return JSON.parse(child.stdout);
  }
  assert.deepEqual(run(true), run(false));
});

test("1M routing excludes sampling time and rejects incomplete phases or missing probe sites", () => {
  let time = 0;
  const meter = routingMeter(false, () => time);
  time += 4;
  meter.sampled(() => { time += 37; });
  time += 5;
  meter.step("bendsMs");
  assert.equal(meter.values.bendsMs, 9);
  assert.equal(meter.values.sampleMs, 37);
  assert.throws(() => meter.finish(), /Incomplete routing/);
  assert.throws(() => routingMeter(true).finish(), /Incomplete routing/);
  for (const file of ["routing_arcs.js", "routing_dependencies.js", "routing_segments.js",
    "validate_p4.js", "p5_routing.js", "restore_edges.js"]) {
    assert.throws(() => instrumentDetails(file, ""), /Missing or ambiguous 1M detail probe/);
  }
});

test("1M P5 construction progress is bounded, detached and charged only to sampling", () => {
  let time = 0;
  const rows = [];
  const meter = routingMeter(false, () => time, (name, row) => {
    assert.equal(name, "routeEdges");
    rows.push(row);
    time += 19;
  });
  time += 2;
  meter.prefix("validateProper");
  time += 3;
  meter.milestone("validateMs");
  assert.deepEqual(rows[0], { step: "validateProper", partialMs: 2 });
  rows[1].ms = 0;
  for (let i = 0; i < 100; i++) {
    for (const key of ["adjacencyMs", "anchorsMs", "segmentsMs"]) {
      time++;
      meter.step(key);
    }
    time += 2;
    meter.prepared(100, 4, 3);
  }
  assert.deepEqual(rows.slice(2).map(x => x.prepared), [1, 2, 4, 8, 16, 32, 64, 100]);
  assert.deepEqual(rows.at(-1), { step: "prepared", prepared: 100, total: 100, groupedEdges: 400, segments: 300,
    adjacencyMs: 100, anchorsMs: 100, segmentsMs: 100, thresholdMs: 200 });
  assert.equal(meter.values.sampleMs, 19 * rows.length);
  assert.equal(meter.values.validateMs, 5);
  assert.equal(meter.values.thresholdMs, 200);
});
