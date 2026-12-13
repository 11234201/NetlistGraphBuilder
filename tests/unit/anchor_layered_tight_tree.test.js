import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Expose the private growth routines only in a disposable module cache.
async function exerciseGrowth() {
  const { default: assert } = await import("node:assert/strict");
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({ load(url, context, next) {
    const module = next(url, context);
    const old = url.endsWith("/p2_simplex_indexed_state_baseline.js");
    if (!old && !url.endsWith("/network_simplex.js")) return module;
    let source = String(module.source);
    function replace(anchor, code) {
      assert.equal(source.split(anchor).length, 2, "missing or ambiguous hook: " + anchor);
      source = source.replace(anchor, code);
    }
    for (const name of ["initialRanks", "growTightTree", "peelSubtrees"]) {
      const anchor = "function " + name + "(";
      replace(anchor, "export " + anchor);
    }
    const shift = "const shift = " + (old ? "reached.has(entering.sourceNodeId)" : "reached[entering.sourceNodeId] === 1")
      + " ? minimum : -minimum;";
    replace(shift, shift + (old
      ? " globalThis.observe(ids.filter(id => reached.has(id)), entering.id, minimum, shift);"
      : " globalThis.observe(ids.filter(id => reached[id]), entering.id, minimum, shift, boundary);"));
    if (!old) {
      const extend = "extendTightReach(incident, ranks, reached, discoveryOrder, boundary);";
      replace(extend, extend + " globalThis.extended(boundary, discoveryOrder);");
    }
    return { ...module, source };
  } });
  const reference = await import("./tests/reference/elk_native/p2_simplex_indexed_state_baseline.js");
  const current = await import("./src/layout/anchor_layered/network_simplex.js");
  hooks.deregister();

  const edge = (id, sourceNodeId, targetNodeId, minimumLength = 1) =>
    Object.freeze({ id, sourceNodeId, targetNodeId, minimumLength, weight: 1 });
  const ordinal = (a, b) => a - b;
  function run(engine, ids, edges, initial, length, cancelAt = Infinity) {
    let extensions = 0, checks = 0;
    const trace = [], ranks = new Map(initial);
    const signal = { get aborted() { return ++checks >= cancelAt; } };
    globalThis.observe = (reached, entering, minimum, shift, boundary) => {
      trace.push({ reached, entering, minimum, shift });
      if (boundary) {
        const members = new Set(reached);
        const crossing = edges.filter(e => members.has(e.sourceNodeId) !== members.has(e.targetNodeId));
        assert.deepEqual(boundary.map(e => e.id).sort(ordinal), crossing.map(e => e.id));
      }
    };
    globalThis.extended = (boundary, discovery) => {
      extensions++;
      assert.equal(new Set(discovery).size, discovery.length);
      assert.equal(new Set(boundary).size, boundary.length);
      assert.ok(boundary.length <= edges.length);
    };
    let tree, failure;
    try { tree = [...engine.growTightTree(ids, edges, ranks, signal, length).keys()]; }
    catch (error) {
      if (!["AbortError", "AnchorLayeredPhaseError"].includes(error.name)) throw error;
      failure = { name: error.name, code: error.code, message: error.message, diagnostic: error.diagnostic };
    }
    // Later public calls intern new ordinals and must not reuse this trace.
    globalThis.observe = globalThis.extended = () => {};
    if (engine === current) {
      const incremental = Number.isSafeInteger(3 * length);
      const unfinished = failure?.name === "AbortError" && trace.length > 0;
      assert.equal(extensions, incremental ? trace.length - Number(unfinished) : 0);
    }
    return { trace, tree, ranks: [...ranks], checks, failure };
  }

  function compare(ids, edges, cancelAt) {
    const initial = reference.initialRanks(ids, edges);
    const { ranks, coreLength } = current.initialRanks(ids, edges, ids.at(-1) + 1);
    assert.deepEqual([...ranks], [...initial]);
    assert.equal(coreLength, edges.reduce((total, e) => total + e.minimumLength, 0));
    const expected = run(reference, ids, edges, initial, Infinity, cancelAt);
    for (const length of [coreLength, Infinity]) {
      assert.deepEqual(run(current, ids, edges, initial, length, cancelAt), expected);
    }
    return expected;
  }

  // Equal minima in opposite directions. The first edge determines the
  // sign, then the remaining crossing must be measured at its new slack.
  const ids = [0, 1, 2, 3, 4];
  for (const incomingFirst of [true, false]) {
    const edges = [incomingFirst ? edge(0, 2, 1) : edge(0, 0, 4),
      incomingFirst ? edge(1, 0, 4) : edge(1, 2, 1), edge(2, 0, 1, 2), edge(3, 3, 4, 2)];
    const result = compare(ids, edges);
    assert.deepEqual(result.trace, [
      { reached: [0, 1], entering: 0, minimum: 1, shift: incomingFirst ? -1 : 1 },
      { reached: incomingFirst ? [0, 1, 2] : [0, 1, 3, 4], entering: 1, minimum: 2, shift: incomingFirst ? 2 : -2 }
    ]);
    assert.deepEqual(result.tree, incomingFirst ? [1, 3, 2, 0] : [0, 3, 2, 1]);
    for (const point of [1, 2, 3]) assert.equal(compare(ids, edges, point).failure.name, "AbortError");
  }

  // Two new tight chords displace the initial DFS edge 13. Parallel edges
  // and gaps in the original ordinals must not change the final DFS order.
  const chords = compare([0, 2, 8, 11], [edge(4, 0, 11, 2), edge(9, 2, 11), edge(13, 0, 2),
    edge(35, 8, 11, 3), edge(107, 0, 11, 2)]);
  assert.deepEqual(chords.trace, [{ reached: [0, 2], entering: 4, minimum: 1, shift: 1 }]);
  assert.deepEqual(chords.tree, [4, 9, 35]);
  assert.deepEqual(chords.ranks, [[0, 1], [2, 2], [8, 0], [11, 3]]);

  // After taking 2, edge 0 joins the frontier behind 1 with equal slack.
  const later = compare([0, 1, 2, 3, 4, 5, 6], [edge(0, 1, 4, 3), edge(1, 0, 6), edge(2, 0, 2),
    edge(3, 1, 2, 2), edge(4, 3, 4, 4), edge(5, 5, 6, 3)]);
  assert.deepEqual(later.trace.map(step => step.entering), [2, 0]);

  const disconnected = compare(ids, [edge(0, 0, 1, 3), edge(1, 2, 1), edge(2, 3, 4)]);
  assert.equal(disconnected.trace.length, 1);
  assert.equal(disconnected.failure.code, "disconnected-tight-tree");
  assert.deepEqual(compare([0], []).tree, []);
  const leaves = Array.from({ length: 40 }, (_, i) => i);
  const star = leaves.slice(0, -1).map(id => edge(id, id, 39));
  const core = current.peelSubtrees(leaves, star);
  assert.deepEqual(core.ids, [39]);
  assert.deepEqual(core.peeled, reference.peelSubtrees(leaves, star).peeled);
  assert.deepEqual(compare(core.ids, core.edges).tree, []);

  // Individually safe lengths alone cannot authorize reordered tight growth.
  const wide = compare([0, 1, 2], [edge(0, 0, 1, 2 ** 52), edge(1, 2, 1)]);
  assert.equal(wide.trace[0].shift, 1 - 2 ** 52);

  // A shift by one is lost at this magnitude. Exercise the original
  // bounded no-progress failure with an explicitly unsafe starting rank.
  const large = new Map([[0, 2 ** 53], [1, 2 ** 53 + 2]]);
  const stalled = run(reference, [0, 1], [edge(0, 0, 1)], large, Infinity);
  assert.equal(stalled.failure.code, "tight-tree-progress");
  assert.equal(stalled.trace.length, 2);
  assert.deepEqual(run(current, [0, 1], [edge(0, 0, 1)], large, Infinity), stalled);

  let seed = 1349;
  function random(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  }
  let longest = 0;
  for (let trial = 0; trial < 32; trial++) {
    const nodes = Array.from({ length: 10 + random(18) }, (_, i) => i * 2 + 1);
    const order = [...nodes], edges = [];
    for (let i = order.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (let i = 0; i < order.length; i++) for (let j = i + 1; j < order.length; j++) {
      if (j === order.length - 1 || random(12) === 0) {
        edges.push(edge(edges.length * 3, order[i], order[j], 1 + random(12)));
      }
    }
    const result = compare(nodes, edges);
    assert.equal(result.tree.length, nodes.length - 1);
    longest = Math.max(longest, result.trace.length);
    const options = { thoroughness: 1, balanceLayers: true };
    assert.deepEqual(current.optimizeRanks(nodes.toReversed(), edges.toReversed(), options),
      reference.optimizeRanks(nodes, edges, options));
  }
  assert.ok(longest >= 5);
}

test("tight-tree growth matches each old cut, signed shift, final DFS and cancellation", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "await (" + exerciseGrowth + ")()"],
    { cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
