import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createDetails, instrumentDetails } from "../../tools/anchor_1m_details.mjs";
import { placementTimer } from "../../tools/anchor_1m_placement.mjs";

// Keep instrumented modules out of the shared unit runner's module cache.
async function exercise(enabled) {
  const { registerHooks } = await import("node:module");
  const { createHash } = await import("node:crypto");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const progress = [];
  const indexes = [];
  const details = globalThis.__anchor1mDetails = createDetails(sample => progress.push(sample), {
    onStage(phase, row) {
      if (phase === "placeNodes" && row.step === "endpoints") {
        indexes.push([row.longNodes, row.longPorts, row.longest]);
      }
    }
  });
  const hooks = enabled && registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith(".js") || !url.includes("/src/")) return module;
    return { ...module, source: instrumentDetails(url, String(module.source)) };
  } });
  const { createBufferChain } = await import("./tools/buffer_chain.mjs");
  const { parseVerilog } = await import("./src/parser/verilogParser.js");
  const { buildSchematicGraph } = await import("./src/netlist/graph.js");
  const { layoutProductGraph, getProductLayoutProvider } = await import("./tools/layout_product_graph.mjs");
  const { DEFAULT_LAYOUT_PROVIDER_ID } = await import("./src/layout/providerDefaults.js");
  const { buildWireRoutes } = await import("./src/layout/wireRoutes.js");
  const { splitCriticalCycles } = await import("./src/layout/anchor_layered/routing_split.js");
  const { buildDependencies } = await import("./src/layout/anchor_layered/routing_dependencies.js");
  const { createCanonicalGraph } = await import("./src/layout/anchor_layered/ir.js");
  const { orientGraph } = await import("./src/layout/anchor_layered/p1_orientation.js");
  const { assignLayers } = await import("./src/layout/anchor_layered/p2_layering.js");
  const { buildProperGraph } = await import("./src/layout/anchor_layered/proper_graph.js");
  const { buildNeighborhood } = await import("./src/layout/anchor_layered/bk_alignment.js");
  const { optimizeRanks } = await import("./src/layout/anchor_layered/network_simplex.js");
  const { placeNetlistBusJoins } = await import("./src/domains/netlist/netlist_bus_adapter_placement.js");
  if (hooks) hooks.deregister();
  const provider = await getProductLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
  const graph = buildSchematicGraph(parseVerilog(createBufferChain(48)).modules[0], { connectionMode: "bus" });
  const result = await layoutProductGraph(provider, graph, { strictRouting: true });
  if (enabled) details.assertComplete(1);
  const chain = details.snapshot();
  details.reset();

  const ids = ["a", "b", "c", "d"];
  const edges = [[0, 1, 1, 1], [1, 3, 3, 1], [0, 2, 1, 1], [2, 3, 1, 8]].map(([a,b,minimumLength,weight], i) =>
    ({ id: String(i), sourceNodeId: ids[a], targetNodeId: ids[b], minimumLength, weight, reversed: i === 1 }));
  const { evidence } = optimizeRanks(ids, edges, { thoroughness: 1, balanceLayers: true });
  const segments = [{ id: "a", start: 0, end: 60, incoming: [0], outgoing: [60] },
    { id: "b", start: 0, end: 60, incoming: [60], outgoing: [0] },
    { id: "c", start: 4, end: 46, incoming: [4], outgoing: [46] }];
  const initial = buildDependencies(segments, 0.2, 10, { compact: true });
  const item = details.boundary(0, initial);
  const split = splitCriticalCycles(segments, initial.dependencies, 0.2, 10, { __boundary: item });
  const edge = { id: "one", net: "n", source: "a", target: "b", points: [{ x: 0, y: 0 }, { x: 50, y: 0 }] };
  const wires = buildWireRoutes([edge, { ...edge, id: "open", points: [{ x: 500, y: 400 }] }], { measuredRoutes: true });
  const extra = details.snapshot();
  details.reset();

  const fixed = (id, x, ports) => ({ id, x, y: 0, kind: "cell", width: 20, height: 20,
    portLayout: { mode: "fixed" }, ports });
  const source = { layoutProvider: DEFAULT_LAYOUT_PROVIDER_ID, layoutStatus: "routed", busProjection: true, nodes: [
    { ...fixed("a", 0, [{ pin: "out", direction: "output", side: "right", x: 20, y: 10 }]),
      kind: "wiring", gateKind: "join", busAdapter: { nodeId: "b", taps: [] } },
    fixed("b", 200, [{ pin: "in", direction: "input", side: "left", x: 0, y: 10 }])
  ], edges: [{ ...edge, id: "a:trunk", sourcePin: "out", targetPin: "in", showLabel: false,
    routeStatus: "routed", points: [{ x: 20, y: 10 }, { x: 200, y: 10 }] }] };
  const joined = placeNetlistBusJoins(source, { initial: true });
  const join = details.snapshot();
  details.reset();
  const overBudget = { ...source, edges: Array.from({ length: 65 }, (_, i) =>
    i === 0 ? source.edges[0] : { ...source.edges[0], id: "edge" + i }) };
  const fallback = placeNetlistBusJoins(overBudget, { initial: true });
  const failedJoin = details.latest("join");
  details.reset();
  details.metadata(new Map([["a", { gateKind: "mux" }], ["c", { kind: "assign" }]]));
  const input = {
    nodes: ids.slice(0, 3).map(id => ({ id, width: 10, height: 10, ports: [
      { id: id + "W", side: "WEST", x: 0, y: 5 }, { id: id + "E", side: "EAST", x: 10, y: 5 }] })),
    edges: ["bE", "cW"].map((targetPortId, i) => ({ id: "e" + i, physicalNetId: "net",
      sourcePortId: "aW", targetPortId, minimumLength: 3 + 2 * i }))
  };
  const expanded = buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input))));
  const expansion = details.snapshot();
  details.reset();
  const disconnected = { ...input, nodes: [...input.nodes, { id: "x", width: 10, height: 10, ports: [] }] };
  const compact = assignLayers(orientGraph(createCanonicalGraph(disconnected)), { observe: false });
  indexes.length = 0;
  const reads = [];
  for (const length of [16384, 1]) {
    const id = "n".repeat(length);
    const node = {
      get id() { reads.push("node"); return id; },
      ports: [16383, 16384, 16385].map(size => ({
        get id() { reads.push("port"); return length === 1 ? String(size) : "p".repeat(size); }
      }))
    };
    buildNeighborhood({ nodes: [node], edges: [], layers: [{ nodeIds: [id] }] }, { observe: false });
  }
  const output = createHash("sha256").update(JSON.stringify(
    [result, evidence, split, wires, joined, fallback, expanded, compact])).digest("hex");
  console.log(JSON.stringify({ output, chain, extra, item, join, failedJoin, progress, expansion, indexes, reads, multi: details.snapshot(),
    same: fallback === overBudget, status: result.layoutStatus }));
}

