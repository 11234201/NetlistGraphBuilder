import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createDetails, instrumentDetails } from "../../tools/anchor_1m_details.mjs";

// Keep instrumented modules out of the shared unit runner's module cache.
async function exercise(enabled) {
  const { registerHooks } = await import("node:module");
  const { createHash } = await import("node:crypto");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const progress = [];
  const details = globalThis.__anchor1mDetails = createDetails(sample => progress.push(sample));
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
  const output = createHash("sha256").update(JSON.stringify([result, evidence, split, wires, joined, fallback, expanded])).digest("hex");
  console.log(JSON.stringify({ output, chain, extra, item, join, failedJoin, progress, expansion: details.snapshot(),
    same: fallback === overBudget, status: result.layoutStatus }));
}

function run(enabled) {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "(" + exercise + ")(" + enabled + ")"],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  return JSON.parse(child.stdout);
}

test("1M details preserve product, weighted simplex, split, ownership and Join outputs", () => {
  const { output, chain, extra, item, join, failedJoin, expansion, same, status, progress } = run(true);
  const pivot = progress.find(x => x.step === "pivot" && x.completed === 1 && x.nodes === 4);
  assert.equal(pivot.enteringScans, 4);
  assert.equal(pivot.treeEdges, 3);
  assert.equal(progress[0].step, "tight-tree");
  assert.equal(progress[0].tightRounds, 0);
  assert.equal(output, run(false).output);
  assert.equal(status, "routed");
  assert.equal(chain.p2.last.nodes, 50);
  assert.equal(chain.p2.last.coreNodes, 1);
  assert.equal(chain.p2.last.tightRounds, 1);
  assert.equal(chain.p2.last.extensions, 0);
  assert.equal(chain.p2.last.dag.layers, 50);
  assert.equal(chain.p2.last.balanced.weightedSpan, 49);
  assert.equal(chain.proper.ordinary, 0);
  assert.equal(chain.p4.candidates, 4);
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
