import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectForeignTerminalJoins, projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { inspectNetAttributes } from "../../src/analysis/inspection_attributes.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { encodeSessionSnapshot, decodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createModuleWorker } from "../helpers/module_worker.js";
import { inspectNetlistBusAdapter } from "../../src/domains/netlist/netlist_bus_adapter_inspection.js";

function fixture(key) {
  return readFileSync(new URL(`../fixtures/multibit/identity_${key}.v`, import.meta.url), "utf8");
}

function project(text, connectionMode = "bus", showAliases = false) {
  const moduleLibrary = parseVerilog(text).modules;
  const full = buildWorkspaceGraph(moduleLibrary.at(-1), { moduleLibrary, connectionMode, showAliases });
  const visible = queryNetlistView(full, { mode: "whole" }, { useFanoutHubs: false }).visibleGraph;
  const display = projectForeignTerminalJoins(connectionMode === "bus" ? projectNetlistBuses(visible, full) : visible, full);
  return { full, display };
}

function aliasPairs(graph) {
  return graph.signalConnections.aliases.map(({ lhs, rhs }) => [lhs, rhs]);
}

const span = (signalId, left, right) => ({ signalId, left, right });
function expressionResult(full) {
  const ops = full.nodes.filter(n => n.operatorInfo?.origin === "expression");
  assert.equal(ops.length, 1);
  const drivers = full.signalConnections.drivers.filter(d => d.endpoint.nodeId === ops[0].id && d.endpoint.rawPin === "Y");
  assert.ok(drivers.length);
  assert.equal(new Set(drivers.map(d => d.signalId)).size, 1);
  return drivers[0].signalId;
}

test("A: keep assignment positions, unused lanes and the selected branch's attribute interval separate", () => {
  for (const mode of ["bus", "bits"]) {
    for (const visible of [false, true]) {
      const { full } = project(fixture("a"), mode, visible);
      const root = expressionResult(full);
      assert.deepEqual(new Set(aliasPairs(full)), new Set([
        [span("y", 7, 4), span("sum", 3, 0)],
        [span("y", 3, 0), span("c", 3, 0)],
        [span("sum", 7, 0), span(root, 7, 0)]
      ]));
    }
  }
  const { full, display } = project(fixture("a"));
  const split = display.nodes.find(n => n.gateKind === "split");
  const join = display.nodes.find(n => n.gateKind === "join");
  const edge = display.edges.find(e => e.source === split.id && e.target === join.id);
  const trunk = display.edges.find(e => e.target === split.id);
  assert.equal(trunk.syntheticNet, true);
  assert.equal(trunk.net, split.busAdapter.commonNet);
  assert.equal(trunk.signalSpan, undefined);
  assert.equal(trunk.label, "sum[7:0]");
  assert.deepEqual(trunk.logicalSignalRange, span("sum", 7, 0));
  assert.equal(inspectNetlistBusAdapter(display, split).signal.name, "sum[7:0]");
  assert.deepEqual([edge.sourceSignalSpan.signalId, edge.sourceSignalSpan.left, edge.sourceSignalSpan.right], ["sum", 3, 0]);
  assert.deepEqual([edge.sourceSequencePosition, edge.targetSequencePosition, edge.busWidth], [4, 0, 4]);
  assert.deepEqual(split.busAdapter.taps.filter(t => t.status === "unused").map(t => t.rangeLabel), ["[7]", "[6]", "[5]", "[4]"]);
  assert.deepEqual(display.edges.find(e => e.source === join.id).logicalSignalRange, span("y", 7, 0));
  const values = inspectNetAttributes(full, "y[7:4]").attributes.map(a => a.value);
  assert.deepEqual(values.sort(), ["real_sum", "real_y"]);
});