function run(enabled) {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "(" + exercise + ")(" + enabled + ")"],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  return JSON.parse(child.stdout);
}

test("1M details preserve product, weighted simplex, split, ownership and Join outputs", () => {
  const { output, chain, extra, item, join, failedJoin, expansion, multi, same, status, progress, indexes, reads } = run(true);
  const pivot = progress.find(x => x.step === "pivot" && x.completed === 1 && x.nodes === 4);
  assert.equal(pivot.enteringScans, 4);
  assert.equal(pivot.treeEdges, 3);
  assert.equal(progress[0].step, "tight-tree");
  assert.equal(progress[0].tightRounds, 0);
  const plain = run(false);
  assert.equal(output, plain.output);
  assert.deepEqual(indexes, [[1, 2, 16385], [0, 0, 5]]);
  assert.deepEqual(reads, plain.reads);
  assert.deepEqual(reads, Array(2).fill(["node", "node", "port", "port", "port"]).flat());
  assert.equal(status, "routed");
  assert.equal(chain.p2.last.nodes, 50);
  assert.equal(chain.p2.last.coreNodes, 1);
  assert.equal(chain.p2.last.tightRounds, 1);
  assert.equal(chain.p2.last.extensions, 0);
  assert.equal(chain.p2.last.dag.layers, 50);
  assert.equal(chain.p2.last.balanced.weightedSpan, 49);
  assert.equal(chain.p2.last.observed, 0);
  assert.equal(chain.p2.validatedComponents, 1);
  assert.equal(extra.p2.validatedComponents, undefined);
  assert.equal(chain.p2.evidenceEntries, 0);
  assert.equal(expansion.p2.last.observed, 1);
  assert.equal(extra.p2.evidenceEntries, 4 + 4 + 3 + 3 + 1);
  for (const key of ["initialEvidenceMs", "pivotEvidenceMs", "externalEvidenceMs", "freezeMs"]) {
    assert.equal(chain.p2.last[key], 0);
    assert.ok(expansion.p2.last[key] >= 0);
  }
  for (const key of ["summaryMs", "objectiveMs", "finalCutsMs", "externalRanksMs", "nodeRecordsMs", "validationMs"]) {
    assert.ok(chain.p2.last[key] >= 0 && expansion.p2.last[key] >= 0, key);
  }
  assert.equal(multi.p2.components, 2);
  assert.equal(multi.p2.validatedComponents, 2);
  assert.equal(multi.p2.evidenceEntries, 0);
  assert.ok(multi.p2.validationMs >= 0);
  assert.equal(multi.p2.last.validationMs, undefined);
  assert.equal(chain.proper.ordinary, 0);
  assert.equal(chain.p4.candidates, 4);
  for (const key of ["preValidateMs", "neighborhoodMs", "balanceMs", "writeMs", "postValidateMs", "freezeMs"]) {
    assert.ok(Number.isFinite(chain.p4[key]) && chain.p4[key] >= 0);
    assert.equal(chain.p4[key], chain.p4.last[key]);
  }
  assert.ok(chain.p4.last.directions.every(x => x.alignMs >= 0 && x.compactMs >= 0));
  assert.equal(chain.p4.selections[chain.p4.last.selected], 1);
  assert.equal(chain.p5.boundaries, 51);
  assert.equal(chain.p5.arcs, 0);
  assert.ok(chain.p5.last.sample.length < chain.p5.boundaries);
  assert.equal(chain.wires.nets, 49);
  assert.equal(chain.join.unchanged, 1);
  assert.equal(extra.p2.last.dag.layers, 5);
  assert.equal(extra.p2.last.dag.path.reversed, 1);
  assert.ok(extra.p2.pivotCount > 0);
  assert.equal(extra.p2.enteringScans, extra.p2.pivotCount * 4);
  assert.ok(extra.p2.last.postPivot.weightedSpan < extra.p2.last.dag.weightedSpan);
  assert.ok(item.arcs >= 2);
  assert.equal(item.forcedArcs, 2);
  assert.ok(item.rebuiltArcs > 0);
  assert.equal(extra.wires.secondBuild, 1);
  assert.equal(extra.wires.owners, 1);
  assert.equal(join.join.candidates, 1);
  assert.equal(join.join.selected, 1);
  assert.equal(join.join.invalidated, 1);
  for (const key of ["candidateIndexMs", "nodeIndexMs", "reservedIndexMs", "routeMs", "labelsMs", "wiresMs", "validateMs"]) {
    assert.ok(join.join[key] >= 0, key);
  }
  assert.ok(join.joinWires.nets > 0);
  assert.equal(join.wires, undefined);
  assert.equal(same, true);
  assert.equal(failedJoin.fallback, 1);
  assert.equal(failedJoin.unchanged, 1);
  assert.equal(failedJoin.invalidated, 65);
  assert.equal(failedJoin.routeMs, undefined);
  assert.equal(expansion.p2.last.dag.path.mux, 1);
  assert.equal(expansion.p2.last.dag.path.assign, 1);
  assert.equal(expansion.proper.ordinary, 6);
  assert.equal(expansion.proper.inverted, 3);
  assert.equal(expansion.proper.last.maxFanout.fanout, 2);
  assert.equal(expansion.proper.last.maxFanout.maxSpan, 5);
});

