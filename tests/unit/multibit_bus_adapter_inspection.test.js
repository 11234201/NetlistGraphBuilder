import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { createAppState } from "../../src/app/appState.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { createSelectionNavigationController } from "../../src/app/selection_navigation_controller.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createViewHistoryEntry } from "../../src/app/viewHistory.js";
import { getCompareNodeSelectionKind } from "../../src/domains/netlist/compare_objects.js";
import { findGraphNetEdges } from "../../src/domains/netlist/graph_object_refs.js";
import { inspectNetlistBusAdapter } from "../../src/domains/netlist/netlist_bus_adapter_inspection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import {
  applyWorkspaceGraphTransforms, buildWorkspaceGraph, selectWorkspaceGraphView
} from "../../src/domains/netlist/netlist_graph_projection.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

const muxSource = await readFile(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");

function graphs(source) {
  const module = parseVerilog(source).modules[0];
  const full = normalizeGraphAliases(buildSchematicGraph(module, { connectionMode: "bus" }), { showAliases: false });
  return { module, full, displayed: projectNetlistBuses(full) };
}

function readRows(inspection) {
  return inspection.busMapping.rows.map(({ pin, bits, direction, net, peerTarget }) =>
    [pin, bits, direction, net, peerTarget?.label]);
}

test("Inspector shows ordered Join and Split pins from the active projection in Single and Compare", () => {
  const { module, full, displayed } = graphs(muxSource);
  const join = displayed.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u3" && busAdapter.pin === "B");
  const split = displayed.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u5" && busAdapter.pin === "Y");
  assert.deepEqual(readRows(inspectNetlistBusAdapter(displayed, join)), [
    ["out", "[1:0]", "output", "2 bit", "u3.B"],
    ["1", "[1]", "input", "w12[1]", "Split.1"],
    ["2", "[0]", "input", "sig", "sig"]
  ]);
  assert.deepEqual(readRows(inspectNetlistBusAdapter(displayed, split)), [
    ["in", "[1:0]", "input", "w12[1:0]", "u5.Y"],
    ["1", "[1]", "output", "w12[1]", "Join.1"],
    ["2", "[0]", "output", "w12[0]", "q2_reg.next_state"]
  ]);
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { currentModule: module, fullGraph: full, graph: displayed });
  Object.assign(state.compare, { selectedKind: "wiring", selectedName: split.id, selectedSide: "right" });
  state.compare.fullGraphs.right = full;
  state.compare.graphs.right = displayed;
  const inspector = createInspectorController({ state, elements: {
    details, leftMount: { querySelectorAll: () => [] }, rightMount: { querySelectorAll: () => [], querySelector: () => null }
  }, services: {
    compareViewSessions: { readState: side => ({ selectedObjectRef: side === "right" ? { kind: "wiring", localId: split.id } : null }) },
    updateCellDefinitionControls() {}, getNodeInstance: () => null, cssEscape: value => value
  } });
  inspector.renderSelection(join);
  assert.match(details.innerHTML, /Single · top/);
  assert.match(details.innerHTML, /data-bus-mapping="join"/);
  assert.match(details.innerHTML, /data-selection-target-id="cell:u3"[^>]*><code>u3\.B/);
  inspector.refreshCompareSelection();
  assert.match(details.innerHTML, /B · Compare · top/);
  assert.match(details.innerHTML, /data-bus-mapping="split"/);
  assert.match(details.innerHTML, /data-selection-target-id="cell:u5"[^>]*><code>u5\.Y/);

  const selected = [];
  const navigation = createSelectionNavigationController({ state, elements: {}, services: {
    selectCompareObject: (...args) => selected.push(args), setStatus() {}
  } });
  navigation.navigateCompareSelectionTarget({ kind: "node", id: join.id });
  assert.deepEqual(selected, [[getCompareNodeSelectionKind(join), join.id, true, "right"]]);
  assert.equal(getCompareNodeSelectionKind(join), "wiring");
});

