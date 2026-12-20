import { readWorkbenchSource } from "../helpers/workbench_source.js";
import { resolveChildOccurrence } from "../../src/app/moduleNavigation.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createAppState,
  restoreCompareWorkspace,
  restoreModuleWorkspace,
  resetDesignWorkspace,
  resetModuleWorkspace,
  resetTimingPresentation,
  saveCompareWorkspace,
  saveModuleWorkspace
} from "../../src/app/appState.js";
import { parseDesignSource } from "../../src/app/designInput.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { withSchematicExportHighlights } from "../../src/ui/schematic_export_highlights.js";
import { bindAdjustPanel, renderAdjustPanel } from "../../src/ui/adjustPanel.js";
import {
  renderCellDefinitionEditor
} from "../../src/ui/cellDefinitionPanel.js";
import { collectCellTypeSummary, createInferredCellDefinition } from "../../src/domains/netlist/cell_definition_query.js";
import { renderProcessLogEntries } from "../../src/ui/processLogPanel.js";
import {
  getTimingBadgeChoices,
  renderTimingPanel,
  updateTimingBadgeChoices
} from "../../src/ui/timingPanel.js";

test("Adjust size submits both numeric fields once and prevents navigation", () => {
  const width = { valueAsNumber: 96 };
  const height = { valueAsNumber: 48 };
  let submit;
  const sizeForm = {
    elements: { namedItem: name => ({ width, height })[name] },
    addEventListener(type, handler) {
      assert.equal(type, "submit");
      submit = handler;
    }
  };
  const changes = [];
  bindAdjustPanel({
    querySelector: selector => selector === "#nodeSizeForm" ? sizeForm : null,
    querySelectorAll: () => []
  }, { onSizeChange: size => changes.push(size) });
  width.valueAsNumber = 125;
  height.valueAsNumber = 65;
  assert.deepEqual(changes, []);
  let prevented = false;
  submit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(changes, [{ width: 125, height: 65 }]);
});

test("app state reset helpers keep lifecycle boundaries explicit", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  assert.equal(state.showAliases, false);
  assert.equal(state.collapseLargeGroups, false);
  assert.equal(state.compare.active, false);
  assert.equal(state.compare.synchronized, true);
  assert.equal(state.compare.focusedRootsSynchronized, true);
  assert.equal(state.compare.layout, "horizontal");
  assert.equal(state.scene, null);
  assert.deepEqual(state.compare.scenes, { left: null, right: null });
  assert.equal(state.layoutProviderId, "native-layered");
  state.design = { modules: [] };
  state.timing = { instanceCount: 1 };
  state.selectedNodeId = "cell:u0";
  state.viewMode = "focused";
  state.coneRootNodeId = "cell:u0";
  state.nodePositions.set("cell:u0", { x: 10, y: 20 });
  state.timingBadgeChoices.u0 = [{ pin: "Z", metric: "at" }];
  state.timingBadgePositions.u0 = "top-left";
  state.scene = { kind: "svg-scene.v1" };

  resetTimingPresentation(state);
  assert.deepEqual(state.timingBadgeChoices, {});
  assert.deepEqual(state.timingBadgePositions, {});
  assert.equal(state.nodePositions.size, 1);
  assert.equal(state.timing.instanceCount, 1);

  resetModuleWorkspace(state);
  assert.equal(state.nodePositions.size, 0);
  assert.deepEqual(state.graphOverrides, { nodeProperties: {}, cellPinDirections: {} });
  assert.equal(state.viewMode, "whole");
  assert.equal(state.coneRootNodeId, null);
  assert.equal(state.timing.instanceCount, 1);

  resetDesignWorkspace(state);
  assert.equal(state.timing, null);
  assert.equal(state.selectedNodeId, null);
  assert.equal(state.scene, null);
  assert.deepEqual(state.design, { modules: [] });
});

