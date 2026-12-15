import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { graphNodeToObjectRef, objectRefToNodeId, findGraphNodeById, findGraphNodeByName,
  findGraphNetEdges, resolveGraphSignalRange } from "../../src/domains/netlist/graph_object_refs.js";
import { findCompareNode, compareSelectionId } from "../../src/domains/netlist/compare_objects.js";
import { findSearchTargetNode, resolveSearchTargetAction } from "../../src/app/searchLocatePolicy.js";
import { createSearchNavigationController } from "../../src/app/search_navigation_controller.js";
import { createSelectionNavigationController } from "../../src/app/selection_navigation_controller.js";
import { createFocusNavigationController } from "../../src/app/focus_navigation_controller.js";
import { canZoomNetlistSelection, selectedCompareRootCell } from "../../src/app/focused_root_context.js";
import { resolveFocusedRootTarget } from "../../src/app/focusedSelection.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createHistoryController } from "../../src/app/history_controller.js";
import { createCompareSearchNavigation } from "../../src/app/compare_search_navigation.js";
import { renderCompareSelectionHighlights } from "../../src/app/compare_selection_highlights.js";
import { createSchematicSelectionController, paintSchematicSelection } from "../../src/ui/schematic_selection_controller.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createAppState } from "../../src/app/appState.js";
import { createViewHistoryEntry } from "../../src/app/viewHistory.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { inspectGraphPortGroup } from "../../src/analysis/graphInspector.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";

const source = "module t(input [3:0] a,output [3:0] y,output z); OP_BUF u(.A(a[3:0]),.Y(y[3:0])); BUF tap(.A(a[1]),.Y(z)); endmodule";
function graphs() {
  const module = parseVerilog(source).modules[0], bits = buildSchematicGraph(module), bus = projectNetlistBuses(bits);
  for (const graph of [bits, bus]) {
    graph.nodes.forEach(node => Object.assign(node, { x: 10, y: 20, width: 80, height: 40 }));
    graph.edges.forEach(edge => { edge.points = [{ x: 20, y: 30 }, { x: 50, y: 30 }]; });
  }
  return { module, bits, bus };
}
function selectable(dataset) {
  const classes = new Set();
  return { dataset, classes, classList: { add: (...names) => names.forEach(name => classes.add(name)),
    remove: (...names) => names.forEach(name => classes.delete(name)) } };
}
function mountFor(graph) {
  const nodes = graph.nodes.map(node => selectable({ nodeId: node.id }));
  const edges = graph.edges.map(edge => selectable({ edgeId: edge.id, net: edge.net }));
  const mount = {
    querySelectorAll: selector => selector === ".edge" ? edges : [...nodes, ...edges],
    querySelector: selector => nodes.find(node => selector.replace(/\\(.)/g, "$1").includes(node.dataset.nodeId)) || null
  };
  return { mount, nodes, edges };
}

test("canonical bit ObjectRefs resolve the corresponding port in bits and bus views", () => {
  const { bits, bus } = graphs(), before = JSON.stringify(bus);
  const bit = bits.nodes.find(node => node.ref?.name === "a[2]");
  const ref = graphNodeToObjectRef(bit, { documentId: "d", unitId: "t" });
  assert.equal(objectRefToNodeId(ref, bits), bit.id);
  const projected = findGraphNodeById(bus, bit.id);
  assert.equal(objectRefToNodeId(ref, bus), projected.id);
  assert.equal(findCompareNode(bus, "port", "a[2]"), projected);
  assert.equal(compareSelectionId(bus, { kind: "port", localId: "a[2]" }), projected.id);
  assert.equal(JSON.stringify(bus), before);
});

test("port member evidence scopes lookup to actual visible members and occurrences", () => {
  const { bus } = graphs(), input = bus.nodes.find(node => node.kind === "input");
  const graph = { ...bus, nodes: [{ ...input, logicalPorts: input.logicalPorts.filter(member => member.name === "a[1]")
    .map(member => ({ ...member, occurrencePath: ["u"] })) }] };
  assert.equal(findGraphNodeByName(graph, "input", "a[2]"), null);
  assert.equal(findGraphNodeByName(graph, "input", "a[1]", ["v"]), null);
  assert.equal(findGraphNodeByName(graph, "input", "a[1]", ["u"])?.id, input.id);
  assert.equal(findGraphNodeByName(graph, "output", "a[1]"), null);
});

