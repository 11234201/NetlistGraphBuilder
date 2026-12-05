import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { graphNodeToObjectRef, objectRefToNodeId } from "../../src/domains/netlist/graph_object_refs.js";
import { getExpressionSearchContribution, findExpressionNode } from "../../src/domains/netlist/expression_objects.js";
import { buildDesignSearchIndex } from "../../src/search/designSearch.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";
import { createSearchNavigationController } from "../../src/app/search_navigation_controller.js";
import { createCompareSearchNavigation } from "../../src/app/compare_search_navigation.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { selectedCompareRootCell } from "../../src/app/focused_root_context.js";
import { isSearchTargetInPath } from "../../src/app/searchLocatePolicy.js";
import { createDomainViewCommands } from "../../src/app/domain_view_commands.js";
import { createSearchControls } from "../../src/ui/searchControls.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { resolveNetlistObject, objectRecord } from "../../src/app/remote_object_queries.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { getCompareNodeName, getCompareNodeSelectionKind } from "../../src/domains/netlist/compare_objects.js";

const moduleSource = name => `module ${name}(input [3:0] a,b,output [3:0] y); assign y=a+b; endmodule`;
function fixture() {
  const design = parseVerilog(moduleSource("t") + "\n" + moduleSource("peer"));
  const full = Object.fromEntries(design.modules.map(module => [module.name, buildWorkspaceGraph(module)]));
  const expression = graph => graph.nodes.find(node => node.operatorInfo?.origin === "expression");
  return { design, full, expression };
}
const hidden = graph => ({ ...graph, nodes: graph.nodes.filter(node => node.operatorInfo?.origin !== "expression"), edges: [] });

test("real expression cells have canonical expression refs while structural analysis uses their existing IDs", () => {
  const { full, expression } = fixture(), graph = full.t, node = expression(graph), before = JSON.stringify(graph);
  const ref = graphNodeToObjectRef(node, { documentId: "d", unitId: "t" });
  assert.equal(ref.kind, "expression");
  assert.equal(ref.localId, node.ref.instance);
  assert.equal(objectRefToNodeId(ref, graph), node.id);
  assert.equal(findExpressionNode(graph, ref), node);
  assert.equal(node.kind, "cell");
  const view = { full: graph, moduleName: "t", documentId: "d", sourceRevision: 1 };
  const resolved = resolveNetlistObject(view, ref);
  assert.equal(resolved.node, node);
  assert.equal(objectRecord(view, resolved).kind, "expression");
  assert.equal(JSON.stringify(graph), before);
});

test("Single and Compare canvas selection resolve an expression cell to its canonical ref", () => {
  const { design, full, expression } = fixture(), node = expression(full.t);
  const singleState = createAppState(DEFAULT_LAYOUT_POLICY);
  singleState.document = { documentId: "d", sourceRevision: 1 };
  singleState.currentModule = design.modules[0];
  singleState.fullGraph = full.t;
  const single = createSingleViewSessionBridge({ state: singleState, getDocumentId: () => "d" });
  assert.equal(single.objectRefForNode(node).kind, "expression");

  const compareState = createAppState(DEFAULT_LAYOUT_POLICY);
  compareState.document = singleState.document;
  compareState.compare.leftModuleName = "t";
  compareState.compare.fullGraphs.left = full.t;
  compareState.compare.graphs.left = full.t;
  const compare = createCompareViewSessionBridge({ state: compareState, getDocumentId: () => "d" });
  const ref = compare.objectRef("left", getCompareNodeSelectionKind(node), getCompareNodeName(node));
  assert.equal(ref.kind, "expression");
  assert.equal(ref.localId, node.ref.instance);
});