test("module and compare workspace adjustments survive switching", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.nodePositions.set("cell:u0", { x: 120, y: 80 });
  state.nodeSizes.set("cell:u0", { width: 180, height: 90 });
  state.graphOverrides.nodeProperties["cell:u0"] = { label: "adjusted" };
  state.viewMode = "focused";
  state.coneRootNodeId = "cell:u0";
  state.faninDepth = 1;
  state.fanoutDepth = 4;
  saveModuleWorkspace(state, "left");

  state.nodePositions = new Map();
  state.nodeSizes = new Map();
  state.graphOverrides = { nodeProperties: {}, cellPinDirections: {} };
  assert.equal(restoreModuleWorkspace(state, "left"), true);
  assert.deepEqual(state.nodePositions.get("cell:u0"), { x: 120, y: 80 });
  assert.equal(state.nodeSizes.get("cell:u0").width, 180);
  assert.equal(state.graphOverrides.nodeProperties["cell:u0"].label, "adjusted");
  assert.equal(state.viewMode, "focused");
  assert.equal(state.coneRootNodeId, "cell:u0");
  assert.equal(state.faninDepth, 1);
  assert.equal(state.fanoutDepth, 4);

  state.compare.leftModuleName = "left";
  state.compare.rightModuleName = "right";
  state.compare.nodePositions.right.set("cell:u1", { x: 240, y: 160 });
  state.compare.timingBadgePositions.right.u1 = "top-left";
  state.compare.focusedRootNodeIds.left = ["cell:u0"];
  state.compare.focusedRootsSynchronized = false;
  state.compare.outputName = "y";
  state.compare.wholeRequested = true;
  state.compare.transforms.left = { x: 9, y: 8, scale: 1.5 };
  saveCompareWorkspace(state);
  state.compare.nodePositions.right.clear();
  state.compare.timingBadgePositions.right = {};
  assert.equal(restoreCompareWorkspace(state, "left", "right"), true);
  assert.deepEqual(state.compare.nodePositions.right.get("cell:u1"), { x: 240, y: 160 });
  assert.equal(state.compare.timingBadgePositions.right.u1, "top-left");
  assert.deepEqual(state.compare.focusedRootNodeIds.left, ["cell:u0"]);
  assert.equal(state.compare.focusedRootsSynchronized, false);
  assert.equal(state.compare.outputName, "y");
  assert.equal(state.compare.wholeRequested, true);
  assert.deepEqual(state.compare.transforms.left, { x: 9, y: 8, scale: 1.5 });
});

test("timing panel helpers render and update badge choices without app state", () => {
  const node = {
    timing: {
      worstPin: "A1",
      worstSlack: -0.35,
      badgePosition: "bottom-right",
      badges: [
        { pin: "Z", metric: "at", label: "Z at 0.424" },
        { pin: "Z", metric: "slack", label: "Z slack -0.334" }
      ],
      pins: {
        A1: { pin: "A1", at: 0.45, rt: 0.1, slack: -0.35 },
        Z: { pin: "Z", at: 0.424, rt: 0.09, slack: -0.334 }
      }
    }
  };
  const defaults = getTimingBadgeChoices(node, {}, "u0");
  const selected = updateTimingBadgeChoices(defaults, "A1", "rt", true);
  const html = renderTimingPanel(node, selected);

  assert.deepEqual(selected.at(-1), { pin: "A1", metric: "rt" });
  assert.match(html, /Badge position/);
  assert.match(html, /value="bottom-right" selected/);
  assert.match(html, /data-timing-pin="A1" data-timing-metric="rt" checked/);
});

test("adjust panel escapes editable property values", () => {
  const html = renderAdjustPanel({
    id: "cell:u0",
    kind: "cell",
    label: "<u0>",
    title: "BUF",
    subtitle: "BUF&X",
    width: 120,
    height: 72,
    ref: { pins: [] }
  }, true);

  assert.match(html, /value="&lt;u0&gt;"/);
  assert.match(html, /value="BUF&amp;X"/);
});

