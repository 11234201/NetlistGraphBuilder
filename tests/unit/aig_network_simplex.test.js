import test from "node:test";
import assert from "node:assert/strict";
import { solveNetworkSimplex, NetworkSimplexError } from "../../tools/research/aig_fast_layout/core_network_simplex.mjs";

const node = (id, initialRank) => initialRank === undefined ? { id } : { id, initialRank };
const edge = (id, source, target, minLen, weight) => ({ id, source, target, minLen, weight });
function diamond(weight = 10) {
  return { nodes: ["a", "b", "c", "d"].map(id => node(id)), edges: [edge("ab", "a", "b", 1, 1),
    edge("ac", "a", "c", 1, 1), edge("bd", "b", "d", 1, weight), edge("cd", "c", "d", 5, 1)] };
}
function verify(problem, result) {
  const values = new Map(result.coordinates.map(item => [item.id, item.x]));
  assert.equal(values.size, problem.nodes.length);
  assert.ok(result.coordinates.every(item => Number.isSafeInteger(item.x) && item.x >= 0));
  let objective = 0;
  for (const item of problem.edges) {
    const length = values.get(item.target) - values.get(item.source);
    assert.ok(length >= item.minLen, `Constraint ${item.id} is violated`);
    objective += item.weight * length;
  }
  assert.equal(result.objective, objective);
  return values;
}
function freeze(value) { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
const sequenced = problem => ({ nodes: problem.nodes.map((item, sequence) => ({ ...item, sequence })),
  edges: problem.edges.map((item, sequence) => ({ ...item, sequence })) });

// Independent finite enumeration: a feasible tight-tree vertex in a connected
// n-node graph spans at most (n-1)*maxMinLen, since every tree length is minLen.
// Enumerating that complete normalized window therefore includes an optimum.
function enumerate(problem) {
  const ids = problem.nodes.map(item => item.id), byId = new Map(ids.map((id, index) => [id, index]));
  const limit = Math.max(0, ...problem.edges.map(item => item.minLen)) * Math.max(0, ids.length - 1);
  const values = new Array(ids.length).fill(0);
  let best = Infinity;
  function visit(index) {
    if (index < values.length) {
      for (let value = 0; value <= limit; value++) { values[index] = value; visit(index + 1); }
      return;
    }
    if (Math.min(...values) !== 0) return;
    let objective = 0;
    for (const item of problem.edges) {
      const length = values[byId.get(item.target)] - values[byId.get(item.source)];
      if (length < item.minLen) return;
      objective += length * item.weight;
    }
    best = Math.min(best, objective);
  }
  visit(0); return best;
}

test("network simplex makes an improving tree pivot and matches an independent integer optimum", () => {
  const problem = freeze(diamond());
  const result = solveNetworkSimplex(problem, { balance: "none" });
  const values = verify(problem, result);
  assert.equal(result.objective, 21);
  assert.equal(result.objective, enumerate(problem));
  assert.equal(values.get("b"), 5);
  assert.ok(result.pivots > 0);
  assert.equal(result.optimal, true);
  assert.equal(result.truncated, false);
  assert.equal(result.stats.initialObjective, 57);
  assert.equal(result.stats.acyclicFastPath, true);
  assert.ok(result.stats.workByPhase["tight-tree"] > 0);
});

test("LR balance moves a zero-cut subtree halfway without changing objective or feasibility", () => {
  const problem = diamond(1);
  const before = solveNetworkSimplex(problem, { balance: "none" });
  const after = solveNetworkSimplex(problem, { balance: "lr" });
  const oldValues = verify(problem, before), newValues = verify(problem, after);
  assert.equal(before.objective, after.objective);
  assert.equal(oldValues.get("b"), 1);
  assert.equal(newValues.get("b"), 3);
  assert.ok(after.stats.balanceMoves > 0);
  assert.equal(after.optimal, true);
});

test("fixed-seed small DAGs match exhaustive optima, including zero weights and parallel constraints", () => {
  let state = 0x1a65fe;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
  for (let sample = 0; sample < 24; sample++) {
    const nodes = ["a", "b", "c", "d"].map(id => node(id)), edges = [];
    for (let i = 0; i < 3; i++) edges.push(edge(`chain${i}`, nodes[i].id, nodes[i + 1].id, random() % 3, random() % 4));
    for (let i = 0; i < 4; i++) for (let j = i + 2; j < 4; j++) {
      if (random() % 2) edges.push(edge(`skip${i}${j}`, nodes[i].id, nodes[j].id, random() % 3, random() % 4));
    }
    if (sample % 3 === 0) edges.push(edge("parallel", "a", "b", random() % 3, random() % 4));
    const problem = { nodes, edges };
    const result = solveNetworkSimplex(problem, { maxPivots: 2000, maxSearchWork: 1000000 });
    const rebuilt = solveNetworkSimplex(problem, { metadataPolicy: "rebuild", maxPivots: 2000, maxSearchWork: 1000000 });
    const source = solveNetworkSimplex(sequenced(problem), { traversalPolicy: "source", maxPivots: 2000, maxSearchWork: 1000000 });
    verify(problem, result);
    assert.equal(result.optimal, true, `Sample ${sample} did not certify optimality`);
    assert.equal(result.objective, enumerate(problem), `Sample ${sample} objective differs`);
    assert.deepEqual(result.coordinates, rebuilt.coordinates, `Sample ${sample} incremental tree differs from rebuild`);
    assert.equal(result.pivots, rebuilt.pivots);
    verify(problem, source); assert.equal(source.optimal, true); assert.equal(source.objective, result.objective);
  }
});

test("source traversal validates explicit sequences, retains permutation work and safely restores every search cutoff", () => {
  const problem = freeze(sequenced(diamond()));
  const options = { traversalPolicy: "source", balance: "none" };
  const result = solveNetworkSimplex(problem, options); verify(problem, result);
  assert.equal(result.objective, enumerate(problem)); assert.equal(result.optimal, true);
  assert.deepEqual(result, solveNetworkSimplex({ nodes: [...problem.nodes].reverse(), edges: [...problem.edges].reverse() }, options));
  for (let maxSearchWork = 0; maxSearchWork < result.stats.searchWork; maxSearchWork++) {
    const stopped = solveNetworkSimplex(problem, { ...options, maxSearchWork }); verify(problem, stopped);
    assert.ok(stopped.objective >= result.objective && stopped.objective <= stopped.stats.initialObjective);
  }
  for (const corrupt of [p => { p.nodes[1].sequence = 0; }, p => { delete p.nodes[0].sequence; },
    p => { p.edges[0].sequence = p.edges.length; }, p => { p.edges[1].sequence = 0; }]) {
    const invalid = structuredClone(problem); corrupt(invalid);
    assert.throws(() => solveNetworkSimplex(invalid, options), error => error.code === "AIG_NS_SEQUENCE" && error.diagnostic.phase === "normalize");
  }
  const components = sequenced({ nodes: [node("a"), node("b"), node("x"), node("y"), node("isolated")],
    edges: [edge("ab", "a", "b", 2, 1), edge("xy", "x", "y", 3, 2)] });
  const separated = solveNetworkSimplex(components, options); verify(components, separated);
  assert.equal(separated.stats.weakComponents, 3); assert.equal(separated.objective, 8);
});

test("zero-slack degeneracy exchanges the tree without requiring an objective decrease", () => {
  const problem = { nodes: ["a", "b", "c", "d", "e"].map(id => node(id)), edges: [
    edge("0-3", "a", "d", 0, 1), edge("1-2", "b", "c", 1, 2), edge("1-3", "b", "d", 1, 4),
    edge("1-4", "b", "e", 1, 4), edge("2-3", "c", "d", 0, 3)
  ] };
  const result = solveNetworkSimplex(problem, { balance: "none" });
  verify(problem, result);
  assert.equal(result.objective, enumerate(problem));
  assert.equal(result.objective, 10);
  assert.equal(result.stats.zeroSlackPivots, 1);
  assert.equal(result.pivots, 1);
  assert.equal(result.optimal, true);
  assert.equal(result.stats.metadataRebuilds, 1);
  assert.ok(result.stats.incrementalCutUpdates > 0);
});

test("source postorder ranges preserve pivots and coordinates across tree exchanges and array permutations", () => {
  let state = 0x153ab41, pivotCount = 0, zeroSlackPivots = 0;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state >>> 5; };
  for (let sample = 0; sample < 80; sample++) {
    const nodes = Array.from({ length: 5 + sample % 8 }, (_, i) => node(`n${i}`)), edges = [];
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      if (j === i + 1 || random() % 3) edges.push(edge(`e${i}-${j}`, nodes[i].id, nodes[j].id, random() % 4, random() % 9));
    }
    const problem = freeze(sequenced({ nodes, edges }));
    const options = { traversalPolicy: "source", maxPivots: 4000, maxSearchWork: 10000000 };
    const post = solveNetworkSimplex(problem, options);
    const pre = solveNetworkSimplex(problem, { ...options, sourceRangePolicy: "preorder" });
    verify(problem, post); verify(problem, pre);
    assert.equal(post.stats.rangePolicy, "postorder");
    assert.equal(pre.stats.rangePolicy, "preorder");
    assert.deepEqual(post.coordinates, pre.coordinates, `Sample ${sample} range numbering changed coordinates`);
    assert.equal(post.objective, pre.objective); assert.equal(post.pivots, pre.pivots);
    assert.equal(post.optimal, pre.optimal); assert.equal(post.stats.balanceMoves, pre.stats.balanceMoves);
    assert.equal(post.optimal, true);
    assert.deepEqual(post, solveNetworkSimplex({ nodes: [...problem.nodes].reverse(), edges: [...problem.edges].reverse() }, options));
    pivotCount += post.pivots; zeroSlackPivots += post.stats.zeroSlackPivots;
  }
  assert.ok(pivotCount > 10 && zeroSlackPivots > 0, "Exercise both positive and degenerate exchanges");
});

