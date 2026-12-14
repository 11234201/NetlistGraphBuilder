import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { createAppState } from "../../src/app/appState.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createViewHistoryEntry } from "../../src/app/viewHistory.js";
import { lostProjectedSelection } from "../../src/app/view_navigation_import.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { findCompareNode, getCompareNodeName, getCompareNodeSelectionKind } from "../../src/domains/netlist/compare_objects.js";
import { graphNodeToObjectRef, objectRefToNodeId } from "../../src/domains/netlist/graph_object_refs.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { INSPECTION_TARGET_PAGE_SIZE, renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

function fixture(count = 25, aliases = false, occurrencePath) {
  const [module] = parseVerilog(`module top(input s,input [${count - 1}:0] a,output [${count * 2 - 1}:0] y);
    ${Array.from({ length: count }, (_, index) => `${aliases ? `wire z${index}; assign z${index}=s;` : ""}
      OP_BUF u${index}(.A({${aliases ? `z${index}` : "s"},a[${index}]}),.Y(y[${index * 2 + 1}:${index * 2}]));`).join("\n")}
    endmodule`).modules;
  const full = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false, occurrencePath });
  const display = projectNetlistBuses(applyWorkspaceGraphTransforms(full), full);
  const hub = display.nodes.find(node => node.kind === "hub");
  assert.ok(hub);
  assert.equal(full.nodes.some(node => node.id === hub.id), false);
  return { module, full, display, hub };
}

function controller({ module, full, display }, report) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { currentModule: module, fullGraph: full, graph: display });
  state.compare.fullGraphs = { left: full, right: full };
  state.compare.graphs = { left: display, right: display };
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const inspector = createInspectorController({ state, elements: { details },
    services: { updateCellDefinitionControls() {}, getNodeInstance: () => null },
    logFanoutInspectionFailure: report });
  return { state, details, inspector };
}