// Compare the hooked module to a clean import in the same disposable process.
async function exercisePivots() {
  const { default: assert } = await import("node:assert/strict");
  const { createHash } = await import("node:crypto");
  const { registerHooks } = await import("node:module");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const path = "./src/layout/anchor_layered/network_simplex.js";
  const plain = await import(path);
  const progress = [];
  const details = globalThis.__anchor1mDetails = createDetails(sample => progress.push(sample));
  const hooks = registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.includes("/network_simplex.js?probe")) return module;
    const source = instrumentDetails("network_simplex.js", String(module.source));
    if (url.endsWith("?probe-missing")) return { ...module, source: source.replace("__rank.indexReads++;", "") };
    if (url.endsWith("?probe-incomplete")) return { ...module, source: source.replace("__rank.seedReads++;", "") };
    if (url.endsWith("?probe-dfs")) return { ...module, source: source.replace("__rank.dfsVisits++;", "") };
    if (url.endsWith("?probe-short")) return { ...module, source: source.replace(
      "__details.ranks(", "converted.initialRanks.pop(); __details.ranks(") };
    if (url.endsWith("?probe-summary")) return { ...module, source: source.replace(
      "__details.ranks(", "converted.objectiveWeightedSpan++; __details.ranks(") };
    return { ...module, source };
  } });
  const probed = await import(path + "?probe");
  const missing = await import(path + "?probe-missing");
  const incomplete = await import(path + "?probe-incomplete");
  const noDfs = await import(path + "?probe-dfs");
  const short = await import(path + "?probe-short");
  const wrong = await import(path + "?probe-summary");
  hooks.deregister();

  // a alone moves +2 to c, reaching b. Then a,b,c move -2 to d.
  // The old cut is compacted after the new crossing dc has been added.
  const fork = [["a", 1], ["b", 3], ["d", 1]].map(([sourceNodeId, minimumLength], i) =>
    ({ id: String(i), sourceNodeId, targetNodeId: "c", minimumLength, weight: 1 }));
  const args = [[..."abcd"], fork, { thoroughness: 1 }];
  assert.deepEqual(probed.optimizeRanks(...args), plain.optimizeRanks(...args));
  const tight = details.latest("p2");
  assert.equal(tight.tightRounds, 3);
  assert.equal(tight.tightDfsCount, 2);
  assert.equal(tight.dfsVisits, 7);
  assert.equal(tight.growthVisits, 5);
  assert.equal(tight.seedReads, 2);
  assert.equal(tight.tightIn, 1);
  assert.equal(tight.tightOut, 1);
  assert.equal(tight.tightScans, 5);
  assert.equal(tight.tightWrites, 4);
  assert.equal(tight.tightBoundaryPeak, 1);
  assert.equal(tight.tightSlotsPeak, 2);
  const rounds = progress.filter(x => x.step === "tight-tree");
  assert.deepEqual(rounds.map(x => [x.completed, x.tightBoundaryPeak, x.tightSlotsPeak, x.finalDfsMs]),
    [[0, 0, 0, 0], [1, 1, 1, 0], [2, 1, 2, 0]]);
  assert.ok(tight.tightDfsMs >= tight.finalDfsMs && tight.finalDfsMs >= 0);
  assert.ok(tight.tightShiftMs >= 0 && tight.selectMs >= 0 && tight.growthMs >= 0);
  details.reset();
  assert.throws(() => incomplete.optimizeRanks(...args), /Incomplete tight-tree work/);
  details.reset();
  assert.throws(() => short.optimizeRanks(...args), /Incomplete P2 observation/);
  details.reset();
  assert.throws(() => wrong.optimizeRanks(...args, [], { observe: false }), /Incomplete P2 observation/);
  details.reset();
  const compact = [...args, [], { observe: false }];
  assert.deepEqual(probed.optimizeRanks(...compact), plain.optimizeRanks(...compact));
  assert.equal(details.latest("p2").decisionSha, tight.decisionSha);
  assert.equal(details.latest("p2").evidenceEntries, 0);
  details.reset();
  const wide = [[..."abc"], [
    { id: "ab", sourceNodeId: "a", targetNodeId: "b", minimumLength: 2 ** 52, weight: 1 },
    { id: "cb", sourceNodeId: "c", targetNodeId: "b", minimumLength: 1, weight: 1 }
  ], { thoroughness: 1 }];
  assert.deepEqual(probed.optimizeRanks(...wide), plain.optimizeRanks(...wide));
  const conservative = details.latest("p2");
  assert.equal(conservative.tightIncremental, 0);
  assert.equal(conservative.tightBoundaryPeak, 1);
  assert.equal(conservative.tightSlotsPeak, 0);
  assert.equal(conservative.tightDfsCount, 2);
  assert.equal(conservative.dfsVisits, 7);
  assert.equal(conservative.tightScans, 2);
  assert.equal(conservative.tightWrites, 2);
  assert.equal(conservative.seedReads, 0);
  assert.equal(conservative.growthVisits, 0);
  details.reset();
  assert.throws(() => noDfs.optimizeRanks(...wide), /Incomplete tight-tree work/);
  details.reset();

  function digest(values) {
    const bytes = new DataView(new ArrayBuffer(values.length * 8));
    values.forEach((value, i) => bytes.setFloat64(8 * i, value, false));
    return createHash("sha256").update(bytes).digest("hex");
  }
  function check(nodes, arcs, { leaves = 0, leave, enter, shift, head, root, metrics, indexed = false }) {
    const ids = [...nodes];
    const edges = arcs.map(([[sourceNodeId, targetNodeId], minimumLength = 1, weight = 1], i) =>
      ({ id: String(i), sourceNodeId, targetNodeId, minimumLength, weight }));
    for (let i = 0; i < leaves; i++) {
      ids.push("b" + i);
      edges.push({ id: "0x" + i, sourceNodeId: "a", targetNodeId: ids.at(-1), minimumLength: 1, weight: 1 });
    }
    const options = { thoroughness: 1, balanceLayers: false };
    const expected = plain.optimizeRanks(ids, edges, options);
    details.reset();
    assert.throws(() => missing.optimizeRanks(ids, edges, options), /Incomplete P2 pivot trace/);
    assert.deepEqual(expected.evidence.pivots, [{
      leaveEdgeId: String(leave), enterEdgeId: String(enter), cutValue: -7, shift
    }]);
    // Ordinals precede peeling and follow lexical ID order (including "10" before "2").
    const sorted = edges.map(edge => edge.id).sort();
    const sha = digest([0, 1, sorted.indexOf(String(leave)), sorted.indexOf(String(enter)), -7, shift]);
    for (const [inputIds, inputEdges] of [[ids, edges], [[...ids].reverse(), [...edges].reverse()]]) {
      progress.length = 0;
      details.reset();
      const input = structuredClone([inputIds, inputEdges]);
      const result = probed.optimizeRanks(inputIds, inputEdges, options);
      assert.deepEqual([inputIds, inputEdges], input);
      assert.deepEqual(result, expected);
      assert.deepEqual([...result.ranks], [...expected.ranks]);
      const row = details.latest("p2");
      assert.equal(row.coreNodes, nodes.length);
      assert.equal(row.coreEdges, arcs.length);
      assert.equal(row.translate, 1);
      const headWrites = shift === 0 ? 0 : head ? metrics.S : nodes.length - metrics.S;
      assert.equal(row.headWrites, headWrites);
      assert.equal(row.rankWrites, metrics.rankWrites);
      assert.equal(row.iterationLimit, 4 * Math.floor(Math.sqrt(ids.length)));
      assert.equal(row.enteringScans, indexed ? 0 : arcs.length);
      assert.equal(row.equivalentScans, arcs.length);
      assert.equal(row.adjacencyVisits, indexed ? metrics.degree : 0);
      assert.equal(row.sequentialSearches, Number(!indexed));
      assert.equal(row.adjacencySearches, Number(indexed));
      assert.equal(row.enteringMs, indexed ? row.adjacencyMs : row.sequentialMs);
      assert.equal(row.indexBytes, 4 * (ids.length + 1 + 2 * arcs.length));
      assert.equal(row.indexReads, 2 * arcs.length);
      assert.ok(row.indexPeakRssKiB > 0);
      assert.equal(row.treeUpdates, metrics.D);
      assert.equal(row.treeResets, 0);
      assert.equal(row.treeNeighborReads, 2 * metrics.S - 1);
      assert.equal(row.treeReductions, 0);
      assert.equal(row.markedNodes, metrics.S);
      assert.equal(row.fallbacks, 0);
      assert.ok(row.extraHeadChecks > 0 && row.extraHeadChecks < arcs.length);
      if (indexed && !head) assert.equal(row.extraHeadChecks, 2);
      assert.equal(row.leavingScans, metrics.leavingChecks + nodes.length - 1);
      assert.equal(row.decisionSha, sha);
      const prefix = progress.filter(sample => sample.step === "pivot");
      assert.equal(prefix.find(sample => sample.completed === 0).decisionSha, digest([]));
      assert.deepEqual(prefix[0].distribution.zero.extremes, {});
      assert.deepEqual(prefix[0].distribution.nonzero.extremes, {});
      const pivot = prefix.find(sample => sample.completed === 1);
      assert.equal(pivot.decisionSha, sha);
      assert.equal(pivot.leavingScans, metrics.leavingChecks);
      const { zero, nonzero } = row.distribution;
      const group = shift === 0 ? zero : nonzero;
      assert.equal((shift === 0 ? nonzero : zero).count, 0);
      assert.equal(group.count, 1);
      assert.equal(group.head, head);
      assert.equal(group.root, root);
      assert.equal(group.extremes.S.pivot, 1);
      assert.equal(Object.values(group.joint).reduce((a, b) => a + b, 0), 1);
      for (const [key, expectedValue] of Object.entries(metrics)) {
        for (const field of ["sum", "max", "p50", "p95"]) {
          assert.equal(group[key][field], expectedValue, nodes + "." + key + "." + field);
        }
      }
      probed.optimizeRanks(inputIds, inputEdges, options);
      const { p2 } = details.snapshot();
      assert.equal(p2.indexBuilds, 2);
      assert.equal(p2.indexBytes, 2 * row.indexBytes);
      assert.equal(p2.peakIndexBytes, row.indexBytes);
      assert.equal(p2.indexPeakRssKiB, Math.max(row.indexPeakRssKiB, p2.last.indexPeakRssKiB));
      details.reset();
      const fractional = inputEdges.map(edge => ({ ...edge, weight: edge.weight / 2 }));
      assert.deepEqual(probed.optimizeRanks(inputIds, fractional, options), plain.optimizeRanks(inputIds, fractional, options));
      const fallback = details.latest("p2");
      assert.equal(fallback.treeUpdates, nodes.length);
      assert.equal(fallback.treeResets, 3 * ids.length);
      assert.equal(fallback.treeNeighborReads, 2 * (nodes.length - 1));
      assert.equal(fallback.treeReductions, nodes.length - 1);
      assert.equal(fallback.markedNodes, 0);
      assert.equal(fallback.translate, 0);
      assert.equal(fallback.rankWrites, headWrites);
      assert.equal(fallback.headWrites, headWrites);
      assert.equal(fallback.indexBytes, 0);
      assert.equal(fallback.sequentialSearches, 1);
      assert.equal(fallback.enteringScans, arcs.length);
      assert.equal(fallback.fallbacks, 1);
      assert.equal(fallback.fallbackMs, fallback.rebuildMs);
    }
  }
  // Old tree ab,bd,ac. The small head is c. Only b and d gain its flow.
  check("abcd", [["ab"], ["bd", 3], ["ac"], ["cd", 1, 8]], {
    leave: 2, enter: 3, shift: 2, head: 1, root: 1,
    metrics: { S: 1, A: 4, D: 3, degree: 2, incident: 2, crossing: 2, eligible: 1,
      parentChanges: 1, sizeChanges: 2, flowChanges: 2, leavingChecks: 3, rankWrites: 1 }
  });
  // Two incidences at c. Exact equality with the scan threshold stays sequential.
  for (const extra of [2, 3]) {
    check("abcd", [["ab"], ["bd", 3], ["ac"], ["cd", 1, 8], ...Array(extra).fill(["ab"])], {
      leave: 2, enter: 3, shift: 2, head: 1, root: 1, indexed: extra === 3,
      metrics: { S: 1, A: 4, D: 3, degree: 2, incident: 2, crossing: 2, eligible: 1,
        parentChanges: 1, sizeChanges: 2, flowChanges: 2, leavingChecks: 3, rankWrites: 1 }
    });
  }
  // Equal sides choose the child subtree c,d (tail). The internal cd is read twice.
  check("abcd", [["ab"], ["cb"], ["cd"], ["ad", 1, 8], ...Array(9).fill(["ab"])], {
    leave: 1, enter: 3, shift: 0, head: 0, root: 1, indexed: true,
    metrics: { S: 2, A: 4, D: 3, degree: 4, incident: 3, crossing: 2, eligible: 1,
      parentChanges: 2, sizeChanges: 3, flowChanges: 3, leavingChecks: 2, rankWrites: 0 }
  });
  // The first parallel ad wins.
  check("abcd", [["ab"], ["cb"], ["cd"], ["ad", 1, 4], ["ad", 1, 4]], {
    leaves: 36, leave: 1, enter: 3, shift: 0, head: 0, root: 1,
    metrics: { S: 2, A: 4, D: 3, degree: 5, incident: 4, crossing: 3, eligible: 2,
      parentChanges: 2, sizeChanges: 3, flowChanges: 3, leavingChecks: 2, rankWrites: 0 }
  });
  // LCA b excludes a. The smaller side is the complement of e's subtree.
  check("abcdefghi", [["ab"], ["bc"], ["cd", 3], ["be"], ["ed", 1, 8], ["ef"], ["eg"], ["eh"], ["ei"]], {
    leave: 3, enter: 4, shift: 2, head: 0, root: 0,
    metrics: { S: 4, A: 8, D: 3, degree: 8, incident: 5, crossing: 2, eligible: 1,
      parentChanges: 1, sizeChanges: 2, flowChanges: 2, leavingChecks: 4, rankWrites: 4 }
  });
  // Both length sums fit individually. Only the smaller one remains safe
  // after allowing for the original eight pivots plus growth and recovery.
  for (const extra of [0, 1]) {
    const length = Math.floor(Number.MAX_SAFE_INTEGER / 11) - 6 + extra;
    const links = [["ab"], ["cb"], ["cd", 3], ["ad", 1, 8], ["be", length]];
    const edges = links.map(([[sourceNodeId, targetNodeId], minimumLength = 1, weight = 1], i) =>
      ({ id: String(i), sourceNodeId, targetNodeId, minimumLength, weight }));
    const args = [[..."abcde"], edges, { thoroughness: 1, balanceLayers: false }];
    details.reset();
    assert.deepEqual(probed.optimizeRanks(...args), plain.optimizeRanks(...args));
    const row = details.latest("p2");
    assert.equal(row.iterationLimit, 8);
    assert.equal(row.incremental, 1);
    assert.equal(row.translate, 1 - extra);
    assert.equal(row.headWrites, 3);
    assert.equal(row.rankWrites, 2 + extra);
  }
}