test("net bits and ranges select overlapping bus wires and their trunk without unrelated branches", () => {
  const { bits, bus } = graphs();
  const bit = findGraphNetEdges(bits, "a[3]");
  assert.equal(bit.length, 1);
  assert.equal(bit[0].net, "a[3]");
  const displayed = findGraphNetEdges(bus, "a[3]");
  assert.equal(displayed.length, 2);
  assert.ok(displayed.some(edge => edge.id.startsWith("bus-wire:")));
  assert.ok(displayed.some(edge => edge.id.endsWith(":trunk")));
  assert.equal(displayed.some(edge => edge.net === "a[1]"), false);
  assert.equal(findGraphNetEdges(bus, "a[2:1]").some(edge => edge.net === "a[1]"), true);
  assert.deepEqual(findGraphNetEdges(bus, { signalId: "a", left: 3, right: 3 }).map(edge => edge.id), displayed.map(edge => edge.id));
  assert.deepEqual(resolveGraphSignalRange(bits, "a[2:1]"), { signalId: "a", left: 2, right: 1 });
  assert.deepEqual(resolveGraphSignalRange(bits, "a"), { signalId: "a", left: 3, right: 0 });
  assert.deepEqual(findGraphNetEdges(bus, "unproven-alias[3]"), []);
  assert.deepEqual(findGraphNetEdges(bus, "a[99]"), []);
  assert.deepEqual(findGraphNetEdges(bus, "a[9007199254740991:-1]"), []);
});

test("an escaped scalar that looks like a bit keeps a separate selected wire", () => {
  const module = parseVerilog(String.raw`module t(input [1:0] a,input b,output [1:0] y,output z);
    wire \a[1] ; OP_BUF u(.A(a[1:0]),.Y(y[1:0])); BUF d(.A(b),.Y(\a[1] )); BUF l(.A(\a[1] ),.Y(z)); endmodule`).modules[0];
  const bits = buildSchematicGraph(module), bus = projectNetlistBuses(bits);
  const scalar = bits.nodes.find(node => node.ref?.instance === "d").pinEndpoints.find(pin => pin.rawPin === "Y").name;
  assert.notEqual(scalar, "a[1]");
  const selected = findGraphNetEdges(bus, scalar);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].source, "cell:d");
  assert.equal(findGraphNetEdges(bus, "a[1]").some(edge => edge.source === "cell:d"), false);
});

test("Single Search locates existing projected ports and bit/range wires without a rebuild", () => {
  const { module, bits, bus } = graphs(), calls = [];
  const controller = createSearchNavigationController({ state: { graph: bus, fullGraph: bits, currentModule: module, transform: { scale: 1 } },
    elements: { searchResults: {} }, services: {
      setSelectedNet: (...args) => calls.push(["net", ...args]), setSelectedNode: (...args) => calls.push(["node", ...args]),
      setStatus: text => calls.push(["status", text]), getSvg: () => null,
      singleViewSession: { objectRefForNode: node => graphNodeToObjectRef(node, { documentId: "d", unitId: "t" }) },
      renderCurrentModuleGraph: () => assert.fail("already positioned target rebuilt the graph")
    } });
  controller.activateSearchResult({ moduleName: "t", kind: "port", label: "a[2]", target: { kind: "port", direction: "input", name: "a[2]" } });
  assert.deepEqual(calls.find(([kind]) => kind === "node"), ["node", "input:a_2_"]);
  for (const name of ["a[3]", "a[2:1]"]) controller.activateSearchResult({ moduleName: "t", kind: "net", label: name, target: { kind: "net", name } });
  assert.deepEqual(calls.filter(([kind]) => kind === "net").map(([, name]) => name), ["a[3]", "a[2:1]"]);
  assert.equal(resolveSearchTargetAction({ kind: "net", name: "a[3]" }, bus, bits), "locate");
  assert.equal(findSearchTargetNode({ kind: "port", direction: "input", name: "a[2]" }, bus).id, objectRefToNodeId({ kind: "input", localId: "a[2]" }, bus));
  controller.activateSearchResult({ moduleName: "t", kind: "port", label: "a", target: { kind: "port", direction: "input", name: "a" } });
  assert.equal(calls.filter(([kind]) => kind === "node").at(-1)[3].objectRef.localId, "a");
  assert.equal(resolveSearchTargetAction({ kind: "port", direction: "input", name: "a" }, bits), "locate");
});

