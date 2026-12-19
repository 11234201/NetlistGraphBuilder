import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createFocusNavigationController } from "../../src/app/focus_navigation_controller.js";
import { createFocusedRootsController } from "../../src/app/focused_roots_controller.js";
import { createViewControlsController } from "../../src/app/view_controls_controller.js";
import { createNavigationCommands } from "../../src/app/remote_navigation_commands.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";

const graph = buildWorkspaceGraph(parseVerilog("module top(input a, output y); BUF u(.A(a),.Y(y)); endmodule").modules[0]);

function controls(compare) {
  const state = createAppState();
  state.fullGraph = state.graph = graph;
  state.selectedNodeId = "cell:u";
  if (compare) Object.assign(state.compare, {
    active: true, activeSide: "right", selectedSide: "right", selectedKind: "cell", selectedName: "u",
    fullGraphs: { left: graph, right: graph }, graphs: { left: graph, right: graph }
  });
  const elements = Object.fromEntries([
    "wholeViewButton", "focusedViewButton", "coneDepthInput", "faninDepthInput", "fanoutDepthInput",
    "showAliasesInput", "fanoutHubsInput", "focusSelectedButton", "setFocusedRootButton",
    "addFocusedRootButton", "removeFocusedRootButton", "clearFocusedRootsButton"
  ].map(id => [id, { classList: { toggle() {} } }]));
  const session = { readState: () => ({ selectedObjectRef: { kind: "cell", localId: "u" } }) };
  const services = {
    singleViewSession: session, compareViewSessions: session, setStatus() {}, updateViewHistoryControls() {},
    runViewHistoryTransaction: (_, run) => run()
  };
  const events = [], diagnostics = [];
  const result = { side: compare ? "left" : null, resultId: "pair", viewScopeId: "scope", locate: () => events.push("locate") };
  const options = { state, elements, services, readAnalysisTarget: () => result, logSelectionZoomFailure: d => diagnostics.push(d) };
  const zoom = createFocusNavigationController(options);
  const roots = createFocusedRootsController(options);
  Object.assign(services, roots, zoom);
  return { state, elements, events, diagnostics, result, options, roots, zoom, view: createViewControlsController(options) };
}

for (const compare of [false, true]) {
  test(`Analysis Zoom and F use the result while implicit Focused actions ignore the retained object, compare=${compare}`, () => {
    const { state, elements, events, roots, zoom, view } = controls(compare);
    view.updateViewControls();
    assert.equal(elements.focusSelectedButton.disabled, false);
    assert.equal(elements.focusedViewButton.disabled, true);
    assert.equal(elements.setFocusedRootButton.disabled, true);
    assert.equal(elements.addFocusedRootButton.disabled, true);
    zoom.focusSelectedCell();
    roots.handleFocusSelectedShortcut({ key: "f", preventDefault: () => events.push("handled") });
    roots.handleFocusSelectedShortcut({ key: "f", isComposing: true });
    roots.handleFocusSelectedShortcut({ key: "f", target: { closest: () => ({}) } });
    assert.deepEqual(events, ["locate", "handled", "locate"]);
    roots.setSelectedAsFocusedRoot();
    roots.addSelectedAsFocusedRoot();
    view.setViewMode("focused");
    const ids = compare ? state.compare.focusedRootNodeIds.right : state.focusedRootNodeIds;
    assert.deepEqual(ids, []);
    ids.push("cell:u");
    view.updateViewControls();
    assert.equal(elements.focusedViewButton.disabled, false);
    assert.equal(elements.clearFocusedRootsButton.disabled, false);
    assert.equal(elements.removeFocusedRootButton.disabled, true);
    roots.removeSelectedFromFocusedRoots();
    assert.deepEqual(ids, ["cell:u"]);
    if (compare) state.compare.selectedName = null;
    else state.selectedNodeId = null;
    roots.updateFocusSelectedControl();
    assert.equal(elements.focusSelectedButton.disabled, false, "a result can be located with no selected object");
  });
}