test("1M simplex decisions and old-tree work agree with hand-counted cuts in both input orders", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "await (" + exercisePivots + ")()"],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});

test("P2 rejects missing work, duplicate hooks and invalid ancestry and hashes signed zero", () => {
  function measure(shift, damaged = false) {
    const row = { coreNodes: 4, coreEdges: 4, leavingScans: 3, enteringScans: 4, rankWrites: 0, translate: 0,
      equivalentScans: 0, treeUpdates: 4, probeMs: 0, markedNodes: 0, fallbacks: 1, incremental: 0,
      adjacencyVisits: 0, sequentialSearches: 1, adjacencySearches: 0, indexBuilds: 0, indexReads: 0, indexBytes: 0 };
    const trace = createDetails().pivots(row);
    const state = { parent: [-2, 0, damaged ? 2 : 0, 1], size: [4, 2, 1, 1],
      divergence: [0, 9, -7, 9], childByEdge: [1, 3, 2], cutValue: () => -7 };
    const before = () => trace.before(state, { id: 2, targetNodeId: 2 },
      { id: 3, sourceNodeId: 2, targetNodeId: 3 }, shift, 2, 2, 1);
    assert.throws(() => trace.after(state, shift, 0), /Missing P2 pivot/);
    before();
    assert.throws(before, /Duplicate P2 pivot/);
    assert.throws(() => trace.snapshot(1), /Incomplete P2 pivot/);
    state.parent[2] = 3;
    state.size = [4, 3, 1, 2];
    state.divergence = [0, 2, -7, 2];
    trace.after(state, shift, 0);
    const { decisionSha } = trace.snapshot(1);
    for (row.translate of [undefined, 1, 2]) {
      assert.throws(() => trace.snapshot(1), /Incomplete P2 pivot/);
    }
    row.translate = 0;
    row.rankWrites++;
    assert.throws(() => trace.snapshot(1), /Incomplete P2 pivot/);
    row.rankWrites--;
    row.indexBuilds++;
    assert.throws(() => trace.snapshot(1), /Incomplete P2 pivot/);
    row.indexBuilds--;
    row.adjacencyVisits++;
    assert.throws(() => trace.snapshot(1), /Incomplete P2 pivot/);
    row.adjacencyVisits--;
    row.enteringScans--;
    assert.throws(() => trace.snapshot(1), /Incomplete P2 pivot/);
    return decisionSha;
  }
  assert.throws(() => measure(0, true), /Invalid P2 ancestor path/);
  assert.notEqual(measure(-0), measure(0));
});

