import assert from "node:assert/strict";
import test from "node:test";
import { layoutGraph } from "../../src/layout/anchor_layered/anchor.js";
import { createCanonicalGraph } from "../../src/layout/anchor_layered/ir.js";
import { componentInputs, componentView } from "../../src/layout/anchor_layered/component_views.js";
import { connectedComponents } from "../../src/layout/anchor_layered/components.js";
import { withStructuralOrdering, normalizeAnchorProfile } from "../../src/layout/anchor_layered/anchor_profile.js";

function cell(id) {
  return { id, width: 40, height: 30, portConstraints: "FIXED_ORDER",
    displayName: "display/" + id,
    ports: [{ id: id + "/W", side: "WEST", x: 0, y: 10, order: 7 },
      { id: id + "/E", side: "EAST", x: 40, y: 10 }] };
}

function connect(from, to) {
  const id = from + " -> " + to;
  return { id, physicalNetId: id, sourcePortId: from + "/E", targetPortId: to + "/W" };
}

test("local P0 shares immutable records and reconstructs interleaved nets and reordered chains", () => {
  const edge = (from, to, id) => ({ ...connect(from, to), id, physicalNetId: "shared" });
  const graph = createCanonicalGraph({
    nodes: ["a","b","c","d","x","y"].map(cell),
    edges: [edge("a","b","4"),edge("a","a","2"),edge("b","c","1"),edge("c","d","3"),
      edge("x","y","5"),edge("x","x","0")],
    orderChains: [["x","a","b"],["c","d","y"]]
  });
  const groups = componentInputs(graph, connectedComponents(graph.nodes, graph.edges));
  assert.equal(groups.length, 2);
  const [big, small] = groups.map(group => componentView(group, graph));
  assert.deepEqual(big.orderChains, [["a","b"], ["c","d"]]);
  assert.equal(small.orderChains, undefined);
  assert.deepEqual(big.physicalNets[0].edgeIds, ["1","2","3","4"]);
  assert.deepEqual(small.physicalNets[0].edgeIds, ["0","5"]);
  assert.equal(big.nodes[0], graph.nodes[0]);
  assert.equal(big.edges[0], graph.edges[0]);
  assert.equal(small.selfLoops[0], graph.selfLoops[0]);
  assert.equal(big.nodes[0].ports[0], graph.nodes[0].ports[0]);
  assert.deepEqual(big, createCanonicalGraph({ nodes: ["d","c","b","a"].map(cell),
    edges: [...big.edges, ...big.selfLoops], orderChains: [["c","d"],["a","b"]] }));
  assert.throws(() => componentView({ ...groups[0], edges: [...big.edges, ...small.edges],
    orderChains: [] }, graph), { code: "missing-endpoint-port" });
  assert.throws(() => componentView(groups[0], graph, AbortSignal.abort()), { name: "AbortError" });
});

test("single and disconnected P0 observations retain independent input, profile and ordering identities", async () => {
  const name = "c\"\\路径".repeat(64);
  const groups = [
    { nodes: ["a", "b"].map(cell), edges: [connect("a", "b")], orderChains: [["b", "a"]] },
    { nodes: [cell(name)], edges: [connect(name, name)] },
    { nodes: [cell("z")], edges: [] }
  ];
  const whole = { nodes: groups.flatMap(group => group.nodes).reverse(),
    edges: groups.flatMap(group => group.edges).reverse(), orderChains: [["b", name, "a"]] };
  for (const graph of [whole, ...groups, { nodes: [], edges: [] }]) {
    const expected = await layoutGraph(graph);
    const input = structuredClone(graph);
    const snapshots = [];
    const output = await layoutGraph(input, {
      onProgress() { input.edges.length = 0; },
      async onPhase(phase) {
        if (phase.phase === "p0") snapshots.push(phase);
        input.nodes.length = 0;
        await Promise.resolve();
      }
    });
    assert.deepEqual(output, expected);
    assert.equal(output.inputDigest, createCanonicalGraph(graph).inputDigest);
    assert.deepEqual(output.phaseData.profile, normalizeAnchorProfile(graph));
    const parts = graph === whole ? groups : graph.nodes.length ? [graph] : [];
    assert.deepEqual(snapshots, parts.map(part => withStructuralOrdering(createCanonicalGraph(part))));
    assert.ok(snapshots.every(part => Object.isFrozen(part) && Object.isFrozen(part.nodes[0].ports[0])));
  }
});

test("disconnected P0 keeps error and cancellation boundaries across isolated components", async () => {
  const graph = { nodes: Array.from({ length: 128 }, (_, i) => cell(String(i))), edges: [] };
  const expected = await layoutGraph(graph);
  assert.deepEqual(await layoutGraph({ ...graph, nodes: graph.nodes.toReversed() }), expected);
  const controller = new AbortController();
  const ids = [];
  await assert.rejects(layoutGraph(graph, {
    signal: controller.signal,
    onPhase(phase, id) {
      if (phase.phase !== "p0") return;
      ids.push(id);
      if (ids.length === 2) controller.abort();
    }
  }), { name: "AbortError" });
  assert.deepEqual(ids, ["0", "1"]);
  let seen = false;
  await assert.rejects(layoutGraph({ ...graph, nodes: [...graph.nodes, cell("0")] },
    { onPhase() { seen = true; } }), { code: "duplicate-node-id" });
  assert.equal(seen, false);
});