test("lightweight inputs expose paste and Golden load controls", async () => {
  const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
  const topbar = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)?.[1] || "";
  const navigator = html.match(/<aside id="navigatorPanel"[^>]*>([\s\S]*?)<\/aside>/)?.[1] || "";
  const contextbar = html.match(/<section class="contextbar"[^>]*>([\s\S]*?)<section id="comparePanel"/)?.[1] || "";

  assert.match(html, /id="pasteNetlistButton"/);
  assert.match(html, /id="netlistTextDialog"/);
  assert.match(html, /id="netlistTextInput"/);
  assert.match(html, /id="goldenInput"[^>]+accept="\.json,application\/json"/);
  assert.match(html, /id="dropOverlay"/);
  assert.match(html, /id="editCellDefinitionButton"/);
  assert.match(html, /id="cellConfigInput"/);
  assert.match(html, /id="cellDefinitionDialog"/);
  assert.match(html, /id="focusedViewButton"/);
  assert.doesNotMatch(html, /id="faninViewButton"|id="fanoutViewButton"/);
  assert.match(html, /id="faninDepthInput"[^>]+min="0"/);
  assert.match(html, /id="fanoutDepthInput"[^>]+min="0"/);
  assert.match(html, /id="moduleBackButton"[^>]+disabled/);
  assert.match(html, /id="moduleForwardButton"[^>]+disabled/);
  assert.match(navigator, /id="moduleHierarchyMenu"[\s\S]*id="moduleHierarchyFilter"[\s\S]*id="moduleHierarchyTree"/);
  assert.doesNotMatch(html, /id="moduleSelect"|id="moduleHierarchyPanel"/);
  assert.match(html, /id="focusSelectedButton"[^>]+disabled/);
  assert.match(html, /id="syncCompareFocusInput" type="checkbox" checked/);
  assert.match(html, /id="setFocusedRootButton"[^>]+disabled/);
  assert.doesNotMatch(html, /id="wireSpacing/);
  assert.match(html, /data-debug-editing hidden><button id="adjustLayoutButton"[^>]*disabled/);
  assert.match(html, /id="cellSpacingInput"[^>]+min="4"[^>]+max="320"[^>]+step="4"/);
  assert.match(html, /id="cellSpacingNumberInput"[^>]+type="number"[^>]+min="4"[^>]+max="320"[^>]+step="4"[^>]+value="8"/);
  assert.match(html, /id="processLogDrawer"/);
  assert.doesNotMatch(html, /collapseGroupsInput|collapseAllButton/);
  assert.match(html, /id="processLogLevelFilter"/);
  assert.match(html, /id="processLogPhaseFilter"/);
  assert.match(html, /id="exportProcessLogButton"/);
  assert.match(topbar, /id="fileMenu"[\s\S]*<summary>File<\/summary>/);
  const files = topbar.slice(topbar.indexOf('id="fileMenu"'), topbar.indexOf('id="settingsMenu"'));
  const netlist = files.indexOf('id="netlistFilesHeading"');
  const aig = files.indexOf('id="aigFilesHeading"');
  assert.ok(files.indexOf('id="fileInput"') < netlist && netlist < aig);
  assert.match(files.slice(netlist, aig), /Netlist \+ Timing[\s\S]*id="pasteNetlistButton"[\s\S]*id="timingInput"/);
  assert.match(files.slice(aig), /AIG \+ Level[\s\S]*id="aigFileInput"[\s\S]*id="levelInput"[\s\S]*id="pasteLevelButton"/);
  assert.match(topbar, /id="cellConfigMenu"/);
  assert.match(topbar, /class="topbar-search"[\s\S]*id="searchInput"/);
  assert.doesNotMatch(html, /class="panel-section search-panel"/);
  assert.doesNotMatch(contextbar, /id="layoutProviderSelect"|id="timingSnapshotSelect"|id="wireSpacingInput"/);
  assert.match(topbar, /id="settingsMenu"[\s\S]*id="layoutMenu"[\s\S]*id="layoutProviderSelect"/);
  assert.match(topbar, /id="settingsMenu"[\s\S]*id="timingMenu"[\s\S]*id="timingMetricSelect"/);
});

test("app forwards both Focused depths into the module workspace", async () => {
  const source = await readWorkbenchSource();
  const workspaceCall = await readFile(new URL("../../src/app/workspace_inputs.js", import.meta.url), "utf8");
  assert.match(source, /createSingleWorkspaceInput\(state, layoutProvider,\s*services\.singleViewSession\.readQuery\(\), services\.readCellLibrary\?\.\(\)\)/);

  assert.match(workspaceCall, /\.\.\.query/);
  assert.doesNotMatch(workspaceCall, /state\.(?:viewMode|coneDepth|faninDepth|fanoutDepth)/);
  assert.match(source, /faninDepthInput\.addEventListener\("change", scheduleFocusedDepthChange\)/);
  assert.match(source, /fanoutDepthInput\.addEventListener\("change", scheduleFocusedDepthChange\)/);
});