test("Single graph-derived Search reveals the actual expression through shared Focused commands and rejects stale hits", () => {
  const { design, full, expression } = fixture(), state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentModule = design.modules[0]; state.document = { documentId: "d", sourceRevision: 1 };
  state.fullGraph = full.t; state.graph = hidden(full.t); state.singleWorkspaceIdentity = "ready";
  const bridge = createSingleViewSessionBridge({ state, getDocumentId: () => "d" });
  bridge.refreshNavigation();
  const scope = createWorkbenchSearchScope({ readContext: () => ({ active: false, document: state.document, modules: {},
    singleModuleName: "t", singleGraph: state.graph, singleFullGraph: state.fullGraph }) });
  const entries = scope.scopeSearchIndex(buildDesignSearchIndex(design)), result = entries.find(entry => entry.kind === "expression");
  assert.equal(entries.filter(entry => entry.kind === "expression").length, 1);
  assert.equal(result.moduleName, "t");
  let builds = 0;
  const statuses = [];
  const controller = createSearchNavigationController({ state, elements: { searchResults: {} }, acceptExpressionResult: scope.acceptsSingleExpression,
    services: { singleViewSession: bridge, getSvg: () => null, setStatus: text => statuses.push(text),
      setSingleTransform: viewport => bridge.dispatch({ type: "viewport.set", viewport }),
      setSelectedNode(id) { bridge.dispatch(id ? { type: "selection.set", objectRef: bridge.objectRefForNode(state.fullGraph.nodes.find(node => node.id === id)) } : { type: "selection.clear" }); },
      renderCurrentModuleGraph(options) { builds++; state.graph = state.fullGraph; options.onRendered(state.graph); } } });
  controller.activateSearchResult(result);
  assert.equal(builds, 1);
  assert.equal(bridge.readState().focusedRootRefs[0].kind, "expression");
  assert.equal(state.focusedRootNodeIds[0], expression(full.t).id);
  assert.equal(bridge.readState().selectedObjectRef.kind, "expression");
  state.document = { ...state.document, sourceRevision: 2 };
  controller.activateSearchResult(result);
  assert.equal(builds, 1);
  assert.match(statuses.at(-1), /scope changed/);
});

test("Compare expression Search commits canonical roots on both matching sides after successful candidate rendering", () => {
  const { design, full, expression } = fixture(), state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.document = { documentId: "d", sourceRevision: 1 };
  Object.assign(state.compare, { active: true, leftModuleName: "t", rightModuleName: "peer", workspaceIdentity: "ready",
    fullGraphs: { left: full.t, right: full.peer }, graphs: { left: full.t, right: hidden(full.peer) } });
  const bridge = createCompareViewSessionBridge({ state, getDocumentId: () => "d" });
  bridge.ensure("left"); bridge.ensure("right");
  const scope = createWorkbenchSearchScope({ readContext: () => ({ active: true, document: state.document,
    modules: { left: "t", right: "peer" }, graphs: state.compare.graphs, fullGraphs: state.compare.fullGraphs,
    syncRoots: true, outputName: null, activeSide: state.compare.activeSide }) });
  const results = scope.scopeSearchIndex(buildDesignSearchIndex(design)).filter(entry => entry.kind === "expression");
  assert.deepEqual(results.map(entry => entry.side), ["left", "right"]);
  let candidate;
  const navigation = createCompareSearchNavigation({ scope, readBridge: () => bridge,
    select: (kind, name, _focus, side) => bridge.dispatch(side, { type: "selection.set", objectRef: bridge.objectRef(side, kind, name) }),
    rebuild: options => { candidate = options; }, commitFocus() {}, hideResults() {}, updateControls() {}, setStatus() {} });
  navigation.handle(results.find(result => result.side === "right"));
  assert.ok(candidate);
  assert.deepEqual(bridge.readState("right").focusedRootRefs, []);
  candidate.commitPath(); state.compare.graphs = state.compare.fullGraphs; candidate.onCommitted(state.compare.graphs);
  for (const side of ["left", "right"]) assert.equal(bridge.readState(side).focusedRootRefs[0].kind, "expression");
  assert.equal(bridge.readState("right").selectedObjectRef.kind, "expression");
  assert.equal(selectedCompareRootCell(full.peer, { selectedKind: "expression", selectedName: expression(full.peer).ref.instance }), expression(full.peer));
});

