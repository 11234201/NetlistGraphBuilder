import test from "node:test";
import assert from "node:assert/strict";
import { createAigStructureBridge } from "../../src/app/aig_structure_bridge.js";
import { createAigInspectionCommands } from "../../src/app/aig_inspection_commands.js";
import { createRemoteAigNavigation } from "../../src/app/remote_aig_navigation.js";
import { createAigFocusedController } from "../../src/ui/aig_focused_controller.js";
import { renderAigStructureNavigator } from "../../src/ui/aig_structure_panels.js";

test("Search-first has no structure job, restored selection or zero-result claim", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  globalThis.requestAnimationFrame = () => assert.fail("Search-first cannot schedule analysis");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "requestAnimationFrame", previous);
    else delete globalThis.requestAnimationFrame;
  });
  const workspace = { document: { name: "test<&>.blif" }, searchFirst: true, analysisScopeLabel: "search-first",
    feature: { createAnalysisService: () => assert.fail("Search-first cannot analyze an empty display model") } };
  const panels = { analysis: { selectedId: "old:block" } };
  const structure = createAigStructureBridge({ readWorkspace: () => workspace, readPanelState: () => panels.analysis,
    mount: {}, logProcess: () => assert.fail("A deferred view is an expected state") });
  structure.attach(workspace, new Map());
  assert.equal(structure.resultId(), null);
  assert.equal(panels.analysis.selectedId, null);
  const html = renderAigStructureNavigator(workspace, structure.view());
  assert.match(html, /test&lt;&amp;&gt;\.blif · Search-first/);
  assert.match(html, /Whole.*Focused.*Show Path/);
  assert.doesNotMatch(html, /No results|Analysis complete|data-aig-analysis-action|\(0\)/);
  const execute = createAigInspectionCommands({ read: () => workspace, readPanels: () => panels, structure });
  const summary = await execute({ name: "analysis status", opts: {} });
  assert.equal(summary.status, "unavailable");
  assert.equal(summary.blocks, null);
  assert.equal(summary.reconvergence, null);
  await assert.rejects(execute({ name: "analysis run", opts: {} }), { code: "ANALYSIS_UNAVAILABLE" });
  structure.dispose();
});

test("structure counts describe a settled visible scope only", () => {
  const workspace = { document: { name: "f.blif" }, analysisScopeLabel: "focused(c) in=1 out=2 · Show Path",
    path: {}, analysisModel: { nodes: [{}, {}] } };
  for (const status of ["idle", "running", "error", "cancelled"]) {
    for (const category of ["reconvergence", "block"]) {
      const html = renderAigStructureNavigator(workspace, { status, category });
      assert.match(html, /f.blif · Focused · Show Path · 2 visible nodes/);
      assert.doesNotMatch(html, /No results|\(0\)|0 candidates|0 stem|0 distinct/);
    }
  }
});

test("a structure result shields a retained object from both the buttons and direct Focused commands", () => {
  const elements = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, { classList: { toggle() {} }, value: "" });
    return elements.get(id);
  }
  const session = { viewMode: "whole", focusedRootRefs: [], selectedObjectRef: { localId: "c" } };
  const workspace = { document: { documentId: "graph" }, query: { nodeById: new Map([["c", { id: "c" }]]) } };
  let result = "xor";
  const focused = createAigFocusedController({ get, readWorkspace: () => workspace, readSession: () => session,
    readAnalysisResult: () => result, resolveFocusedRootAction: () => assert.fail("did not target c") });
  focused.sync();
  const buttons = ["focusedViewButton", "setFocusedRootButton", "addFocusedRootButton"];
  for (const id of buttons) assert.equal(get(id).disabled, true, id);
  focused.commands.setViewMode("focused");
  focused.commands.setSelectedAsFocusedRoot();
  focused.commands.addSelectedAsFocusedRoot();
  focused.commands.removeSelectedFromFocusedRoots();
  result = null;
  focused.sync();
  for (const id of buttons) assert.equal(get(id).disabled, false, id);
  assert.equal(session.selectedObjectRef.localId, "c");
});

test("remote zoom follows the result, explicit AIG inspection and roots still target their arguments", async () => {
  const view = { documentId: "graph", selectedId: "c", analysisResultId: "xor", focusedRootNodeIds: [] };
  const zooms = [];
  const command = createRemoteAigNavigation({ navigation: {
    read: () => view, zoom: (...args) => zooms.push(args),
    object: id => ({ id, kind: "pi", label: id }),
    connections: () => ({ incoming: [], outgoing: [] }), analysis: () => ({}),
    roots: (_action, ids) => { view.focusedRootNodeIds = ids; }
  } });
  const run = (name, ...args) => command({ name, args, opts: {} }, view);
  for (const name of ["inspect show", "inspect connections", "view focused"]) {
    await assert.rejects(run(name), { code: "NO_SELECTION" });
  }
  assert.equal((await run("selection get")).selection.id, "c");
  assert.deepEqual(await run("selection zoom"), { selection: null, tabs: ["analysis"] });
  assert.deepEqual(zooms, [[]]);
  assert.equal((await run("inspect show", "a")).object.id, "a");
  assert.deepEqual((await run("focus replace", "a")).roots, ["a"]);
  view.analysisResultId = null;
  assert.equal((await run("selection zoom")).selection.id, "c");
  assert.deepEqual(zooms.at(-1), ["c"]);
});
