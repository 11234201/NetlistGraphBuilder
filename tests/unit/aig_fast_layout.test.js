import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { layoutMeasuredDag } from "../../tools/research/aig_fast_layout/layout.mjs";
import { adjacentPairCosts, dotMedian } from "../../tools/research/aig_fast_layout/core_dot_order.mjs";
import { normalizeOptions, prepareGraph } from "../../tools/research/aig_fast_layout/core_graph.mjs";
import { evaluateCurveQuality } from "../../tools/research/aig_fast_layout/quality.mjs";
import { translateRanks } from "../../tools/research/aig_fast_layout/core_rank_translation.mjs";
import { routeVisible } from "../../tools/research/aig_fast_layout/core_visibility.mjs";
import { createSmoother } from "../../tools/research/aig_fast_layout/core_smoothing.mjs";
import { segmentInsideShape, triangleInsideShape } from "../../tools/research/aig_fast_layout/core_curve_geometry.mjs";
import { createSourceRayIndex } from "../../tools/research/aig_fast_layout/core_source_rays.mjs";

function measured(node) {
  const width = 54, height = 36;
  const shapes = node.kind === "pi" ? [{ type: "polygon", points: [{ x: 0, y: -18 }, { x: 27, y: 18 }, { x: -27, y: 18 }] }]
    : node.kind === "po" ? [{ type: "polygon", points: [{ x: 0, y: 18 }, { x: 27, y: -18 }, { x: -27, y: -18 }] }]
      : [{ type: "ellipse", cx: 0, cy: 0, rx: 27, ry: 18 }];
  return { ...node, width, height, shapes,
    labels: [{ x: 0, y: 4, text: node.label || node.id, fontFamily: "Arial", fontSize: 12, textAnchor: "middle" }] };
}
const edge = (id, source, target, slot = 0, inverted = false) => ({ id, source, target, slot, inverted });
function graph() {
  return { nodes: [{ id: "a", kind: "pi", level: 0 }, { id: "b", kind: "pi", level: 0 },
    { id: "g", kind: "and", level: 1 }, { id: "h", kind: "and", level: 2 },
    { id: "y", kind: "po", level: 2 }, { id: "early", kind: "po", level: 0 }].map(measured),
    edges: [edge("ag", "a", "g"), edge("bg", "b", "g", 1), edge("gh", "g", "h"),
      edge("ah", "a", "h", 1, true), edge("hy", "h", "y"), edge("ae", "a", "early")] };
}
function freeze(value) { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }

test("research AIG layout is immutable and invariant to node/edge array permutations", () => {
  const input = freeze(graph());
  const before = JSON.stringify(input);
  const first = layoutMeasuredDag(input);
  const second = layoutMeasuredDag({ ...input, nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() });
  assert.deepEqual(first.geometry, second.geometry);
  assert.deepEqual(first.stats, second.stats);
  assert.equal(JSON.stringify(input), before);
  assert.equal(first.geometry.nodes.length, input.nodes.length);
  assert.equal(first.geometry.edges.length, input.edges.length);
  assert.ok(first.stats.dummyNodes > 0);
  assert.ok(first.stats.properCrossings <= first.stats.initialProperCrossings);
  assert.ok(Object.values(first.timingsMs).every(value => Number.isFinite(value) && value >= 0));
});

test("Standard keeps level groups and top output row; Logic View allows early outputs", () => {
  const input = graph();
  const standard = layoutMeasuredDag(input, { viewStyle: "standard" }).geometry;
  const logic = layoutMeasuredDag(input, { viewStyle: "abc" }).geometry;
  const find = (geometry, id) => geometry.nodes.find(node => node.id === id);
  assert.equal(find(standard, "a").center.y, find(standard, "b").center.y);
  assert.equal(find(standard, "early").center.y, find(standard, "y").center.y);
  assert.ok(find(logic, "early").center.y > find(logic, "y").center.y);
  for (const geometry of [standard, logic]) for (const item of input.edges) {
    assert.ok(find(geometry, item.source).center.y > find(geometry, item.target).center.y);
  }
});