test("source postorder ranges retain feasible snapshots at every small search cutoff and preserve original failures", () => {
  const problem = freeze(sequenced(diamond()));
  const options = { traversalPolicy: "source", sourceRangePolicy: "postorder" };
  const full = solveNetworkSimplex(problem, options);
  for (let maxSearchWork = 0; maxSearchWork <= full.stats.searchWork; maxSearchWork++) {
    const stopped = solveNetworkSimplex(problem, { ...options, maxSearchWork });
    verify(problem, stopped);
    assert.ok(stopped.objective >= full.objective && stopped.objective <= stopped.stats.initialObjective);
  }
  const cause = new Error("original metadata cause"), original = new Error("owner work limit", { cause });
  let charged = 0;
  assert.throws(() => solveNetworkSimplex(problem, { ...options,
    tick: amount => { charged += amount; if (charged > 100) throw original; } }), error => error === original && error.cause === cause);
  assert.throws(() => solveNetworkSimplex(problem, { ...options, sourceRangePolicy: "unknown" }),
    error => error.code === "AIG_NS_OPTIONS" && error.diagnostic.phase === "options");
});

test("incremental cut and cached DFS updates agree with full rebuild across varied tree exchanges", () => {
  let state = 0x813bcaa;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state >>> 5; };
  let pivots = 0, reused = 0;
  for (let sample = 0; sample < 60; sample++) {
    const nodes = Array.from({ length: 8 }, (_, i) => node(`n${i}`)), edges = [];
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      if (j === i + 1 || random() % 3) edges.push(edge(`e${i}-${j}`, nodes[i].id, nodes[j].id, random() % 4, random() % 9));
    }
    const problem = { nodes, edges };
    const incremental = solveNetworkSimplex(problem), rebuilt = solveNetworkSimplex(problem, { metadataPolicy: "rebuild" });
    const fullCheckpoint = solveNetworkSimplex(problem, { checkpointPolicy: "full" });
    verify(problem, incremental); verify(problem, rebuilt);
    assert.equal(incremental.optimal, true);
    assert.deepEqual(incremental.coordinates, rebuilt.coordinates, `Sample ${sample} coordinate mismatch`);
    assert.equal(incremental.objective, rebuilt.objective);
    assert.equal(incremental.pivots, rebuilt.pivots);
    assert.equal(incremental.stats.balanceMoves, rebuilt.stats.balanceMoves);
    assert.deepEqual(incremental.coordinates, fullCheckpoint.coordinates, `Sample ${sample} checkpoint changed coordinates`);
    assert.equal(incremental.objective, fullCheckpoint.objective);
    assert.equal(incremental.pivots, fullCheckpoint.pivots);
    assert.equal(incremental.stats.balanceMoves, fullCheckpoint.stats.balanceMoves);
    pivots += incremental.pivots; reused += incremental.stats.reusedDfsSubtrees;
  }
  assert.ok(pivots > 20 && reused > 0);
});