test("P2 reuses a shorter pivot path without losing signed zero or changes above the LCA", () => {
  const row = { coreNodes: 9, coreEdges: 10, leavingScans: 1, enteringScans: 20, rankWrites: 8, translate: 0,
    equivalentScans: 0, treeUpdates: 18, probeMs: 0, markedNodes: 0, fallbacks: 2, incremental: 0,
    adjacencyVisits: 0, sequentialSearches: 2, adjacencySearches: 0, indexBuilds: 0, indexReads: 0, indexBytes: 0 };
  const trace = createDetails().pivots(row);
  const state = { parent: [-2, 0, 1, 2, 3, 4, 5, 6, 2], size: [9, 8, 7, 5, 4, 3, 2, 1, 1],
    divergence: [0, 1, 2, 3, 4, 5, 6, -0.1, 8], childByEdge: [7], cutValue: () => -0.1 };
  const link = { id: 8, sourceNodeId: 7, targetNodeId: 8 };
  const next = { id: 9, sourceNodeId: 2, targetNodeId: 7 };
  // Move 7 from 6 to 8, touching all nine nodes. Include both ancestors of LCA 2.
  trace.before(state, { id: 0, targetNodeId: 7 }, link, -0, 3, 3, 1);
  state.parent[7] = 8;
  state.childByEdge[8] = 7;
  state.size = [9, 8, 7, 4, 3, 2, 1, 1, 2];
  state.divergence = [-0, 1 + Number.EPSILON, 2, 3.1, 4.1, 5.1, 6.1, -0.1, 7.9];
  trace.after(state, -0, 0);

  // Move 7 to 2. Only 7, 8, 2, 1, 0 remain. The old tail includes node 3.
  row.leavingScans++;
  Object.defineProperty(state.divergence, 3, { get() { assert.fail("stale P2 ancestor"); } });
  trace.before(state, link, next, 2, 17, 3, 2);
  state.parent[7] = 2;
  state.size[8] = 1;
  state.divergence[8] = 8;
  state.divergence[0] = 0;
  state.divergence[1] = 1;
  trace.after(state, 2, 8);
  const { zero, nonzero } = trace.snapshot(2).distribution;
  const changes = ({ D, parentChanges, sizeChanges, flowChanges }) =>
    [D.sum, parentChanges.sum, sizeChanges.sum, flowChanges.sum];
  assert.deepEqual(changes(zero), [6, 1, 5, 7]);
  assert.deepEqual(changes(nonzero), [2, 1, 1, 3]);

  // Even a broken cycle guard must fail this test instead of hanging the runner.
  let reads = 0;
  Object.defineProperty(state.parent, 7, { get() { assert.ok(++reads <= 2 * row.coreNodes); return 7; } });
  assert.throws(() => trace.before(state, link, next, 0, 17, 3, 2), /Invalid P2 ancestor path/);
});

