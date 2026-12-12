import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import {
  applyWorkspaceGraphTransforms, buildWorkspaceGraph, selectWorkspaceGraphView
} from "../../src/domains/netlist/netlist_graph_projection.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const layoutProvider = getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
const presentationPolicy = { connectionMode: "bus" };

function FocusedBus(source, faninDepth = 2) {
  const module = parseVerilog(source).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const focused = selectWorkspaceGraphView(full, {
    viewMode: "focused", rootNodeId: "output:y", faninDepth, fanoutDepth: 0
  });
  const visible = applyWorkspaceGraphTransforms(focused, { fullGraph: full, useFanoutHubs: false });
  const before = structuredClone(visible), original = structuredClone(full);
  const projected = projectNetlistBuses(visible, full);
  assert.deepEqual(visible, before);
  assert.deepEqual(full, original);
  return { visible, projected, full };
}

function InputSplit(graph) {
  return graph.nodes.find(node => node.gateKind === "split" &&
    graph.nodes.some(source => source.id === node.busAdapter.nodeId && source.kind === "input"));
}

test("Focused keeps genuinely unused pins and the boundary continuation on a shared visible bit", () => {
  const { visible, projected } = FocusedBus(`module t(input [3:0] a,output y,z);
    OP_BUF v(.A(a[0]),.Y(y)); OP_BUF x(.A(a[0]),.Y(z)); endmodule`);
  assert.deepEqual(visible.nodes.filter(node => node.kind === "input").map(node => node.label), ["a[0]"]);
  const split = InputSplit(projected);
  assert.ok(split);
  assert.equal(split.busWidth, 4);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
  const edges = projected.edges.filter(edge => edge.source === split.id);
  assert.ok(edges.some(edge => edge.target === "cell:v" && edge.sourcePin === "4"));
  assert.ok(edges.some(edge => projected.nodes.find(node => node.id === edge.target)?.kind === "focus-output"));
  assert.ok(edges.every(edge => edge.sourcePin === "4"));
  assert.equal(projected.nodes.find(node => node.id === split.busAdapter.nodeId).busWidth, 4);
});

test(`mapped ${DEFAULT_LAYOUT_PROVIDER_ID} Focused materializes only the one connected tap on a fully used bus`, async () => {
  const source = await readFile(new URL("../fixtures/mapped/equal/eq_002_mapped.v", import.meta.url), "utf8");
  const module = parseVerilog(source).modules[0];
  const { graph } = await buildModuleWorkspace({ module, layoutProvider, presentationPolicy,
    viewMode: "focused", coneRootNodeId: "cell:_161_", faninDepth: 1, fanoutDepth: 0 });
  const split = InputSplit(graph);
  assert.equal(graph.nodes.find(node => node.id === split.busAdapter.nodeId).label, "a_in [31:0]");
  assert.equal(split.busWidth, 32);
  assert.deepEqual(split.busAdapter.taps.map(tap => [tap.rangeLabel, tap.sourceSequencePosition]), [["[0]", 31]]);
  assert.deepEqual(split.busAdapter.hiddenTaps, [{ rangeLabel: "[31:1]", sourceSequencePosition: 0, status: "outside-view" }]);
  assert.equal(split.portDescriptors.length, 2);
  assert.ok(graph.edges.some(edge => edge.source === split.id && edge.target === "cell:_161_" && edge.targetPin === "D"));
  assert.equal(graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(graph), []);
});

test("saved whole-bus geometry cannot stretch a newly compacted Focused Split", async () => {
  const module = parseVerilog(`module t(input [3:0] a,output y,z);
    OP_BUF v(.A(a[0]),.Y(y)); OP_BUF x(.A(a[2]),.Y(z)); endmodule`).modules[0];
  const options = { module, layoutProvider, presentationPolicy };
  const whole = await buildModuleWorkspace(options);
  const snapshot = createLayoutGolden(whole.graph, { layoutOptions: { display: { presentationPolicy } } });
  const imported = getLayoutGoldenState({ ...snapshot, projection: { version: 10, connectionMode: "bus" } });
  const { graph, autoGraph } = await buildModuleWorkspace({ ...options, viewMode: "focused",
    coneRootNodeId: "output:y", faninDepth: 2, fanoutDepth: 0, nodeSizes: imported.nodeSizes });
  assert.ok(InputSplit(graph).height < InputSplit(whole.graph).height);
  assert.equal(InputSplit(graph).height, InputSplit(autoGraph).height);
});

test("Compare resolves loads independently on each side, even with identical input names and a folded alias", async () => {
  const source = `module left(input [3:0] a,output y,z);
    wire t; assign t=a[2]; OP_BUF v(.A(a[0]),.Y(y)); OP_BUF x(.A(t),.Y(z)); endmodule`;
  const modules = parseVerilog(source + "\n" + source.replace("left", "right").replace("a[2]", "a[3]")).modules;
  const { graphs } = await buildCompareWorkspace({ leftModule: modules[0], rightModule: modules[1],
    moduleLibrary: modules, layoutProvider, presentationPolicy, faninDepth: 2, fanoutDepth: 0,
    focusedRootNodeIds: { left: ["output:y"], right: ["output:y"] } });
  for (const [graph, unused, outside] of [[graphs.left, ["[3]", "[1]"], "[2]"], [graphs.right, ["[2]", "[1]"], "[3]"]]) {
    const adapter = InputSplit(graph).busAdapter;
    assert.deepEqual(adapter.taps.filter(tap => tap.status === "unused").map(tap => tap.rangeLabel), unused);
    assert.deepEqual(adapter.hiddenTaps.map(tap => tap.rangeLabel), [outside]);
    assert.equal(adapter.taps.at(-1).rangeLabel, "[0]");
    assert.equal(graph.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(graph), []);
  }
});