test("deep source tree exchanges retain degenerate pivots, quota recovery and original callback failures", () => {
  const problem = diamond();
  let previous = "d";
  for (let i = 0; i < 2048; i++) {
    const id = `deep${i}`;
    problem.nodes.push(node(id)); problem.edges.push(edge(`deep-edge-${i}`, previous, id, 1, 1)); previous = id;
  }
  // Independent zero-slack components force multiple exchanges in the same
  // solver invocation, including reuse of its deepest DFS scratch storage.
  // Unlike the earlier canonical-order fixture, this six-node DAG also has
  // a degenerate pivot under the frozen source-order implementation.
  for (let group = 0; group < 8; group++) {
    const id = value => `zero${group}:${value}`;
    problem.nodes.push(...[0, 1, 2, 3, 4, 5].map(value => node(id(value))));
    for (const [name, source, target, minLen, weight] of [
      ["0-1", 0, 1, 3, 7], ["0-5", 0, 5, 2, 6], ["1-2", 1, 2, 0, 3], ["1-3", 1, 3, 3, 0],
      ["1-5", 1, 5, 0, 6], ["2-4", 2, 4, 3, 7], ["3-4", 3, 4, 0, 7], ["3-5", 3, 5, 2, 4]
    ]) problem.edges.push(edge(id(name), id(source), id(target), minLen, weight));
  }
  const input = freeze(sequenced(problem)), before = JSON.stringify(input);
  const options = { traversalPolicy: "source", balance: "none", maxSearchWork: 5000000 };
  let total = 0;
  const result = solveNetworkSimplex(input, { ...options, tick: amount => { total += amount; } });
  verify(input, result);
  assert.equal(result.optimal, true); assert.equal(total, result.stats.work);
  assert.ok(result.stats.incrementalDfsNodes > 2048, "The exchange revisits the deep tree");
  assert.ok(result.stats.zeroSlackPivots >= 8, "All degenerate components exchange their trees");
  const rebuilt = solveNetworkSimplex(input, { ...options, metadataPolicy: "rebuild" });
  assert.deepEqual(result.coordinates, rebuilt.coordinates); assert.equal(result.pivots, rebuilt.pivots);
  assert.equal(result.stats.zeroSlackPivots, rebuilt.stats.zeroSlackPivots);
  assert.deepEqual(result, solveNetworkSimplex({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, options));
  const middle = Math.floor(result.stats.searchWork / 2);
  for (const maxSearchWork of [0, 1, middle, result.stats.searchWork - 1, result.stats.searchWork]) {
    const stopped = solveNetworkSimplex(input, { ...options, maxSearchWork });
    verify(input, stopped);
    assert.ok(stopped.objective >= result.objective && stopped.objective <= stopped.stats.initialObjective);
  }
  const initialization = result.stats.workByPhase.normalize + result.stats.workByPhase.feasibility + result.stats.workByPhase["tight-tree"];
  const cause = new Error("deep metadata cause"), original = new Error("deep metadata caller failure", { cause });
  let charged = 0;
  assert.throws(() => solveNetworkSimplex(input, { ...options,
    tick: amount => { charged += amount; if (charged > initialization + middle) throw original; }
  }), error => error === original && error.cause === cause);
  assert.deepEqual(solveNetworkSimplex(input, options), result, "An interrupted solve cannot leak scratch state into another solve");
  assert.equal(JSON.stringify(input), before);
});

test("source tree storage retains parallel-edge order and zero-SCC contraction across exchanges", () => {
  const nodes = [0, 1, 2, 3, 4, 5].map(i => node(`n${i}`)), edges = [];
  for (const [source, target, minLen, weight] of [[0, 1, 3, 7], [0, 5, 2, 6], [1, 2, 0, 3],
    [1, 3, 3, 0], [1, 5, 0, 6], [2, 4, 3, 7], [3, 4, 0, 7], [3, 5, 2, 4]]) {
    edges.push(edge(`edge${edges.length}`, `n${source}`, `n${target}`, minLen, weight));
  }
  // A zero-length SCC exercises capacities of the contracted graph, and
  // parallel constraints require edge identity/order beyond peer identity.
  nodes.push(node("alias"));
  edges.push(edge("alias-forward", "n0", "alias", 0, 1), edge("alias-back", "alias", "n0", 0, 1));
  for (let i = 0; i < 64; i++) edges.push(edge(`parallel${i}`, "n0", "n5", i % 3, 0));
  const problem = freeze(sequenced({ nodes, edges }));
  for (const sourceRangePolicy of ["preorder", "postorder"]) {
    const options = { traversalPolicy: "source", sourceRangePolicy, balance: "none" };
    const result = solveNetworkSimplex(problem, options), rebuilt = solveNetworkSimplex(problem, { ...options, metadataPolicy: "rebuild" });
    verify(problem, result); assert.equal(result.stats.contractedNodes, 6); assert.equal(result.stats.zeroLengthSccs, 1);
    assert.ok(result.pivots > 0 && result.stats.zeroSlackPivots > 0);
    assert.deepEqual(result.coordinates, rebuilt.coordinates); assert.equal(result.pivots, rebuilt.pivots);
    assert.equal(result.objective, rebuilt.objective);
    assert.deepEqual(result, solveNetworkSimplex({ nodes: [...problem.nodes].reverse(), edges: [...problem.edges].reverse() }, options));
  }
});

test("local pivots checkpoint only changed coordinates while preserving complete quota recovery", () => {
  const problem = diamond();
  let previous = "d";
  for (let i = 0; i < 64; i++) {
    const id = `tail${String(i).padStart(2, "0")}`;
    problem.nodes.push(node(id)); problem.edges.push(edge(`tail-edge-${i}`, previous, id, 1, 1)); previous = id;
  }
  freeze(problem);
  const options = { balance: "lr", maxSearchWork: 1000000 };
  const dirty = solveNetworkSimplex(problem, options), full = solveNetworkSimplex(problem, { ...options, checkpointPolicy: "full" });
  verify(problem, dirty);
  assert.deepEqual(dirty.coordinates, full.coordinates);
  assert.equal(dirty.pivots, full.pivots);
  assert.equal(dirty.stats.balanceMoves, full.stats.balanceMoves);
  assert.ok(dirty.stats.checkpointCopiedCoordinates < full.stats.checkpointCopiedCoordinates);
  assert.ok(dirty.stats.searchWork < full.stats.searchWork);
  assert.equal(dirty.stats.checkpointWork, dirty.stats.checkpointCopiedCoordinates);
  for (let maxSearchWork = 0; maxSearchWork < dirty.stats.searchWork; maxSearchWork++) {
    const stopped = solveNetworkSimplex(problem, { ...options, maxSearchWork });
    verify(problem, stopped);
    assert.ok(stopped.objective >= dirty.objective && stopped.objective <= stopped.stats.initialObjective);
  }
});

test("multiple components, feasible initial coordinates and zero-length SCCs retain their exact constraints", () => {
  const problem = { nodes: [node("a", -10), node("b", -10), node("c", -7), node("isolated", 9), node("x", 20), node("y", 24)],
    edges: [edge("ab", "a", "b", 0, 3), edge("ba", "b", "a", 0, 2), edge("bc", "b", "c", 2, 1), edge("xy", "x", "y", 3, 2)] };
  const result = solveNetworkSimplex(problem);
  const values = verify(problem, result);
  assert.equal(values.get("a"), values.get("b"));
  assert.equal(values.get("isolated"), 0);
  assert.equal(result.stats.zeroLengthSccs, 1);
  assert.equal(result.stats.acyclicFastPath, false);
  assert.equal(result.stats.weakComponents, 3);
  assert.equal(result.stats.usedInitialRanks, true);
  assert.equal(result.objective, 8);
  assert.equal(result.optimal, true);
  const infeasible = structuredClone(problem); infeasible.edges[1].minLen = 1;
  assert.throws(() => solveNetworkSimplex(infeasible), error => error.code === "AIG_NS_INFEASIBLE" && error.diagnostic.edgeId === "ba");
  const badInitial = diamond(); badInitial.nodes.forEach(item => { item.initialRank = 0; });
  const repaired = solveNetworkSimplex(badInitial);
  verify(badInitial, repaired);
  assert.equal(repaired.stats.usedInitialRanks, false);
  assert.equal(repaired.objective, 21);
});

test("canonical IDs make coordinates, pivot counts and work independent of input array permutations", () => {
  const problem = freeze({ ...diamond(), nodes: [...diamond().nodes, node("isolated")] });
  const before = JSON.stringify(problem);
  const first = solveNetworkSimplex(problem);
  const second = solveNetworkSimplex({ nodes: [...problem.nodes].reverse(), edges: [...problem.edges].reverse() });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(problem), before);
});