test("fanout hubs retain the driver and every Join target with bounded target pages", () => {
  const { full, display, hub } = fixture();
  const before = structuredClone({ full, display });
  const inspection = inspectGraphNode(display, hub);
  const [input, output] = inspection.connections;
  assert.equal(input.direction, "input");
  assert.deepEqual(input.peerTargets, [{ kind: "node", id: "input:s", label: "s.s" }]);
  assert.equal(output.direction, "output");
  assert.equal(output.netTarget.name, "s");
  const joins = display.edges.filter(edge => edge.source === hub.id).map(edge => edge.target);
  assert.equal(joins.length, 25);
  assert.deepEqual(new Set(output.peerTargets.map(target => target.id)), new Set(joins));
  const targets = new Map(display.nodes.map(node => [node.id, node]));
  for (const target of output.peerTargets) {
    const adapter = targets.get(target.id).busAdapter;
    assert.equal(target.terminalLabel, targets.get(adapter.nodeId).label + "." + adapter.pin);
  }
  assert.equal(new Set(output.peerTargets.map(target => target.terminalLabel)).size, 25);
  const html = renderObjectDetails(inspection).split('<section data-inspector-section="analysis"')[0];
  assert.equal((html.match(/data-selection-target-id="bus-join:/g) || []).length, INSPECTION_TARGET_PAGE_SIZE);
  assert.match(html, /data-inspection-page-group="peers:1" data-inspection-page="1"/);
  const last = renderObjectDetails(inspection, { pages: { "peers:1": 1 } }).split('<section data-inspector-section="analysis"')[0];
  assert.equal((last.match(/data-selection-target-id="bus-join:/g) || []).length, 5);
  for (const [index, target] of output.peerTargets.entries()) {
    const page = index < INSPECTION_TARGET_PAGE_SIZE ? html : last;
    assert.ok(page.includes("<code>" + target.terminalLabel + " · " + target.label + "</code>"));
  }
  assert.deepEqual({ full, display }, before);
  assert.deepEqual(inspectGraphNode({ ...display, nodes: [...display.nodes].reverse(), edges: [...display.edges].reverse() }, hub).connections,
    inspection.connections);
});

test("alias fanout hubs keep each outgoing net and its exact Join pin", () => {
  const { display, hub } = fixture(12, true);
  const inspection = inspectGraphNode(display, hub);
  assert.equal(inspection.connections.length, 13);
  for (const edge of display.edges.filter(edge => edge.source === hub.id)) {
    const row = inspection.connections.find(row => row.direction === "output" && row.netTarget.name === edge.net);
    const { busAdapter } = display.nodes.find(node => node.id === edge.target);
    const receiver = display.nodes.find(node => node.id === busAdapter.nodeId);
    assert.deepEqual(row.peerTargets, [{ kind: "node", id: edge.target, label: `Join.${edge.targetPin}`,
      terminalLabel: receiver.label + "." + busAdapter.pin }]);
  }
});

test("escaped receiver names are safe and a missing terminal preserves the projected Join link", () => {
  const { display, hub } = fixture(12);
  const firstTap = display.edges.find(edge => edge.source === hub.id);
  const join = display.nodes.find(node => node.id === firstTap.target);
  const rename = { ...display, nodes: display.nodes.map(node => node.id === join.busAdapter.nodeId
    ? { ...node, label: '<receiver & "load">' } : node) };
  const html = renderObjectDetails(inspectGraphNode(rename, hub));
  assert.match(html, /&lt;receiver &amp; &quot;load&quot;&gt;/);
  assert.doesNotMatch(html, /<receiver/);
  const missing = { ...display, nodes: display.nodes.map(node => node.id === join.id
    ? { ...node, busAdapter: { ...node.busAdapter, nodeId: "missing" } } : node) };
  const peers = inspectGraphNode(missing, hub).connections[1].peerTargets;
  assert.equal(peers.find(peer => peer.id === join.id).terminalLabel, undefined);
});

test("Single and both Compare sides inspect the displayed hub instead of the source graph", () => {
  const sample = fixture();
  const reports = [];
  const { state, details, inspector } = controller(sample, report => reports.push(report));
  assert.equal(getCompareNodeSelectionKind(sample.hub), "hub");
  assert.equal(findCompareNode(sample.display, "hub", getCompareNodeName(sample.hub)), sample.hub);
  for (const side of [null, "left", "right"]) {
    if (side) inspector.renderCompareSelection(side, sample.hub);
    else inspector.renderSelection(sample.hub);
    assert.match(details.innerHTML, /data-selection-target-id="input:s"/);
    assert.match(details.innerHTML, /data-selection-target-id="bus-join:/);
    assert.doesNotMatch(details.innerHTML, /No connections available/);
  }
  state.graph = { ...sample.display, edges: [] };
  inspector.renderSelection(sample.hub);
  assert.match(details.innerHTML, /No connections available/);
  assert.deepEqual(reports, []);
});

test("failed hub inspection retains logical endpoints and reports the original error once per view", () => {
  const sample = fixture();
  const originalEdges = sample.display.edges;
  const error = new Error("Unavailable fanout display edges", { cause: new Error("Original inspection cause") });
  let broken = true;
  Object.defineProperty(sample.display, "edges", { get() { if (broken) throw error; return originalEdges; } });
  const log = createProcessLog();
  const reports = [];
  const { details, inspector } = controller(sample, diagnostic => {
    reports.push(diagnostic);
    log.append({ level: "warning", phase: "navigation", message: "Fanout connection inspection failed", details: diagnostic });
    throw new Error("Unavailable log sink");
  });
  for (const side of [null, "left", "right"]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (side) inspector.renderCompareSelection(side, sample.hub);
      else inspector.renderSelection(sample.hub);
      assert.match(details.innerHTML, /data-selection-target-id="input:s"/);
      assert.match(details.innerHTML, /data-selection-target-id="cell:u0"/);
      assert.doesNotMatch(details.innerHTML, /No connections available/);
    }
  }
  assert.equal(reports.length, 3);
  assert.deepEqual(reports.map(report => report.side), [null, "left", "right"]);
  for (const report of reports) {
    assert.equal(report.operation, "netlist.inspector.fanout-hub");
    assert.equal(report.code, "netlist.fanout-hub-connections-unavailable");
    assert.equal(report.moduleName, "top");
    assert.equal(report.nodeId, sample.hub.id);
    assert.equal(report.netName, "s");
    assert.equal(report.error, error);
  }
  const exported = log.toJsonLines().trim().split("\n").map(JSON.parse);
  assert.equal(exported.length, 3);
  assert.equal(exported[0].details.error.cause.message, "Original inspection cause");
  assert.match(exported[0].details.error.stack, /Unavailable fanout display edges/);
  broken = false;
  inspector.renderSelection(sample.hub);
  assert.match(details.innerHTML, /data-selection-target-id="bus-join:/);
  broken = true;
  inspector.renderSelection(sample.hub);
  assert.equal(reports.length, 4, "a successful inspection ends the consecutive failure scope");
});

test("Single retains a hub selection through viewport commands, redraw and legacy history restore", () => {
  const sample = fixture(12, false, ["left"]);
  const { state } = controller(sample);
  state.occurrenceContext = { rootModuleName: "parent", occurrencePath: ["left"] };
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  const ref = bridge.objectRefForNode(sample.hub);
  assert.deepEqual(ref.occurrencePath, ["left"]);
  bridge.dispatch({ type: "selection.set", objectRef: ref });
  assert.equal(state.selectedNodeId, sample.hub.id);
  bridge.dispatch({ type: "viewport.set", viewport: { x: 7, y: 1, scale: 2 } });
  assert.equal(state.selectedNodeId, sample.hub.id);
  const entry = createViewHistoryEntry(state);
  assert.equal(entry.selectedNodeId, sample.hub.id);
  bridge.refreshNavigation(structuredClone(sample.display));
  assert.equal(state.selectedNodeId, sample.hub.id);
  bridge.dispatch({ type: "selection.clear" });
  assert.equal(bridge.importNavigation(entry).selectedObjectRef.localId, ref.localId);
  assert.equal(state.selectedNodeId, sample.hub.id);
  const withoutHub = { ...sample.full };
  bridge.refreshNavigation(withoutHub);
  assert.equal(bridge.readState().selectedObjectRef, null);
  state.graph = withoutHub;
  bridge.refreshNavigation(sample.display);
  assert.equal(bridge.readState().selectedObjectRef, null, "a removed hub selection cannot reappear");
  state.graph = sample.display;
  bridge.dispatch({ type: "selection.set", objectRef: ref });
  const otherOccurrence = fixture(12, false, ["right"]);
  state.occurrenceContext = { rootModuleName: "parent", occurrencePath: ["right"] };
  state.fullGraph = otherOccurrence.full;
  bridge.refreshNavigation(otherOccurrence.display);
  assert.equal(state.selectedNodeId, null);
  assert.equal(bridge.readState().selectedObjectRef, null);
});

test("Compare hub references retain occurrence identity and clear when that display projection disappears", () => {
  const sample = fixture(12, false, ["child"]);
  const { state } = controller(sample);
  Object.assign(state.compare, { leftModuleName: "top", rightModuleName: "top" });
  const bridge = createCompareViewSessionBridge({ state, getDocumentId: () => "d" });
  for (const side of ["left", "right"]) {
    const ref = bridge.objectRef(side, "hub", getCompareNodeName(sample.hub));
    assert.deepEqual(ref.occurrencePath, ["child"]);
    bridge.dispatch(side, { type: "selection.set", objectRef: ref });
    const next = structuredClone(sample.display);
    bridge.refreshNavigation(side, next, sample.display);
    assert.deepEqual(bridge.readState(side).selectedObjectRef, ref);
    bridge.refreshNavigation(side, sample.full, next);
    assert.equal(bridge.readState(side).selectedObjectRef, null);
  }
});

test("same-net hubs have distinct stable identities even when display IDs are reassigned", () => {
  const [module] = parseVerilog(`module top(input a,b,input [7:0] c,output [15:0] y);
    wire s; OP_BUF d0(.A(a),.Y(s)); OP_BUF d1(.A(b),.Y(s));
    ${Array.from({ length: 8 }, (_, index) =>
      `OP_BUF u${index}(.A({s,c[${index}]}),.Y(y[${index * 2 + 1}:${index * 2}]));`).join("\n")}
    endmodule`).modules;
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const display = projectNetlistBuses(applyWorkspaceGraphTransforms(full), full);
  const hubs = display.nodes.filter(node => node.kind === "hub" && node.ref?.name === "s");
  assert.equal(hubs.length, 2);
  const refs = hubs.map(node => graphNodeToObjectRef(node, { documentId: "d", unitId: "top" }));
  assert.notEqual(refs[0].localId, refs[1].localId);
  for (const [index, hub] of hubs.entries()) {
    assert.equal(findCompareNode(display, "hub", getCompareNodeName(hub)), hub);
    assert.equal(objectRefToNodeId(refs[index], display), hub.id);
  }
  const removedSource = display.edges.find(edge => edge.target === hubs[0].id).source;
  const reduced = { ...full, edges: full.edges.filter(edge => edge.source !== removedSource) };
  const next = projectNetlistBuses(applyWorkspaceGraphTransforms(reduced), reduced);
  assert.equal(next.nodes.find(node => node.kind === "hub").id, hubs[0].id, "the legacy display ID is reused");
  assert.equal(objectRefToNodeId(refs[0], next), null, "the removed source cannot select another hub");
  assert.equal(objectRefToNodeId(refs[1], next), hubs[0].id, "the retained source resolves despite its changed display ID");
  assert.equal(lostProjectedSelection(refs[0], display, next), true);
  assert.equal(lostProjectedSelection(refs[1], display, next), false);
  const nameCollision = { ...hubs[1], id: "hub:other:9", ref: { name: refs[0].localId,
    localId: `fanout:${JSON.stringify(["cell:other", refs[0].localId])}` } };
  const withCollision = { ...next, nodes: [...next.nodes, nameCollision] };
  assert.equal(objectRefToNodeId(refs[0], withCollision), null, "a real net name cannot impersonate a missing canonical hub");
  assert.equal(lostProjectedSelection(refs[0], display, withCollision), true);
  const legacyHub = { id: "hub:legacy:0", kind: "hub", ref: { name: "legacy" } };
  assert.equal(findCompareNode({ nodes: [legacyHub] }, "hub", "legacy"), legacyHub, "old graphs without stable identities retain name lookup");
});

test("a hub qualifies an output port once and retains a same-named cell and pin", () => {
  const { display, hub } = fixture(12);
  const firstTap = display.edges.find(edge => edge.source === hub.id);
  const join = display.nodes.find(node => node.id === firstTap.target);
  const terminal = join.busAdapter.nodeId, name = join.busAdapter.pin;
  for (const [kind, expected] of [["output", name], ["cell", name + "." + name]]) {
    const graph = { ...display, nodes: display.nodes.map(node =>
      node.id === terminal ? { ...node, kind, label: name } : node) };
    const peer = inspectGraphNode(graph, hub).connections[1].peerTargets.find(target => target.id === join.id);
    assert.equal(peer.terminalLabel, expected);
    assert.equal(peer.terminalId, undefined);
  }
});