test("Join preserves grouped, reversed and repeated sources with escaped display labels", () => {
  const { displayed } = graphs(String.raw`module t(input [1:0] \<a[0]> ,input b,output [3:0] y);
    OP_BUF x(.A({\<a[0]> [0],\<a[0]> [1],b,b}),.Y(y)); endmodule`);
  const join = displayed.nodes.find(({ gateKind }) => gateKind === "join");
  const inspection = inspectNetlistBusAdapter(displayed, join);
  assert.deepEqual(inspection.busMapping.rows.slice(1).map(({ bits, net, netTarget }) => [bits, net, netTarget.name]), [
    ["[2:3]", String.raw`\<a[0]> [1:0]`, "<a[0]>[1:0]"], ["[1]", "b", "b"], ["[0]", "b", "b"]
  ]);
  const html = renderObjectDetails(inspection);
  assert.match(html, /data-selection-target-name="&lt;a\[0\]&gt;\[1:0\]"/);
  assert.match(html, /\\&lt;a\[0\]&gt; \[1:0\]/);
  assert.doesNotMatch(html, /<a\[0\]>/);
});

test("Split preserves declared ascending positions and shares overlapping slice bits", () => {
  const { displayed } = graphs(`module t(input [0:3] a,output [1:0] hi,lo,again);
    OP_BUF h(.A(a[0:1]),.Y(hi)); OP_BUF l(.A(a[1:2]),.Y(lo)); OP_BUF l2(.A(a[1:2]),.Y(again)); endmodule`);
  const split = displayed.nodes.find(({ gateKind }) => gateKind === "split");
  const before = structuredClone(displayed);
  const rows = readRows(inspectNetlistBusAdapter(displayed, split));
  assert.deepEqual(rows.slice(0, 1).map(([, bits, direction]) => [bits, direction]), [["[0:3]", "input"]]);
  assert.deepEqual(rows.slice(1).map(([, bits, , signal]) => [bits, signal]), [
    ["[0]", "a[0]"], ["[1]", "a[1]"], ["[2]", "a[2]"], ["[3]", undefined]
  ]);
  const joins = new Map(displayed.nodes.filter(node => node.gateKind === "join" &&
    ["cell:h", "cell:l", "cell:l2"].includes(node.busAdapter?.nodeId)).map(node => [node.busAdapter.nodeId, node.id]));
  const inspection = inspectNetlistBusAdapter(displayed, split);
  const mapping = inspection.busMapping.rows;
  assert.equal(mapping[1].peerTarget.id, joins.get("cell:h"));
  assert.deepEqual(mapping[2].peerTargets.map(peer => peer.id).sort(), [...joins.values()].sort());
  assert.deepEqual(mapping[3].peerTargets.map(peer => peer.id).sort(),
    [joins.get("cell:l"), joins.get("cell:l2")].sort());
  assert.equal(mapping[1].peerTarget.terminalLabel, "h.A");
  const html = renderObjectDetails(inspection);
  for (const [receiver, label] of [["cell:l", "l.A"], ["cell:l2", "l2.A"]]) {
    const target = mapping[3].peerTargets.find(peer => peer.id === joins.get(receiver));
    assert.equal(target.label, "Join.2");
    assert.equal(target.terminalLabel, label);
    assert.equal(target.terminalId, undefined, "a Join is the navigation target, not a cell pin");
    assert.ok(html.includes('title="Locate ' + label + ' · Join.2"'));
    assert.ok(html.includes("<code>" + label + " · Join.2</code>"));
  }
  assert.equal(mapping[4].peerTarget, null);
  assert.deepEqual(inspectNetlistBusAdapter({ ...displayed, nodes: [...displayed.nodes].reverse(),
    edges: [...displayed.edges].reverse() }, split), inspection);
  assert.deepEqual(displayed, before);
});

test("Split Inspector lists every load of a shared bit and marks unused pins empty", () => {
  const { displayed } = graphs(`module t(input [3:0] a,input m,output y,z);
    assign y=a[0]&m; assign z=a[0]|m; endmodule`);
  const split = displayed.nodes.find(({ gateKind }) => gateKind === "split");
  const inspection = inspectNetlistBusAdapter(displayed, split);
  assert.deepEqual(inspection.busMapping.rows.map(row => row.bits), ["[3:0]", "[3]", "[2]", "[1]", "[0]"]);
  assert.deepEqual(inspection.busMapping.rows.slice(1, 4).map(row => [row.netTarget, row.peerTarget]),
    [[null, null], [null, null], [null, null]]);
  const peers = inspection.busMapping.rows[4].peerTargets;
  assert.deepEqual(peers.map(peer => peer.label).sort(), ["y.A", "z.A"]);
  const html = renderObjectDetails(inspection);
  assert.match(html, /data-bus-mapping-pin="4"/);
  assert.match(html, /y\.A/);
  assert.match(html, /z\.A/);
});