test("Single selection paints a projected port while preserving its original bit ObjectRef", () => {
  const { module, bits, bus } = graphs(), { mount, nodes, edges } = mountFor(bus), state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = module; state.document = { documentId: "d" }; state.fullGraph = bits; state.graph = bus;
  state.singleWorkspaceIdentity = "ready";
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  let navigation;
  const controller = createSchematicSelectionController({ container: mount,
    onNodeSelection: (...args) => navigation.handleSingleNodeSelection(...args), onNetSelection: name => navigation.handleSingleNetSelection(name) });
  navigation = createSelectionNavigationController({ state, elements: {}, services: { singleViewSession: bridge,
    schematicSelectionController: controller, renderSelection() {}, renderNetSelection() {}, updateViewControls() {}, commitViewHistory() {} } });
  const originalEscape = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  try {
    navigation.setSelectedNode("input:a_2_");
    assert.equal(bridge.readState().selectedObjectRef.localId, "a[2]");
    assert.equal(state.selectedNodeId, "input:a_2_");
    assert.equal(nodes.find(node => node.classes.has("is-selected")).dataset.nodeId, findGraphNodeById(bus, "input:a_2_").id);
    controller.clearDomSelection();
    paintSchematicSelection(mount, findGraphNodeById(bus, state.selectedNodeId).id, null);
    assert.equal(nodes.find(node => node.classes.has("is-selected")).dataset.nodeId, findGraphNodeById(bus, "input:a_2_").id);
    navigation.setSelectedNet("a[3]");
    assert.equal(bridge.readState().selectedObjectRef.localId, "a[3]");
    assert.deepEqual(edges.filter(edge => edge.classes.has("is-selected")).map(edge => edge.dataset.edgeId), findGraphNetEdges(bus, "a[3]").map(edge => edge.id));
    controller.clearDomSelection();
    paintSchematicSelection(mount, null, "a[3]", { edgeIds: findGraphNetEdges(bus, "a[3]").map(edge => edge.id) });
    assert.equal(edges.filter(edge => edge.classes.has("is-selected")).length, 2);
    state.graph = bits;
    const bitMount = mountFor(bits);
    const bitPainter = createSchematicSelectionController({ container: bitMount.mount,
      onNodeSelection: (...args) => navigation.handleSingleNodeSelection(...args), onNetSelection() {} });
    const wholePortRef = graphNodeToObjectRef({ kind: "input", ref: { name: "a" } }, { documentId: "d", unitId: "t" });
    bitPainter.selectNode("input:a_0_", { displayNodeIds: bits.nodes.filter(node => node.ref?.parentName === "a").map(node => node.id), selection: { objectRef: wholePortRef } });
    assert.equal(bridge.readState().selectedObjectRef.localId, "a");
    assert.equal(bitMount.nodes.filter(node => node.classes.has("is-selected")).length, 4);
  } finally { globalThis.CSS = originalEscape; }
});

test("Compare counterpart highlights preserve semantic bit selection across different display modes", () => {
  const { bits, bus } = graphs(), left = mountFor(bits), right = mountFor(bus);
  const compare = { selectedSide: "left", graphs: { left: bits, right: bus } };
  let ref = { kind: "net", localId: "a[3]" };
  const render = () => renderCompareSelectionHighlights({ compare, elements: { leftMount: left.mount, rightMount: right.mount },
    readSelection: side => side === compare.selectedSide ? ref : null });
  render();
  assert.equal(left.edges.filter(edge => edge.classes.has("is-selected")).length, 1);
  assert.equal(right.edges.filter(edge => edge.classes.has("is-compare-counterpart")).length, 2);
  assert.equal(right.edges.find(edge => edge.dataset.net === "a[1]").classes.has("is-compare-counterpart"), false);
  ref = { kind: "port", localId: "a[2]" }; render();
  assert.equal(right.nodes.filter(node => node.classes.has("is-compare-counterpart")).length, 1);
  assert.equal(right.nodes.find(node => node.classes.has("is-compare-counterpart")).dataset.nodeId, findCompareNode(bus, "port", "a[2]").id);
  ref = { kind: "port", localId: "a" }; compare.selectedSide = "right"; render();
  assert.equal(right.nodes.filter(node => node.classes.has("is-selected")).length, 1);
  assert.equal(left.nodes.filter(node => node.classes.has("is-compare-counterpart")).length, 4);
});