test("B: the low four result bits are the independent reference for both LHS spellings", () => {
  for (const key of ["b", "b_explicit"]) {
    const { full, display } = project(fixture(key));
    assert.deepEqual(aliasPairs(full), [[span("y", 3, 0), span(expressionResult(full), 3, 0)]]);
    const split = display.nodes.find(n => n.gateKind === "split");
    const used = split.busAdapter.taps.filter(t => t.net);
    assert.deepEqual(used.map(t => [t.rangeLabel, t.sourceSequencePosition]), [["[3:0]", 4]]);
  }
});

test("C: z annotations stay isolated from both spellings of y in both modes", () => {
  for (const [key, mode] of [["c_explicit", "bus"], ["c", "bits"], ["c", "bus"], ["c_explicit", "bits"]]) {
    const { full } = project(fixture(key), mode);
    assert.deepEqual(inspectNetAttributes(full, "z").attributes.map(a => a.value).sort(), ["B", "Z"]);
  }
});

test("D: one named result feeds two independent output aliases", () => {
  const { full, display } = project(fixture("d"));
  const root = expressionResult(full);
  const pairs = aliasPairs(full);
  assert.deepEqual(new Set(pairs), new Set([
    [span("sum", 7, 0), span(root, 7, 0)],
    [span("y", 7, 0), span("sum", 7, 0)],
    [span("z", 7, 0), span("sum", 7, 0)]
  ]));
  const branches = display.edges.filter(e => e.net === "y" || e.net === "z");
  assert.equal(branches.length, 2);
  assert.ok(branches.every(e => e.sourceBusNet === "sum[7:0]" && e.label === "sum[7:0]"));
  assert.deepEqual(branches.map(e => e.net).sort(), ["y", "z"]);
  assert.equal(branches[0].source, branches[1].source);
  assert.notEqual(branches[0].target, branches[1].target);
});

test("A: session and Worker transfer keep both adapter hits and the full result driver", async t => {
  const text = fixture("a");
  const moduleLibrary = parseVerilog(text).modules;
  const before = structuredClone(moduleLibrary);
  const session = decodeSessionSnapshot(encodeSessionSnapshot(createSessionSnapshot({
    currentSource: text, currentSourceLabel: "identity_a.v", currentModule: moduleLibrary[0],
    viewMode: "whole", presentationPolicy: { connectionMode: "bus" }
  })));
  const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
  const compute = createWorkspaceComputeRuntime(() => createModuleWorker(entry, []));
  t.after(() => compute.dispose());
  const { graph, fullGraph, scene } = await compute.build({
    module: moduleLibrary[0], moduleLibrary, layoutProvider: getLayoutProvider(),
    viewMode: session.viewMode, presentationPolicy: session.presentationPolicy,
    artifactIdentity: { documentId: "identity", sourceRevision: 1, unitId: "t", sessionId: "single" }
  });
  const svg = renderSvgScene(scene);
  const adapters = graph.nodes.filter(node => node.busAdapter);
  assert.deepEqual(adapters.map(n => n.gateKind).sort(), ["join", "split"]);
  for (const adapter of adapters) {
    const trunk = graph.edges.find(e => e.busAdapterNodeId === adapter.id);
    assert.equal(trunk.busWidth, 8);
    assert.ok(svg.includes(`data-net="${trunk.net.replaceAll('"', "&quot;")}"`));
  }
  const root = expressionResult(fullGraph);
  assert.deepEqual(aliasPairs(fullGraph).find(([lhs]) => lhs.signalId === "sum"),
    [span("sum", 7, 0), span(root, 7, 0)]);
  assert.deepEqual(moduleLibrary, before);
});

test("the source declaration sets bit order for both selected and unused positions", () => {
  for (const [declaration, low, high] of [["0:7", "4:7", 0], ["15:8", "11:8", 15], ["-1:-8", "-5:-8", -1]]) {
    const text = `module t(input [7:0] a,b,output [3:0] y);wire signed [${declaration}] sum;
      assign sum=a+b;assign y=sum[${low}];endmodule`;
    const { display, full } = project(text);
    const split = display.nodes.find(n => n.gateKind === "split");
    const adapter = inspectNetlistBusAdapter(display, split);
    assert.equal(adapter.signal.name, `sum[${declaration}]`);
    assert.equal(adapter.busMapping.rows[0].bits, `[${declaration}]`);
    assert.equal(adapter.busMapping.rows[1].bits, `[${high}]`);
    assert.equal(adapter.busMapping.rows.at(-1).bits, `[${low}]`);
    assert.equal(full.signalConnections.declarations.sum.signed, true);
  }
});