test("Focused Split Inspector distinguishes hidden loads from unused bits in source order", () => {
  const module = parseVerilog(`module t(input [0:4] a, output y,z,w);
    OP_BUF v(.A(a[3]),.Y(y)); OP_BUF x(.A(a[1]),.Y(z)); OP_BUF p(.A(a[4]),.Y(w)); endmodule`).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const focused = selectWorkspaceGraphView(full, {
    viewMode: "focused", rootNodeId: "output:y", faninDepth: 2, fanoutDepth: 0
  });
  const visible = applyWorkspaceGraphTransforms(focused, { fullGraph: full, useFanoutHubs: false });
  const displayed = projectNetlistBuses(visible, full);
  const split = displayed.nodes.find(node => node.gateKind === "split");
  const before = structuredClone(displayed);
  const inspection = inspectNetlistBusAdapter(displayed, split);
  const { rows } = inspection.busMapping;
  assert.deepEqual(rows.map(row => [row.bits, row.status]), [
    ["[0:4]", undefined], ["[0]", "unused"], ["[1]", "outside-view"],
    ["[2]", "unused"], ["[3]", undefined], ["[4]", "outside-view"]
  ]);
  assert.deepEqual(rows.filter(row => row.status === "outside-view").map(row => row.pin), [null, null]);
  assert.ok(rows.filter(row => row.status === "unused").every(row => row.pin));
  assert.ok(rows.filter(row => row.status).every(row => !row.netTarget && !row.peerTarget));
  assert.equal(rows[4].netTarget.name, "a[3]");
  assert.equal(rows[4].peerTarget.id, "cell:v");
  assert.equal(rows[4].peerTarget.terminalId, "A");
  const html = renderObjectDetails(inspection);
  assert.equal(html.match(/Outside view/g)?.length, 2);
  assert.equal(html.match(/Unused/g)?.length, 2);
  assert.match(html, /data-selection-target-id="cell:v"/);
  assert.doesNotMatch(html, /data-selection-target-id="cell:[xp]"/);
  assert.deepEqual(displayed, before);
});

test("Route net exclusions stay distinct from out-of-view loads and unused pins", () => {
  const module = parseVerilog(`module t(input [3:0] a,output y,z);
    OP_AND u(.A(a[1]),.B(a[0]),.Y(y)); OP_BUF v(.A(a[2]),.Y(z)); endmodule`).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  for (const viewMode of ["focused", "whole"]) {
    const query = selectWorkspaceGraphView(full, { viewMode, rootNodeId: "output:y", faninDepth: 2, fanoutDepth: 0 });
    const view = applyWorkspaceGraphTransforms(query, { fullGraph: full, unroutedNets: ["a[1]"] });
    const displayed = projectNetlistBuses(view, full);
    const inspection = inspectNetlistBusAdapter(displayed, displayed.nodes.find(node => node.gateKind === "split"));
    assert.deepEqual(inspection.busMapping.rows.map(row => row.status), [
      undefined, "unused", viewMode === "focused" ? "outside-view" : undefined, "unrouted", undefined
    ]);
    assert.match(renderObjectDetails(inspection), /Not routed/);
  }
});

test("whole-bus fanout does not mark bits that bypass the Split as unused", async () => {
  const source = await readFile(new URL("../fixtures/multibit/04_concat_replicate.v", import.meta.url), "utf8");
  const full = buildWorkspaceGraph(parseVerilog(source).modules[0]);
  const displayed = projectNetlistBuses(applyWorkspaceGraphTransforms(full), full);
  const split = displayed.nodes.find(node => node.gateKind === "split" && node.busAdapter.nodeId === 'bus-port:["input","a"]');
  const inspection = inspectNetlistBusAdapter(displayed, split);
  assert.deepEqual(inspection.busMapping.rows.map(row => row.bits), ["[7:0]", "[7:4]", "[3]", "[2]", "[1]", "[0]"]);
  assert.doesNotMatch(renderObjectDetails(inspection), /Unused|Outside view/);
});