test("Compare counterpart highlighting separates projected Join outputs from matching source net names", () => {
  const trunkId = 'bus-join:["cell:u","B"]:trunk';
  const trunk = { id: trunkId, net: trunkId, syntheticNet: true, busAdapterNodeId: 'bus-join:["cell:u","B"]' };
  const graph = { nodes: [], busProjection: {}, edges: [trunk] };
  const counterpart = { ...graph, edges: [{ ...trunk, net: `${trunkId}:display:1` }, { id: "source", net: trunkId }] };
  const left = mountFor(graph), right = mountFor(counterpart);
  const compare = { selectedSide: "left", graphs: { left: graph, right: counterpart } };
  const ref = { kind: "net", localId: trunkId };
  const render = () => renderCompareSelectionHighlights({ compare, elements: { leftMount: left.mount, rightMount: right.mount },
    readSelection: side => side === compare.selectedSide ? ref : null });

  render();
  assert.deepEqual(right.edges.filter(edge => edge.classes.has("is-compare-counterpart")).map(edge => edge.dataset.edgeId), [trunkId]);
  compare.selectedSide = "right";
  render();
  assert.deepEqual(right.edges.filter(edge => edge.classes.has("is-selected")).map(edge => edge.dataset.edgeId), ["source"]);
  assert.equal(left.edges.some(edge => edge.classes.has("is-compare-counterpart")), false);
});

test("Split and Join are zoomable only while drawn and never become Single or Compare roots", () => {
  for (const kind of ["join", "split"]) {
    const adapter = { id: "bus-" + kind, kind: "wiring", gateKind: kind, label: kind, busAdapter: { nodeId: "cell:u" },
      x: 100, y: 120, width: 40, height: 80 };
    const graph = { moduleName: "bus_walk", nodes: [adapter], edges: [] }, fullGraph = { nodes: [], edges: [] };
    const state = createAppState(DEFAULT_LAYOUT_POLICY);
    Object.assign(state, { fullGraph, graph, selectedNodeId: adapter.id });
    const changes = [], mount = {};
    registerViewportHost(mount, { getContentBounds: () => ({ x: 0, y: 0, width: 640, height: 420 }),
      getViewportRect: () => ({ width: 640, height: 420 }) });
    const focus = createFocusNavigationController({ state, elements: { mount, leftMount: mount, rightMount: mount }, services: {
      setSingleTransform: transform => changes.push([null, transform]),
      setCompareTransform: (side, transform) => changes.push([side, transform]),
      applyTransform() {}, applyCompareTransforms() {}, recordViewHistory() {}, setStatus() {}
    } });
    assert.equal(resolveFocusedRootTarget(fullGraph, adapter.id, [], "whole"), null);
    assert.equal(canZoomNetlistSelection(state), true);
    focus.focusSelectedCell();
    const transform = changes[0][1];
    assert.equal(transform.x + 120 * transform.scale, 320);
    assert.equal(transform.y + 160 * transform.scale, 210);
    state.graph = fullGraph;
    assert.equal(canZoomNetlistSelection(state), false);
    focus.focusSelectedCell();
    Object.assign(state.compare, { active: true, selectedKind: "wiring", selectedName: adapter.id, selectedSide: "right",
      graphs: { left: graph, right: graph }, selectionSynchronized: false });
    assert.equal(selectedCompareRootCell(graph, state.compare), null);
    assert.equal(canZoomNetlistSelection(state), true);
    focus.focusSelectedCell();
    state.compare.selectionSynchronized = true;
    focus.focusSelectedCell();
    state.compare.graphs.right = fullGraph;
    assert.equal(canZoomNetlistSelection(state), false);
    focus.focusSelectedCell();
    assert.deepEqual(changes, [[null, transform], ["right", transform], ["left", transform], ["right", transform]]);
  }
});

test("adapter zoom failure retains the original error and the selected side even when logging fails", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY), mount = {}, log = createProcessLog();
  const error = new Error("Cannot read viewport", { cause: new Error("Detached adapter") });
  const node = { id: "bus-join", kind: "wiring", gateKind: "join", busAdapter: { nodeId: "cell:u" } };
  const graph = { moduleName: "bus_walk", nodes: [node], edges: [] };
  Object.assign(state.compare, { active: true, selectedKind: "wiring", selectedName: node.id, selectedSide: "right",
    graphs: { left: graph, right: graph }, selectionSynchronized: false });
  registerViewportHost(mount, { getContentBounds() { throw error; } });
  const focus = createFocusNavigationController({ state, elements: { rightMount: mount }, services: {},
    logSelectionZoomFailure(details) {
      assert.equal(details.error, error);
      log.append({ level: "error", phase: "navigation", message: "Failed to zoom", details });
      throw new Error("Sink failure");
    } });
  assert.throws(() => focus.focusSelectedCell(), caught => caught === error);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.operation, "navigation.zoom-selection");
  assert.equal(details.code, "navigation.zoom-failed");
  assert.equal(details.nodeId, node.id);
  assert.equal(details.moduleName, "bus_walk");
  assert.equal(details.side, "right");
  assert.equal(details.sessionId, "compare:right");
  assert.match(details.error.stack, /Cannot read viewport/);
  assert.equal(details.error.cause.message, "Detached adapter");
  assert.equal(state.compare.selectedName, node.id);
});