test("expression indexing failure records the original exception once and tolerates a failed log sink", () => {
  const original = new Error("expression-index-probe", { cause: new Error("index cause") }), logs = [], process = createProcessLog();
  const node = { kind: "cell", operatorInfo: { origin: "expression" }, ref: { get instance() { throw original; } } };
  const graph = { moduleName: "t", nodes: [node], edges: [] }, source = [{ kind: "net", moduleName: "t", target: { kind: "net", name: "a" } }];
  const readContext = () => ({ active: false, document: { documentId: "d", sourceRevision: 3 }, modules: {}, singleFullGraph: graph });
  const scope = createWorkbenchSearchScope({ readContext, logProcess: (...args) => {
    logs.push(args);
    const [level, phase, message, details] = args; process.append({ level, phase, message, details });
  } });
  assert.equal(scope.scopeSearchIndex(source), source);
  assert.equal(scope.scopeSearchIndex(source), source);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][3].error, original);
  assert.equal(logs[0][3].operation, "search.expression.index");
  assert.equal(logs[0][3].code, "expression.search-index-failed");
  assert.equal(logs[0][3].documentRevision, 3);
  assert.equal(logs[0][3].view, "single");
  const json = JSON.parse(process.toJsonLines());
  assert.match(json.details.error.stack, /expression-index-probe/);
  assert.equal(json.details.error.cause.message, "index cause");
  assert.equal(json.details.code, "expression.search-index-failed");
  assert.doesNotThrow(() => createWorkbenchSearchScope({ readContext, logProcess() { throw new Error("sink"); } }).scopeSearchIndex(source));
});

test("partial expression identity evidence logs once and the same Compare module retains side-specific search IDs", () => {
  const { full, expression } = fixture(), node = expression(full.t), warnings = [];
  const duplicate = { ...full.t, nodes: [node, { ...node }] };
  const partial = createWorkbenchSearchScope({ readContext: () => ({ active: false, document: { documentId: "d", sourceRevision: 1 },
    modules: {}, singleFullGraph: duplicate }), logProcess: (...args) => warnings.push(args) });
  partial.scopeSearchIndex([]); partial.scopeSearchIndex([]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], "warning");
  assert.equal(warnings[0][3].code, "expression.identity-ambiguous");
  assert.equal(warnings[0][3].partial, true);
  const scope = createWorkbenchSearchScope({ readContext: () => ({ active: true, document: { documentId: "d", sourceRevision: 1 },
    modules: { left: "t", right: "t" }, fullGraphs: { left: full.t, right: full.t }, graphs: { left: full.t, right: full.t } }) });
  const results = scope.scopeSearchIndex([]);
  assert.equal(results.length, 2);
  assert.notEqual(results[0].id, results[1].id);
  assert.deepEqual(results.map(result => result.side), ["left", "right"]);
  assert.ok(results.every(result => scope.accepts(result)));
});

test("expression Search obeys actual cell Show Path scope and exposes an escaped Add to Focused action", () => {
  const { full, expression } = fixture(), node = expression(full.t), entry = getExpressionSearchContribution(full.t, { documentId: "d", unitId: "t" }).entries[0];
  const path = { searchKeys: new Set([JSON.stringify(["cell", node.ref.instance])]) };
  assert.equal(isSearchTargetInPath(entry.target, { path }), true);
  assert.equal(isSearchTargetInPath({ kind: "expression", name: "other" }, { path }), false);
  const commands = createDomainViewCommands({ readWorkspace: () => null, netlistSearchGraph: () => ({ path }) });
  assert.equal(commands.search([entry], "a + b")[0].outsidePath, undefined);
  const elements = { searchInput: { value: "a + b" }, searchResults: {}, searchClearButton: {} };
  const controls = createSearchControls({ elements, getIndex: () => [{ ...entry, label: "<assignment> +" }], onChange() {}, onActivate() {}, onAdd() {} });
  controls.handleSearchInput();
  assert.match(elements.searchResults.innerHTML, /Add to Focused/);
  assert.match(elements.searchResults.innerHTML, /&lt;assignment&gt;/);
  assert.equal(elements.searchResults.innerHTML.includes("<assignment>"), false);
});