test("Split Inspector links every distinct net on a shared bit pin", () => {
  const { displayed } = graphs(`module t(input [3:0] a, output [7:0] y, output z);
    wire [3:0] w;
    OP_BUF u(.A(a), .Y(w));
    assign y[7:4] = w;
    OP_BUF v(.A(w[0]), .Y(z)); endmodule`);
  const before = structuredClone(displayed);
  const split = displayed.nodes.find(node => node.gateKind === "split" && node.busAdapter?.nodeId === "cell:u");
  const branches = displayed.edges.filter(edge => edge.source === split.id && edge.sourcePin === "4");
  assert.deepEqual(branches.map(edge => edge.net).sort(), ["w[0]", "y[4]"]);

  const inspection = inspectNetlistBusAdapter(displayed, split);
  const row = inspection.busMapping.rows.find(item => item.pin === "4");
  assert.deepEqual(row.peerTargets.map(peer => peer.label).sort(), ["Join.4", "v.A"]);
  const receiver = displayed.nodes.find(node => node.kind === "output" && node.ref?.name === "y");
  assert.equal(row.peerTargets.find(peer => peer.label === "Join.4").terminalLabel, receiver.label);
  assert.deepEqual(row.netTargets?.map(target => target.name).sort(), ["w[0]", "y[4]"]);
  for (const netTarget of row.netTargets) {
    assert.equal(netTarget.kind, "net");
    const matching = findGraphNetEdges(displayed, netTarget.name);
    assert.ok(matching.some(edge => branches.includes(edge)), `${netTarget.name} must locate its own Split branch`);
  }
  assert.deepEqual(new Set(row.netTargets.flatMap(target => findGraphNetEdges(displayed, target.name))
    .filter(edge => branches.includes(edge)).map(edge => edge.id)), new Set(branches.map(edge => edge.id)));

  const html = renderObjectDetails(inspection);
  const pinHtml = html.match(/<tr data-bus-mapping-pin="4">([\s\S]*?)<\/tr>/)?.[1];
  assert.ok(pinHtml);
  assert.match(pinHtml, /data-selection-target-name="y\[4\]"[^>]*><code>y\[4\]<\/code><\/button>/);
  assert.match(pinHtml, /data-selection-target-name="w\[0\]"[^>]*><code>w\[0\]<\/code><\/button>/);
  assert.deepEqual(displayed, before);
});

test("Join and Split use the resolved formal indices of a hierarchical instance", () => {
  const design = parseVerilog(`module top(input a,b,output h,l);
    wire [9:8] w;
    child #(.BASE(8)) u(.A({a,b}),.Y(w));
    BUF x(.A(w[9]),.Y(h)); BUF y(.A(w[8]),.Y(l)); endmodule
    module child #(parameter BASE = 4) (input [BASE:BASE+1] A, output [BASE+1:BASE] Y);
    assign Y=A; endmodule`);
  const full = buildWorkspaceGraph(design.modules[0], { moduleLibrary: design.modules, connectionMode: "bus" });
  const projected = projectNetlistBuses(full);
  const join = projected.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u" && busAdapter.pin === "A");
  const split = projected.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u" && busAdapter.pin === "Y");
  assert.deepEqual(readRows(inspectNetlistBusAdapter(projected, join)), [
    ["out", "[8:9]", "output", "2 bit", "u.A"],
    ["1", "[8]", "input", "a", "a"],
    ["2", "[9]", "input", "b", "b"]
  ]);
  assert.deepEqual(readRows(inspectNetlistBusAdapter(projected, split)), [
    ["in", "[9:8]", "input", "w[9:8]", "u.Y"],
    ["1", "[9]", "output", "w[9]", "x.A"],
    ["2", "[8]", "output", "w[8]", "y.A"]
  ]);
});