test("Single zoom and history restore resolve the logical range behind a selected bus carrier", async () => {
  const source = await readFile(new URL("../fixtures/multibit/03_shift_compare.v", import.meta.url), "utf8");
  const design = parseVerilog(source);
  const module = design.modules[0];
  const { graph, fullGraph } = await buildModuleWorkspace({ module, layoutProvider: getLayoutProvider(),
    presentationPolicy: { connectionMode: "bus" } });
  const range = "a[15:0]";
  assert.ok(graph.edges.every(edge => edge.net !== range), "the source carrier is rendered from projected edges");
  const [matchingEdge] = findGraphNetEdges(graph, range);
  assert.ok(matchingEdge);
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { currentModule: module, currentSource: source, design, graph, fullGraph,
    document: { documentId: "d", model: design } });
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  const setNet = name => bridge.dispatch(name ? { type: "selection.set", objectRef: bridge.objectRefForNet(name) }
    : { type: "selection.clear" });
  setNet(range);
  const entry = createViewHistoryEntry(state);
  const svg = { viewBox: { baseVal: { width: 640, height: 420 } }, getBoundingClientRect: () => ({ width: 640, height: 420 }) };
  const mount = { querySelector: () => svg };
  const zoomedEdges = [];
  let transforms = 0;
  const focus = createFocusNavigationController({ state, elements: { mount }, services: {
    getEdgeCenter: edge => { zoomedEdges.push(edge); return edge.points[0]; },
    setSingleTransform: () => { transforms++; }, applyTransform() {}, recordViewHistory() {}, setStatus() {}
  } });
  focus.focusSelectedCell();
  assert.deepEqual(zoomedEdges, [matchingEdge]);
  assert.equal(transforms, 1);

  setNet("b");
  const noOp = () => {};
  const restoredNets = [];
  const history = createHistoryController({ state,
    elements: new Proxy({ mount }, { get: (target, key) => target[key] ||= {} }),
    services: new Proxy({ singleViewSession: bridge,
      renderCurrentModuleGraph: ({ onRendered }) => onRendered(graph),
      setSelectedNet: name => { restoredNets.push(name); setNet(name); },
      setSelectedNode: () => setNet(null)
    }, { get: (target, key) => target[key] || noOp })
  });
  history.restoreViewHistoryEntry(entry);
  assert.deepEqual(restoredNets, [range]);
  assert.equal(bridge.readState().selectedObjectRef?.localId, range);
  assert.equal(state.restoringViewHistory, false);

  history.restoreViewHistoryEntry({ ...entry, selectedNet: "missing[4:3]" });
  assert.deepEqual(restoredNets, [range]);
  assert.equal(bridge.readState().selectedObjectRef, null);
  assert.equal(state.restoringViewHistory, false);
});

test("synchronized Compare zoom maps a synthetic trunk by identity past an escaped-name collision", () => {
  const trunkId = 'bus-join:["cell:u","B"]:trunk';
  const trunk = { id: trunkId, net: trunkId, syntheticNet: true, busAdapterNodeId: 'bus-join:["cell:u","B"]',
    points: [{ x: 10, y: 20 }, { x: 20, y: 20 }] };
  const otherTrunk = { ...trunk, net: `${trunkId}:display:1`, points: [{ x: 30, y: 40 }, { x: 40, y: 40 }] };
  const unrelated = { id: "source", net: trunkId, points: [{ x: 100, y: 100 }, { x: 110, y: 100 }] };
  const left = { nodes: [], busProjection: {}, edges: [trunk] };
  const right = { ...left, edges: [unrelated, otherTrunk] };
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state.compare, { active: true, selectedKind: "net", selectedName: trunkId,
    selectedSide: "left", selectionSynchronized: true, graphs: { left, right } });
  const svg = { viewBox: { baseVal: { width: 640, height: 420 } }, getBoundingClientRect: () => ({ width: 640, height: 420 }) };
  const mount = { querySelector: () => svg };
  const zoomedEdges = [], sides = [];
  const focus = createFocusNavigationController({ state, elements: { leftMount: mount, rightMount: mount }, services: {
    getEdgeCenter: edge => { zoomedEdges.push(edge); return edge.points[0]; },
    setCompareTransform: side => sides.push(side), applyCompareTransforms() {}, recordViewHistory() {}, setStatus() {}
  } });
  focus.focusSelectedCell();
  assert.deepEqual(zoomedEdges, [trunk, otherTrunk]);
  assert.deepEqual(sides, ["left", "right"]);
});

