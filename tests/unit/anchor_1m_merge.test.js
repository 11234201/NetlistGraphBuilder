import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Keep the hook and its collector out of the shared runner's module cache.
async function exerciseMerge() {
  const { createHash } = await import("node:crypto");
  const { default: assert } = await import("node:assert/strict");
  const { registerHooks } = await import("node:module");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const { createCanonicalGraph } = await import("./src/layout/anchor_layered/ir.js");
  const { orientGraph } = await import("./src/layout/anchor_layered/p1_orientation.js");
  const { assignLayers } = await import("./src/layout/anchor_layered/p2_layering.js");
  const { buildProperGraph } = await import("./src/layout/anchor_layered/proper_graph.js");
  const path = "./src/layout/anchor_layered/hyperedge_merge.js";
  const { mergeHyperedgeDummies: plain } = await import(path);
  const stages = [];
  const details = globalThis.__anchor1mDetails = createDetails(undefined, {
    onStage(name, progress) {
      assert.equal(name, "mergeHyperedgeDummies");
      stages.push(progress);
    }
  });
  const hooks = registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith("/hyperedge_merge.js?probe")) return module;
    const source = instrumentDetails("hyperedge_merge.js", String(module.source).replaceAll("\r\n", "\n"));
    return { ...module, source };
  } });
  const { mergeHyperedgeDummies: measured } = await import(path + "?probe");
  hooks.deregister();

  function fan(lengths, { separatePort = false, separateNet = false } = {}) {
    const port = (id, east) => ({ id, side: east ? "EAST" : "WEST", x: east ? 40 : 0, y: 10 });
    const nodes = [{ id: "s", width: 40, height: 20, ports: [port("out", true)] }];
    if (separatePort) nodes[0].ports.push(port("other", true));
    const edges = lengths.map((minimumLength, i) => {
      // A one-layer branch ends at an inverted terminal beside the longer span dummies.
      nodes.push({ id: "z" + i, width: 40, height: 20, ports: [port("in" + i, minimumLength === 1)] });
      return { id: "e" + i, minimumLength, targetPortId: "in" + i,
        sourcePortId: separatePort && i ? "other" : "out", physicalNetId: separateNet && i ? "m" : "n" };
    });
    const input = createCanonicalGraph({ nodes: nodes.toReversed(), edges: edges.toReversed() });
    return buildProperGraph(assignLayers(orientGraph(input)));
  }

  const timings = ["preValidateMs", "nodeIndexMs", "lineageMs", "precheckMs", "connectivityIndexMs", "connectivityMs",
    "candidateMs", "ownerMs", "portIndexMs", "edgeMs", "chainMs", "assembleMs", "postValidateMs", "freezeMs"];
  function check(graph, counts) {
    stages.length = 0;
    const before = structuredClone(graph);
    const expected = plain(graph), actual = measured(graph);
    assert.deepEqual(actual, expected);
    assert.deepEqual(graph, before);
    assert.ok(Object.isFrozen(actual) && Object.isFrozen(actual.mergeEquivalences));
    const row = details.latest("merge");
    const copies = { isolated: 0, copiedNodes: counts.nodes - counts.merged, copiedPorts: counts.merged ? 4 : 0,
      copiedLayers: counts.merged ? 2 : 0, copiedEdges: counts.changedEdges, copiedChains: counts.changedChains };
    for (const [key, count] of Object.entries({ ...counts, ...copies })) assert.equal(row[key], count, key);
    for (const key of timings) assert.ok(Number.isFinite(row[key]) && row[key] >= 0, key);
    const needed = counts.candidates > 0;
    assert.equal(row.connectivityBuilt, Number(needed));
    assert.equal(row.connectivityBytes, needed ? counts.ports * 5 : 0);
    assert.equal(row.connectedEdges, needed ? counts.edges : 0);
    assert.equal(row.connectedDummies, needed ? graph.nodes.filter(node => node.kind === "long_edge").length : 0);
    if (!needed) assert.equal(row.connectivityMs + row.connectivityIndexMs, 0);
    assert.deepEqual(stages.map(item => item.step),
      timings.filter(key => !["ownerMs", "portIndexMs"].includes(key) && (needed || !key.startsWith("connectivity"))));
    assert.equal(row.portIndexMs, 0);
    assert.equal(stages[0].merged, 0);
    assert.equal(stages.at(-1).merged, row.merged);
    assert.equal(stages[0].freezeMs, undefined);
    assert.ok(row.ownerMs <= row.candidateMs);
    assert.equal(row.merged, actual.mergeEquivalences.length);
    assert.equal(row.merged, graph.nodes.length - actual.nodes.length);
    return actual;
  }

  // Two consecutive absorptions per middle layer. A segment joining two consumed
  // dummies changes both ends but contributes only one changed edge.
  const shared = fan([3, 3, 3]);
  const dense = { nodes: 10, ports: 16, edges: 9, chains: 3, candidates: 4, ownerChecks: 4,
    merged: 4, changedEdges: 6, changedChains: 2 };
  const merged = check(shared, dense);
  const complete = details.latest("merge");
  const hash = rows => createHash("sha256").update(rows.map(row => JSON.stringify(row) + "\n").join("")).digest("hex");
  assert.equal(complete.equivalenceSha, hash(merged.mergeEquivalences));
  assert.equal(complete.candidateSha, hash(merged.mergeEquivalences.map(item => [item.producedNodeId, item.consumedNodeId])));
  for (const changes of [{ copiedNodes: 9 }, { ownerChecks: 3 }, { postValidateMs: undefined }, { candidates: undefined },
    { changedEdges: -1 }, { changedEdges: 0 }, { changedChains: 0 }, { changedChains: NaN },
    { connectivityBuilt: 0 }, { connectedEdges: 1 }, { connectedDummies: 0 }, { connectedDummies: 1 },
    { dummies: undefined }, { connectivityBytes: 1 }, { copiedLayers: 0 }, { isolated: 2 }, { isolatedNodes: 10 },
    { copiedNodes: 0 }, { copiedPorts: 0 }, { copiedChains: 3 }, { copiedEdges: 7 },
    { ownerMs: complete.candidateMs + 1 }, { candidateSha: "" }]) {
    assert.throws(() => details.merged({ ...complete, ...changes }, merged), /Incomplete hyperedge merge/);
  }
  assert.equal(details.snapshot().merge.components, 1);
  assert.deepEqual(merged.mergeEquivalences.map(item => item.logicalEdgeIds), [["e1"], ["e2"], ["e1"], ["e2"]]);
  for (const chain of merged.chains) assert.deepEqual(chain.dummyNodeIds, shared.chains[0].dummyNodeIds);
  const unchanged = { nodes: 5, ports: 7, edges: 4, chains: 2, merged: 0, changedEdges: 0, changedChains: 0 };
  check(fan([2, 2], { separateNet: true }), { ...unchanged, candidates: 0, ownerChecks: 0 });
  check(fan([2, 2], { separatePort: true }), { ...unchanged, ports: 8, candidates: 1, ownerChecks: 0 });
  // The target inversion is the only owner of the last in-layer segment.
  check(fan([2, 1]), { ...unchanged, candidates: 1, ownerChecks: 1 });
  const completed = details.snapshot();
  assert.equal(completed.merge.candidateSha, undefined);
  assert.equal(completed.merge.components, 4);
  assert.equal(completed.merge.merged, 4);

  const bad = structuredClone(shared);
  bad.chains[0].dummyNodeIds.pop();
  for (const run of [plain, measured]) {
    assert.throws(() => run(bad), { code: "invalid-chain",
      diagnostic: { phase: "proper", invariant: "invalid-chain", entityIds: ["e0"], detail: "" } });
    let checks = 0;
    assert.throws(() => run(shared, { signal: { get aborted() { return ++checks >= 4; } } }),
      { name: "AbortError", message: "Layout cancelled" });
  }
  assert.deepEqual(details.snapshot(), completed);
  details.reset();
  assert.deepEqual(details.snapshot(), {});
  assert.throws(() => measured(shared, { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(details.latest("merge"), undefined);
  check(shared, dense);
  assert.equal(details.snapshot().merge.components, 1);
  details.reset();

  // Expansion inverts the component size order. The largest P2 component
  // must still supply the merge record in the final diagnostic.
  for (const [graph, nodes] of [[shared, 4], [fan([12, 12]), 3]]) {
    // The proper graph hook observes the append order before sorting by ID.
    const beforeSort = graph.nodes.toSorted((a, b) => Number(a.kind === "long_edge") - Number(b.kind === "long_edge"));
    details.proper({ nodes, chains: graph.chains.length, expectedSpan: graph.nodes.length - nodes,
      expectedInverted: 0, groups: 1 }, beforeSort, graph.edges, graph.chains);
    measured(graph);
  }
  const { largest, last } = details.snapshot().merge;
  assert.deepEqual([largest.originalNodes, largest.nodes, last.originalNodes, last.nodes], [4, 10, 3, 25]);

  function reads(run) {
    const graph = structuredClone(shared), calls = [];
    for (const [record, key] of [[graph.nodes[0], "ports"], [graph.edges[0], "sourcePortId"],
      [graph.chains[0], "logicalEdgeId"], [graph.chains[0], "dummyNodeIds"]]) {
      const value = record[key];
      Object.defineProperty(record, key, { get() { calls.push(key); return value; } });
    }
    run(graph);
    return calls;
  }
  assert.deepEqual(reads(measured), reads(plain));
  const isolated = details.latest("merge");
  assert.deepEqual([isolated.isolated, isolated.isolatedNodes, isolated.isolatedPorts,
    isolated.isolatedEdges, isolated.isolatedChains, isolated.isolatedLayers], [1, 10, 16, 9, 3, 4]);

  for (const run of [plain, measured]) {
    const graph = structuredClone(shared);
    const layer = graph.layers[1], ids = layer.nodeIds;
    let reads = 0;
    Object.defineProperty(layer, "nodeIds", { get() {
      return ++reads <= 2 ? ids : ids.toReversed();
    } });
    assert.deepEqual(run(graph), merged);
    assert.equal(reads, 2, "one validation and one traversal");
  }
}

test("1M merge probes distinguish candidates, ownership checks, changes and completed components", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "await (" + exerciseMerge + ")()"],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
