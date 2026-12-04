import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { applyWorkspaceOverrides } from "../../src/app/layoutWorkspace.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { getConnectionPoint } from "../../src/layout/nodeGeometry.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const fixture = file => readFile(new URL(`../fixtures/multibit/${file}`, import.meta.url), "utf8");
const source = await fixture("01_vector_mux.v");
const cellConfig = parseCellConfig(await fixture("01_vector_mux_cell_config.json"));
const bus = { connectionMode: "bus", gateSymbolMode: "rectangle" };

function node(graph, id) { return graph.nodes.find(candidate => candidate.id === id); }

function assertSameContact(actual, expected) {
  assert.ok(Math.abs(actual.x - expected.x) < 1e-8 && Math.abs(actual.y - expected.y) < 1e-8,
    `route ended at ${actual.x}, ${actual.y}; expected ${expected.x}, ${expected.y}`);
}

function assertRoutedU5(graph) {
  const split = graph.nodes.find(candidate => candidate.gateKind === "split" && candidate.busAdapter?.nodeId === "cell:u5");
  const join = graph.nodes.find(candidate => candidate.gateKind === "join" && candidate.busAdapter?.nodeId === "cell:u3" && candidate.busAdapter.pin === "B");
  assert.ok(split && join, "u5 must have a bus tap and u3.B must have a terminal Join");
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[1]", "[0]"]);
  const trunk = graph.edges.find(edge => edge.source === join.id && edge.target === "cell:u3" && edge.targetPin === "B");
  const common = getConnectionPoint(join, join.busAdapter.commonPin, "source");
  const input = getConnectionPoint(node(graph, "cell:u3"), "B", "target");
  assertSameContact(trunk.points[0], common);
  assertSameContact(trunk.points.at(-1), input);
  assert.ok(Math.abs(common.x - input.x) + Math.abs(common.y - input.y) <= 64,
    `u3.B Join-to-pin distance was ${Math.abs(common.x - input.x) + Math.abs(common.y - input.y)}px`);
  assert.equal(graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
}

for (const provider of [getLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
  test(`${provider.id} draws u5's tap order and routes the compact u3.B Join to the measured pin`, async () => {
    const design = parseVerilog(source);
    const previous = JSON.stringify(design);
    const { graph } = await buildModuleWorkspace({ module: design.modules[0], moduleLibrary: design.modules,
      cellConfig, layoutProvider: provider, presentationPolicy: bus });
    assertRoutedU5(graph);
    assert.equal(JSON.stringify(design), previous);
  });

  test(`${provider.id} keeps u3 Joins routed when Adjust moves the consumer left or right`, async () => {
    const design = parseVerilog(source);
    const { autoGraph } = await buildModuleWorkspace({ module: design.modules[0], moduleLibrary: design.modules,
      cellConfig, layoutProvider: provider, presentationPolicy: bus });
    const original = node(autoGraph, "cell:u3");
    const originalJoins = autoGraph.nodes.filter(candidate => candidate.gateKind === "join" && candidate.busAdapter?.nodeId === original.id);
    assert.equal(originalJoins.length, 2);
    for (const delta of [-24, 24]) {
      const position = { x: original.x + delta, y: original.y };
      const moved = applyWorkspaceOverrides(autoGraph, { nodePositions: new Map([[original.id, position]]) });
      assertSameContact(node(moved, original.id), position);
      assertRoutedU5(moved);
      for (const join of originalJoins) {
        assertSameContact(node(moved, join.id), { x: join.x + delta, y: join.y });
      }
    }
    assertRoutedU5(autoGraph);
  });
}

test("Compare applies compact adapters only to its Buses side", async () => {
  const design = parseVerilog(`${source}\n${source.replace("module top", "module peer")}`);
  const [leftModule, rightModule] = design.modules;
  const { graphs } = await buildCompareWorkspace({ leftModule, rightModule, moduleLibrary: design.modules,
    cellConfig, layoutProvider: getLayoutProvider(), presentationPolicies: { left: bus, right: { ...bus, connectionMode: "bits" } } });
  assertRoutedU5(graphs.left);
  assert.ok(graphs.right.nodes.every(candidate => !candidate.busAdapter));
  assert.ok(graphs.right.edges.some(edge => edge.net === "w12[1]" && edge.target === "cell:u3"));
  assert.equal(graphs.right.layoutStatus, "routed");
});

test("replaying unchanged real node coordinates from an old Golden keeps the validated compact routes", async () => {
  const design = parseVerilog(source);
  const options = { module: design.modules[0], moduleLibrary: design.modules, layoutProvider: getLayoutProvider(),
    cellConfig, presentationPolicy: bus };
  const before = await buildModuleWorkspace(options);
  const snapshot = createLayoutGolden(before.graph, { layoutOptions: { display: { presentationPolicy: bus } } });
  const restored = getLayoutGoldenState({ ...snapshot, projection: { version: 1, connectionMode: "bus" } });
  assert.ok(restored.skippedBusAdapterGeometry > 0);
  const next = await buildModuleWorkspace({ ...options, nodePositions: restored.nodePositions, nodeSizes: restored.nodeSizes });
  assert.equal(next.graph, next.autoGraph);
  assertRoutedU5(next.graph);
});
