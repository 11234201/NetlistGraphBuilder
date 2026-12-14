import { stageCompareRoots, stageDepth } from "./focused_transition.js";
import { createSingleQueryCandidate, fitViewport } from "./view_query_candidate.js";
import { normalizeSingleViewMode } from "./singleViewMode.js";
import { normalizeFocusedRootNodeIds } from "./appState.js";
import { findCompareNode } from "./compareWorkspace.js";
import { resolveFocusedRootTarget, focusedNetRootId, focusedNetName } from "./focusedSelection.js";
import { findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { selectedFocusedRootNet } from "./focused_root_context.js";
import { createHierarchyOverviewTransition, HIERARCHY_OVERVIEW_MODE } from "./hierarchy_overview_transition.js";
import { hierarchyOverviewSubmoduleCount } from "../domains/netlist/hierarchy_overview.js";
import { renderHierarchyOverviewControls } from "../ui/hierarchy_overview_controls.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createViewControlsController({ state, elements, services, activity, readAnalysisTarget = () => null }) {
  let focusedDepthChangeTimer = null;
  const overviewCount = side => {
    const graph = side ? state.compare.fullGraphs[side] : state.fullGraph;
    const moduleName = side ? state.compare[`${side}ModuleName`] : state.currentModule?.name;
    return graph && graph.moduleName === moduleName ? hierarchyOverviewSubmoduleCount(graph) : 0;
  };
  const openOverview = createHierarchyOverviewTransition({
    readScope: () => ({ documentId: state.document?.documentId, sourceRevision: state.document?.sourceRevision, compare: state.compare.active,
      modules: { single: state.currentModule?.name, left: state.compare.leftModuleName, right: state.compare.rightModuleName },
      occurrences: { single: state.occurrenceContext, ...state.compare.occurrenceContexts },
      overlaid: { single: state.showPath?.enabled, left: state.compare.showPath?.left?.enabled, right: state.compare.showPath?.right?.enabled },
      modes: { single: state.viewMode, ...state.compare.viewModes } }),
    readCount: overviewCount,
    renderSingle: options => services.renderCurrentModuleGraph(options),
    renderCompare: options => services.renderCompareGraphs(options),
    runHistory: (metadata, run) => services.runViewHistoryTransaction(metadata, run),
    updateControls: updateViewControls,
    logProcess: (...args) => services.logProcess(...args),
    commitSide(side, viewport) {
      if (side) {
        services.compareViewSessions.setShowPath(side, null);
        services.compareViewSessions.dispatch(side, { type: "view.mode.set", viewMode: HIERARCHY_OVERVIEW_MODE });
        services.compareViewSessions.dispatch(side, { type: "viewport.set", viewport, viewportFrame: null });
      } else {
        services.singleViewSession.setShowPath(null);
        services.setSingleViewMode(HIERARCHY_OVERVIEW_MODE);
        services.setSingleTransform(viewport, { fitNext: true });
      }
    }
  });
  function selectedSingleViewRoot() {
    if (readAnalysisTarget()) return null;
    const nodeId = state.selectedNodeId;
    if (nodeId) {
      const selected = services.singleViewSession.readState().selectedObjectRef;
      if (selected?.kind !== "wiring" || !findGraphNodeById(state.graph, nodeId)?.busAdapter) return nodeId;
    }
    return focusedNetRootId(selectedFocusedRootNet(state.graph, state.selectedNet));
  }

  function setViewMode(mode, side) {
    if (mode === HIERARCHY_OVERVIEW_MODE) return openOverview(side);
    return services.runViewHistoryTransaction({ label: `View mode: ${mode}` }, () => setViewModeImpl(mode));
  }

  function setViewModeImpl(mode, side) {
    if (mode === HIERARCHY_OVERVIEW_MODE) return openOverview(side);
    mode = normalizeSingleViewMode(mode);
    if (state.compare.active) {
      return setCompareViewMode(mode);
    }
    const commands = [];
    const bridge = services.singleViewSession;
    if (mode === "focused" && !normalizeFocusedRootNodeIds(state.focusedRootNodeIds, state.coneRootNodeId).length) {
      const root = selectedSingleViewRoot();
      const net = focusedNetName(root);
      const ref = net ? bridge.objectRefForNet(net) : root && bridge.objectRefForNode(findGraphNodeById(state.fullGraph, root));
      if (!ref) { services.setStatus("Select a cell before opening Focused view"); return; }
      commands.push({ type: "focus.set", objectRef: ref });
    }
    commands.push({ type: "view.mode.set", viewMode: mode });
    const candidate = createSingleQueryCandidate(bridge, state.fullGraph, commands);
    if (candidate.result.rejected) return;
    if (!candidate.results.some(r => r.effects.layout) && bridge.isWorkspaceReady()) {
      activity?.cancelChannel();
      return candidate.result;
    }
    services.renderCurrentModuleGraph({
      activityOptions: { operation: "view.mode." + mode, title: "Switching to " + (mode === "whole" ? "Whole" : mode === "focused" ? "Focused" : "Search-first"),
        targetId: mode + "ViewButton" },
      viewCandidate: { ...candidate, viewportData: fitViewport },
      onRendered() {
        if (mode === "focused" && !state.selectedNodeId && state.coneRootNodeId) services.setSelectedNode(state.coneRootNodeId);
        services.applyTransform();
      }
    });
    return candidate.result;
  }

  function setCompareViewMode(mode) {
    return services.runViewHistoryTransaction({ label: `Compare view mode: ${mode}` }, () => setCompareViewModeImpl(mode));
  }

  function compareFocusedTarget() {
    const context = services.getFocusedRootContext(state.compare.activeSide);
    if (readAnalysisTarget()) return { ...context, selected: null };
    const ref = services.compareViewSessions.readState(context.side).selectedObjectRef;
    const selected = ref?.kind === "net" ? focusedNetRootId(selectedFocusedRootNet(context.graph, ref.localId))
      : ["cell", "expression"].includes(ref?.kind) ? findCompareNode(context.fullGraph, ref.kind, ref.localId)?.id : null;
    return { ...context, selected };
  }

  function setCompareViewModeImpl(mode) {
    const context = compareFocusedTarget();
    if (mode === "focused") {
      let roots = context.roots;
      if (!roots.length) {
        const { selected } = context;
        if (!selected) { services.setStatus("Select a compare cell before opening Focused view"); return; }
        roots = [selected];
      }
      return stageCompareRoots(state.compare, services, context.side, [{
        side: context.side, rootNodeIds: roots, activeRootNodeId: context.activeRootNodeId || roots[0]
      }], mode);
    }
    if (mode === "whole") return stageCompareRoots(state.compare, services, context.side,
      ["left", "right"].map(side => ({ side, rootNodeIds: [], activeRootNodeId: null })), mode);
  }

  function handleConeDepthChange(event) {
    return stageDepth({ state, elements, services, cone: true, target: event.target });
  }

  function handleFocusedDepthChange(event) {
    return stageDepth({ state, elements, services, target: event?.target });
  }

  function scheduleFocusedDepthChange(event) {
    clearTimeout(focusedDepthChangeTimer);
    focusedDepthChangeTimer = setTimeout(() => services.runViewHistoryTransaction(
      { label: "Change Focused depth" }, () => handleFocusedDepthChange(event)), 120);
  }

  function handleAliasVisibilityChange(event) {
    const showAliases = event.target.checked;
    const compare = state.compare.active;
    const clear = !compare && !showAliases && findGraphNodeById(state.graph, state.selectedNodeId)?.kind === "assign";
    const proposal = clear && createSingleQueryCandidate(services.singleViewSession, state.fullGraph, [{ type: "focus.clear" }]);
    const sync = () => { elements.showAliasesInput.checked = state.showAliases; };
    const render = compare ? services.renderCompareGraphs : services.renderCurrentModuleGraph;
    render({
      activityOptions: { operation: "view.aliases", title: "Updating aliases", targetId: "showAliasesInput" },
      viewCandidate: { [compare ? "compare" : "single"]: { ...proposal?.single, showAliases },
        commit() { state.showAliases = showAliases; if (clear) proposal.commit(); sync(); } },
      onFailed: sync, onCancelled: sync
    });
  }

  function updateViewControls() {
    const focusedContext = state.compare.active ? compareFocusedTarget() : services.getFocusedRootContext();
    const hasRoot = state.compare.active
      ? focusedContext.roots.length > 0 || Boolean(focusedContext.selected)
      : Boolean(selectedSingleViewRoot() || state.focusedRootNodeIds.length || state.coneRootNodeId);
    const activeCompareOverview = state.compare.viewModes?.[focusedContext.side] === HIERARCHY_OVERVIEW_MODE;
    const isFocused = state.compare.active
      ? !activeCompareOverview && focusedContext.roots.length > 0
      : state.viewMode === "focused";
    elements.wholeViewButton.classList.toggle("is-active", state.compare.active ? !isFocused && !activeCompareOverview : state.viewMode === "whole");
    elements.focusedViewButton.classList.toggle("is-active", isFocused);
    elements.focusedViewButton.disabled = !hasRoot;
    const scope = state.compare.active ? (focusedContext.side === "right" ? " in B" : " in A") : "";
    elements.focusedViewButton.title = hasRoot ? "Open Focused view" + scope : "Select a cell or net" + scope + " to open Focused view";
    renderHierarchyOverviewControls(elements.overviewViewButton, elements.overviewTargetSelect, {
      compare: state.compare.active,
      count: overviewCount,
      active: side => (side ? state.compare.viewModes?.[side] : state.viewMode) === HIERARCHY_OVERVIEW_MODE &&
        !(side ? state.compare.showPath?.[side] : state.showPath)?.enabled
    });
    elements.coneDepthInput.disabled = !state.compare.active || !state.compare.outputName;
    elements.faninDepthInput.disabled = state.compare.active ? !isFocused : state.viewMode !== "focused";
    elements.fanoutDepthInput.disabled = state.compare.active ? !isFocused : state.viewMode !== "focused";
    elements.showAliasesInput.checked = state.showAliases;
    elements.fanoutHubsInput.checked = state.useFanoutHubs;
    services.updateViewHistoryControls();
    updateFocusedRootControl();
    services.updateFocusSelectedControl();
    services.renderFocusedRootList();
  }

  function updateFocusedRootControl() {
    const focusedContext = services.getFocusedRootContext();
    elements.clearFocusedRootsButton.disabled = focusedContext.roots.length === 0;
    if (readAnalysisTarget()) {
      elements.setFocusedRootButton.disabled = true;
      elements.addFocusedRootButton.disabled = true;
      elements.removeFocusedRootButton.disabled = true;
      return;
    }
    const selectedCompareNet = state.compare.active && state.compare.selectedKind === "net" &&
      selectedFocusedRootNet(focusedContext.graph, state.compare.selectedName);
    const target = state.compare.active
      ? (["cell", "expression"].includes(state.compare.selectedKind)
        ? findCompareNode(focusedContext.fullGraph, state.compare.selectedKind, state.compare.selectedName)?.id || null
        : null)
      : resolveFocusedRootTarget(
        state.fullGraph,
        state.selectedNodeId,
        state.focusedRootNodeIds,
        state.viewMode
      );
    const selectedSingleNet = !state.compare.active && selectedFocusedRootNet(state.graph, state.selectedNet);
    elements.setFocusedRootButton.disabled = !(target || selectedCompareNet || selectedSingleNet);
    const selectedCell = state.compare.active
      ? Boolean(target)
      : Boolean(services.getSelectedSingleCell());
    const selectedNodeId = target || services.getSelectedSingleCell()?.id || state.selectedNodeId;
    const selectedRootId = state.compare.active
      ? (selectedCell ? selectedNodeId : focusedNetRootId(selectedCompareNet))
      : (selectedCell ? selectedNodeId : focusedNetRootId(selectedSingleNet));
    elements.addFocusedRootButton.disabled = !selectedRootId || focusedContext.roots.includes(selectedRootId);
    elements.removeFocusedRootButton.disabled = !selectedRootId || !focusedContext.roots.includes(selectedRootId);
  }

  return Object.freeze({ setViewMode, setViewModeImpl, setCompareViewMode, setCompareViewModeImpl, handleConeDepthChange, handleFocusedDepthChange, scheduleFocusedDepthChange, handleAliasVisibilityChange, updateViewControls, updateFocusedRootControl });
}