test("net and cell selections expose the active Single occurrence's parent connection", () => {
  const design = parseDesignSource(`module child(input a,output y); BUF u0(.A(a),.Y(y)); endmodule
    module top(input a,output y); wire n;
    child u_left(.a(a),.y(n)); child u_right(.a(n),.y(y)); endmodule`);
  const currentModule = design.modules.find(module => module.name === "child");
  const graph = buildSchematicGraph(currentModule, { moduleLibrary: design.modules });
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { design, currentModule, fullGraph: graph, graph,
    occurrenceContext: { rootModuleName: "top", occurrencePath: ["u_right"] } });
  state.compare.fullGraphs.left = graph;
  state.compare.graphs.left = graph;
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const inspector = createInspectorController({ state, elements: { details },
    services: { updateCellDefinitionControls() {}, getNodeInstance: () => "u0" } });

  inspector.renderSelection(graph.nodes.find(node => node.id === "cell:u0"));
  assert.match(details.innerHTML, /hierarchy-connection-section[\s\S]*>top\.n</);
  inspector.renderNetSelection("a");
  assert.match(details.innerHTML, /hierarchy-connection-section[\s\S]*>top\.n</);
  inspector.renderNetSelection("a", "left");
  assert.doesNotMatch(details.innerHTML, /hierarchy-connection-section/);
});

test("Adjust reads positioned node dimensions for Single and Compare selections", () => {
  const design = parseDesignSource("module top(input a,output y); BUF u0(.A(a),.Y(y)); endmodule");
  const currentModule = design.modules[0];
  const fullGraph = buildSchematicGraph(currentModule, { moduleLibrary: design.modules });
  const graph = { ...fullGraph, nodes: fullGraph.nodes.map((node) => node.id === "cell:u0"
    ? { ...node, x: 10, y: 20, width: 96, height: 48 }
    : node) };
  const cell = graph.nodes.find((node) => node.id === "cell:u0");
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  Object.assign(state, { design, currentModule, fullGraph, graph, calibrationMode: true });
  state.compare.fullGraphs.left = fullGraph;
  state.compare.graphs.left = graph;
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const inspector = createInspectorController({ state, elements: { details },
    debugEditing: createDebugEditing("?debug=1"),
    readSelection: () => ({ kind: "cell", localId: "u0", occurrencePath: [] }),
    services: { updateCellDefinitionControls() {}, getNodeInstance: () => "u0" } });

  inspector.renderSelection(cell);
  assert.match(details.innerHTML, /id="nodeWidthInput"[^>]*value="96"/);
  assert.match(details.innerHTML, /id="nodeHeightInput"[^>]*value="48"/);
  inspector.renderCompareSelection("left", cell);
  assert.match(details.innerHTML, /id="nodeWidthInput"[^>]*value="96"/);
  assert.match(details.innerHTML, /id="nodeHeightInput"[^>]*value="48"/);

  state.graph = { ...graph, nodes: [] };
  inspector.renderSelection(cell);
  assert.doesNotMatch(details.innerHTML, /id="nodeWidthInput"|value="NaN"/);
  state.compare.graphs.left = state.graph;
  inspector.renderCompareSelection("left", cell);
  assert.doesNotMatch(details.innerHTML, /id="nodeWidthInput"|value="NaN"/);
});

test("module navigation distinguishes an explicit root occurrence from a missing context", async () => {
  const source = await readWorkbenchSource();
  const handler = source.match(/function selectModule\(moduleName, options = \{\}\) \{([\s\S]*?)\n\}/)?.[1] || "";

  assert.match(handler, /hasExplicitOccurrencePath = Array\.isArray\(options\.occurrencePath\)/);
  assert.match(handler, /options\.occurrencePath\.length[\s\S]*:[\s\S]*null/);
  assert.doesNotMatch(handler, /rootModuleName: options\.rootModuleName \|\| options\.occurrencePath\[0\]/);
});

test("hinst double-click carries a unique child occurrence and never guesses from a truncated tree", () => {
  const parent = instance => ({ instance, type: "mid" });
  const top = { name: "top", cells: [parent("first")] };
  const child = { instance: "u/0", type: "leaf" };
  const context = { moduleName: "mid", document: { model: { modules: [top, { name: "mid", cells: [child] },
    { name: "leaf" }, { name: "filler" }] } } };
  const node = { referencedModuleName: "leaf", ref: child };
  assert.deepEqual(resolveChildOccurrence(context, node).occurrencePath, ["first", "u/0"]);
  top.cells.push(parent("last"));
  assert.equal(resolveChildOccurrence(context, node).occurrences.length, 2);
  const extra = Array.from({ length: 2000 }, (_, i) => ({ instance: "x" + i, type: "filler" }));
  for (const cells of [[parent("first"), ...extra, parent("last")], [parent("last"), ...extra, parent("first")], extra]) {
    top.cells = cells;
    const target = resolveChildOccurrence(context, node);
    assert.equal(target.truncated, true);
    assert.equal(target.reason, cells === extra ? "occurrence-limit" : "ambiguous-parent");
    assert.equal(target.occurrences.length, cells === extra ? 0 : 1);
    const known = { ...context, rootModuleName: "top", occurrencePath: ["last"] };
    assert.deepEqual(resolveChildOccurrence(known, node).occurrencePath, ["last", "u/0"]);
  }
});

