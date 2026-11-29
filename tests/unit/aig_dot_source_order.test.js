import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeOptions, prepareGraph } from "../../tools/research/aig_fast_layout/core_graph.mjs";
import { orderDotSourceLayers, orderDotLayers, reorderDotSource, reorderDotSourceLiteral } from "../../tools/research/aig_fast_layout/core_dot_order.mjs";
import { runOraclePhase } from "../../tools/research/aig_fast_layout/dot_oracle/run_phase.mjs";
import { sha256 } from "../../tools/research/aig_dot_baseline/validation.mjs";

const node = (id, level, kind = "and") => ({ id, level, kind, width: 20, height: 10,
  labels: [], shapes: [{ type: "ellipse", cx: 0, cy: 0, rx: 10, ry: 5 }] });
const edge = (source, target, slot) => ({ id: `${target}:${slot}`, source, target, slot, inverted: false });
function fixture() {
  return { nodes: ["n1", "n2", "n10", "n20"].map(id => node(id, 0, "pi"))
    .concat(["n3", "n4", "n11", "n21"].map(id => node(id, 1)), ["n5", "n22"].map(id => node(id, 2, "po"))),
  edges: [edge("n1", "n3", 0), edge("n10", "n3", 1), edge("n2", "n4", 0), edge("n20", "n4", 1),
    edge("n1", "n11", 0), edge("n20", "n11", 1), edge("n10", "n21", 0), edge("n2", "n21", 1),
    edge("n3", "n5", 0), edge("n11", "n5", 1), edge("n4", "n22", 0), edge("n21", "n22", 1)] };
}
const rows = graph => graph.layers.map(layer => layer.map(index => graph.nodes[index].id));
// Deliberately simple independent test oracle, only for these tiny graphs:
// count segment pairs by strict source/target order disagreement.
function independentScore(graph, positions, tick) {
  let crossings = 0;
  for (const layer of graph.layers) {
    const segments = layer.flatMap(index => graph.nodes[index].outgoing.map(target => [index, target]));
    for (let i = 0; i < segments.length; i++) for (let j = i + 1; j < segments.length; j++) {
      tick(); const a = segments[i], b = segments[j];
      crossings += Number((positions[a[0]] - positions[b[0]]) * (positions[a[1]] - positions[b[1]]) < 0);
    }
  }
  return { crossings, distance: 0 };
}
function run(input, requested = {}, score = independentScore) {
  const options = normalizeOptions({ orderingPolicy: "dot-source", ...requested });
  let work = 0;
  const tick = (amount = 1) => { work += amount; assert.ok(work < options.maxWork); };
  const graph = prepareGraph(input, options, tick), before = rows(graph);
  const stats = orderDotSourceLayers(graph, options, tick, score);
  return { graph, before, stats, work };
}
function assertComplete(result) {
  const all = result.graph.layers.flat();
  assert.equal(all.length, result.graph.nodes.length);
  assert.equal(new Set(all).size, all.length);
  const positions = new Int32Array(all.length);
  result.graph.layers.forEach((layer, rank) => layer.forEach((index, order) => {
    assert.equal(result.graph.nodes[index].rank, rank); positions[index] = order;
  }));
  assert.equal(independentScore(result.graph, positions, () => {}).crossings, result.stats.properCrossings);
}

test("source median reorder performs repeated local ties and preserves no-neighbor slots", () => {
  const cases = [
    { values: [0, 0, 0], reverse: true, expected: [0, 1, 2] },
    { values: [0, 0, 1], reverse: true, expected: [1, 0, 2] },
    { values: [2, -1, 1, 1], reverse: true, expected: [3, 1, 2, 0] },
    { values: [2, -1, 1, 1], reverse: false, expected: [2, 1, 3, 0] },
    { values: [-1, -1, -1], reverse: false, expected: [0, 1, 2] },
    { values: [3, 2, 1, 0], reverse: false, expected: [3, 2, 1, 0] }
  ];
  for (const { values, reverse, expected } of cases) {
    const layer = values.map((_, index) => index);
    reorderDotSource(layer, index => values[index], reverse, () => {});
    assert.deepEqual(layer, expected);
  }
  const original = new Error("source reorder hard limit");
  assert.throws(() => reorderDotSource([0, 1], () => 0, true, () => { throw original; }), error => error === original);
});