test("1M ordering samples keep pass and component counts distinct across grouped sweeps", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { installMillionProbe } from "./tools/anchor_1m_probe.mjs";
    const records = [];
    const probe = installMillionProbe(record => {
      if (record.phase === "orderAnchorLayers" && record.state !== "enter") records.push(record);
    });
    const { layoutGraph } = await import("./src/layout/anchor_layered/index.js");
    probe.hooks.deregister();
    const nodes = ["a", "b"].map((id, i) => ({ id, width: 10, height: 10, ports: [
      { id, x: i ? 0 : 10, y: 5, side: i ? "WEST" : "EAST" }] }));
    const edges = [{ id: "ab", sourcePortId: "a", targetPortId: "b", physicalNetId: "n" }];
    await layoutGraph({ nodes, edges }, { profile: "anchor",
      orderGroups: nodes.map(({ id }) => ({ nodeId: id, membershipKey: "group" })) });
    console.log(JSON.stringify(records));
  `], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const records = JSON.parse(child.stdout);
  const last = records.pop();
  assert.equal(last.sweeps, 2);
  assert.deepEqual(records.map(({ progress: p }) => [p.pass, p.passSweeps, p.completed]), [
    ["baseline", 0, 0], ["baseline", 1, 1], ["unit-sweep", 0, 1], ["unit-sweep", 1, 2]
  ]);
});

test("expansion counts check all segments before publication and partial boundaries stay separate", () => {
  const stages = [];
  const details = createDetails(undefined, { onStage: (name, progress) => stages.push({ name, ...progress }) });
  const expansion = { nodes: 1, chains: 2, expectedSpan: 1, expectedInverted: 0 };
  const nodes = [{}, { dummyRole: "span" }];
  for (const [edges, chains] of [[2, 2], [3, 1]]) {
    assert.throws(() => details.proper(expansion, nodes, { length: edges }, { length: chains }), /counts disagree/);
  }
  assert.deepEqual(details.snapshot(), {});
  const row = { sample: [] };
  for (let i = 1; i <= 100; i++) {
    const item = details.boundary(i, { segmentCount: 2, candidatePairCount: 1, dependencies: { length: i } });
    details.routed(row, item, { dependencies: { length: 2 * i }, splits: [] }, i);
    details.wire([{}], [{ logicalEdgeIds: ["id"] }], false, false);
  }
  for (const name of ["routeEdges", "buildWireRoutes"]) {
    assert.deepEqual(stages.filter(x => x.name === name).map(x => x.completed), [1, 2, 4, 8, 16, 32, 64]);
  }
  assert.equal(stages.at(-2).peakArcs, 64);
  assert.equal(stages.at(-2).peakAfterSplitArcs, 128);
  assert.equal(stages.at(-1).owners, 64);
  assert.equal(details.snapshot().p5, undefined);
  details.routing(row);
  assert.equal(details.snapshot().p5.boundaries, 100);
});

test("BK phase timers isolate synchronous sampling and preserve the original failure", () => {
  let time = 0;
  const failure = new Error("recording failed", { cause: new Error("closed") });
  const clock = placementTimer((name, row) => {
    assert.equal(name, "placeNodes");
    time += 40;
    if (row.fail) throw failure;
  }, () => time);
  const start = clock.start();
  time += 3;
  clock.sample({});
  time += 7;
  assert.throws(() => clock.sample({ fail: true }), error => error === failure);
  assert.equal(clock.now() - start, 10);
  assert.equal(clock.sampleMs, 80);
  assert.equal(clock.start(), 90);
  assert.equal(clock.sampleMs, 0);
});

test("BK placement details reject partial, misordered and rejected candidates before publication", () => {
  const details = createDetails();
  const directions = ["RIGHTDOWN", "RIGHTUP", "LEFTDOWN", "LEFTUP"].map((direction, i) =>
    ({ direction, feasible: i !== 0, size: 20, alignMs: 1, compactMs: 2 }));
  const row = { directions, nodes: 42, reference: "RIGHTUP", triedBalance: false,
    preValidateMs: 1, neighborhoodMs: 2, balanceMs: 3,
    writeMs: 4, postValidateMs: 5, freezeMs: 6, sampleMs: 0 };
  for (const changes of [{ directions: directions.toReversed() }, { directions: directions.slice(1) },
    { directions: directions.with(1, { ...directions[1], alignMs: -1 }) },
    { neighborhoodMs: NaN }, { postValidateMs: undefined }, { nodes: -1 }]) {
    assert.throws(() => details.placement({ ...row, ...changes }, "RIGHTUP"), /Incomplete BK/);
  }
  assert.throws(() => details.placement(row, "RIGHTDOWN"), /Incomplete BK/);
  assert.throws(() => details.placement(row, "LEFTDOWN"), /Incomplete BK/);
  assert.throws(() => details.placement(row, "BALANCEDBALANCED"), /Incomplete BK/);
  assert.throws(() => details.placement({ ...row, triedBalance: true, reference: "LEFTDOWN" },
    "BALANCEDBALANCED"), /Incomplete BK/);
  assert.throws(() => details.placement({ ...row, directions: directions.with(2,
    { ...directions[2], size: Infinity }) }, "RIGHTUP"), /Incomplete BK/);
  assert.equal(details.latest("p4"), undefined);
  details.placement({ ...row }, "RIGHTUP");
  assert.equal(details.snapshot().p4.components, 1);
  details.reset();
  assert.equal(details.latest("p4"), undefined);
  details.placement({ ...row, triedBalance: true }, "BALANCEDBALANCED");
  assert.equal(details.snapshot().p4.selections.BALANCEDBALANCED, 1);
  for (const file of ["bk_alignment.js", "bk_compaction.js"]) {
    assert.throws(() => instrumentDetails(file, ""), /Missing or ambiguous 1M detail probe/);
  }
});

test("detail collection bounds retained samples and rejects missing or ambiguous instrumentation", () => {
  const progress = [];
  const partial = createDetails(sample => progress.push(sample.completed));
  for (let i = 0; i <= 100; i++) partial.rankProgress({}, "tight-tree", i, 0);
  assert.deepEqual(progress, [0, 1, 2, 4, 8, 16, 32, 64]);
  assert.deepEqual(partial.snapshot(), {});
  const details = createDetails();
  for (let i = 1; i <= 100; i++) details.wire({ length: i }, [{ logicalEdgeIds: ["id"] }], false, false);
  const snapshot = details.snapshot();
  assert.equal(snapshot.wires.peakFanout, 100);
  assert.ok(JSON.stringify(snapshot).length < 1024);
  details.reset();
  assert.deepEqual(details.snapshot(), {});
  assert.throws(() => details.assertComplete(1), /Missing component details for p2/);
  assert.equal(snapshot.wires.nets, 100);
  assert.equal(instrumentDetails("other.js", "abc"), "abc");
  for (const source of ["", "let selected = null;let selected = null;"]) {
    assert.throws(() => instrumentDetails("p4_placement.js", source), /Missing or ambiguous 1M detail probe/);
  }
  const failure = new Error("test failure");
  assert.throws(() => details.join(() => { throw failure; }, []), error => error === failure);
  details.wire([], [], false, false);
  assert.equal(details.snapshot().joinWires, undefined);
});