test("viewport gesture history metadata is only written after a completed pan", async () => {
  const source = await readWorkbenchSource();
  const panHandlers = source.match(/onEnd\(\{ didPan, cancelled \}\) \{([\s\S]*?)\n    \}/g) || [];

  assert.equal(panHandlers.length, 2);
  panHandlers.forEach((handler) => {
    assert.match(handler, /didPan && !cancelled\) services\.commitViewHistory\(\{[\s\S]*label: "Viewport gesture"/);
    assert.doesNotMatch(handler, /!didPan && !cancelled\).*Viewport gesture/);
  });
  assert.match(source, /function commitViewHistory\(metadata = \{\}\)/);
  assert.match(source, /recordViewHistory\(metadata\)/);
});

test("compare history metadata identifies the side that owns an override or pan", async () => {
  const source = await readWorkbenchSource();
  const override = source.match(/function setCompareOverrides\(side, overrides\) \{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(override, /affectedSessionIds: \[`compare:\$\{side\}`\]/);
  const comparePan = source.match(/function bindCompareCanvas\(side\) \{([\s\S]*?)\n\}/)?.[1] || source;
  assert.match(comparePan, /affectedSessionIds: \[`compare:\$\{side\}`\]/);
});

test("ambiguous module occurrences expose an explicit chooser wired to selectModule", async () => {
  const source = await readWorkbenchSource();
  const handler = source.match(/function handleOccurrenceChoiceClick\(event\) \{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(source, /moduleOccurrenceChoices/);
  const controls = await readFile(new URL("../../src/app/workbench_canvas_controls.js", import.meta.url), "utf8");
  assert.match(controls, /choiceHost: elements\.moduleOccurrenceChoices/);
  assert.match(controls, /getOccurrences: findModuleOccurrences/);
  assert.match(handler, /selectModule\(button\.dataset\.occurrenceModule/);
  assert.match(handler, /occurrencePath/);
});

test("compound view actions commit one history transaction", async () => {
  const source = await readWorkbenchSource();
  assert.match(source, /createViewHistoryTransaction\(\{[\s\S]*commit: \(metadata\) => commitViewHistory\(metadata\)/);
  const compare = await readFile(new URL("../../src/app/compare_view_candidate.js", import.meta.url), "utf8");
  assert.match(source, /runHistory: \(\.\.\.args\) => services\.runViewHistoryTransaction\(\.\.\.args\)/);
  assert.match(compare, /function applyCompareSelection\(options = \{\}\) \{[\s\S]*runHistory\(\{ label: "Compare selection" \}/);
  assert.match(source, /function setViewMode\(mode, side\) \{[\s\S]*runViewHistoryTransaction\(\{ label: `View mode: \$\{mode\}` \}/);
  assert.match(source, /function setCompareViewMode\(mode\) \{[\s\S]*runViewHistoryTransaction\(\{ label: `Compare view mode: \$\{mode\}` \}/);
  assert.match(source, /function resetLayoutOverrides\(\) \{[\s\S]*runViewHistoryTransaction\(\{ label: "Reset layout overrides" \}/);
  assert.match(source, /function loadLayoutGolden\(imported, label, options = \{\}\) \{[\s\S]*runViewHistoryTransaction\(\{ label: `Load Golden: \$\{label\}` \}/);
});

test("screen rendering and exports consume prepared scenes", async () => {
  const source = await readWorkbenchSource();

  assert.match(source, /renderSvgSceneIntoMount\(mount, renderOptions\.scene/);
  assert.match(source, /svgSnapshot: renderSvgScene\(state\.scene\)/);
  assert.doesNotMatch(source, /renderSchematicSvg/);
});

test("process log renderer escapes messages and detail values", () => {
  const html = renderProcessLogEntries([{
    timestamp: "2026-08-07T00:00:00.000Z",
    level: "error",
    phase: "parse",
    message: "<script>alert(1)</script>",
    details: { fileName: "bad<&>.v" }
  }]);

  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /bad&lt;&amp;&gt;\.v/);
});

test("Cell Definition editor summarizes a type and escapes names", () => {
  const summary = collectCellTypeSummary({ modules: [{ cells: [
    { type: "X&1", pins: [{ pin: "A", pinDisplayName: "A<0>" }, { pin: "Z" }] },
    { type: "X&1", pins: [{ pin: "A", pinDisplayName: "A<0>" }] }
  ] }] }, "X&1");
  const html = renderCellDefinitionEditor(summary, {
    gateKind: "BUF",
    pins: { A: "input", Z: "output" }
  });
  assert.equal(summary.instanceCount, 2);
  assert.equal(summary.pins.find((pin) => pin.canonicalName === "A").count, 2);
  assert.match(html, /X&amp;1/);
  assert.match(html, /A&lt;0&gt;/);
  assert.match(html, /value="BUF" selected/);
});

test("Cell Definition editor can start from built-in inference rules", () => {
  const summary = collectCellTypeSummary({ modules: [{ cells: [{
    type: "ND2D1",
    pins: [{ pin: "A1" }, { pin: "A2" }, { pin: "ZN" }]
  }] }] }, "ND2D1");
  const definition = createInferredCellDefinition(summary);
  const html = renderCellDefinitionEditor(summary, definition);

  assert.equal(definition.gateKind, "NAND");
  assert.deepEqual(definition.pins, { A1: "input", A2: "input", ZN: "output" });
  assert.match(html, /value="NAND" selected/);
  assert.match(html, /data-cell-config-pin="ZN"[\s\S]*?<option value="output" selected/);
});

test("pasted design input rejects text without a module", () => {
  assert.equal(parseDesignSource("module m(input a, output y); assign y = a; endmodule").modules[0].name, "m");
  assert.throws(() => parseDesignSource("this is not a netlist"), /No module declarations found/);
});

test("standalone SVG copies only highlights from the requested mount without changing the scene", () => {
  const primitive = { attributes: { class: "node", "data-node-id": "cell:x" } };
  const scene = { readNodes: () => [primitive], readEdges: () => [] };
  const mount = (name) => ({ querySelectorAll: () => name ? [{ dataset: { nodeId: "cell:x" },
    classList: { contains: candidate => candidate === name } }] : [] });
  assert.equal(withSchematicExportHighlights(scene, mount(null)), scene);
  for (const name of ["is-selected", "is-compare-counterpart", "is-compare-unmatched"]) {
    assert.equal(withSchematicExportHighlights(scene, mount(name)).readNodes(0, 1)[0].attributes.class, "node " + name);
    assert.equal(scene.readNodes(0, 1)[0].attributes.class, "node");
  }
});

test("standalone SVG preserves individual memberships on a shared bus", () => {
  const groups = [
    { net: "a[7:0]", edgeId: "e,1", sharedEdgeIds: '["e,1","e2"]' },
    { net: "a[7:0]", edgeId: "e,1", sharedEdgeIds: '["e,1","e3"]' },
    { net: "a[7:0]", edgeId: "e,1" }
  ];
  const primitives = groups.map(({ net, edgeId, sharedEdgeIds }) => ({
    attributes: { class: "edge", "data-net": net, "data-edge-id": edgeId, "data-shared-edge-ids": sharedEdgeIds }
  }));
  const scene = { readEdges: () => primitives };
  const selected = { dataset: groups[0], classList: { contains: name => name === "is-selected" } };
  const otherSegments = groups.slice(1).map(dataset => ({ dataset, classList: { contains: () => false } }));
  const mount = (segments) => ({
    querySelectorAll: selector => selector.startsWith(".edge") ? segments : [selected]
  });
  const classes = view => view.readEdges(0, 3).map(primitive => primitive.attributes.class);
  assert.deepEqual(classes(withSchematicExportHighlights(scene, mount([selected, ...otherSegments]))),
    ["edge is-selected", "edge", "edge"]);
  assert.deepEqual(classes(withSchematicExportHighlights(scene, mount([selected]))),
    ["edge is-selected", "edge is-selected", "edge is-selected"]);
  assert.deepEqual(classes(scene), ["edge", "edge", "edge"]);
});