test("Single history restores a logical bit port displayed inside a bus node", () => {
  const { module, bits, bus } = graphs();
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { currentModule: module, currentSource: source, fullGraph: bits, graph: bus,
    document: { documentId: "d", model: { modules: [module] } } });
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  const logicalNodeId = "input:a_2_";
  const setNode = nodeId => {
    const node = bits.nodes.find(item => item.id === nodeId);
    bridge.dispatch(node ? { type: "selection.set", objectRef: bridge.objectRefForNode(node) }
      : { type: "selection.clear" });
  };
  setNode(logicalNodeId);
  const entry = createViewHistoryEntry(state);
  setNode(null);
  assert.ok(!bus.nodes.some(node => node.id === logicalNodeId));
  assert.ok(findGraphNodeById(bus, logicalNodeId));

  const errors = [], selectedIds = [];
  const noOp = () => {};
  const history = createHistoryController({ state,
    elements: new Proxy({}, { get: (target, key) => target[key] ||= {} }),
    services: new Proxy({ singleViewSession: bridge,
      renderCurrentModuleGraph: ({ onRendered }) => onRendered(bus),
      setSelectedNode: id => { selectedIds.push(id); setNode(id); },
      logProcess: (...entry) => errors.push(entry)
    }, { get: (target, key) => target[key] || noOp })
  });
  history.restoreViewHistoryEntry(entry);
  assert.deepEqual(selectedIds, [logicalNodeId]);
  assert.equal(bridge.readState().selectedObjectRef?.localId, "a[2]");
  assert.equal(state.restoringViewHistory, false);

  history.restoreViewHistoryEntry({ ...entry, selectedNodeId: "input:missing_2_" });
  assert.equal(bridge.readState().selectedObjectRef, null);
  assert.equal(state.restoringViewHistory, false);
  assert.deepEqual(errors, [], "an unavailable history selection is an expected empty result");
});

for (const occurrencePath of [[], ["left"]]) {
test(`Single history preserves a whole-port ObjectRef in Bits; occurrence=${occurrencePath.join("/") || "definition"}`, () => {
  const { module } = graphs();
  const bits = buildWorkspaceGraph(module, { occurrencePath });
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { currentModule: module, currentSource: source, fullGraph: bits, graph: bits,
    occurrenceContext: occurrencePath.length ? { rootModuleName: "top", occurrencePath } : null,
    document: { documentId: "d", model: { modules: [module] } } });
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  let navigation;
  const { mount, nodes } = mountFor(bits);
  const painter = createSchematicSelectionController({ container: mount,
    onNodeSelection: (...args) => navigation.handleSingleNodeSelection(...args), onNetSelection() {} });
  navigation = createSelectionNavigationController({ state, elements: {}, services: { singleViewSession: bridge,
    schematicSelectionController: painter, renderSelection() {}, updateViewControls() {}, commitViewHistory() {} } });
  const noOp = () => {};
  const history = createHistoryController({ state,
    elements: new Proxy({}, { get: (target, key) => target[key] ||= {} }),
    services: new Proxy({ singleViewSession: bridge,
      renderCurrentModuleGraph: ({ onRendered }) => {
        state.fullGraph = bits;
        bridge.refreshNavigation(bits);
        state.graph = bits;
        onRendered(bits);
      },
      setSelectedNode: (...args) => navigation.setSelectedNode(...args)
    }, { get: (target, key) => target[key] || noOp })
  });
  const ref = graphNodeToObjectRef({ kind: "input", ref: { name: "a", occurrencePath } }, { documentId: "d", unitId: "t" });
  const originalCss = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  try {
    navigation.setSelectedNode("input:a_0_", false, { objectRef: ref });
    history.recordViewHistory();
    const entry = state.viewHistory.entries[state.viewHistory.index];
    state.occurrenceContext = { rootModuleName: "top", occurrencePath: ["right"] };
    state.fullGraph = state.graph = buildWorkspaceGraph(module, { occurrencePath: ["right"] });
    bridge.importNavigation({});
    navigation.setSelectedNode("cell:u", false);
    assert.deepEqual(bridge.readState().selectedObjectRef.occurrencePath, ["right"]);
    history.restoreViewHistoryEntry(entry);
    assert.equal(bridge.readState().selectedObjectRef?.localId, "a");
    assert.deepEqual(bridge.readState().selectedObjectRef?.occurrencePath || [], occurrencePath);
    assert.equal(nodes.filter(node => node.classes.has("is-selected")).length, 4);
    assert.equal(state.restoringViewHistory, false);
  } finally { globalThis.CSS = originalCss; }
});
}