test("search and pivot quotas return only complete feasible snapshots, even during partial pivots", () => {
  const problem = diamond();
  const full = solveNetworkSimplex(problem, { balance: "none" });
  const initial = solveNetworkSimplex(problem, { maxPivots: 0, balance: "none" });
  verify(problem, initial);
  assert.equal(initial.truncated, true);
  assert.equal(initial.truncationReason, "maxPivots");
  assert.equal(initial.optimal, false);
  let truncated = 0;
  // Sweep every search boundary in this tiny graph: entering-edge scan,
  // partial rank shift, tree/cut rebuild and best-snapshot copying are covered.
  for (let maxSearchWork = 0; maxSearchWork < full.stats.searchWork; maxSearchWork++) {
    const result = solveNetworkSimplex(problem, { balance: "none", maxSearchWork });
    verify(problem, result);
    assert.ok(result.objective <= result.stats.initialObjective);
    assert.ok(result.objective >= full.objective);
    if (result.truncated) {
      truncated++;
      assert.equal(result.truncationReason, "maxSearchWork");
      assert.ok(result.stats.searchWork > maxSearchWork);
    }
  }
  assert.ok(truncated > 10);
  const low = { balance: "none", maxSearchWork: 7 };
  assert.deepEqual(solveNetworkSimplex(problem, low), solveNetworkSimplex({ nodes: [...problem.nodes].reverse(), edges: [...problem.edges].reverse() }, low));
});