test("a narrow target or a compound LHS cannot name the complete result", () => {
  for (const text of [fixture("b"), "module t(input [7:0] a,b,output [3:0] y,z);assign {y,z}=a+b;endmodule"]) {
    const { full, display } = project(text);
    const cell = full.nodes.find(n => n.operatorInfo?.origin === "expression");
    assert.equal(cell.operatorInfo.source.resultTarget, undefined);
    const trunk = display.edges.find(e => e.busAdapterNodeId && e.source === cell.id);
    assert.ok(trunk);
    assert.notEqual(trunk.logicalSignalRange?.signalId, "y");
    assert.notEqual(trunk.logicalSignalRange?.signalId, "z");
    assert.doesNotMatch(trunk.label, /@expression|[{}]/);
  }
});

test("escaped declarations and named slices keep their actual direction, independent of edge order", () => {
  for (const [name, assign, label] of [
    ["\\sum<&> ", "\\sum<&> ", "\\sum<&> [7:0]"],
    ["sum", "sum[7:0]", "sum[7:0]"]
  ]) {
    const text = `module t(input [7:0] a,b,output [3:0] y);wire [7:0] ${name};
      assign ${assign}=a+b; assign y=${name}[3:0]; endmodule`;
    const { full } = project(text);
    const before = structuredClone(full);
    for (const graph of [full, { ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed() }]) {
      const projected = projectNetlistBuses(graph, graph);
      const split = projected.nodes.find(n => n.gateKind === "split");
      const trunk = projected.edges.find(e => e.target === split.id);
      assert.equal(trunk.label, label);
      assert.equal(trunk.logicalSignalRange.left, 7);
      assert.equal(trunk.logicalSignalRange.right, 0);
    }
    assert.deepEqual(full, before);
  }
});

test("a parent wire is available on an instance Split, while a concatenated actual stays distinct", () => {
  const { display } = project(`module child(input [7:0] A, output [7:0] Y); assign Y=A; endmodule
    module t(input [7:0] a,input [3:0] b,output [7:0] y);wire [7:0] w;
      child u(.A(a),.Y(w)); child v(.A({w[3:0],b}),.Y(y)); endmodule`);
  const split = display.edges.find(e => e.busAdapterNodeId && e.source === "cell:u");
  assert.deepEqual(split.logicalSignalRange, span("w", 7, 0));
  const join = display.edges.find(e => e.busAdapterNodeId && e.target === "cell:v");
  assert.equal(join.logicalSignalRange, undefined);
  const mapping = inspectNetlistBusAdapter(display, display.nodes.find(n => n.id === join.source));
  assert.match(mapping.signal.name, /w\[3:0\].*b/);
});

test("incomplete or visible assignment evidence cannot cross to the declared result", () => {
  const { full } = project(fixture("a"));
  const root = expressionResult(full);
  const aliases = full.aliases.filter(pair => pair.rhsRange?.signalId !== root || pair.position !== 0);
  assert.ok(aliases.length < full.aliases.length);
  for (const subset of [aliases, []]) {
    const graph = projectNetlistBuses({ ...full, aliases: subset });
    const trunk = graph.edges.find(edge => edge.busAdapterNodeId && edge.source.startsWith("cell:"));
    assert.equal(trunk.logicalSignalRange.signalId, root);
    assert.equal(graph.signalConnections.declarations[root].expressionResult, true);
    assert.doesNotMatch(trunk.label, /sum|@expression/);
  }
});