test("Compare Search locates bit and range objects in a bus projection through shared policy", () => {
  const { bits, bus } = graphs(), selected = [], statuses = [];
  const context = { active: true, document: { documentId: "d", sourceRevision: 1 }, graphs: { right: bus }, fullGraphs: { right: bits } };
  const navigation = createCompareSearchNavigation({ scope: { snapshot: () => context, accepts: () => true },
    readBridge: () => ({}), select: (...args) => selected.push(args), hideResults() {},
    setStatus: text => statuses.push(text), rebuild: () => assert.fail("projected Compare target rebuilt the graph") });
  for (const [kind, name] of [["net", "a[3]"], ["net", "a[2:1]"], ["port", "a[2]"]]) {
    assert.equal(navigation.handle({ side: "right", moduleName: "t", kind, label: name, target: { kind, name, direction: "input" } }), true);
    assert.deepEqual(selected.at(-1), [kind, name, true, "right", false]);
  }
  const count = selected.length;
  navigation.handle({ side: "right", moduleName: "t", kind: "net", label: "missing[3]", target: { kind: "net", name: "missing[3]" } });
  assert.equal(selected.length, count);
  assert.match(statuses.at(-1), /unavailable/);
});

test("whole-port Inspector aggregates all real bit terminals and keeps declaration identity", () => {
  const { bits } = graphs(), before = JSON.stringify(bits);
  const inspection = inspectGraphPortGroup(bits, "a", "input");
  assert.equal(inspection.portName, "a");
  assert.equal(inspection.summary.find(([key]) => key === "Name")[1], "a");
  assert.equal(inspection.summary.find(([key]) => key === "Width")[1], 4);
  assert.deepEqual(new Set(inspection.connections.map(row => row.netTarget.name)), new Set(["a[0]", "a[1]", "a[2]", "a[3]"]));
  assert.ok(inspection.connections.find(row => row.netTarget.name === "a[1]").peerTargets.some(peer => peer.id === "cell:tap"));
  assert.equal(inspection.connections.find(row => row.netTarget.name === "a[3]").peerTargets.some(peer => peer.id === "cell:tap"), false);
  assert.equal(inspection.traversal.find(row => row.label === "Fanout").transitiveCount, 7);
  assert.equal(inspectGraphPortGroup(bits, "a[1]", "input"), null);
  assert.equal(inspectGraphPortGroup(bits, "a", "output"), null);
  assert.equal(inspectGraphPortGroup(bits, "a", "input", { occurrencePath: ["other"] }), null);
  const html = renderObjectDetails(inspection);
  assert.match(html, /data-selection-label[^>]*>a<\/strong>/);
  assert.match(html, /a\[3\]/);
  assert.equal(JSON.stringify(bits), before);
});

test("Single and Compare Inspector show the selected declaration group or original bit", () => {
  const { module, bits, bus } = graphs(), state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = module; state.fullGraph = bits; state.graph = bus;
  state.compare.fullGraphs.left = bits; state.compare.graphs.left = bus;
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  let selected = { kind: "input", localId: "a" };
  const inspector = createInspectorController({ state, elements: { details }, readSelection: () => selected,
    services: { updateCellDefinitionControls() {}, getNodeInstance: () => null } });
  const display = bus.nodes.find(node => node.kind === "input");
  inspector.renderSelection(display);
  assert.match(details.innerHTML, /data-selection-label[^>]*>a<\/strong>/);
  for (const bit of [0, 1, 2, 3]) assert.ok(details.innerHTML.includes(`a[${bit}]`));
  selected = { kind: "input", localId: "a[2]" };
  inspector.renderSelection(display);
  assert.match(details.innerHTML, /data-selection-label[^>]*>a\[2\]<\/strong>/);
  selected = { kind: "port", localId: "a[2]" };
  inspector.renderCompareSelection("left", display);
  assert.match(details.innerHTML, /data-selection-label[^>]*>a\[2\]<\/strong>/);
  selected = { kind: "port", localId: "a" };
  inspector.renderCompareSelection("left", display);
  assert.match(details.innerHTML, /data-selection-label[^>]*>a<\/strong>/);
  assert.ok(details.innerHTML.includes("a[3]"));
});