test("hard initialization/finalization limits and caller failures are never converted to truncation", () => {
  const problem = diamond();
  assert.throws(() => solveNetworkSimplex(problem, { maxWork: 1, maxSearchWork: 0 }), error => {
    assert.ok(error instanceof NetworkSimplexError);
    assert.equal(error.code, "AIG_NS_WORK_BUDGET");
    assert.equal(error.diagnostic.phase, "normalize");
    return true;
  });
  const stopped = solveNetworkSimplex(problem, { maxSearchWork: 0 });
  assert.throws(() => solveNetworkSimplex(problem, { maxSearchWork: 0, maxWork: stopped.stats.work - 1 }), error => {
    assert.equal(error.code, "AIG_NS_WORK_BUDGET");
    assert.equal(error.diagnostic.phase, "finalize");
    return true;
  });
  const cause = new Error("underlying worker cause"), original = new Error("caller total budget", { cause });
  let ticks = 0;
  assert.throws(() => solveNetworkSimplex(problem, { maxSearchWork: 0, tick: amount => { ticks += amount; if (ticks > 10) throw original; } }), error => error === original && error.cause === cause);
});

test("the owner can reduce search work after initialization while preserving callbacks and feasible snapshots", () => {
  const problem = diamond();
  let callbacks = 0, charged = 0, callbackWork = 0;
  const result = solveNetworkSimplex(problem, { maxSearchWork: 1000, tick: amount => { charged += amount; },
    getSearchWorkLimit: () => { callbacks++; callbackWork = charged; return 0; } });
  verify(problem, result);
  assert.equal(callbacks, 1);
  assert.ok(callbackWork > 0, "Feasible tree initialization precedes the callback");
  assert.equal(callbackWork, result.stats.workByPhase.normalize + result.stats.workByPhase.feasibility + result.stats.workByPhase["tight-tree"]);
  assert.equal(result.stats.searchWorkLimit, 0);
  assert.equal(result.stats.requestedSearchWorkLimit, 1000);
  assert.equal(result.stats.ownerSearchWorkLimit, 0);
  assert.equal(result.truncationReason, "maxSearchWork");
  const capped = solveNetworkSimplex(problem, { maxSearchWork: 3, getSearchWorkLimit: () => 1000 });
  verify(problem, capped);
  assert.equal(capped.stats.searchWorkLimit, 3, "An owner callback cannot increase the requested limit");
  const original = new Error("owner reserve failure", { cause: new Error("original context") });
  assert.throws(() => solveNetworkSimplex(problem, { getSearchWorkLimit: () => { throw original; } }), error => error === original);
  for (const value of [-1, 1.5, NaN, Infinity, undefined]) {
    assert.throws(() => solveNetworkSimplex(problem, { getSearchWorkLimit: () => value }), error => {
      assert.equal(error.code, "AIG_NS_OPTIONS");
      assert.equal(error.diagnostic.key, "getSearchWorkLimit");
      return true;
    });
  }
});