test("batched median reorder preserves every literal-source permutation over small tied and fixed-slot rows", () => {
  for (let length = 0; length <= 7; length++) for (let code = 0; code < 4 ** length; code++) {
    const values = Array.from({ length }, (_, index) => Math.floor(code / 4 ** index) % 4 - 1);
    for (const reverse of [false, true]) {
      const actual = values.map((_, index) => index), expected = [...actual], positions = [...actual];
      reorderDotSourceLiteral(expected, index => values[index], reverse, () => {});
      reorderDotSource(actual, index => values[index], reverse, () => {}, (a, b) => {
        positions[actual[a]] = a; positions[actual[b]] = b;
      });
      assert.deepEqual(actual, expected, `length=${length}, code=${code}, reverse=${reverse}`);
      for (let index = 0; index < actual.length; index++) assert.equal(positions[actual[index]], index);
    }
  }
  let work = 0;
  const row = Array.from({ length: 1000 }, (_, index) => index), expected = [...row];
  reorderDotSource(row, index => Math.floor(index / 5), true, (amount = 1) => { work += amount; });
  assert.deepEqual(row, expected, "1000 full passes rotate each five-member equal group by zero");
  assert.ok(work < 40000, "Reverse rows must not pay quadratic repeat scans");
  for (const values of [Array.from({ length: 1000 }, (_, i) => 999 - i), Array.from({ length: 1000 }, (_, i) => i % 2)]) {
    const actual = values.map((_, i) => i), literal = [...actual]; let charged = 0;
    reorderDotSourceLiteral(literal, i => values[i], true, () => {});
    reorderDotSource(actual, i => values[i], true, (amount = 1) => { charged += amount; });
    assert.deepEqual(actual, literal);
    assert.ok(charged < 60000, "Descending and alternating ties also require bounded n-log-n work");
  }
});