test("Analysis zoom reports the result side, retains the original error and ignores cancellation", () => {
  const { diagnostics, result, zoom, options } = controls(true);
  const failure = new Error("viewport failure", { cause: new Error("missing bounds") });
  result.locate = () => { throw failure; };
  assert.throws(zoom.focusSelectedCell, error => error === failure);
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(diagnostics[0], {
    operation: "navigation.zoom-selection", code: "navigation.zoom-failed", resultId: "pair", viewScopeId: "scope",
    side: "left", sessionId: "compare:left", view: "compare", moduleName: graph.moduleName,
    viewMode: graph.view?.mode, retainedSelection: true, error: failure
  });
  const brokenSink = createFocusNavigationController({ ...options, logSelectionZoomFailure() { throw new Error("sink"); } });
  assert.throws(brokenSink.focusSelectedCell, error => error === failure);
  result.locate = () => { throw new DOMException("cancelled", "AbortError"); };
  assert.throws(zoom.focusSelectedCell, { name: "AbortError" });
  assert.equal(diagnostics.length, 1);
  const unreadable = { get code() { throw new Error("unreadable code"); } };
  result.locate = () => { throw unreadable; };
  assert.throws(zoom.focusSelectedCell, error => error === unreadable);
  assert.equal(diagnostics[1].error, unreadable);
});

test("explicit Compare search zooms its object even before the previous result panel closes", async () => {
  const { state, elements, options, events, zoom } = controls(true);
  state.compare.selectionSynchronized = false;
  state.compare.graphs.right = { ...graph, nodes: graph.nodes.map(node => ({ ...node, x: 100, y: 120, width: 40, height: 80 })) };
  elements.rightMount = {};
  const release = registerViewportHost(elements.rightMount, {
    getContentBounds: () => ({ x: 0, y: 0, width: 640, height: 420 }),
    getViewportRect: () => ({ width: 640, height: 420 })
  });
  Object.assign(options.services, {
    setCompareTransform: (side, transform) => events.push({ side, transform }),
    applyCompareTransforms() {}, recordViewHistory() {}
  });
  const execute = createNavigationCommands({
    readAnalysisTarget: options.readAnalysisTarget,
    read: side => ({ compare: true, side, moduleName: "top", full: graph, graph, selected: "cell:u" }),
    domainWorkbench: { navigation: { read: () => null } }, renderCompletion: createRemoteRenderCompletion(),
    actions: { acceptsCompareSearch: hit => hit.side === "right" && hit.moduleName === "top",
      focusSelectedCell: zoom.focusSelectedCell, selectCompareObject: (kind, name, _, side) => events.push([kind, name, side]) }
  });
  const hit = { id: "hit", moduleName: "top", target: { kind: "cell", name: "u" } };
  try { await execute({ name: "search open", args: [hit], opts: { side: "B" } }); }
  finally { release(); }
  assert.deepEqual(events[0], ["cell", "u", "right"]);
  assert.equal(events.length, 2);
  const { side, transform } = events[1];
  assert.equal(side, "right");
  assert.equal(transform.x + 120 * transform.scale, 320);
  assert.equal(transform.y + 160 * transform.scale, 210);
});

test("remote Analysis zoom respects side and explicit object and root commands remain available", async () => {
  const events = [];
  const view = { compare: true, selectedSide: "right", selected: "cell:u", roots: [], moduleName: "top",
    documentId: "doc", sourceRevision: 1, full: graph, graph };
  const target = { side: "left", locate: () => events.push("zoom A") };
  const execute = createNavigationCommands({
    readAnalysisTarget: () => target, read: side => ({ ...view, side: side || view.selectedSide }),
    domainWorkbench: { navigation: { read: () => null } }, renderCompletion: createRemoteRenderCompletion(),
    actions: {
      runViewHistoryTransaction: (_, run) => run(),
      changeFocusedRoots(operation, ids, side) { events.push([operation, ids, side]); view.roots = ids; },
      setViewMode: mode => events.push(mode)
    }
  });
  const run = (name, args = [], opts = {}) => execute({ name, args, opts });
  assert.deepEqual(await run("selection zoom"), { selection: null, tabs: ["analysis"] });
  await assert.rejects(run("selection zoom", [], { side: "B" }), { code: "NO_SELECTION" });
  assert.equal((await run("selection get")).selection.side, "B");
  for (const name of ["inspect show", "inspect connections", "view focused"])
    await assert.rejects(run(name), { code: "NO_SELECTION" });
  assert.equal((await run("inspect show", ["cell:u"])).object.id, "cell:u");
  await run("focus replace", ["cell:u"], { side: "B" });
  await run("view focused");
  assert.deepEqual(events, ["zoom A", ["replace", ["cell:u"], "right"], "focused"]);
  const failure = new Error("viewport unavailable");
  target.locate = () => { throw failure; };
  await assert.rejects(run("selection zoom", [], { side: "A" }), error => error === failure);
});