test("Split compresses eight consecutive unused bits, respects declaration order and stops at hidden loads", () => {
  const { visible, projected, full } = FocusedBus(`module t(input [4:20] a,output y,z);
    OP_BUF v(.A(a[20]),.Y(y)); OP_BUF x(.A(a[12]),.Y(z)); endmodule`);
  const split = InputSplit(projected);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel),
    ["[4:11]", "[13]", "[14]", "[15]", "[16]", "[17]", "[18]", "[19]", "[20]"]);
  assert.equal(split.portDescriptors[1].busWidth, 8);
  assert.equal(split.busAdapter.taps[0].status, "unused");
  assert.equal(split.busAdapter.hiddenTaps[0].rangeLabel, "[12]");
  const reverse = graph => ({ ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() });
  const reversed = projectNetlistBuses(reverse(visible), reverse(full));
  assert.deepEqual(InputSplit(reversed).busAdapter, split.busAdapter);
  const whole = InputSplit(projectNetlistBuses(full));
  assert.equal(whole.busAdapter.taps[0].rangeLabel, "[4:11]");
  assert.equal(whole.busAdapter.taps[1].net, "a[12]");
  assert.equal(whole.busAdapter.hiddenTaps, undefined);
});

test("Focused differentiates loads by original output pin position on a reordered concatenation", () => {
  const { visible, full, projected } = FocusedBus(`module t(input [2:0] a,output y,z); wire [2:0] w;
    OP_BUF u(.A(a),.Y({w[2],w[0],w[1]})); OP_BUF v(.A(w[2]),.Y(y)); OP_BUF x(.A(w[1]),.Y(z)); endmodule`, 3);
  const split = projected.nodes.find(node => node.busAdapter?.nodeId === "cell:u");
  assert.deepEqual(split.busAdapter.taps.map(tap => [tap.rangeLabel, tap.net]), [["[2]", "w[2]"], ["[0]", null]]);
  assert.deepEqual(split.busAdapter.hiddenTaps, [{ sourceSequencePosition: 2, rangeLabel: "[1]", status: "outside-view" }]);
  const independent = projectNetlistBuses(structuredClone(visible), full);
  assert.deepEqual(independent.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
});

test("a single visible signal cannot relabel mixed output pins from other declarations", () => {
  const { projected } = FocusedBus(`module t(input [3:0] a,output y,z); wire [3:0] w; wire [9:7] b;
    OP_BUF u(.A(a),.Y({w[3],b[9],b[7],b[8]})); OP_BUF v(.A(w[3]),.Y(y)); OP_BUF h(.A(b[9]),.Y(z)); endmodule`, 3);
  const split = projected.nodes.find(node => node.busAdapter?.nodeId === "cell:u");
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[7]", "[8]"]);
  assert.equal(split.busAdapter.hiddenTaps[0].rangeLabel, "[9]");
});

test("unverified source coverage keeps visible branches and reports one scoped partial result through Log and JSONL", () => {
  const { visible, full, projected } = FocusedBus(`module t(input [3:0] a,output y,z);
    assign y=a[0]; assign z=a[2]; endmodule`);
  const incomplete = { ...full, nodes: full.nodes.filter(node => node.ref?.bitIndex !== 2) };
  const partial = projectNetlistBuses(visible, incomplete);
  assert.deepEqual(InputSplit(partial).busAdapter.taps.map(tap => tap.rangeLabel), ["[0]"]);
  const log = createProcessLog(), report = createCellRecognitionReporter();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { side: "right", requestId: 7, document: { documentId: "bus", sourceRevision: 3 } };
  report(write, full, { ...context, displayGraph: projected });
  assert.equal(log.entries().length, 0);
  report(write, incomplete, { ...context, displayGraph: partial });
  report(write, incomplete, { ...context, requestId: 8, displayGraph: partial });
  const { level, details } = JSON.parse(log.toJsonLines());
  assert.equal(level, "warning");
  assert.equal(details.code, "netlist.bus-projection-partial");
  assert.equal(details.operation, "netlist.bus-projection");
  assert.equal(details.side, "right");
  assert.equal(details.requestId, 7);
  assert.deepEqual(details.diagnostics, [{ code: "bus-split-unresolved",
    reason: "unverified-source-positions", omittedSplitAdapters: 1 }]);
  report(write, full, { ...context, displayGraph: projected });
  assert.equal(log.entries().length, 1);
});

test("Focused view retains declared positions for nonadjacent visible input bits", () => {
  const { visible, projected, full } = FocusedBus(`module t(input [3:0] a,output y);
    OP_AND u(.A(a[2]),.B(a[0]),.Y(y)); endmodule`);
  assert.deepEqual(visible.nodes.filter(node => node.kind === "input").map(node => node.label), ["a[2]", "a[0]"]);
  const split = InputSplit(projected);
  assert.ok(split);
  assert.equal(split.busWidth, 4);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
  const branches = projected.edges.filter(edge => edge.source === split.id);
  assert.deepEqual(branches.map(edge => [edge.sourcePin, edge.targetPin]).sort(), [["2", "A"], ["4", "B"]]);
  assert.ok(branches.every(edge => edge.sourceSequencePosition < split.busWidth));
  const reversed = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, full);
  assert.deepEqual(InputSplit(reversed).busAdapter, split.busAdapter);
});