export const viewControlsPorts = Object.freeze({
  historyActions: {
    "handleConeDepthChange": "Change output depth",
    "handleFocusedDepthChange": "Change Focused depth"
  },
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "compare", "compareWorkspaces",
    "coneDepth", "coneRootNodeId", "currentModule", "document", "faninDepth", "fanoutDepth",
    "focusedRootNodeIds", "focusedRootRefs", "fullGraph", "graph", "graphOverrides", "moduleWorkspaces",
    "nodePositions", "nodeSizes", "occurrenceContext", "restoringViewHistory", "scene", "searchResults",
    "selectedNet", "selectedNodeId", "showAliases", "showPath", "timing", "timingBadgeChoices",
    "timingBadgePositions", "useFanoutHubs", "viewHistory", "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "addFocusedRootButton", "clearFocusedRootsButton", "coneDepthInput", "faninDepthInput",
    "fanoutDepthInput", "fanoutHubsInput", "focusedViewButton", "overviewTargetSelect", "overviewViewButton", "removeFocusedRootButton",
    "setFocusedRootButton", "showAliasesInput", "wholeViewButton"
  ],
  services: [
    "applyTransform", "clamp", "compareViewSessions", "getFocusedRootContext", "getSelectedSingleCell", "logProcess", "persistSession",
    "renderCompareGraphs", "renderCurrentModuleGraph", "renderFocusedRootList", "renderStats",
    "replaceSingleFocusedRoots", "runViewHistoryTransaction", "setCompareFocusedRootNodeIds",
    "setCompareTransform", "setSelectedNode", "setSingleFocusedDepths", "setSingleTransform",
    "setSingleViewMode", "setStatus", "singleViewSession", "updateFocusSelectedControl",
    "updateViewHistoryControls"
  ]
});