test("dot coordinate searches share the total allowance without changing other coordinate policies", () => {
  for (const options of [{ dotOrderingWorkFraction: -1 }, { dotRoutingWorkFraction: NaN },
    { dotOrderingWorkFraction: 0.8, dotRoutingWorkFraction: 0.2 },
    { dotCoordinateIterationsPerNode: -1 }, { dotCoordinateSearchSize: 0 }, { maxDotCoordinateSearchWork: Infinity }]) {
    assert.throws(() => normalizeOptions(options), error => error.code === "AIG_FAST_OPTIONS");
  }
  const input = freeze(graph()), options = { coordinatePolicy: "dot-ns", maxWork: 100000,
    maxDotCoordinateSearchWork: 90000, dotOrderingWorkFraction: 0.1, dotRoutingWorkFraction: 0.25 };
  const result = layoutMeasuredDag(input, options);
  assert.equal(result.stats.orderingSearchWorkLimit, 10000);
  assert.equal(result.stats.coordinateRoutingWorkReserve, 25000);
  assert.ok(result.stats.coordinateNsSearchWorkLimit < 75000);
  assert.equal(result.stats.coordinateNsRequestedSearchWorkLimit, 90000);
  assert.ok(result.stats.work < options.maxWork);
  const permuted = layoutMeasuredDag({ ...input, nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, options);
  assert.deepEqual(result.geometry, permuted.geometry);
  const old = layoutMeasuredDag(input);
  const otherShares = layoutMeasuredDag(input, { dotOrderingWorkFraction: 0.01, dotRoutingWorkFraction: 0.01 });
  assert.deepEqual(old.geometry, otherShares.geometry);
  assert.equal(old.stats.orderingSearchWorkLimit, otherShares.stats.orderingSearchWorkLimit);
});

test("Logic View tightens slack internal AND chains while retaining feasible sinks and deterministic output", () => {
  const input = { nodes: [
    ...["a", "b", "p", "q"].map(id => ({ id, kind: "pi", level: 0 })),
    ...[1, 2, 3, 4].map(level => ({ id: `c${level}`, kind: "and", level })),
    { id: "slack1", kind: "and", level: 1 }, { id: "slack2", kind: "and", level: 2 },
    { id: "end", kind: "and", level: 5 }, { id: "y", kind: "po", level: 5 }
  ].map(measured), edges: [edge("ac1", "a", "c1"), edge("bc1", "b", "c1", 1),
    edge("c12", "c1", "c2"), edge("ac2", "a", "c2", 1), edge("c23", "c2", "c3"), edge("bc3", "b", "c3", 1),
    edge("c34", "c3", "c4"), edge("ac4", "a", "c4", 1), edge("ps1", "p", "slack1"), edge("qs1", "q", "slack1", 1),
    edge("s12", "slack1", "slack2"), edge("ps2", "p", "slack2", 1), edge("c4e", "c4", "end"), edge("s2e", "slack2", "end", 1),
    edge("ey", "end", "y")] };
  const early = layoutMeasuredDag(input, { viewStyle: "abc", logicRankPolicy: "input-only" });
  const latest = layoutMeasuredDag(input, { viewStyle: "abc" });
  const y = (result, id) => result.geometry.nodes.find(node => node.id === id).center.y;
  assert.equal(y(early, "slack1"), y(early, "c1"));
  assert.equal(y(early, "slack2"), y(early, "c2"));
  assert.equal(y(latest, "slack1"), y(latest, "c3"));
  assert.equal(y(latest, "slack2"), y(latest, "c4"));
  assert.equal(latest.stats.ranks, early.stats.ranks);
  assert.ok(latest.stats.totalSpan < early.stats.totalSpan);
  assert.ok(latest.stats.tightenedNodes > early.stats.tightenedNodes);
  const permuted = layoutMeasuredDag({ ...input, nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, { viewStyle: "abc" });
  assert.deepEqual(latest.geometry, permuted.geometry);
  assert.deepEqual(latest.stats, permuted.stats);
  assert.deepEqual(layoutMeasuredDag(input, { viewStyle: "standard", logicRankPolicy: "input-only" }).geometry,
    layoutMeasuredDag(input, { viewStyle: "standard", logicRankPolicy: "latest-feasible" }).geometry);
});

test("separated rows and dummy corridors avoid foreign node boxes with smooth cubic paths", () => {
  const input = graph();
  for (const viewStyle of ["standard", "abc"]) {
    const { geometry, stats } = layoutMeasuredDag(input, { viewStyle, routingPolicy: "corridor" });
    for (let i = 0; i < geometry.nodes.length; i++) for (let j = i + 1; j < geometry.nodes.length; j++) {
      const a = geometry.nodes[i], b = geometry.nodes[j];
      assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `${a.id}/${b.id} overlap`);
    }
    const byId = new Map(geometry.nodes.map(node => [node.id, node]));
    for (const item of geometry.edges) {
      assert.equal(item.paths.length, 1);
      assert.match(item.paths[0], /^M[-\d.,]+ C/);
      assert.equal(item.arrows[0].type, "polygon");
      const samples = samplePath(item.paths[0]);
      assert.ok(onShape({ x: samples[0].x, y: samples[0].y + stats.endpointClearance }, byId.get(item.source).shapes[0]), "Source must retain its shape attachment plus explicit serialization clearance");
      assert.ok(onShape(item.arrows[0].points[0], byId.get(item.target).shapes[0]), "Arrow tip must be clipped to target shape");
      for (const point of samples) for (const node of geometry.nodes) {
        if (node.id === item.source || node.id === item.target) continue;
        assert.ok(!(point.x > node.x + 0.01 && point.x < node.x + node.width - 0.01 && point.y > node.y + 0.01 && point.y < node.y + node.height - 0.01), `${item.id} crosses ${node.id}`);
      }
    }
  }
});

test("parallel fanin slots receive distinct clipped curves without changing polarity", () => {
  const input = { nodes: [measured({ id: "a", kind: "pi", level: 0 }), measured({ id: "g", kind: "and", level: 1 })],
    edges: [edge("positive", "a", "g", 0), edge("negative", "a", "g", 1, true)] };
  const { geometry } = layoutMeasuredDag(freeze(input));
  assert.notEqual(geometry.edges[0].paths[0], geometry.edges[1].paths[0]);
  assert.deepEqual(geometry.edges.map(item => item.id), ["negative", "positive"]);
  assert.equal(input.edges[1].inverted, true);
});

test("ordered attachments change only edge geometry and separate parallel fanout stems deterministically", () => {
  const input = freeze({ nodes: [measured({ id: "a", kind: "pi", level: 0 }), measured({ id: "g", kind: "and", level: 1 }),
    measured({ id: "y", kind: "po", level: 1 })],
    edges: [edge("parallel-a", "a", "g", 1, true), edge("parallel-b", "a", "g", 0), edge("output", "g", "y")] });
  const before = JSON.stringify(input);
  const ordered = layoutMeasuredDag(input, { attachmentPolicy: "ordered" });
  const fixed = layoutMeasuredDag(input, { attachmentPolicy: "fixed" });
  assert.deepEqual(ordered.geometry.nodes, fixed.geometry.nodes);
  assert.deepEqual(ordered.geometry.bounds, fixed.geometry.bounds);
  assert.equal(ordered.stats.properCrossings, fixed.stats.properCrossings);
  const starts = result => result.geometry.edges.filter(item => item.source === "a").map(item => item.paths[0].split(" C")[0]);
  assert.equal(new Set(starts(ordered)).size, 2);
  assert.equal(new Set(starts(fixed)).size, 1);
  const reversed = layoutMeasuredDag({ ...input, nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, { attachmentPolicy: "ordered" });
  assert.deepEqual(ordered.geometry, reversed.geometry);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(input.edges.map(item => [item.id, item.slot, item.inverted]),
    [["parallel-a", 1, true], ["parallel-b", 0, false], ["output", 0, false]]);
});

test("draw-command extents, not rounded measured inches, reserve node clearance", () => {
  const input = graph();
  input.nodes.find(node => node.id === "a").shapes[0].points[0].y = -18.003;
  input.nodes.find(node => node.id === "g").shapes[0].rx = 27.004;
  const { geometry } = layoutMeasuredDag(input);
  assert.equal(geometry.nodes.find(node => node.id === "a").height, 36.006);
  assert.equal(geometry.nodes.find(node => node.id === "g").width, 54.008);
  assert.equal(geometry.edges.length, input.edges.length);
});

test("source serialization clearance removes real endpoint intrusions without relaxing quality thresholds", () => {
  const input = { nodes: [measured({ id: "a", kind: "pi", level: 0 }),
    measured({ id: "g", kind: "and", level: 1 }), measured({ id: "h", kind: "and", level: 1 })],
    edges: [edge("ag", "a", "g"), edge("ah", "a", "h")] };
  // The exact triangle boundary falls just below a four-decimal rounding
  // boundary at the two fanout attachments. The old serialized path starts
  // inside; checking only the unrounded analytic point would miss this.
  input.nodes[0].shapes[0].points[0].y = -18.0002;
  const old = layoutMeasuredDag(input, { endpointClearance: 0, routingPolicy: "corridor" });
  const fixed = layoutMeasuredDag(input, { routingPolicy: "corridor" });
  assert.deepEqual(fixed.geometry.nodes, old.geometry.nodes);
  assert.equal(fixed.stats.properCrossings, old.stats.properCrossings);
  assert.equal(fixed.stats.endpointClearance, 0.001);
  const previousQuality = evaluateCurveQuality(old.geometry);
  assert.equal(previousQuality.incomplete, false);
  assert.ok(previousQuality.rawCurveNodeCollisionCount > 0, "Negative control must expose rounded source intrusion");
  const quality = evaluateCurveQuality(fixed.geometry);
  assert.equal(quality.incomplete, false);
  assert.equal(quality.curveNodeCollisionCount, 0);
  assert.equal(quality.rawCurveNodeCollisionCount, 0);
  assert.equal(quality.endpointClipIntrusionCount, 0);
  assert.equal(quality.arrowNodeCollisionCount, 0);
  for (const item of fixed.geometry.edges) {
    const target = fixed.geometry.nodes.find(node => node.id === item.target);
    assert.ok(onShape(item.arrows[0].points[0], target.shapes[0]), "Target arrow tip remains on the boundary");
  }
  // A single attachment uses the triangle peak: moving it beyond rowTop must
  // not introduce a backwards micro-segment on the source exit.
  const peak = layoutMeasuredDag({ nodes: input.nodes.slice(0, 2), edges: input.edges.slice(0, 1) }, { routingPolicy: "corridor" });
  assert.equal(evaluateCurveQuality(peak.geometry).rawCurveNodeCollisionCount, 0);
});

test("cycle, missing nodes, invalid options and resource budgets throw scoped failures", () => {
  const check = (input, options, code, field) => assert.throws(() => layoutMeasuredDag(input, options), error => {
    assert.equal(error.name, "AigFastLayoutError"); assert.equal(error.code, code);
    assert.ok(error.context.phase); assert.equal(error.diagnostic.phase, error.context.phase);
    if (field) assert.ok(error.context[field] > 0); return true;
  });
  const cyclic = graph(); cyclic.edges.push(edge("cycle", "h", "a"));
  check(cyclic, {}, "AIG_FAST_CYCLE");
  const missing = graph(); missing.edges[0].source = "missing";
  check(missing, {}, "AIG_FAST_MISSING_NODE");
  check(graph(), { sweeps: 33 }, "AIG_FAST_OPTIONS");
  check(graph(), { transposePasses: 33 }, "AIG_FAST_OPTIONS");
  check(graph(), { orderingPolicy: "unknown" }, "AIG_FAST_OPTIONS");
  check(graph(), { coordinatePolicy: "unknown" }, "AIG_FAST_OPTIONS");
  check(graph(), { routingPolicy: "unknown" }, "AIG_FAST_OPTIONS");
  check(graph(), { visibilityCellSize: 0 }, "AIG_FAST_OPTIONS");
  check(graph(), { maxOrderingWork: -1 }, "AIG_FAST_OPTIONS");
  check(graph(), { smoothMaxCandidates: 5 }, "AIG_FAST_OPTIONS");
  check(graph(), { smoothMaxDepth: 17 }, "AIG_FAST_OPTIONS");
  check(graph(), { smoothWidening: 3 }, "AIG_FAST_OPTIONS");
  check(graph(), { maxSmoothWork: -1 }, "AIG_FAST_OPTIONS");
  check(graph(), { endpointClearance: -0.001 }, "AIG_FAST_OPTIONS");
  check(graph(), { maxDummyNodes: 0 }, "AIG_FAST_DUMMY_BUDGET", "totalSpan");
  check(graph(), { maxWork: 1 }, "AIG_FAST_WORK_BUDGET", "work");
  check(graph(), { maxRanks: 2 }, "AIG_FAST_RANK_BUDGET", "ranks");
  const inconsistent = graph(); inconsistent.nodes.find(node => node.id === "h").level = 1;
  check(inconsistent, {}, "AIG_FAST_INCONSISTENT_LEVEL");
  const malformed = graph(); malformed.nodes[0].shapes[0].points[0].x = NaN;
  check(malformed, {}, "AIG_FAST_MEASUREMENT");
});

test("dot median uses span weighting; adjacent costs preserve parallel multiplicity and exclude shared endpoints", () => {
  assert.equal(dotMedian([]), -1);
  assert.equal(dotMedian([2]), 2);
  assert.equal(dotMedian([1, 4]), 2.5);
  assert.equal(dotMedian([0, 1, 4, 10]), 10 / 7);
  assert.equal(dotMedian([0, 1, 4, 5]), 2.5);
  assert.equal(dotMedian([0, 0, 1, 7, 8]), 1);
  const samples = [[], [0], [1, 1], [0, 1, 1, 3], [0, 0, 2, 2, 3], [1, 2, 2, 2]];
  for (const first of samples) for (const second of samples) {
    let before = 0, after = 0;
    // Independent small exhaustive oracle; production must not use this
    // degree-product computation on high-fanout neighborhoods.
    for (const a of first) for (const b of second) { before += Number(a > b); after += Number(a < b); }
    assert.deepEqual(adjacentPairCosts(first, second, () => {}), { before, after });
  }
  const first = Array.from({ length: 2048 }, (_, index) => index % 17).sort((a, b) => a - b);
  const second = Array.from({ length: 1024 }, (_, index) => index % 13).sort((a, b) => a - b);
  let work = 0;
  adjacentPairCosts(first, second, () => { work++; });
  assert.ok(work <= 2 * (first.length + second.length), "Pair cost must stay linear in adjacent degrees");
});

test("rank translations solve the fixed-layer horizontal L1 subspace without changing internal spacing", () => {
  const sample = { layers: [[0, 1], [2, 3], [4]], nodes: [
    { x: 0, y: 0, outgoing: [2, 3] }, { x: 10, y: 0, outgoing: [3] },
    { x: 100, y: -80, outgoing: [4] }, { x: 120, y: -80, outgoing: [4] },
    { x: 300, y: -160, outgoing: [] }
  ] };
  const original = structuredClone(sample);
  const stats = translateRanks(sample, { coordinatePolicy: "rank-median" }, () => {});
  assert.equal(stats.horizontalL1Before, 710);
  assert.equal(stats.horizontalL1After, 40);
  assert.equal(stats.horizontalL1After, stats.horizontalL1AnalyticAfter);
  assert.deepEqual(sample.nodes.map(node => node.x), [0, 10, -10, 10, 0]);
  assert.deepEqual(sample.nodes.map(node => node.y), original.nodes.map(node => node.y));
  assert.deepEqual(sample.layers, original.layers);
  // Independent enumeration includes the true optimum for this integer case.
  // It checks the whole two-variable objective, not the median implementation.
  let minimum = Infinity;
  for (let first = -130; first <= -90; first += 10) for (let second = -330; second <= -270; second += 10) {
    const xs = original.nodes.map((node, index) => node.x + (index < 2 ? 0 : index < 4 ? first : second));
    let cost = 0;
    for (let index = 0; index < original.nodes.length; index++) for (const target of original.nodes[index].outgoing) cost += Math.abs(xs[index] - xs[target]);
    minimum = Math.min(minimum, cost);
  }
  assert.equal(stats.horizontalL1After, minimum);
  const unchanged = structuredClone(original);
  const oldStats = translateRanks(unchanged, { coordinatePolicy: "isotonic" }, () => {});
  assert.deepEqual(unchanged, original);
  assert.equal(oldStats.horizontalL1After, oldStats.horizontalL1Before);
  const input = graph();
  const fixed = layoutMeasuredDag(input, { coordinatePolicy: "rank-median" });
  const old = layoutMeasuredDag(input, { coordinatePolicy: "isotonic" });
  assert.equal(fixed.stats.properCrossings, old.stats.properCrossings);
  assert.ok(fixed.stats.horizontalL1After <= fixed.stats.horizontalL1Before + fixed.stats.horizontalL1NumericalTolerance);
  for (let i = 0; i < old.geometry.nodes.length; i++) for (let j = i + 1; j < old.geometry.nodes.length; j++) {
    const a = old.geometry.nodes[i], b = old.geometry.nodes[j];
    if (a.center.y === b.center.y) assert.ok(Math.abs((a.center.x - b.center.x) -
      (fixed.geometry.nodes[i].center.x - fixed.geometry.nodes[j].center.x)) < 1e-9);
  }
  assert.ok(Number.isFinite(fixed.timingsMs.rankTranslation));
});

test("visible diagonal rays clip triangles and ellipses while preserving exact cubic-line geometry", () => {
  for (const kinds of [["pi", "and"], ["and", "po"]]) {
    const nodes = [positioned("a", kinds[0], 0, 120), positioned("b", kinds[1], 90, 0)];
    const geometry = visibilityFixture(nodes), originalNodes = structuredClone(nodes);
    const stats = routeVisible(geometry, visibilityGraph(), normalizeOptions({}), () => {});
    assert.equal(stats.visibilityAttempts, 1);
    assert.equal(stats.visibilityAccepted, 1);
    assert.equal(stats.visibilityIndexBuilds, 1);
    assert.deepEqual(geometry.nodes, originalNodes);
    const start = geometry.edges[0].paths[0].slice(1).split(" C")[0].split(",").map(Number);
    const dx = 90 / 150, dy = -120 / 150;
    assert.ok(onShape({ x: start[0] - dx * 0.001, y: start[1] - dy * 0.001 }, nodes[0].shapes[0]));
    assert.ok(onShape(geometry.edges[0].arrows[0].points[0], nodes[1].shapes[0]));
    for (const point of samplePath(geometry.edges[0].paths[0])) {
      assert.ok(Math.abs(point.x * dy - (point.y - 120) * dx) < 1e-9, "Every cubic sample stays on the clipped ray");
    }
    const quality = evaluateCurveQuality(geometry);
    assert.equal(quality.incomplete, false);
    assert.equal(quality.rawCurveNodeCollisionCount, 0);
    assert.equal(quality.arrowNodeCollisionCount, 0);
  }
});

test("visibility rejects path and arrow obstacles and shares one bounded node index", () => {
  const source = circle("a", 0, 100, 10), target = circle("b", 100, 0, 10);
  for (const [obstacle, reason] of [[circle("block", 50, 50, 3), "visibilityRejectedPath"],
    [circle("wing", 90.6, 13.9, 0.5), "visibilityRejectedArrow"]]) {
    const geometry = visibilityFixture([source, target, obstacle]);
    const before = structuredClone(geometry.edges);
    const stats = routeVisible(geometry, visibilityGraph(), normalizeOptions({}), () => {});
    assert.equal(stats.visibilityAccepted, 0);
    assert.equal(stats[reason], 1);
    assert.deepEqual(geometry.edges, before, "Rejected candidate must retain original corridor geometry");
  }
  const distant = Array.from({ length: 100 }, (_, index) => circle(`d${index}`, 1000 + index * 100, 50, 2));
  const clear = visibilityFixture([source, target, ...distant]);
  const stats = routeVisible(clear, visibilityGraph(), normalizeOptions({}), () => {});
  assert.equal(stats.visibilityAccepted, 1);
  assert.equal(stats.visibilityIndexBuilds, 1);
  assert.ok(stats.visibilityCandidates < 5, "Distant nodes must not be scanned for every edge");
  const parallel = visibilityFixture([source, target]);
  parallel.edges.push({ ...parallel.edges[0], id: "e2" });
  const pairGraph = visibilityGraph(); pairGraph.logicalEdges.push({ ...pairGraph.logicalEdges[0], original: { ...pairGraph.logicalEdges[0].original, id: "e2", slot: 1, inverted: true } });
  const before = structuredClone(parallel.edges);
  const duplicateStats = routeVisible(parallel, pairGraph, normalizeOptions({}), () => {});
  assert.equal(duplicateStats.visibilityAttempts, 0);
  assert.equal(duplicateStats.visibilitySkippedParallel, 2);
  assert.deepEqual(parallel.edges, before);
  const long = visibilityGraph(); long.logicalEdges[0].chain = [0, 2, 1];
  assert.equal(routeVisible(visibilityFixture([source, target]), long, normalizeOptions({}), () => {}).visibilitySkippedLong, 1);
});

test("a direct ray cannot overlap another target's retained source stem", () => {
  const source = circle("a", 0, 100, 10), target = circle("b", 0, 0, 10), other = circle("c", 40, 0, 10);
  const leftTip = { x: -4, y: Math.sqrt(84) }, leftBaseY = leftTip.y + 6.5;
  const startY = 100 - Math.sqrt(84) - 0.001;
  const geometry = { kind: "curve-geometry.v1", nodes: [source, target, other], edges: [
    { id: "direct", source: "a", target: "b", paths: [`M-4,${startY} C-4,${startY} -4,${leftBaseY} -4,${leftBaseY}`],
      arrows: [{ type: "polygon", points: [leftTip, { x: -0.75, y: leftBaseY }, { x: -7.25, y: leftBaseY }] }], labels: [] },
    { id: "retained", source: "a", target: "c", paths: ["M0,89.999 C0,86 0,83 0,80 C0,60 40,40 40,16.5"],
      arrows: [{ type: "polygon", points: [{ x: 40, y: 10 }, { x: 43.25, y: 16.5 }, { x: 36.75, y: 16.5 }] }], labels: [] }
  ] };
  assert.equal(evaluateCurveQuality(geometry).overlapAmbiguityCount, 0);
  const unprotected = structuredClone(geometry);
  unprotected.edges[0] = { ...unprotected.edges[0], paths: ["M0,89.999 C0,89.999 0,16.5 0,16.5"],
    arrows: [{ type: "polygon", points: [{ x: 0, y: 10 }, { x: 3.25, y: 16.5 }, { x: -3.25, y: 16.5 }] }] };
  assert.equal(evaluateCurveQuality(unprotected).overlapAmbiguityCount, 1, "Negative control recreates the shared-source ambiguity");
  const original = structuredClone(geometry.edges);
  const logical = { logicalEdges: [{ original: edge("direct", "a", "b"), chain: [0, 1] },
    { original: edge("retained", "a", "c", 1, true), chain: [0, 3, 2] }] };
  const stats = routeVisible(geometry, logical, normalizeOptions({ routingPolicy: "visible" }), () => {});
  assert.equal(stats.visibilityRejectedSourceRay, 1);
  assert.equal(stats.visibilityAccepted, 0);
  assert.deepEqual(geometry.edges, original);
  assert.equal(evaluateCurveQuality(geometry).overlapAmbiguityCount, 0);
});

test("source-ray overlap queries exclude their owner and remain bounded at high fanout", () => {
  const geometry = visibilityFixture([circle("a", 0, 100, 10), circle("b", 0, 0, 10)]);
  geometry.edges = Array.from({ length: 2000 }, (_, index) => ({ id: `e${index}`, source: "a", target: "b",
    paths: ["M0,89.999 C0,86 0,83 0,80"], arrows: [], labels: [] }));
  let work = 0;
  const index = createSourceRayIndex(geometry, () => { work++; });
  assert.equal(index.entries, 2000);
  work = 0;
  for (const item of geometry.edges) assert.equal(index.blocks("a", item.id, { x: 0, y: 89.999 }, { x: 0, y: 16.5 }), true);
  assert.ok(work < 2000 * 20, "Shared-ray queries must use interval prefixes instead of fanout pairs");
  assert.equal(index.blocks("a", "e0", { x: 3, y: 89.999 }, { x: 3, y: 16.5 }), false,
    "A distinct parallel source attachment must not be rejected as the center stem");
  let queryWork = 0;
  index.blocks("a", "e0", { x: 0, y: 89.999 }, { x: 0, y: 16.5 }, () => { queryWork++; });
  assert.ok(queryWork > 0, "Candidate-local quota owns query work when supplied");
  const single = createSourceRayIndex({ ...geometry, edges: geometry.edges.slice(0, 1) }, () => {});
  assert.equal(single.blocks("a", "e0", { x: 0, y: 89.999 }, { x: 0, y: 16.5 }), false);
});

test("visible routing preserves logical semantics and input permutations and scopes budget failures", () => {
  const input = freeze(graph()), serialized = JSON.stringify(input);
  const visible = layoutMeasuredDag(input, { routingPolicy: "visible" });
  const corridor = layoutMeasuredDag(input, { routingPolicy: "corridor" });
  assert.deepEqual(visible.geometry.nodes, corridor.geometry.nodes);
  assert.equal(visible.stats.properCrossings, corridor.stats.properCrossings);
  assert.equal(JSON.stringify(input), serialized, "Slots, polarity and original topology remain untouched");
  const reversed = layoutMeasuredDag({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, { routingPolicy: "visible" });
  assert.deepEqual(visible.geometry, reversed.geometry);
  assert.deepEqual(visible.stats, reversed.stats);
  assert.ok(visible.stats.visibilityAccepted > 0);
  assert.equal(corridor.stats.visibilityAttempts, 0);
  assert.equal(corridor.stats.visibilityIndexBuilds, 0);
  assert.ok(Number.isFinite(visible.timingsMs.visibilityRouting));
  assert.throws(() => layoutMeasuredDag(input, { maxWork: visible.stats.work - 1 }), error => {
    assert.equal(error.code, "AIG_FAST_WORK_BUDGET");
    assert.equal(error.diagnostic.phase, "visibilityRouting");
    return true;
  });
});

test("visible-all clips clear cross-rank rays and retains blocked long corridors without moving nodes", () => {
  const long = visibilityGraph(); long.logicalEdges[0].chain = [0, 2, 3, 1];
  const source = circle("a", 0, 300, 10), target = circle("b", 300, 0, 10);
  const options = normalizeOptions({ routingPolicy: "visible-all" });
  const clear = visibilityFixture([source, target]);
  const stats = routeVisible(clear, long, options, () => {});
  assert.equal(stats.visibilityAttemptsLong, 1);
  assert.equal(stats.visibilityAcceptedLong, 1);
  assert.ok(onShape(clear.edges[0].arrows[0].points[0], target.shapes[0]));
  const quality = evaluateCurveQuality(clear);
  assert.equal(quality.rawCurveNodeCollisionCount, 0);
  assert.equal(quality.arrowNodeCollisionCount, 0);
  const blocked = visibilityFixture([source, target, circle("obstacle", 150, 150, 4)]);
  const before = structuredClone(blocked.edges);
  const rejected = routeVisible(blocked, long, options, () => {});
  assert.equal(rejected.visibilityRejectedPath, 1);
  assert.equal(rejected.visibilityAcceptedLong, 0);
  assert.deepEqual(blocked.edges, before);
  const input = freeze({ nodes: [measured({ id: "a", kind: "pi", level: 0 }),
    measured({ id: "b", kind: "pi", level: 0 }), measured({ id: "g", kind: "and", level: 4 })],
    edges: [edge("ag", "a", "g"), edge("bg", "b", "g", 1, true)] });
  const all = layoutMeasuredDag(input, { routingPolicy: "visible-all" });
  const adjacent = layoutMeasuredDag(input, { routingPolicy: "visible" });
  assert.equal(all.stats.visibilityAttemptsLong, 2);
  assert.ok(all.stats.visibilityAcceptedLong > 0);
  assert.equal(adjacent.stats.visibilityAttemptsLong, 0);
  assert.equal(adjacent.stats.visibilitySkippedLong, 2);
  assert.deepEqual(all.geometry.nodes, adjacent.geometry.nodes);
  assert.equal(all.stats.properCrossings, adjacent.stats.properCrossings);
  const reversed = layoutMeasuredDag({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, { routingPolicy: "visible-all" });
  assert.deepEqual(all.geometry, reversed.geometry);
  assert.deepEqual(all.stats, reversed.stats);
  assert.equal(input.edges[1].slot, 1);
  assert.equal(input.edges[1].inverted, true);
  assert.equal(normalizeOptions({}).routingPolicy, "visible", "The cross-rank experiment must remain opt-in");
});

test("portal visibility retains a clear ray only inside its assigned intermediate lane", () => {
  const source = circle("a", 0, 100, 10), target = circle("b", 100, 0, 10), left = circle("left", 30, 50, 5);
  const proper = dummyX => ({
    nodes: [
      { index: 0, rank: 0, x: 0, y: 100, width: 20, dummy: false },
      { index: 1, rank: 2, x: 100, y: 0, width: 20, dummy: false },
      { index: 2, rank: 1, x: 30, y: 50, width: 10, dummy: false },
      { index: 3, rank: 1, x: dummyX, y: 50, width: 2, dummy: true },
      { index: 4, rank: 1, x: 140, y: 50, width: 2, dummy: true }
    ], layers: [[0], [2, 3, 4], [1]], rowHeights: [20, 20, 20],
    logicalEdges: [{ original: edge("e", "a", "b"), source: 0, target: 1, chain: [0, 3, 1] }]
  });
  const unrestricted = visibilityFixture([source, target, left]);
  assert.equal(routeVisible(unrestricted, proper(90), normalizeOptions({ routingPolicy: "visible-all" }), () => {}).visibilityAcceptedLong, 1);
  const options = normalizeOptions({ routingPolicy: "visible-portal", portalPolicy: "rank-plane" });
  const rejected = visibilityFixture([source, target, left]), before = structuredClone(rejected.edges);
  const stats = routeVisible(rejected, proper(90), options, () => {});
  assert.equal(stats.visibilityRejectedPortal, 1);
  assert.equal(stats.visibilityAcceptedLong, 0);
  assert.equal(stats.smoothAttempts, undefined);
  assert.deepEqual(rejected.edges, before);
  const accepted = visibilityFixture([source, target, left]);
  assert.equal(routeVisible(accepted, proper(50), options, () => {}).visibilityAcceptedLong, 1);
  const quality = evaluateCurveQuality(accepted);
  assert.equal(quality.rawCurveNodeCollisionCount, 0);
  assert.equal(quality.arrowNodeCollisionCount, 0);
  const bad = proper(50); bad.layers[1].reverse();
  assert.throws(() => routeVisible(visibilityFixture([source, target, left]), bad, options, () => {}),
    error => error.code === "AIG_FAST_PORTAL_GRAPH");
});

test("long diagonal visibility queries scale with traversed cells instead of bounding-box area", () => {
  const geometry = visibilityFixture([circle("a", 0, 100000, 10), circle("b", 100000, 0, 10)]);
  const long = visibilityGraph(); long.logicalEdges[0].chain = [0, 2, 3, 1];
  let work = 0;
  const stats = routeVisible(geometry, long, normalizeOptions({ routingPolicy: "visible-all" }), () => {
    work++;
    assert.ok(work < 5000, "A long diagonal must not enumerate its rectangular grid area");
  });
  assert.equal(stats.visibilityAcceptedLong, 1);
  assert.equal(stats.visibilityIndexBuilds, 1);
  assert.ok(stats.visibilityQueryCells < 4000);
  assert.ok(stats.visibilityCandidates <= 2);
});

test("a certified single quadratic bypasses an obstacle with clipped tangents and one cubic", () => {
  const fixture = smoothFixture();
  const smoother = createSmoother(fixture.graph, fixture.geometry, normalizeOptions({ routingPolicy: "smooth" }),
    () => {}, fixture.queryBox, null);
  const replacement = smoother.tryEdge(fixture.logical, fixture.geometry.nodes[0], fixture.geometry.nodes[1]);
  assert.ok(replacement, "A simple one-sided detour should be certifiable");
  assert.equal(smoother.stats.smoothAccepted, 1);
  assert.ok(smoother.stats.smoothHullChecks > 0);
  assert.equal((replacement.paths[0].match(/C/g) || []).length, 1);
  fixture.geometry.edges[0] = { ...fixture.geometry.edges[0], ...replacement };
  const quality = evaluateCurveQuality(fixture.geometry, { tolerance: 0.01 });
  assert.equal(quality.incomplete, false);
  assert.equal(quality.rawCurveNodeCollisionCount, 0);
  assert.equal(quality.arrowNodeCollisionCount, 0);
  assert.equal(quality.selfCrossingCount, 0);
  assert.ok(onShape(replacement.arrows[0].points[0], fixture.geometry.nodes[1].shapes[0]));
  const samples = samplePath(replacement.paths[0]);
  let turnSign = 0;
  for (let i = 2; i < samples.length; i++) {
    const a = samples[i - 2], b = samples[i - 1], c = samples[i];
    const turn = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(turn) < 1e-8) continue;
    if (!turnSign) turnSign = Math.sign(turn);
    assert.equal(Math.sign(turn), turnSign, "A single quadratic must not introduce an internal S inflection");
  }
});

test("control-hull proof detects contained ellipses and degenerate hull traversals", () => {
  const ellipse = { type: "ellipse", cx: 0, cy: 0, rx: 1, ry: 1 };
  const enclosing = [{ x: -10, y: -10 }, { x: 10, y: -10 }, { x: 0, y: 10 }];
  for (let i = 0; i < 3; i++) assert.equal(segmentInsideShape(enclosing[i], enclosing[(i + 1) % 3], ellipse, () => {}), false);
  assert.equal(triangleInsideShape(enclosing, ellipse, () => {}), true,
    "A shape wholly inside a control hull is unsafe even when no hull edge enters it");
  const square = { type: "polygon", points: [{ x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 }] };
  for (const shape of [ellipse, square]) {
    for (const offset of [0, 1e-12]) {
      assert.equal(triangleInsideShape([{ x: -5, y: 0 }, { x: 0, y: offset }, { x: 5, y: 0 }], shape, () => {}), true,
        "Zero or tiny hull area must not bypass exact segment checks");
    }
    assert.equal(triangleInsideShape([{ x: 2, y: 0 }, { x: 3, y: 0 }, { x: 4, y: 0 }], shape, () => {}), false);
  }
});

test("uncertified, obstructed and budget-limited smooth candidates retain the original path", () => {
  const blocked = smoothFixture();
  blocked.geometry.nodes[2] = { id: "wall", x: 30, y: 35, width: 90, height: 40, labels: [],
    shapes: [{ type: "polygon", points: [{ x: 30, y: 35 }, { x: 120, y: 35 }, { x: 120, y: 75 }, { x: 30, y: 75 }] }] };
  const before = structuredClone(blocked.geometry);
  const rejected = createSmoother(blocked.graph, blocked.geometry, normalizeOptions({ routingPolicy: "smooth" }), () => {}, blocked.queryBox, null);
  assert.equal(rejected.tryEdge(blocked.logical, blocked.geometry.nodes[0], blocked.geometry.nodes[1]), null);
  assert.ok(rejected.stats.smoothRejectedCollision > 0);
  assert.deepEqual(blocked.geometry, before);
  const large = smoothFixture(100);
  const unproved = createSmoother(large.graph, large.geometry, normalizeOptions({ routingPolicy: "smooth", smoothMaxDepth: 1 }), () => {}, large.queryBox, null);
  assert.equal(unproved.tryEdge(large.logical, large.geometry.nodes[0], large.geometry.nodes[1]), null);
  assert.ok(unproved.stats.smoothUnprovedDepth > 0);
  const fixture = smoothFixture();
  const perRoute = createSmoother(fixture.graph, fixture.geometry, normalizeOptions({ maxSmoothRouteWork: 1 }), () => {}, fixture.queryBox, null);
  assert.equal(perRoute.tryEdge(fixture.logical, fixture.geometry.nodes[0], fixture.geometry.nodes[1]), null);
  assert.equal(perRoute.stats.smoothRouteBudgetFallback, 1);
  const total = createSmoother(fixture.graph, fixture.geometry, normalizeOptions({ maxSmoothWork: 0 }), () => {}, fixture.queryBox, null);
  assert.equal(total.tryEdge(fixture.logical, fixture.geometry.nodes[0], fixture.geometry.nodes[1]), null);
  assert.equal(total.stats.smoothSearchTruncated, true);
  assert.equal(total.stats.smoothSearchTruncatedReason, "maxSmoothWork");
  assert.ok(total.stats.smoothSearchWork > total.stats.smoothSearchWorkLimit);
  assert.equal(total.tryEdge(fixture.logical, fixture.geometry.nodes[0], fixture.geometry.nodes[1]), null);
  assert.equal(total.stats.smoothSkippedSearchBudget, 1);
  const hardFailure = new Error("original overall work failure");
  const hard = createSmoother(fixture.graph, fixture.geometry, normalizeOptions({ maxSmoothWork: 0 }), () => { throw hardFailure; }, fixture.queryBox, null);
  assert.throws(() => hard.tryEdge(fixture.logical, fixture.geometry.nodes[0], fixture.geometry.nodes[1]), error => error === hardFailure);
});

test("optional smooth routing preserves placement, logical semantics and array-order determinism", () => {
  const input = freeze(graph()), serialized = JSON.stringify(input);
  const options = { routingPolicy: "smooth" };
  const first = layoutMeasuredDag(input, options);
  const reversed = layoutMeasuredDag({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, options);
  assert.deepEqual(first.geometry, reversed.geometry);
  assert.deepEqual(first.stats, reversed.stats);
  assert.deepEqual(first.geometry.nodes, layoutMeasuredDag(input, { routingPolicy: "corridor" }).geometry.nodes);
  assert.equal(JSON.stringify(input), serialized);
  assert.equal(normalizeOptions({}).routingPolicy, "visible");
});

function smoothFixture(scale = 1) {
  const geometry = visibilityFixture([circle("a", 0, 100 * scale, 10), circle("b", 100 * scale, 0, 10),
    circle("obstacle", 50 * scale, 50 * scale, 12 * scale)]);
  const logical = { original: edge("e", "a", "b"), chain: [0, 2, 1] };
  const graph = { nodes: [{ x: 0, y: 100 * scale }, { x: 100 * scale, y: 0 }, { x: 80 * scale, y: 50 * scale }] };
  const queryBox = (box, tick) => { tick(geometry.nodes.length); return geometry.nodes; };
  return { geometry, graph, logical, queryBox };
}

function positioned(id, kind, cx, cy) {
  const node = measured({ id, kind, level: 0 });
  return { id, center: { x: cx, y: cy }, x: cx - node.width / 2, y: cy - node.height / 2,
    width: node.width, height: node.height, labels: [], shapes: node.shapes.map(shape => shape.type === "ellipse"
      ? { ...shape, cx: shape.cx + cx, cy: shape.cy + cy }
      : { ...shape, points: shape.points.map(point => ({ x: point.x + cx, y: point.y + cy })) }) };
}
function circle(id, cx, cy, radius) {
  return { id, center: { x: cx, y: cy }, x: cx - radius, y: cy - radius, width: 2 * radius, height: 2 * radius,
    labels: [], shapes: [{ type: "ellipse", cx, cy, rx: radius, ry: radius }] };
}
function visibilityFixture(nodes) {
  return { kind: "curve-geometry.v1", nodes, edges: [{ id: "e", source: "a", target: "b", paths: ["M0,0 C0,0 1,1 1,1"], arrows: [], labels: [] }] };
}
function visibilityGraph() {
  return { logicalEdges: [{ original: edge("e", "a", "b"), chain: [0, 1] }] };
}

test("dot ordering keeps bounded search, deterministic starts and a zero-sweep ablation", () => {
  const input = freeze({ nodes: [
    ...["a", "b", "c", "d", "e"].map(id => ({ id, kind: "pi", level: 0 })),
    ...["g", "h", "i", "j"].map(id => ({ id, kind: "and", level: 1 }))
  ].map(measured), edges: [edge("ag", "a", "g"), edge("dg", "d", "g", 1),
    edge("bh", "b", "h"), edge("eh", "e", "h", 1), edge("ai", "a", "i"),
    edge("ci", "c", "i", 1), edge("cj", "c", "j"), edge("ej", "e", "j", 1)] });
  const result = layoutMeasuredDag(input, { orderingPolicy: "dot", sweeps: 3, transposePasses: 2 });
  assert.equal(result.stats.orderingPolicy, "dot");
  assert.ok(result.stats.properCrossings <= result.stats.initialProperCrossings);
  assert.ok(result.stats.transposeCalls > 0 && result.stats.transposeComparisons > 0);
  assert.ok(result.stats.transposePassesRun <= result.stats.transposeCalls * 2);
  assert.ok(result.stats.orderingSweeps <= 9);
  assert.ok(result.stats.orderingStarts <= 2);
  assert.ok(result.stats.orderingPasses.length <= 3);
  const permuted = layoutMeasuredDag({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() },
    { orderingPolicy: "dot", sweeps: 3, transposePasses: 2 });
  assert.deepEqual(result.geometry, permuted.geometry);
  assert.deepEqual(result.stats, permuted.stats);
  const noTranspose = layoutMeasuredDag(input, { orderingPolicy: "dot", sweeps: 3, transposePasses: 0 });
  assert.equal(noTranspose.stats.transposeCalls, 0);
  assert.equal(noTranspose.stats.transposeComparisons, 0);
  const disabled = layoutMeasuredDag(input, { orderingPolicy: "dot", sweeps: 0 });
  assert.equal(disabled.stats.orderingSweeps, 0);
  assert.equal(disabled.stats.orderingStarts, 0);
  assert.deepEqual(disabled.geometry, layoutMeasuredDag(input, { orderingPolicy: "prototype", sweeps: 0 }).geometry);
  const old = layoutMeasuredDag(input, { orderingPolicy: "prototype", transposePasses: 0 });
  assert.deepEqual(old.geometry, layoutMeasuredDag(input, { orderingPolicy: "prototype", transposePasses: 32 }).geometry);
  let preparationWork = 0;
  prepareGraph(input, normalizeOptions({}), amount => { preparationWork += amount ?? 1; });
  assert.throws(() => layoutMeasuredDag(input, { maxWork: preparationWork + 1 }), error => {
    assert.equal(error.code, "AIG_FAST_WORK_BUDGET");
    assert.equal(error.diagnostic.phase, "ordering");
    assert.equal(error.diagnostic.limit, preparationWork + 1);
    assert.ok(error.diagnostic.work > error.diagnostic.limit);
    return true;
  });
});

test("dot search quota restores a complete deterministic best ordering and preserves hard total failures", () => {
  const input = freeze({ nodes: [
    ...["a", "b", "c"].map(id => ({ id, kind: "pi", level: 0 })),
    ...["g", "h"].map(id => ({ id, kind: "and", level: 1 }))
  ].map(measured), edges: [edge("ah", "a", "h"), edge("bg", "b", "g"),
    edge("cg", "c", "g", 1), edge("ch", "c", "h", 1, true)] });
  const initial = layoutMeasuredDag(input, { sweeps: 0 });
  assert.ok(initial.stats.properCrossings > 0);
  const complete = layoutMeasuredDag(input);
  const quotas = new Set([0, 3, Math.floor(complete.stats.orderingSearchWork / 2), complete.stats.orderingSearchWork - 1]);
  for (const maxOrderingWork of quotas) {
    const options = { maxOrderingWork };
    const result = layoutMeasuredDag(input, options);
    assert.equal(result.stats.searchTruncated, true);
    assert.equal(result.stats.searchTruncatedReason, "maxOrderingWork");
    assert.ok(result.stats.orderingSearchWork > maxOrderingWork);
    assert.ok(result.stats.orderingWork > result.stats.orderingSearchWork, "Initial feasible score and cleanup retain overall charges");
    assert.ok(result.stats.properCrossings <= initial.stats.properCrossings);
    const x = new Map(result.geometry.nodes.map(node => [node.id, node.center.x]));
    let independentCrossings = 0;
    for (let i = 0; i < input.edges.length; i++) for (let j = i + 1; j < input.edges.length; j++) {
      const a = input.edges[i], b = input.edges[j];
      independentCrossings += Number((x.get(a.source) - x.get(b.source)) * (x.get(a.target) - x.get(b.target)) < 0);
    }
    assert.equal(result.stats.properCrossings, independentCrossings, "Restored ordering and saved score must match");
    assert.equal(new Set(result.geometry.nodes.map(node => node.id)).size, input.nodes.length);
    assert.equal(result.geometry.edges.length, input.edges.length);
    const quality = evaluateCurveQuality(result.geometry);
    assert.equal(quality.incomplete, false);
    assert.equal(quality.curveNodeCollisionCount, 0);
    assert.equal(quality.arrowNodeCollisionCount, 0);
    const permuted = layoutMeasuredDag({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, options);
    assert.deepEqual(result.geometry, permuted.geometry);
    assert.deepEqual(result.stats, permuted.stats);
  }
  assert.deepEqual(layoutMeasuredDag(input, { orderingPolicy: "prototype", maxOrderingWork: 0 }).geometry,
    layoutMeasuredDag(input, { orderingPolicy: "prototype", maxOrderingWork: 30000000 }).geometry);
  let preparation = 0;
  prepareGraph(input, normalizeOptions({}), amount => { preparation += amount ?? 1; });
  assert.throws(() => layoutMeasuredDag(input, { maxOrderingWork: 0, maxWork: preparation + 1 }), error => {
    assert.equal(error.code, "AIG_FAST_WORK_BUDGET");
    assert.equal(error.diagnostic.phase, "ordering");
    return true;
  });
  assert.throws(() => layoutMeasuredDag(input, { maxOrderingWork: 0, maxWork: preparation + initial.stats.orderingWork }), error => {
    assert.equal(error.code, "AIG_FAST_WORK_BUDGET");
    assert.equal(error.diagnostic.phase, "ordering", "Cleanup still consumes the overall budget");
    return true;
  });
});

test("full real 128-bit adder retains all topology through a bounded Logic View layout", () => {
  const { model } = importAigSource(readFileSync(new URL("../fixtures/aig/epfl/adder.blif", import.meta.url), "utf8"), { format: "blif" });
  const result = layoutMeasuredDag({ nodes: model.nodes.map(measured), edges: model.edges }, { viewStyle: "abc", sweeps: 2, coordinateSweeps: 2 });
  assert.equal(result.geometry.nodes.length, 1405);
  assert.equal(result.geometry.edges.length, model.edges.length);
  assert.equal(result.stats.properSegments, result.stats.totalSpan);
  assert.ok(result.stats.work <= result.stats.options.maxWork);
  assert.ok(result.geometry.edges.every(item => item.paths.length && item.arrows.length));
  const output = model.nodes.find(node => node.kind === "po" && node.sourceRefs.some(ref => ref.id === "cOut"));
  assert.ok(output, "the source output port exists independently of a same-named AND");
  assert.equal(result.geometry.nodes.find(node => node.id === output.id).labels.filter(label => label.text === "cOut").length, 1);
});

function samplePath(path) {
  const values = path.match(/-?\d+(?:\.\d+)?/g).map(Number);
  let previous = { x: values[0], y: values[1] };
  const result = [previous];
  for (let offset = 2; offset < values.length; offset += 6) {
    const first = { x: values[offset], y: values[offset + 1] }, second = { x: values[offset + 2], y: values[offset + 3] }, end = { x: values[offset + 4], y: values[offset + 5] };
    for (let step = 1; step <= 24; step++) {
      const t = step / 24, s = 1 - t;
      result.push({ x: s ** 3 * previous.x + 3 * s ** 2 * t * first.x + 3 * s * t ** 2 * second.x + t ** 3 * end.x,
        y: s ** 3 * previous.y + 3 * s ** 2 * t * first.y + 3 * s * t ** 2 * second.y + t ** 3 * end.y });
    }
    previous = end;
  }
  return result;
}
function onShape(point, shape) {
  if (shape.type === "ellipse") return Math.abs(((point.x - shape.cx) / shape.rx) ** 2 + ((point.y - shape.cy) / shape.ry) ** 2 - 1) < 0.0001;
  return shape.points.some((a, index) => {
    const b = shape.points[(index + 1) % shape.points.length];
    const cross = (point.x - a.x) * (b.y - a.y) - (point.y - a.y) * (b.x - a.x);
    return Math.abs(cross) < 0.01 && point.x >= Math.min(a.x, b.x) - 0.0001 && point.x <= Math.max(a.x, b.x) + 0.0001 && point.y >= Math.min(a.y, b.y) - 0.0001 && point.y <= Math.max(a.y, b.y) + 0.0001;
  });
}
