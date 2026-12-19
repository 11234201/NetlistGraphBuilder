import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createCompareSearchNavigation } from "../../src/app/compare_search_navigation.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createNavigationCommands } from "../../src/app/remote_navigation_commands.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { lostProjectedSelection, projectNavigation, resolveNavigationImport, snapshotNavigationImport } from "../../src/app/view_navigation_import.js";
import { resolveModuleNavigationQuery } from "../../src/app/module_navigation_query.js";
import { resolveSearchTargetAction } from "../../src/app/searchLocatePolicy.js";
import { createModuleWorker } from "../helpers/module_worker.js";
import { compareSelectionId } from "../../src/domains/netlist/compare_objects.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { createNetlistReconvergenceScope } from "../../src/domains/netlist/reconvergence_scope.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { NETLIST_BUS_PROJECTION_VERSION } from "../../src/domains/netlist/netlist_bus_projection.js";
import { netlistPathIndex, netPathKey } from "../../src/domains/netlist/show_path.js";
import { findGraphNetEdges, findGraphNodeByName, isHiddenOutputRange } from "../../src/domains/netlist/graph_object_refs.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { decodeSessionSnapshot, encodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { searchDesignIndex } from "../../src/search/designSearch.js";

const text = await readFile(new URL("../fixtures/multibit/partial_output_via_wire.v", import.meta.url), "utf8");
const doc = netlistFeature.importSource({ text });
const context = { documentId: doc.documentId, unitId: "top" };
const input = { module: doc.model.modules[0], moduleLibrary: doc.model.modules, layoutProvider: getLayoutProvider(),
  viewMode: "whole", presentationPolicy: { connectionMode: "bus" },
  artifactIdentity: { ...context, sourceRevision: 1, sessionId: "single" } };
const missing = (full, graph) => createNetlistReconvergenceScope(full, graph).model.reasons.includes("missing-driver");
const scope = { ...context, kind: "net", localId: "y[11]" };

test("search, history, Focused and analysis agree on a hidden output and on its live sibling", async () => {
  const index = netlistFeature.buildSearchIndex(doc);
  const original = structuredClone(index);
  for (const connectionMode of ["bus", "bits"]) {
    const options = { ...input, presentationPolicy: { connectionMode } };
    const { fullGraph, graph } = await buildModuleWorkspace(options);
    const lookup = name => searchDesignIndex(index, name, 24, () => graph)
      .find(entry => entry.moduleName === "top" && entry.kind === "net");
    for (const [name, action] of [["y", "locate"], ["y[2]", "locate"], ["y[7:0]", "locate"],
      ["y[11]", "focus"], ["y[15:8]", "focus"]]) {
      const hit = lookup(name);
      assert.equal(hit.objectRef.localId, name);
      assert.equal(resolveSearchTargetAction(hit.target, graph, fullGraph), action);
      assert.equal(isHiddenOutputRange(graph, name), action === "focus");
    }
    assert.equal(lookup("y[16]"), undefined);
    assert.equal(lookup("y[9999999999999999999]"), undefined);
    assert.equal(findGraphNodeByName(graph, "output", "y[11]"), null);
    assert.ok(findGraphNodeByName(graph, "output", "y[2]"));
    assert.equal(missing(fullGraph, graph), true);
    for (const [root, expected] of [["cell:a", false], ["net:y", true], ["net:y[11]", true]]) {
      const focused = await buildModuleWorkspace({ ...options, viewMode: "focused", focusedRootNodeIds: [root] });
      assert.equal(missing(fullGraph, focused.graph), expected, root);
      assert.equal(findGraphNetEdges(focused.graph, "y[11]").length > 0, expected);
      assert.equal(lostProjectedSelection(scope, focused.graph, graph), true);
      assert.equal(lostProjectedSelection({ ...scope, localId: "y[2]" }, focused.graph, graph), false);
    }
    const saved = snapshotNavigationImport({ selectedObjectRef: scope, focusedRootNodeIds: ["net:y[11]"] });
    const restored = resolveNavigationImport(saved, context, fullGraph, graph);
    assert.equal(restored.selectedObjectRef, null);
    assert.equal(restored.focusedRootRefs[0].localId, "y[11]");
    const query = { enabled: true, starts: [netPathKey("y[11]")], ends: [] };
    const path = netlistPathIndex(fullGraph).query(query);
    assert.equal(path.status, "partial");
    assert.ok(path.reasons.includes("missing-driver"));
    const pathView = await buildModuleWorkspace({ ...options, showPath: query });
    assert.equal(pathView.graph.hiddenOutputBits, undefined);
    // The path stops at the undriven endpoint. It must not invent a
    // traversable wire or connect to a different bit of the same bus.
    assert.deepEqual(pathView.graph.nodes.map(node => node.label), ["y[11]"]);
    assert.ok(pathView.graph.path.reasons.includes("missing-driver"));
    assert.equal(pathView.graph.edges.length, 0);
  }
  assert.deepEqual(index, original);
});