test("invalid identities, constraints, options and unsafe arithmetic fail with diagnostic context", () => {
  const cases = [
    [{ nodes: [node("a"), node("a")], edges: [] }, {}, "AIG_NS_NODE_ID"],
    [{ nodes: [node("a")], edges: [edge("missing", "a", "b", 1, 1)] }, {}, "AIG_NS_MISSING_NODE"],
    [{ nodes: [node("a"), node("b")], edges: [edge("bad", "a", "b", -1, 1)] }, {}, "AIG_NS_CONSTRAINT"],
    [diamond(), { maxPivots: -1 }, "AIG_NS_OPTIONS"],
    [diamond(), { balance: "median" }, "AIG_NS_OPTIONS"],
    [diamond(), { checkpointPolicy: "partial" }, "AIG_NS_OPTIONS"],
    [{ nodes: [node("a"), node("b")], edges: [edge("huge", "a", "b", 2, Number.MAX_SAFE_INTEGER)] }, {}, "AIG_NS_ARITHMETIC"]
  ];
  for (const [problem, options, code] of cases) assert.throws(() => solveNetworkSimplex(problem, options), error => {
    assert.equal(error.code, code); assert.ok(error.diagnostic.phase); assert.equal(error.diagnostic.code, code); return true;
  });
  const empty = solveNetworkSimplex({ nodes: [], edges: [] });
  assert.equal(empty.optimal, true); assert.equal(empty.objective, 0); assert.deepEqual(empty.coordinates, []);
});
