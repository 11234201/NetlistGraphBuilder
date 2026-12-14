import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Inspect private state in an isolated import. No test hooks in the layout
// package, and no instrumented module in the shared unit runner's cache.
async function exerciseTree() {
  const { default: assert } = await import("node:assert/strict");
  const { registerHooks } = await import("node:module");
  const { optimizeRanks: baseline } = await import("./tests/reference/elk_native/p2_simplex_indexed_state_baseline.js");
  const hooks = registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith("/network_simplex.js")) return module;
    let source = String(module.source);
    function replace(anchor, replacement) {
      assert.equal(source.split(anchor).length, 2, "missing or ambiguous hook: " + anchor);
      source = source.replace(anchor, replacement);
    }
    // Override only the cost decision. Keep the actual eligibility and
    // numeric guards, and count reads in the two real search loops.
    const policy = "function shouldUseAdjacency(degree, edgeCount) {";
    replace(policy, policy + `
      const forced = globalThis.selectPath(degree, edgeCount);
      if (forced !== undefined) return forced;`);
    const adjacent = "const edge = edges[ordinals[i]];";
    replace(adjacent, adjacent + " globalThis.reads.adjacent.push([id, edge.id]);");
    const scan = "if (!state.inHead(edge.sourceNodeId, leaving) || state.inHead(edge.targetNodeId, leaving)) continue;";
    replace(scan, "globalThis.reads.scan.push(edge.id); " + scan);
    const result = "if (!entering) throw new PhaseError('p2', 'negative-cut";
    replace(result, "globalThis.checkEntering(reduced.edges, leaving, ranks, entering, minimum); " + result);
    const shift = "shiftRanks(state, leaving, ranks, reduced.ids, minimum, translate);";
    replace(shift, "globalThis.trackShift(ranks, () => { " + shift + " });");
    const pivot = "pivots.push({ leaveEdgeId:";
    replace(pivot, "globalThis.checkShift(reduced, ranks, minimum, translate); " + pivot);
    replace("return { incremental, markCut, inHead, cutValue, rebuild, smallSide };", `
      return globalThis.checkTree({
        incremental, markCut, inHead, cutValue, rebuild, smallSide, parent, parentEdge, childByEdge, size, divergence,
        wrapOnNextCut() { stamp = -0x80000000; },
        neighbors(id) {
          if (!links) return incident[id];
          const list = [];
          for (let arc = links.first[id]; arc !== -1; arc = links.next[arc]) {
            if (list.length >= ids.length) throw new Error("cyclic tree adjacency");
            list.push(edges[arc >>> 1]);
          }
          return list;
        }
      }, ids, tree, baseDivergence, edges);`);
    return { ...module, source };
  } });
  const { optimizeRanks } = await import("./src/layout/anchor_layered/network_simplex.js");
  hooks.deregister();

  const other = (edge, id) => edge.sourceNodeId === id ? edge.targetNodeId : edge.sourceNodeId;
  // Rebuild solely from the ordered live edges, starting at the original root.
  // Visiting siblings last to first reproduces the old reverse DFS additions,
  // including their rounding and the sign of a cut with zero flow.
  function verify(state, ids, tree, base) {
    const incident = new Map(ids.map(id => [id, []]));
    for (const edge of tree.values()) {
      incident.get(edge.sourceNodeId).push(edge);
      incident.get(edge.targetNodeId).push(edge);
    }
    const cuts = new Map(), visited = new Set();
    function walk(id, parent, via) {
      assert.ok(!visited.has(id), "cycle in live edges");
      visited.add(id);
      assert.equal(state.parent[id], parent);
      assert.equal(state.parentEdge[id], via);
      const expected = incident.get(id), actual = state.neighbors(id);
      assert.equal(actual.length, expected.length);
      for (let i = 0; i < expected.length; i++) assert.equal(actual[i], expected[i]);
      let size = 1, flow = base.get(id);
      for (const edge of [...expected].reverse()) {
        if (edge === via) continue;
        const child = walk(other(edge, id), id, edge);
        size += child.size;
        flow += child.flow;
      }
      assert.equal(state.size[id], size);
      assert.equal(state.divergence[id], flow);
      if (via) {
        assert.equal(state.childByEdge[via.id], id);
        const cut = via.targetNodeId === id ? flow : -flow;
        assert.equal(state.cutValue(via), cut);
        cuts.set(via, cut);
      }
      return { size, flow };
    }
    walk(ids[0], -2);
    assert.equal(visited.size, ids.length);
    return { incident, first: [...tree.values()].find(edge => cuts.get(edge) < -1e-10) };
  }

  let expectIncremental, checked, cancel, invalidOrdinal, force, expectedAuto, injectNegative;
  let cut, referenceRanks, searched, shifted;
  globalThis.selectPath = (degree, edgeCount) => {
    assert.ok(expectIncremental, "a conservative tree cannot use the compact search");
    assert.equal(cut.policy, undefined);
    cut.policy = { degree, edgeCount };
    return force;
  };
  globalThis.checkEntering = (edges, leaving, ranks, entering, minimum) => {
    assert.equal(cut.leaving, leaving);
    // Replay the original head shifts from the first feasible tree. Compare
    // differences so an equivalent global translation cannot affect this check.
    referenceRanks ??= new Map(ranks);
    const incident = [];
    let best = null, slack = Infinity;
    for (const edge of edges) {
      const { sourceNodeId: a, targetNodeId: b, id } = edge;
      if (cut.small.has(a)) incident.push([a, id]);
      if (cut.small.has(b)) incident.push([b, id]);
      const span = referenceRanks.get(b) - referenceRanks.get(a);
      assert.equal(ranks.get(b) - ranks.get(a), span);
      const value = span - edge.minimumLength;
      assert.ok(value >= 0);
      if (cut.head.has(a) && !cut.head.has(b) && value < slack) {
        best = edge;
        slack = value;
      }
    }
    assert.equal(entering, best);
    assert.equal(minimum, slack);
    if (best) for (const id of cut.head) referenceRanks.set(id, referenceRanks.get(id) + slack);
    const { adjacent, scan } = globalThis.reads;
    const usedAdjacency = adjacent.length > 0;
    if (expectIncremental) {
      assert.deepEqual(cut.policy, { degree: incident.length, edgeCount: edges.length });
      if ((force ?? expectedAuto) !== undefined) assert.equal(usedAdjacency, force ?? expectedAuto);
    } else assert.equal(usedAdjacency, false);
    assert.deepEqual(scan, usedAdjacency ? [] : edges.map(edge => edge.id));
    // Group by endpoint while preserving its original edge order, including
    // both reads of an internal edge. Vertex discovery order may differ.
    const byVertex = ([a], [b]) => a - b;
    assert.deepEqual(adjacent.sort(byVertex), usedAdjacency ? incident.sort(byVertex) : []);
    searched++;
  };
  globalThis.trackShift = (ranks, shift) => {
    const set = ranks.set;
    cut.writes = [];
    ranks.set = function(id, value) {
      cut.writes.push({ id, delta: value - this.get(id) });
      return set.call(this, id, value);
    };
    try { shift(); }
    finally { delete ranks.set; }
  };
  globalThis.checkShift = ({ ids, edges }, ranks, minimum, translate) => {
    // All lengths here are small. The fractional and excessive weight cases
    // must still use the full head, even if a shorter tail is available.
    assert.equal(translate, expectIncremental);
    const changed = minimum === 0 ? new Set() : translate ? cut.small : cut.head;
    assert.equal(cut.writes.length, changed.size);
    assert.deepEqual(new Set(cut.writes.map(write => write.id)), changed);
    for (const { id, delta } of cut.writes) assert.equal(delta, cut.head.has(id) ? minimum : -minimum);
    // Check here, before the next tree exchange or final balancing can
    // hide a discrepancy on the last pivot.
    const normalized = values => {
      const low = Math.min(...values.values());
      return ids.map(id => values.get(id) - low);
    };
    assert.deepEqual(normalized(ranks), normalized(referenceRanks));
    for (const { sourceNodeId, targetNodeId, minimumLength } of edges) {
      const slack = values => values.get(targetNodeId) - values.get(sourceNodeId) - minimumLength;
      assert.equal(slack(ranks), slack(referenceRanks));
    }
    shifted++;
  };
  globalThis.checkTree = (state, ids, tree, base, edges) => {
    assert.equal(state.incremental, expectIncremental);
    const live = new Map(tree);
    let ref = verify(state, ids, live, base);
    referenceRanks = undefined;
    searched = shifted = 0;
    return { ...state, cutValue(edge) {
      return injectNegative && edge === edges[0] ? -1 : state.cutValue(edge);
    }, markCut(leaving) {
      assert.equal(leaving, injectNegative ? edges[0] : ref.first);
      if (checked === 1 && state.incremental) state.wrapOnNextCut();
      state.markCut(leaving);
      // Remove the edge conceptually, then flood from its target. This checks
      // the marked complement as well as a small side containing the root.
      const head = new Set([leaving.targetNodeId]);
      for (const id of head) {
        for (const edge of ref.incident.get(id)) if (edge !== leaving) head.add(other(edge, id));
      }
      for (const id of ids) assert.equal(state.inHead(id, leaving), head.has(id));
      const smallHead = head.size * 2 === ids.length ? !head.has(ids[0]) : head.size * 2 < ids.length;
      const small = new Set(ids.filter(id => head.has(id) === smallHead));
      cut = { leaving, head, small };
      globalThis.reads = { adjacent: [], scan: [] };
      if (state.incremental) {
        const marked = state.smallSide();
        assert.equal(marked.head, smallHead);
        assert.equal(marked.ids.length, small.size);
        assert.deepEqual(new Set(marked.ids), small);
      }
    }, rebuild(leaving, entering, rechecks) {
      assert.equal(leaving, ref.first);
      if (invalidOrdinal !== undefined) {
        const invalid = edges[invalidOrdinal];
        assert.ok(!live.has(invalid.id));
        tree.delete(entering.id);
        tree.set(invalid.id, invalid);
        state.rebuild(leaving, invalid, rechecks);
        assert.fail("accepted an entering edge on one side of the cut");
      }
      assert.ok(live.delete(leaving.id));
      assert.ok(!live.has(entering.id));
      live.set(entering.id, entering);
      assert.deepEqual([...tree.keys()], [...live.keys()]);
      state.rebuild(leaving, entering, rechecks);
      if (state.incremental) {
        assert.throws(() => state.inHead(ids[0], leaving), { code: "stale-tree-cut" });
      }
      ref = verify(state, ids, live, base);
      checked++;
      cancel?.abort();
    } };
  };

  function check(ids, edges, incremental, { abort = false, auto } = {}) {
    const options = { thoroughness: 2, balanceLayers: true };
    const expected = baseline(ids, edges, options);
    expectIncremental = incremental;
    expectedAuto = auto;
    for (force of [true, false, undefined]) {
      for (const [nodes, links] of [[ids, edges], [[...ids].reverse(), [...edges].reverse()]]) {
        checked = 0;
        cancel = abort ? new AbortController() : null;
        const run = () => optimizeRanks(nodes, links, options, [], { signal: cancel?.signal });
        if (abort) {
          assert.throws(run, { name: "AbortError" });
          assert.equal(checked, 1);
        } else {
          const actual = run();
          assert.deepEqual(actual, expected);
          assert.deepEqual([...actual.ranks], [...expected.ranks]);
          assert.equal(checked, expected.evidence.pivotCount);
        }
        assert.equal(searched, checked);
        assert.equal(shifted, checked);
      }
    }
    return expected.evidence;
  }
  const edge = (id, sourceNodeId, targetNodeId, weight = 1, minimumLength = 1) =>
    ({ id, sourceNodeId, targetNodeId, weight, minimumLength });
  const fork = weight => [edge("0", "a", "b"), edge("1", "c", "b"),
    edge("2", "c", "d"), edge("3", "a", "d", weight)];
  const ids = [..."abcd"];
  assert.ok(check(ids, fork(1), true).cutValues.some(entry => Object.is(entry.cutValue, -0)));
  assert.equal(check(ids, fork(1 + 0.5e-10), false).pivotCount, 0);
  assert.equal(check(ids, fork(1 + 1.5e-10), false).pivotCount, 1);
  assert.equal(check(ids, fork(Number.MAX_SAFE_INTEGER), false).pivotCount, 1);
  // Cutting c -> b splits {a,b} from {c,d}. Inject a parallel edge
  // inside one side. The original DFS only sees cycles reachable from a.
  for (const [ordinal, code] of [[4, "tree-cycle"], [5, "tree-not-spanning"]]) {
    invalidOrdinal = ordinal;
    for (const weight of [4.5, 4]) {
      expectIncremental = Number.isInteger(weight);
      const edges = [...fork(weight), edge("4", "a", "b"), edge("5", "c", "d")];
      assert.throws(() => optimizeRanks(ids, edges, { thoroughness: 1 }), {
        code, diagnostic: { phase: "p2", invariant: code, entityIds: [], detail: "" }
      });
    }
  }
  invalidOrdinal = undefined;
  // Peel leaves between core ordinals. Equal sides must mark the child side.
  const leaves = Array.from({ length: 36 }, (_, i) => "b" + i);
  const sparse = [...fork(4), edge("4", "a", "d", 4), ...leaves.map(id => edge("0" + id, "a", id))];
  assert.equal(check([...ids, ...leaves], sparse, true).zeroShiftCount, 1);
  // The small head is c,e,f. At c, cb (5) has zero slack. The later
  // visit to e must still find ea (4), even with gaps in both ID spaces.
  const gaps = leaves.slice(0, 34);
  const tied = check([..."abcdef", ...gaps], [
    edge("0", "b", "a"), edge("1", "d", "b", 1, 2), edge("2", "d", "c"), edge("3", "c", "e"),
    edge("4", "e", "a"), edge("5", "c", "b"), edge("6", "c", "f"), edge("7", "c", "f"),
    ...gaps.map(id => edge("0" + id, "a", id))
  ], true);
  assert.equal(tied.peeledNodeIds.length, 34);
  assert.deepEqual(tied.pivots, [{ leaveEdgeId: "2", enterEdgeId: "4", cutValue: -1, shift: 0 }]);
  assert.deepEqual(tied.treeEdges, ["0", "1", "3", "6", "4"]);

  // A single marked vertex c accounts for 33 of the 41 edges. The
  // automatic choice must avoid enumerating that hub before a full scan.
  const sinks = Array.from({ length: 8 }, (_, i) => "d" + i);
  const star = check(["a", "c", ...sinks], [
    edge("0", "a", "c"), ...sinks.map((id, i) => edge("1" + i, "a", id, 32, 3)),
    ...sinks.flatMap((id, i) => Array.from({ length: 4 }, (_, j) => edge("2" + i + j, "c", id)))
  ], true, { auto: false });
  assert.deepEqual(star.pivots, [{ leaveEdgeId: "0", enterEdgeId: "200", cutValue: -31, shift: 1 }]);

  // A negative cut without a reverse arc is impossible in exact arithmetic.
  // Inject only the cut sign to exercise both searches and the outer ID mapping.
  injectNegative = true;
  for (const weight of [1, 0.5]) {
    expectIncremental = Number.isInteger(weight);
    for (force of [true, false]) {
      assert.throws(() => optimizeRanks(["b", "a"], [edge("outer", "a", "b", weight)], { thoroughness: 1 }), {
        code: "negative-cut-without-entering-edge",
        diagnostic: { phase: "p2", invariant: "negative-cut-without-entering-edge", entityIds: ["outer"], detail: "" }
      });
      assert.equal(searched, 1);
    }
  }
  injectNegative = false;
  const complement = [edge("0", "a", "b"), edge("1", "b", "c"), edge("2", "c", "d", 1, 3),
    edge("3", "b", "e"), edge("4", "e", "d", 8), ...[..."fghi"].map(id => edge(id, "e", id))];
  assert.equal(check([..."abcdefghi"], complement, true).pivotCount, 1);
  // The cut leaves a,b,e,f,g in the head and c,d in the tail. The exact
  // exchange writes -2 on c,d only. The other cases must add 2 to five ranks.
  for (const weight of [1, 0.5, Number.MAX_SAFE_INTEGER]) {
    const tail = check([..."abcdefg"], [
      edge("0", "a", "b", weight), edge("1", "c", "b"), edge("2", "c", "d", 1, 3),
      edge("3", "a", "d", 8), ...[..."efg"].map(id => edge(id, "b", id))
    ], weight === 1);
    assert.deepEqual(tail.pivots, [{ leaveEdgeId: "1", enterEdgeId: "3", cutValue: -7, shift: 2 }]);
  }

  // Repeated detach/append at a hub, with both zero and nonzero shifts.
  const nodes = ["a"], links = [];
  for (let i = 0; i < 10; i++) {
    const b = "b" + i, c = "c" + i, d = "d" + i;
    nodes.push(b, c, d);
    links.push(edge("0" + i, "a", b));
    if (i % 2) links.push(edge("1" + i, b, d, 1, 3), edge("2" + i, "a", c), edge("3" + i, c, d, 8));
    else links.push(edge("1" + i, c, b), edge("2" + i, c, d), edge("3" + i, "a", d, 8));
  }
  const repeated = check(nodes, links, true, { auto: true });
  assert.equal(repeated.pivotCount, 10);
  assert.equal(repeated.zeroShiftCount, 5);
  check(nodes, links, true, { abort: true });

  let seed = 12013;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  // Keep the original small cases and exercise the same live-tree oracle
  // when the pivot budget fits inside the tree and prefix tracking is active.
  for (let trial = 0; trial < 14; trial++) {
    const nodes = Array.from({ length: trial < 12 ? 28 : 96 }, (_, i) => "n" + i);
    const edges = [], integral = trial % 3 !== 0;
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      if (i && random() % 6) continue;
      const weight = (1 + random() % 8) * (integral ? 1 : 0.1);
      edges.push(edge("e" + edges.length, nodes[i], nodes[j], weight, 1 + random() % 3));
    }
    check(nodes, edges, integral);
  }
}

test("simplex maintains every live cut, ordered adjacency and old-tree membership across exchanges", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", "await (" + exerciseTree + ")()"],
    { cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