test("a same-spelling escaped scalar and an omitted bit have independent search references", () => {
  const design = netlistFeature.importSource({ text: "module top(input x, output [15:0] y, output \\y[11] ); assign y[1]=x; endmodule" });
  const { visibleGraph } = netlistFeature.queryView(design, { unitId: "top", mode: "whole" });
  const index = netlistFeature.buildSearchIndex(design);
  const results = searchDesignIndex(index, "y[11]", 24, () => visibleGraph);
  assert.equal(results.find(hit => hit.kind === "port").target.name, "\\y[11]");
  const hits = results.filter(hit => hit.kind === "net");
  assert.equal(new Set(hits.map(hit => hit.id)).size, 2);
  assert.deepEqual(hits.map(hit => hit.objectRef.localId).sort(), ["\\y[11]", "y[11]"]);
  for (const { target } of hits) {
    assert.equal(findGraphNetEdges(visibleGraph, target.name).length, target.signalRange ? 0 : 1);
    assert.equal(isHiddenOutputRange(visibleGraph, target.name), Boolean(target.signalRange));
  }
  const inactive = searchDesignIndex(index, "y[11]").find(hit => hit.kind === "net" && !hit.target.signalRange);
  const focus = resolveModuleNavigationQuery(visibleGraph, { viewMode: "search-first", navigationFocus: { target: inactive.target } });
  assert.deepEqual(focus.focusedRootNodeIds, ["net:\\y[11]"]);
});

test("selecting a declaration uses a displayed port even if its first logical bit is omitted", async () => {
  const high = netlistFeature.importSource({ text: "module top(input [7:0] x, output [15:0] y); assign y[15:8]=x; endmodule" });
  const selectedObjectRef = { documentId: high.documentId, unitId: "top", kind: "port", localId: "y" };
  for (const connectionMode of ["bus", "bits"]) {
    const { graph, fullGraph } = await buildModuleWorkspace({ ...input, module: high.model.modules[0],
      moduleLibrary: high.model.modules, presentationPolicy: { connectionMode } });
    const nav = projectNavigation({ focusedRootRefs: [], selectedObjectRef }, fullGraph, null, graph);
    assert.equal(nav.selectedNodeId, findGraphNodeByName(graph, "output", "y").id);
    assert.ok(graph.nodes.some(node => node.id === nav.selectedNodeId && node.outputCoverage));
  }
});

test("old session and Golden rebuild through cache and real Worker without resizing a changed port", async t => {
  const snapshot = createSessionSnapshot({ currentSource: text, currentSourceLabel: "partial.v",
    currentModule: input.module, viewMode: "whole", presentationPolicy: input.presentationPolicy });
  assert.equal(snapshot.connectionProjectionVersion, NETLIST_BUS_PROJECTION_VERSION);
  const old = decodeSessionSnapshot(encodeSessionSnapshot({ ...snapshot, connectionProjectionVersion: 13 }));
  const options = { ...input, viewMode: old.viewMode, presentationPolicy: old.presentationPolicy };
  const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
  const compute = createWorkspaceComputeRuntime(() => createModuleWorker(entry, []));
  t.after(() => compute.dispose());
  const cache = createWorkspaceArtifactCache({ capacity: 8 });
  const cold = await buildModuleWorkspace({ ...options, artifactCache: cache });
  const port = findGraphNodeByName(cold.graph, "output", "y");
  assert.equal(port.label, "y [7:0]");
  const prior = { width: port.width + 90, height: port.height + 5 };
  const replay = { ...options, savedProjectionVersion: old.connectionProjectionVersion,
    nodeSizes: new Map([[port.id, prior]]),
    nodePositions: new Map([[port.id, { x: port.x + 52, y: port.y }], ["implicit:y_11_", { x: 7, y: 17 }]]) };
  const cached = await buildModuleWorkspace({ ...replay, artifactCache: cache });
  assert.equal(cold.autoGraph, cached.autoGraph);
  for (const workspace of [cached, await buildModuleWorkspace(replay), await compute.build(replay)]) {
    const restored = findGraphNodeByName(workspace.graph, "output", "y");
    assert.deepEqual([restored.width, restored.height, restored.x], [port.width, port.height, port.x + 52]);
    assert.deepEqual(validateLayoutGraph(workspace.graph, { checkBounds: true, checkOverlaps: true }), []);
    assert.deepEqual(workspace.graph.hiddenOutputBits, cold.graph.hiddenOutputBits);
    assert.equal(renderSvgScene(workspace.scene), renderSvgScene(cached.scene));
    assert.deepEqual(workspace.fullGraph.diagnostics, cold.fullGraph.diagnostics);
  }
  const fresh = await compute.build({ ...replay, savedProjectionVersion: NETLIST_BUS_PROJECTION_VERSION });
  assert.equal(findGraphNodeByName(fresh.graph, "output", "y").width, prior.width);
  // v14 already measured partial output labels. Changing the identity
  // schema must not discard a compatible explicit size from that session.
  const v14 = decodeSessionSnapshot(encodeSessionSnapshot({ ...snapshot, connectionProjectionVersion: 14 }));
  assert.equal(v14.connectionProjectionVersion, 14);
  const matched = await compute.build({ ...replay, savedProjectionVersion: v14.connectionProjectionVersion });
  const output = findGraphNodeByName(matched.graph, "output", "y");
  assert.deepEqual([output.width, output.height, output.x], [prior.width, prior.height, port.x + 52]);
  assert.equal(matched.graph.busProjection.version, NETLIST_BUS_PROJECTION_VERSION);
  assert.deepEqual(replay.nodeSizes.get(port.id), prior);
});

