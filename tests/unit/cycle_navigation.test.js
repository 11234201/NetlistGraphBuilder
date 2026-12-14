import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { applyLayoutGoldenState } from "../../src/app/layoutGoldenImport.js";
import { buildModuleFullGraph, buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { decodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";

const source = "module top(input a, output y, output z); wire x; assign x=z; assign z=x; assign y=a; endmodule";
const design = parseVerilog(source);
const module = design.modules[0];
const options = { module, layoutProvider: getLayoutProvider(), showAliases: false };
const oldRoot = "assign:y:a", cycleRoot = "assign:x:z";
const focused = { viewMode: "focused", focusedRootNodeIds: [oldRoot], activeFocusedRootNodeId: oldRoot };

function setup() {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.document = { documentId: "doc" };
  state.design = design;
  state.currentModule = module;
  state.fullGraph = state.graph = buildModuleFullGraph(options);
  state.compare.leftModuleName = state.compare.rightModuleName = module.name;
  state.compare.fullGraphs = { left: state.fullGraph, right: state.fullGraph };
  return { state, ...createTestViewBridges(state) };
}

test("an older Golden focused on a now folded assign restores the first frame and Single navigation", async () => {
  const old = await buildModuleWorkspace({ ...options, ...focused, preserveLegacyProjection: true });
  assert.ok(old.graph.nodes.some(node => node.id === oldRoot));
  const saved = createLayoutGolden(old.graph, { layoutOptions: { display: { ...focused,
    presentationPolicy: { connectionMode: "bus" } } } });
  saved.projection.version = 11;
  const imported = getLayoutGoldenState(saved);
  const candidate = applyLayoutGoldenState({}, imported);
  const current = await buildModuleWorkspace({ ...options, ...candidate });
  assert.equal(current.graph.layoutStatus, "routed");
  assert.deepEqual(current.graph.nodes.map(node => node.id).sort(), ["input:a", "output:y"]);
  const { state, singleViewSession } = setup();
  applyLayoutGoldenState(state, imported, value => singleViewSession.importNavigation(value));
  assert.deepEqual(state.focusedRootNodeIds, ["net:y"]);
  assert.equal(state.activeFocusedRootNodeId, "net:y");
  assert.equal(state.focusedRootRefs[0].kind, "net");
  assert.deepEqual(imported.display.focusedRootNodeIds, [oldRoot]);
});

test("Session and Compare preserve the real loop, migrate active roots and coalesce an existing net root", async () => {
  const session = decodeSessionSnapshot({ version: 2, connectionProjectionVersion: 11,
    ...focused, source, moduleName: "top", focusedRootNodeIds: [cycleRoot, oldRoot, "net:y"],
    focusedRootRefs: [cycleRoot, oldRoot].map(localId =>
      ({ documentId: "doc", unitId: "top", kind: "assign", localId })) });
  const { state, singleViewSession, compareViewSessions } = setup();
  singleViewSession.importNavigation(session);
  assert.deepEqual(state.focusedRootNodeIds, [cycleRoot, "net:y"]);
  assert.equal(state.activeFocusedRootNodeId, "net:y");
  const compare = { focusedRootNodeIds: { left: [oldRoot], right: [cycleRoot] },
    activeFocusedRootNodeId: { left: oldRoot, right: cycleRoot } };
  const result = await buildCompareWorkspace({ ...options, ...compare, leftModule: module, rightModule: module });
  assert.deepEqual(result.graphs.left.nodes.map(node => node.id).sort(), ["input:a", "output:y"]);
  assert.ok(result.graphs.right.nodes.some(node => node.id === cycleRoot));
  compareViewSessions.importNavigation(compare);
  assert.deepEqual(state.compare.focusedRootNodeIds, { left: ["net:y"], right: [cycleRoot] });
  assert.deepEqual(state.compare.activeFocusedRootNodeId, { left: "net:y", right: cycleRoot });
});

test("only folded IDs resolve to the recorded canonical lane, including alongside explicit net roots", () => {
  const vector = parseVerilog("module t(input [1:0] a, output [1:0] y); assign y=a; endmodule").modules[0];
  const graph = buildModuleFullGraph({ module: vector, connectionMode: "bits" });
  const lane = graph.aliases.find(alias => alias.lhs === "y[1]");
  const roots = { mode: "focused", rootNodeIds: [lane.nodeId], rootNetIds: ["y[0]"] };
  const { visibleGraph } = queryNetlistView(graph, roots);
  assert.deepEqual(new Set(visibleGraph.edges.map(edge => edge.net)), new Set(["y[0]", "y[1]"]));
  const visible = buildModuleFullGraph({ module: vector, connectionMode: "bits", showAliases: true });
  assert.ok(queryNetlistView(visible, roots).visibleGraph.nodes.some(node => node.id === lane.nodeId));
  const missing = queryNetlistView(graph, { mode: "focused", rootNodeId: "assign:y:a:missing" });
  assert.deepEqual(missing.visibleGraph.nodes, []);
});