test("Inspector retains the exact range selection and offers routing control for an individually routed net", () => {
  const { module, bits, bus } = graphs(), state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = module; state.fullGraph = bits; state.graph = bus;
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const routed = [];
  const inspector = createInspectorController({ state, elements: { details },
    services: { updateCellDefinitionControls() {} },
    netRouting: { isEnabled(name) { routed.push(name); return true; } } });
  inspector.renderNetSelection("a[2:1]");
  assert.match(details.innerHTML, /data-selection-label[^>]*>a\[2:1\]<\/strong>/);
  assert.match(details.innerHTML, /data-selection-target-name="a\[2:1\]"/);
  assert.doesNotMatch(details.innerHTML, /data-route-net/);
  inspector.renderNetSelection("a[1]");
  assert.match(details.innerHTML, /data-route-net/);
  assert.deepEqual(routed, ["a[1]"]);
});

test("Inspector resolves the projected Join output only in the selected view and retains endpoints on mapping failure", () => {
  const [module] = parseVerilog(`module top(input a,b,c,d,s, output [1:0] y);
    OP_MUX u(.A({a,b}),.B({c,d}),.S(s),.Y(y)); endmodule`).modules;
  const full = buildSchematicGraph(module), bus = projectNetlistBuses(full);
  const join = bus.nodes.find(node => node.gateKind === "join" && node.busAdapter.pin === "B");
  const trunk = bus.edges.find(edge => edge.id === join.busAdapter.commonNet);
  assert.equal(trunk.busAdapterNodeId, join.id);
  assert.ok(full.edges.every(edge => edge.net !== trunk.net));

  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = module; state.fullGraph = full; state.graph = bus;
  state.compare.fullGraphs = { left: full, right: full };
  state.compare.graphs = { left: bus, right: full };
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const diagnostics = [];
  const inspector = createInspectorController({ state, elements: { details },
    services: { updateCellDefinitionControls() {} },
    netRouting: { isEnabled() { assert.fail("Display-only Join is not a routable logical net"); } },
    logBusTrunkInspectionFailure(diagnostic) {
      diagnostics.push(diagnostic);
      throw new Error("Unavailable diagnostic sink");
    } });

  for (const side of [null, "left"]) {
    inspector.renderNetSelection(trunk.net, side);
    assert.match(details.innerHTML, /data-selection-label[^>]*>u\.B ← \{c, d\}<\/strong>/);
    assert.match(details.innerHTML, /data-inspector-copy="\{c, d\}" title="Copy expression"/);
    assert.match(details.innerHTML, /<dt>Kind<\/dt><dd><code>Concatenation<\/code>/);
    assert.match(details.innerHTML, /<code>Join\.out<\/code>/);
    assert.match(details.innerHTML, /<code>u\.B<\/code>/);
    assert.match(details.innerHTML, /data-bus-mapping/);
    assert.doesNotMatch(details.innerHTML, /data-route-net/);
  }

  state.compare.graphs.left = { ...bus, nodes: bus.nodes.filter(node => node.id !== join.id) };
  inspector.renderNetSelection(trunk.net, "left");
  assert.match(details.innerHTML, /<code>u\.B<\/code>/);
  assert.doesNotMatch(details.innerHTML, /data-bus-mapping/);
  inspector.renderNetSelection(trunk.net, "left");
  inspector.renderNetSelection(trunk.net, "right");
  assert.match(details.innerHTML, /No connections available in this view/);
  assert.doesNotMatch(details.innerHTML, /data-route-net/);
  assert.equal(diagnostics.length, 1);
  const { error, ...context } = diagnostics[0];
  assert.match(error.stack, /Bus adapter for the selected connection is unavailable/);
  assert.deepEqual(context, { operation: "netlist.inspector.bus-trunk", code: "netlist.bus-trunk-mapping-unavailable",
    side: "left", moduleName: "top", netName: trunk.net, adapterId: join.id, outcome: "connection endpoints retained" });
});
