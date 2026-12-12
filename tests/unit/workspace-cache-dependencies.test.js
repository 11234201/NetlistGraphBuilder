import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildModuleWorkspace, buildModuleFullGraph } from "../../src/app/moduleWorkspace.js";
import { buildCompareWorkspace, prepareCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";

const source = "module top(input a, output y); wire n; assign n=a; BUF u (.A(n),.Y(y)); endmodule";
function setup() {
  const module = parseVerilog(source).modules[0];
  const base = getLayoutProvider();
  let calls = 0;
  return {
    calls: () => calls,
    options: { module, moduleLibrary: [module], useFanoutHubs: false,
      layoutProvider: { id: base.id, layout(...args) { calls++; return base.layout(...args); } },
      artifactCache: createWorkspaceArtifactCache(),
      artifactIdentity: { documentId: "d", sourceRevision: 1, sessionId: "s" } }
  };
}

test("automatic artifacts follow alias and occurrence graph dependencies while reusing unchanged graphs", async () => {
  const { options, calls } = setup();
  const first = (await buildModuleWorkspace(options));
  assert.equal((await buildModuleWorkspace(options)).autoGraph, first.autoGraph);
  assert.equal(calls(), 1);
  const aliases = (await buildModuleWorkspace({ ...options, showAliases: true }));
  assert.ok(aliases.graph.nodes.some((node) => node.kind === "assign"));
  assert.notEqual(aliases.autoGraph, first.autoGraph);
  const occurrence = (await buildModuleWorkspace({ ...options, occurrencePath: ["u_child"] }));
  assert.deepEqual(occurrence.graph.nodes.find((node) => node.id === "cell:u").ref.occurrencePath, ["u_child"]);
  assert.equal(calls(), 3);
});

test("replacement prepared graphs and same-id providers invalidate automatic artifacts", async () => {
  const { options, calls } = setup();
  const first = (await buildModuleWorkspace(options));
  const preparedFullGraph = { ...first.fullGraph, nodes: first.fullGraph.nodes.map((node) => ({ ...node, label: "changed" })) };
  const changed = (await buildModuleWorkspace({ ...options, preparedFullGraph }));
  assert.ok(changed.graph.nodes.every((node) => node.label === "changed"));
  assert.equal(calls(), 2);
  (await buildModuleWorkspace({ ...options, layoutProvider: { ...options.layoutProvider } }));
  assert.equal(calls(), 3);
});

test("graph overrides, cell definitions and timing invalidate warmed geometry and annotations", async () => {
  for (const changes of [
    { graphOverrides: { nodeProperties: { "cell:u": { label: "renamed buffer" } } } },
    { cellConfig: { kind: "netlist-cell-config", version: 1, cells: { BUF: { gateKind: "INV", pins: { A: "input", Y: "output" } } } } },
    { timing: parseTimingLog("@module top\npoint at rt slack\ny 1 2 1") }
  ]) {
    const { options, calls } = setup();
    const first = (await buildModuleWorkspace(options));
    const changed = (await buildModuleWorkspace({ ...options, ...changes }));
    assert.equal(calls(), 2);
    assert.notEqual(changed.autoGraph, first.autoGraph);
    const fresh = (await buildModuleWorkspace({ ...options, ...changes, artifactCache: null }));
    assert.deepEqual(changed.graph.nodes, fresh.graph.nodes);
    assert.deepEqual(changed.graph.edges, fresh.graph.edges);
  }
});

test("timing filters and manual choices project over one layout without affecting saved graphs", async () => {
  const { options, calls } = setup();
  const timing = parseTimingLog("@module top\n@unit ps\npoint at rt slack\nu/Y 0 20 20\ny 0 20 20");
  const input = { ...options, timing };
  const first = await buildModuleWorkspace(input);
  const original = structuredClone(first.autoGraph.nodes);
  for (const metrics of [[], ["rt"], ["at", "rt", "slack"]]) {
    const updated = { ...input, timingDisplayPolicy: { metrics, threshold: 0.05 },
      timingBadgeChoices: { u: [{ pin: "Y", metric: "rt" }] }, timingBadgePositions: { u: "top-left" } };
    const result = await buildModuleWorkspace(updated);
    for (const graph of [result.graph, result.autoGraph, result.fullGraph]) {
      const { timing } = graph.nodes.find(node => node.id === "cell:u");
      assert.equal(timing.isCritical, true);
      assert.equal(timing.badgePosition, "top-left");
      assert.deepEqual(timing.badges.map(b => b.metric), metrics.length ? ["rt"] : []);
    }
    assert.deepEqual(result.graph.edges, first.graph.edges);
    assert.deepEqual(first.autoGraph.nodes, original);
    assert.equal(calls(), 1);
  }
  await buildModuleWorkspace({ ...input, occurrencePath: ["other"] });
  assert.equal(calls(), 2);
  await buildModuleWorkspace({ ...input, timing: parseTimingLog("@module top\npoint slack\ny -1") });
  assert.equal(calls(), 3);
});

test("cached bus projection refreshes its worst bit when a display mode changes", async () => {
  const { options, calls } = setup();
  // A direct vector alias stays a single compact node. Rotate the bits to
  // exercise projection from four logical ports into one displayed port.
  const module = parseVerilog("module top(input [3:0] a, output [3:0] y); assign y={a[2:0],a[3]}; endmodule").modules[0];
  const input = { ...options, module, moduleLibrary: [module],
    presentationPolicy: { gateSymbolMode: "conventional", connectionMode: "bus" },
    timing: parseTimingLog("@module top\npoint slack kind\na[0] -0.1 port\na[3] -0.9 port") };
  const first = await buildModuleWorkspace(input);
  const hidden = await buildModuleWorkspace({ ...input, timingDisplayPolicy: { metrics: [] } });
  const readBus = result => {
    const node = result.graph.nodes.find(node => node.kind === "input");
    assert.equal(node.logicalNodeIds?.length, 4);
    assert.equal(node.timing.instance, "a[3]");
    return node.timing;
  };
  assert.equal(calls(), 1);
  assert.deepEqual(readBus(hidden).badges, []);
  assert.equal(readBus(first).badges[0].value, -0.9);
  assert.equal(readBus(hidden).worstSlack, -0.9);
});

test("Compare cache follows prepared graph changes without mutating cached source graphs", async () => {
  const { options, calls } = setup();
  const compare = { ...options, leftModule: options.module, rightModule: options.module, forceWhole: true };
  const published = buildModuleFullGraph({ ...options, artifactIdentity: {
    ...options.artifactIdentity, sessionId: "compare:left", unitId: options.module.name
  } });
  published.nodes.forEach(Object.freeze);
  const first = (await buildCompareWorkspace(compare));
  const sourceGraphs = options.artifactCache.keys().filter((key) => key.includes('"stage":"full-graph"'))
    .map((key) => options.artifactCache.get(key));
  const before = sourceGraphs.map((graph) => structuredClone(graph));
  const repeated = (await buildCompareWorkspace(compare));
  assert.equal(repeated.autoGraphs.left, first.autoGraphs.left);
  assert.equal(calls(), 2);
  const changed = (await buildCompareWorkspace({ ...compare, showAliases: true }));
  assert.ok(changed.graphs.left.nodes.some((node) => node.kind === "assign"));
  assert.ok(changed.graphs.right.nodes.some((node) => node.kind === "assign"));
  prepareCompareWorkspace(compare);
  sourceGraphs.forEach((graph, index) => assert.deepEqual(graph, before[index]));
});