test("remote Compare opens the projected high half and selection get retains the declaration", async () => {
  const design = netlistFeature.importSource({ text: text.replace("assign y[7:0]", "assign y[15:8]") });
  const { fullGraph: full, visibleGraph: graph } = netlistFeature.queryView(design, { unitId: "top", mode: "whole" },
    { presentationPolicy: input.presentationPolicy });
  const searchScope = createWorkbenchSearchScope({ readContext: () => ({ active: true, document: design,
    modules: { left: "child", right: "top" }, graphs: { right: graph }, fullGraphs: { right: full } }) });
  const index = searchScope.scopeSearchIndex(netlistFeature.buildSearchIndex(design));
  const view = { compare: true, side: "right", moduleName: "top", full, graph,
    documentId: design.documentId, sourceRevision: design.sourceRevision };
  const navigation = createCompareSearchNavigation({ scope: searchScope, readBridge: () => ({}), hideResults() {}, setStatus() {},
    select(kind, localId, focus, side) {
      assert.deepEqual([kind, localId, focus, side], ["port", "y", true, "right"]);
      view.selectedRef = { documentId: design.documentId, unitId: "top", kind, localId };
      view.selected = compareSelectionId(full, view.selectedRef);
    } });
  const execute = createNavigationCommands({ read: () => view, renderCompletion: createRemoteRenderCompletion(),
    domainWorkbench: { navigation: { read: () => null } },
    actions: { activateSearchResult: navigation.handle, acceptsCompareSearch: searchScope.accepts },
    search: query => searchDesignIndex(index, query, 24, searchScope.readSearchGraph) });
  const run = (name, ...args) => execute({ name, args, opts: { side: "B" } });
  const hit = (await run("search find", "y")).find(row => row.kind === "port" && row.side === "B");
  const { selection } = await run("search open", hit.id);
  assert.deepEqual([selection.id, selection.name, selection.label, selection.side],
    [findGraphNodeByName(graph, "output", "y").id, "y", "y [15:8]", "B"]);
  assert.deepEqual((await run("selection get")).selection, selection);
});

test("Compare connection reveal logs the original side scope failure once and retains the view", () => {
  const error = new Error("Cannot scope connection", { cause: new Error("missing side document") });
  const log = createProcessLog();
  let original;
  const navigation = createCompareSearchNavigation({ setStatus() {},
    scope: { snapshot: () => ({ modules: { right: "top" } }), forSide() { throw error; } },
    logProcess(level, phase, message, details) {
      original = details.error;
      log.append({ level, phase, message, details });
    } });
  for (let i = 0; i < 2; i++) assert.equal(navigation.revealConnection({ kind: "net", name: "y[11]" }, "right"), true);
  assert.equal(original, error);
  assert.equal(log.size, 1);
  const [{ level, phase, details }] = log.entries();
  assert.deepEqual([level, phase, details.operation, details.code, details.side, details.retainedPreviousView],
    ["error", "navigation", "search.compare.navigate", "search.compare.failed", "right", true]);
  assert.match(log.toJsonLines(), /missing side document/);
});
