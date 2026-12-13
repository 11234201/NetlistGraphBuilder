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
    const source = String(module.source);
    const anchor = "return { incremental, markCut, inHead, cutValue, rebuild };";
    assert.equal(source.split(anchor).length, 2, "missing or ambiguous tree state");
    return { ...module, source: source.replace(anchor, `
      return globalThis.checkTree({
        incremental, markCut, inHead, cutValue, rebuild, parent, parentEdge, childByEdge, size, divergence, order,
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
      }, ids, tree, baseDivergence, edges);`) };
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

  let expectIncremental, checked, cancel, invalidOrdinal;
  globalThis.checkTree = (state, ids, tree, base, edges) => {
    assert.equal(state.incremental, expectIncremental);
    const live = new Map(tree);
    let ref = verify(state, ids, live, base);
    return { ...state, markCut(leaving) {
      assert.equal(leaving, ref.first);
      if (checked === 1 && state.incremental) state.wrapOnNextCut();
      state.markCut(leaving);
      // Remove the edge conceptually, then flood from its target. This checks
      // the marked complement as well as a small side containing the root.
      const head = new Set([leaving.targetNodeId]);
      for (const id of head) {
        for (const edge of ref.incident.get(id)) if (edge !== leaving) head.add(other(edge, id));
      }
      for (const id of ids) assert.equal(state.inHead(id, leaving), head.has(id));
      if (state.incremental) {
        const smallHead = head.size * 2 === ids.length ? !head.has(ids[0]) : head.size * 2 < ids.length;
        const small = ids.filter(id => head.has(id) === smallHead);
        assert.equal(state.order.length, small.length);
        assert.deepEqual(new Set(state.order), new Set(small));
      }
    }, rebuild(leaving, entering) {
      assert.equal(leaving, ref.first);
      if (invalidOrdinal !== undefined) {
        const invalid = edges[invalidOrdinal];
        assert.ok(!live.has(invalid.id));
        tree.delete(entering.id);
        tree.set(invalid.id, invalid);
        state.rebuild(leaving, invalid);
        assert.fail("accepted an entering edge on one side of the cut");
      }
      assert.ok(live.delete(leaving.id));
      assert.ok(!live.has(entering.id));
      live.set(entering.id, entering);
      assert.deepEqual([...tree.keys()], [...live.keys()]);
      state.rebuild(leaving, entering);
      if (state.incremental) {
        assert.throws(() => state.inHead(ids[0], leaving), { code: "stale-tree-cut" });
      }
      ref = verify(state, ids, live, base);
      checked++;
      cancel?.abort();
    } };
  };

  function check(ids, edges, incremental, abort = false) {
    const options = { thoroughness: 2, balanceLayers: true };
    const expected = baseline(ids, edges, options);
    expectIncremental = incremental;
    for (const [nodes, links] of [[ids, edges], [[...ids].reverse(), [...edges].reverse()]]) {
      checked = 0;
      cancel = abort ? new AbortController() : null;
      const run = () => optimizeRanks(nodes, links, options, [], { signal: cancel?.signal });
      if (abort) {
        assert.throws(run, { name: "AbortError" });
        assert.equal(checked, 1);
      } else {
        assert.deepEqual(run(), expected);
        assert.equal(checked, expected.evidence.pivotCount);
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
  const complement = [edge("0", "a", "b"), edge("1", "b", "c"), edge("2", "c", "d", 1, 3),
    edge("3", "b", "e"), edge("4", "e", "d", 8), ...[..."fghi"].map(id => edge(id, "e", id))];
  assert.equal(check([..."abcdefghi"], complement, true).pivotCount, 1);

  // Repeated detach/append at a hub, with both zero and nonzero shifts.
  const nodes = ["a"], links = [];
  for (let i = 0; i < 10; i++) {
    const b = "b" + i, c = "c" + i, d = "d" + i;
    nodes.push(b, c, d);
    links.push(edge("0" + i, "a", b));
    if (i % 2) links.push(edge("1" + i, b, d, 1, 3), edge("2" + i, "a", c), edge("3" + i, c, d, 8));
    else links.push(edge("1" + i, c, b), edge("2" + i, c, d), edge("3" + i, "a", d, 8));
  }
  const repeated = check(nodes, links, true);
  assert.equal(repeated.pivotCount, 10);
  assert.equal(repeated.zeroShiftCount, 5);
  check(nodes, links, true, true);

  let seed = 12013;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let trial = 0; trial < 12; trial++) {
    const nodes = Array.from({ length: 28 }, (_, i) => "n" + i);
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