test("Join keeps actual lane positions when formal width differs or is unresolved", () => {
  const design = parseVerilog(`module top(input a,b,c);
    child #(.BASE(8)) resized(.A({a,b,c}));
    child #(.BASE(MISSING)) unresolved(.A({a,b,c})); endmodule
    module child #(parameter BASE = 4) (input [BASE:BASE+1] A); endmodule`);
  const full = buildWorkspaceGraph(design.modules[0], { moduleLibrary: design.modules, connectionMode: "bus" });
  const projected = projectNetlistBuses(full);
  for (const instance of ["resized", "unresolved"]) {
    const join = projected.nodes.find(({ busAdapter }) => busAdapter?.nodeId === `cell:${instance}`);
    assert.deepEqual(inspectNetlistBusAdapter(projected, join).busMapping.rows.map(row => row.bits),
      ["[2:0]", "[2]", "[1]", "[0]"]);
  }
  assert.ok(full.diagnostics.some(item => item.code === "parameter-reference-unknown" && item.instance === "unresolved"));
});

test("Single preserves adapter selection through redraw and history in its owning occurrence", () => {
  const module = parseVerilog(muxSource).modules[0];
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = module;
  state.occurrenceContext = { rootModuleName: "parent", occurrencePath: ["left"] };
  const build = (connectionMode, occurrencePath = state.occurrenceContext.occurrencePath) =>
    buildWorkspaceGraph(module, { connectionMode, occurrencePath });
  state.fullGraph = build("bus");
  state.graph = projectNetlistBuses(state.fullGraph);
  const join = state.graph.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u3" && busAdapter.pin === "B");
  const cell = state.fullGraph.nodes.find(({ id }) => id === "cell:u3");
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  bridge.dispatch({ type: "focus.set", objectRef: bridge.objectRefForNode(cell) });
  bridge.dispatch({ type: "selection.set", objectRef: bridge.objectRefForNode(join) });
  bridge.dispatch({ type: "viewport.set", viewport: { x: 7, y: 1, scale: 2 } });
  assert.equal(state.selectedNodeId, join.id);
  assert.deepEqual(bridge.readState().selectedObjectRef.occurrencePath, ["left"]);
  const entry = createViewHistoryEntry(state);
  assert.equal(entry.selectedNodeId, join.id);

  const bus = projectNetlistBuses(state.fullGraph);
  const bits = build("bits");
  bridge.refreshNavigation(bus);
  assert.equal(state.selectedNodeId, join.id, "refresh uses the accepted graph before it is assigned to state");
  bridge.refreshNavigation(bits);
  assert.equal(state.selectedNodeId, null, "the committed Bits graph omits the adapter");
  assert.equal(bridge.readState().selectedObjectRef, null);
  state.graph = bits;
  bridge.refreshNavigation(bus);
  assert.equal(state.selectedNodeId, null, "returning to Bus does not revive a cleared selection");
  assert.deepEqual(state.focusedRootNodeIds, [cell.id]);
  state.graph = bus;
  bridge.dispatch({ type: "selection.clear" });
  assert.equal(bridge.importNavigation(entry).selectedObjectRef.localId, join.id);
  assert.equal(state.selectedNodeId, join.id);

  state.occurrenceContext = { rootModuleName: "parent", occurrencePath: ["right"] };
  state.fullGraph = build("bus");
  bridge.refreshNavigation(projectNetlistBuses(state.fullGraph));
  assert.equal(state.selectedNodeId, null, "a matching adapter ID in another occurrence is not the selected object");
});

test("Split uses the declared tap owner, escapes the label, and retains the Join when the receiver is unavailable", () => {
  const { displayed } = graphs(muxSource);
  const split = displayed.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u5" && busAdapter.pin === "Y");
  const owner = displayed.nodes.find(node => node.id === "cell:u3");
  const renamed = { ...displayed, nodes: displayed.nodes.map(node => node === owner ? { ...node, label: '<tap & "load">' } : node) };
  const inspection = inspectNetlistBusAdapter(renamed, split);
  const peer = inspection.busMapping.rows[1].peerTarget;
  assert.equal(peer.terminalLabel, '<tap & "load">.B');
  const html = renderObjectDetails(inspection);
  assert.match(html, /&lt;tap &amp; &quot;load&quot;&gt;\.B/);
  assert.doesNotMatch(html, /<tap/);
  for (const nodes of [displayed.nodes.filter(node => node !== owner),
    displayed.nodes.map(node => node === owner ? { ...node, label: undefined } : node)]) {
    const unqualified = inspectNetlistBusAdapter({ ...displayed, nodes }, split).busMapping.rows[1].peerTarget;
    assert.deepEqual(unqualified, { kind: "node", id: peer.id, label: "Join.1" });
  }
});