test("source traversal, median sweeps and stopping agree with independent pinned WASM phase 2", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dot-source-order-"));
  try {
    for (const viewStyle of ["abc", "standard"]) {
      const input = fixture(), result = run(input, { viewStyle });
      assertComplete(result);
      const collator = viewStyle === "standard" ? new Intl.Collator("en", { numeric: true }) : null;
      const compare = (a, b) => (collator?.compare(a, b) || 0) || (a < b ? -1 : a > b ? 1 : 0);
      const declaredNodes = [...input.nodes].sort((a, b) => compare(a.id, b.id));
      const declaredEdges = [...input.edges].sort((a, b) => compare(a.id, b.id));
      const dot = ["digraph G {", `graph [rankdir=BT, mclimit=${viewStyle === "abc" ? 0.25 : 1}];`,
        ...declaredNodes.map(item => `${JSON.stringify(item.id)} [id=${JSON.stringify(item.id)}];`),
        ...[0, 1, 2].map(rank => `{ rank=same; ${declaredNodes.filter(item => item.level === rank).map(item => JSON.stringify(item.id)).join(";")}; }`),
        ...declaredEdges.map(item => `${JSON.stringify(item.source)} -> ${JSON.stringify(item.target)} [id=${JSON.stringify(item.id)}];`), "}"].join("\n");
      const output = join(directory, viewStyle); await mkdir(output);
      const reference = await runOraclePhase({ id: "source-order-tiny", viewStyle, oraclePhase: "2", output,
        model: input, dot, dotSha256: sha256(dot), graphvizVersion: "16.1.0" });
      assert.equal(reference.status, "completed", JSON.stringify(reference.error));
      const expected = reference.nodes.map(({ id, rank, order }) => ({ id, rank, order })).sort((a, b) => a.id < b.id ? -1 : 1);
      const actual = result.graph.layers.flatMap((layer, rank) => layer.map((index, order) => ({ id: result.graph.nodes[index].id, rank, order })))
        .sort((a, b) => a.id < b.id ? -1 : 1);
      assert.deepEqual(actual, expected, `${viewStyle} source behavior diverges from Graphviz`);
      assert.equal(result.stats.sourceMaxIterations, viewStyle === "abc" ? 6 : 24);
      assert.equal(result.stats.sourceMinQuit, viewStyle === "abc" ? 2 : 8);
      assert.ok(result.stats.orderingSweeps > 0);
      // Old transposePasses must not silently reintroduce a four-pass stop.
      assert.deepEqual(rows(result.graph), rows(run(input, { viewStyle, transposePasses: 0 }).graph));
      assert.deepEqual(rows(result.graph), rows(run(input, { viewStyle, dotSourceReorderPolicy: "literal" }).graph));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("source best starts at infinity instead of competing with the canonical fallback", () => {
  const input = { nodes: [node("n1", 0, "pi"), node("n2", 0, "pi"), node("n3", 1), node("n4", 1), node("n5", 2, "po")],
    edges: [edge("n1", "n4", 0), edge("n2", "n3", 0), edge("n3", "n5", 0), edge("n4", "n5", 1)] };
  // Adversarial injected objective isolates snapshot-selection semantics:
  // the initial canonical state is scored better than both BFS starts.
  const score = (graph, positions) => {
    const index = new Map(graph.nodes.map(item => [item.id, item.index]));
    return { crossings: positions[index.get("n1")] < positions[index.get("n2")] &&
      positions[index.get("n3")] < positions[index.get("n4")] ? 0 : 1, distance: 0 };
  };
  const result = run(input, { viewStyle: "abc", sweeps: 0 }, score);
  assert.equal(result.stats.initialProperCrossings, 0);
  assert.equal(result.stats.properCrossings, 1);
  assert.equal(result.stats.orderingStarts, 2);
  assert.ok(result.stats.orderingPasses.every(pass => pass.best === 1));
  assert.notDeepEqual(rows(result.graph), result.before);
});

test("source search quotas restore complete scored snapshots and retain original hard failures", () => {
  const input = { nodes: [node("a", 0, "pi"), node("b", 0, "pi"), node("c", 0, "pi"), node("d", 1), node("e", 1)],
    edges: [edge("a", "e", 0), edge("b", "d", 0), edge("c", "d", 1), edge("c", "e", 1)] };
  const full = run(input, { viewStyle: "abc" }); assertComplete(full);
  const zero = run(input, { viewStyle: "abc", maxOrderingWork: 0 });
  assert.deepEqual(rows(zero.graph), zero.before);
  assert.equal(zero.stats.searchTruncated, true);
  assert.equal(zero.stats.searchTruncatedReason, "maxOrderingWork");
  // Every tick boundary in this tiny run covers incomplete discovery, source
  // initialization/transpose, median swaps, snapshot copies and restores.
  for (let maxOrderingWork = 0; maxOrderingWork < full.stats.orderingSearchWork; maxOrderingWork++) {
    const result = run(input, { viewStyle: "abc", maxOrderingWork });
    assertComplete(result); assert.equal(result.stats.searchTruncated, true);
  }
  const options = normalizeOptions({ orderingPolicy: "dot-source", maxOrderingWork: 0 });
  const graph = prepareGraph(input, options, () => {}), original = new Error("outer total budget", { cause: new Error("worker source") });
  assert.throws(() => orderDotSourceLayers(graph, options, () => { throw original; }, independentScore), error => error === original && error.cause === original.cause);
});

test("source component partition avoids repeated whole-rank scans and remains permutation stable", () => {
  const input = { nodes: Array.from({ length: 400 }, (_, index) => node(`n${index}`, 0, "pi")), edges: [] };
  const first = run(input, { viewStyle: "standard" }), second = run({ nodes: [...input.nodes].reverse(), edges: [] }, { viewStyle: "standard" });
  assertComplete(first);
  assert.equal(first.stats.sourceComponents, 400);
  assert.equal(first.stats.sourceComponentsCompleted, 400);
  assert.ok(first.stats.orderingWork < 50000, "Isolated same-rank components must not cost componentCount * rankWidth");
  assert.deepEqual(rows(first.graph), rows(second.graph)); assert.deepEqual(first.stats, second.stats);
  assert.deepEqual(rows(first.graph)[0].slice(0, 12), Array.from({ length: 12 }, (_, i) => `n${i}`));
  const mixed = fixture(), reversed = { nodes: [...mixed.nodes].reverse(), edges: [...mixed.edges].reverse() };
  const a = run(mixed, { viewStyle: "abc" }), b = run(reversed, { viewStyle: "abc" });
  assert.deepEqual(rows(a.graph), rows(b.graph)); assert.deepEqual(a.stats, b.stats);
});

test("the existing dot implementation keeps its separate policies and transpose cap", () => {
  const input = fixture(), options = normalizeOptions({ orderingPolicy: "dot", sweeps: 3, transposePasses: 2 });
  const first = prepareGraph(input, options, () => {}), before = orderDotLayers(first, options, () => {}, independentScore);
  run(input, { viewStyle: "standard" });
  const second = prepareGraph(input, options, () => {}), after = orderDotLayers(second, options, () => {}, independentScore);
  assert.deepEqual(rows(first), rows(second)); assert.deepEqual(before, after);
  assert.equal(before.orderingPolicy, "dot"); assert.ok(before.transposePassesRun <= before.transposeCalls * 2);
});

function cacheFixture() {
  const input = fixture();
  input.nodes = input.nodes.map(item => ({ ...item, level: item.level * 3 }));
  input.edges.push(edge("n1", "n5", 2), edge("n20", "n22", 2));
  return input;
}
function cacheTrace(input, maxOrderingWork, injectedTick = () => {}) {
  const options = normalizeOptions({ orderingPolicy: "dot-source", viewStyle: "standard",
    dotCoordinateTraversal: "source", maxOrderingWork });
  let work = 0;
  const charges = [], tick = (amount = 1) => { work += amount; charges.push(amount); injectedTick(); };
  const graph = prepareGraph(input, options, tick);
  const stats = orderDotSourceLayers(graph, options, tick, independentScore);
  return { graph, stats, work, charges };
}
const traceDigest = result => ({ work: result.work, searchWork: result.stats.orderingSearchWork,
  truncated: result.stats.searchTruncated, rowsHash: sha256(JSON.stringify(rows(result.graph))),
  statsHash: sha256(JSON.stringify(result.stats)), ticksHash: sha256(JSON.stringify(result.charges)) });

test("source neighbor-cache reuse preserves the recorded row, statistics and every charge across quota boundaries", () => {
  // Captured from the pre-optimization implementation with this independent
  // crossing oracle. Both neighbor directions contain empty, singleton and
  // multiple-peer lists, and long edges add proper dummy chains. Full charge
  // sequences also pin native multi-neighbor sort comparator work. In that
  // run, limits 3305/5545 interrupt the 300th fill / 150th sort charge, after
  // prior cache invalidations; a partial cache may not affect best restoration.
  const expected = [
    { limit: 30000000, work: 13327, searchWork: 12551, truncated: false,
      rowsHash: "9db5f4d3a3b7cf971f6b7f00b8d348f5ad03c4fe635c648266c2de12f41cbeea",
      statsHash: "9c72cb5a3521bc9231c52f8599c26af0b489f18ca48f489308dfebc33bc74207",
      ticksHash: "6847f6a738fc879cbe7a6ee725278d74c5e8d1a6ab28c6741e1b0649e4ec82b9" },
    { limit: 0, work: 1200, searchWork: 72, truncated: true,
      rowsHash: "95a34ccf729f428e439c0296ca48b5fb67d69ad56a7ee562d0c84981cad8c56b",
      statsHash: "f724322abd94657e33dd086ca97b2a71e3377a4402e766d4e2ae4950715b19d6",
      ticksHash: "8ce70af1659e23a1c75fc27b35546c1e7caa42eabf58069c8ca035c9991cbea6" },
    { limit: 3305, work: 4082, searchWork: 3306, truncated: true,
      rowsHash: "455040607454101af639bc1b06e480e07b6691e8c743e59f1cea848ce34e951c",
      statsHash: "2409fb377911013c09ce525811d945a77fbd4114f9b499986720835c305ce90e",
      ticksHash: "ecdb96a5f2d0dae562652405495a229e735d3b915c22fbd7bd11e691a266cf8b" },
    { limit: 5545, work: 6322, searchWork: 5546, truncated: true,
      rowsHash: "3d3ebb55eabf492afe2cc4117d91ac89735a17bdab65f6b81e88d177fe332ffc",
      statsHash: "f010ccb481f2f80b13be54c42d11dfad7421ab7710e9e411a4e9d7237b85e1bb",
      ticksHash: "5ced67618f295db053713b4ff2616ea50ad0d73e7ae0aba64467df96a1353025" },
    { limit: 12550, work: 13327, searchWork: 12551, truncated: true,
      rowsHash: "9db5f4d3a3b7cf971f6b7f00b8d348f5ad03c4fe635c648266c2de12f41cbeea",
      statsHash: "6742e19ebec887a8300132a9a30aabcffff6846cb3bbdb2431737e09bc313c0a",
      ticksHash: "6847f6a738fc879cbe7a6ee725278d74c5e8d1a6ab28c6741e1b0649e4ec82b9" }
  ];
  for (const { limit, ...digest } of expected) {
    const input = cacheFixture(), result = cacheTrace(input, limit);
    assert.ok(result.graph.stats.dummyNodes > 0); assertComplete(result);
    assert.deepEqual(traceDigest(result), digest, `source charge or best snapshot changed at quota ${limit}`);
    const permuted = cacheTrace({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, limit);
    assert.deepEqual(traceDigest(permuted), digest, `raw input permutation changed quota ${limit}`);
  }
});

test("source cache refill and multi-neighbor sort preserve original hard failures without cross-run cache leakage", () => {
  const baseline = traceDigest(cacheTrace(cacheFixture(), 30000000));
  for (const [boundary, stopAt] of [["fill", 300], ["sort", 150]]) {
    const cause = new Error("original worker routing context"), original = new Error(`source cache ${boundary} interrupted`, { cause });
    original.code = "AIG_FAST_WORK_BUDGET";
    original.diagnostic = { code: original.code, phase: "ordering", boundary };
    let visited = 0;
    assert.throws(() => cacheTrace(cacheFixture(), 30000000, () => {
      const stack = new Error().stack;
      if (stack.includes("neighborOrders") && (stack.includes("Array.sort") ? "sort" : "fill") === boundary && ++visited === stopAt) throw original;
    }), error => error === original && error.cause === cause && error.diagnostic.boundary === boundary);
    assert.equal(visited, stopAt);
    assert.deepEqual(traceDigest(cacheTrace(cacheFixture(), 30000000)), baseline);
  }
});
