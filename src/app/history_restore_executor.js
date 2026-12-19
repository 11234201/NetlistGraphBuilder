import { normalizeSingleViewMode } from "./singleViewMode.js";
import { resolveCompareWorkspaceInputs } from "./compareWorkspace.js";
import { normalizeCompareSyncSettings } from "./compare_sync_settings.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { createSingleWorkspaceIdentity } from "./workspace_identity.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { findGraphNetEdges, findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { activePresentationPolicy, comparePresentationPolicies, comparePresentationPolicy, scopedPresentationPolicy } from "./netlist_presentation_scope.js";
import { changedPresentationSetting } from "./history_view_candidate.js";

// Apply a validated history entry through the same restricted controller ports.
// The controller retains transaction ownership, cancellation and history writes.
export function createHistoryRestoreExecutor({ state, elements, services, refreshCompareSelection,
  reframeMountedViewports, readCompareIdentity, logRestoreFailure }) {
  function reportHistoryRenderFailure(error, view, isCurrent, endRestore) {
    if (isCurrent()) logRestoreFailure(error, view, "history.render-failed");
    endRestore();
  }

  function restoreSingleViewHistoryEntry({ presentationPolicy, ...entry }, endRestore, isCurrent, cancelRestore, installed = false) {
    if (state.compare.active) services.exitCompareView({ deferSingleRender: true });
    const previousPolicy = state.presentationPolicy;
    const restoredPolicy = presentationPolicy ? normalizeNetlistPresentationPolicy(presentationPolicy) : previousPolicy;
    const previousWorkspaceIdentity = createSingleWorkspaceHistoryIdentity();
    const finish = (graph) => {
      state.occurrenceContext = entry.occurrenceContext ? {
        rootModuleName: entry.occurrenceContext.rootModuleName || null,
        occurrencePath: [...(entry.occurrenceContext.occurrencePath || [])]
      } : null;
      services.updateModuleHierarchyPicker();
      services.singleViewSession.importNavigation({ ...entry, viewMode: normalizeSingleViewMode(entry.viewMode) });
      elements.coneDepthInput.value = String(state.coneDepth);
      elements.faninDepthInput.value = String(state.faninDepth);
      elements.fanoutDepthInput.value = String(state.fanoutDepth);
      services.singleViewSession.importState({ overrides: entry.overrides || null, viewport: entry.transform,
        viewportFrame: entry.viewportFrame });
      const workspaceMatches = () => Boolean(
        !state.compare.singleWorkspaceInvalidated && state.graph &&
        state.singleWorkspaceIdentity === previousWorkspaceIdentity &&
        state.singleWorkspaceIdentity === createSingleWorkspaceHistoryIdentity()
      );
      const finishRestore = () => {
        if (!isCurrent()) return;
        const nextGraph = state.graph || graph;
        if (entry.selectedNet && (findGraphNetEdges(nextGraph, entry.selectedNet).length || nextGraph?.unroutedNets?.includes(entry.selectedNet))) services.setSelectedNet(entry.selectedNet);
        else if (entry.selectedNodeId && findGraphNodeById(nextGraph, entry.selectedNodeId)) {
          services.setSelectedNode(entry.selectedNodeId, true, {
            objectRef: services.singleViewSession?.readState?.()?.selectedObjectRef
          });
        }
        else services.setSelectedNode(null);
        services.applyTransform();
        endRestore();
      };
      const applyPresentation = () => {
        if (presentationPolicy) services.singleViewSession.importState({ presentationPolicy: restoredPolicy });
        restoreConnectionModeControl();
      };
      if (installed) { applyPresentation(); return finishRestore; }
      const setting = changedPresentationSetting(previousPolicy, restoredPolicy);
      if (state.document?.documentId && workspaceMatches() && setting) {
        services.renderCurrentModuleGraph({ presentationCandidate: { setting, presentationPolicy: restoredPolicy, isCurrent, commit: applyPresentation },
          onRendered: finishRestore, onCancelled: cancelRestore,
          onFailed: () => changedPresentationSetting(state.presentationPolicy, restoredPolicy) ? cancelRestore() : endRestore() });
        return;
      }
      applyPresentation();
      const canReuseWorkspace = workspaceMatches();
      if (canReuseWorkspace && JSON.stringify(previousPolicy || {}) === JSON.stringify(state.presentationPolicy || {})) {
        reframeMountedViewports();
        finishRestore();
        return;
      }
      if (canReuseWorkspace) {
        state.scene = createNetlistScene(state.graph, { presentationPolicy: state.presentationPolicy });
        services.renderGraphMount(elements.mount, state.graph, { scene: state.scene }).then((result) => {
          if (result?.cancelled) { endRestore(); return; }
          finishRestore();
        }).catch((error) => reportHistoryRenderFailure(error, "single", isCurrent, endRestore));
        return;
      }
      services.renderCurrentModuleGraph({
        onRendered: (nextGraph) => {
          graph = nextGraph;
          finishRestore();
        },
        onCancelled: endRestore,
        onFailed: endRestore
      });
    };
    if (entry.moduleName && state.currentModule.name !== entry.moduleName) {
      // Restore the destination before rendering to avoid committing its stale Focused graph.
      services.selectModule(entry.moduleName, { historyMode: "restore", deferRender: true });
    }
    return finish(state.graph);
  }

  function createSingleWorkspaceHistoryIdentity() {
    return createSingleWorkspaceIdentity(state, services.readCellLibrary?.());
  }

  function restoreCompareViewHistoryEntry(entry, endRestore, isCurrentRestore = () => true, cancelRestore = endRestore, installed = false) {
    const compare = entry.compare;
    const previousWorkspaceIdentity = createCompareWorkspaceHistoryIdentity();
    const previousPolicies = comparePresentationPolicies(state);
    const previousPolicy = state.presentationPolicy;
    const restoredPolicy = entry.presentationPolicy ? scopedPresentationPolicy(entry.presentationPolicy, previousPolicy) : previousPolicy;
    const restoredPolicies = Object.fromEntries(["left", "right"].map(side => [side,
      scopedPresentationPolicy(restoredPolicy, compare.presentationPolicies?.[side] || entry.presentationPolicy)]));
    const pairChanged = state.compare.leftModuleName !== compare.leftModuleName
      || state.compare.rightModuleName !== compare.rightModuleName;
    const setting = ["left", "right"].some(side => previousPolicies[side].connectionMode !== restoredPolicies[side].connectionMode)
      ? "connectionMode" : changedPresentationSetting(previousPolicy, restoredPolicy);
    const stagePresentation = !installed && state.document?.documentId && state.compare.active && !pairChanged && setting;
    if (!state.compare.active || pairChanged) {
      elements.leftModuleSelect.value = compare.leftModuleName || "";
      elements.rightModuleSelect.value = compare.rightModuleName || "";
      services.applyCompareSelection({ historyMode: "restore", deferRender: true,
        ...(compare.leftModuleName === compare.rightModuleName &&
          (compare.occurrenceContexts?.left || compare.occurrenceContexts?.right) && { allowSameUnit: true }) });
    }

    state.compare.active = true;
    const applyPresentation = () => {
      if (entry.presentationPolicy) services.singleViewSession.importState({ presentationPolicy: restoredPolicy });
      if (stagePresentation) for (const side of ["left", "right"]) services.compareViewSessions.importState(side,
        { presentationPolicy: restoredPolicies[side] });
      restoreConnectionModeControl();
    };
    if (!stagePresentation) applyPresentation();
    state.compare.leftModuleName = compare.leftModuleName;
    state.compare.rightModuleName = compare.rightModuleName;
    state.compare.occurrenceContexts = { left: null, right: null, ...compare.occurrenceContexts };
    state.compare.layout = compare.layout || "horizontal";
    state.compare.outputName = compare.outputName || null;
    state.compare.wholeRequested = compare.wholeRequested === true;
    services.singleViewSession.importQuery({ coneDepth: entry.coneDepth, faninDepth: entry.faninDepth, fanoutDepth: entry.fanoutDepth });
    elements.coneDepthInput.value = String(state.coneDepth);
    elements.faninDepthInput.value = String(state.faninDepth);
    elements.fanoutDepthInput.value = String(state.fanoutDepth);
    Object.assign(state.compare, normalizeCompareSyncSettings(compare));
    services.compareViewSessions.importNavigation({ ...compare,
      presentationPolicies: stagePresentation ? previousPolicies : restoredPolicies
    });
    restoreConnectionModeControl();
    const query = services.singleViewSession.readQuery();
    if (!installed) services.compareViewSessions.importQuery(query, resolveCompareWorkspaceInputs({
      ...query, leftModule: services.getCompareModule("left"), rightModule: services.getCompareModule("right"),
      fullGraphs: state.compare.fullGraphs, outputName: state.compare.outputName,
      viewModes: state.compare.viewModes,
      focusedRootNodeIds: state.compare.focusedRootNodeIds, forceWhole: state.compare.wholeRequested
    }));
    elements.compareLayoutSelect.value = state.compare.layout;
    elements.syncCompareInput.checked = state.compare.synchronized;
    elements.syncCompareSelectionInput.checked = state.compare.selectionSynchronized;
    elements.syncCompareFocusInput.checked = state.compare.focusedRootsSynchronized;
    elements.comparePanel.hidden = false;
    elements.compareMount.hidden = false;
    elements.mount.hidden = true;
    services.applyCompareLayout();
    services.updateModuleHierarchyPicker();
    services.updateViewControls();
    const canReuseWorkspace = Boolean(
      state.compare.graphs?.left && state.compare.graphs?.right &&
      state.compare.workspaceIdentity === previousWorkspaceIdentity &&
      state.compare.workspaceIdentity === createCompareWorkspaceHistoryIdentity()
    );
    const finishRestore = () => {
      if (!isCurrentRestore()) return;
      refreshCompareSelection();
      services.applyCompareTransforms();
      endRestore();
    };
    if (installed) return finishRestore;
    if (stagePresentation && canReuseWorkspace) {
      services.renderCompareGraphs({ presentationCandidate: { setting, presentationPolicy: restoredPolicies.left,
        presentationPolicies: restoredPolicies,
        isCurrent: isCurrentRestore, commit: applyPresentation },
        onCommitted: finishRestore, onCancelled: cancelRestore,
        onFailed: () => ["left", "right"].some(side => changedPresentationSetting(comparePresentationPolicy(state, side), restoredPolicies[side]))
          ? cancelRestore() : endRestore() });
      return;
    }
    if (stagePresentation) applyPresentation();
    if (canReuseWorkspace && JSON.stringify(previousPolicies) === JSON.stringify(comparePresentationPolicies(state))) {
      reframeMountedViewports();
      services.renderCompareOutputOptions(services.getCompareModule("left"), services.getCompareModule("right"));
      services.renderStats();
      services.renderDiagnostics();
      finishRestore();
      return;
    }
    if (canReuseWorkspace) {
      for (const side of ["left", "right"]) {
        state.compare.scenes[side] = createNetlistScene(state.compare.graphs[side], {
          presentationPolicy: comparePresentationPolicy(state, side)
        });
      }
      Promise.all([
        services.renderGraphMount(elements.leftMount, state.compare.graphs.left, { scene: state.compare.scenes.left }),
        services.renderGraphMount(elements.rightMount, state.compare.graphs.right, { scene: state.compare.scenes.right })
      ]).then((results) => {
        if (results.some((result) => result?.cancelled)) { endRestore(); return; }
        services.applyCompareHighlights();
        services.renderStats();
        services.renderDiagnostics();
        finishRestore();
      }).catch((error) => reportHistoryRenderFailure(error, "compare", isCurrentRestore, endRestore));
      return;
    }
    services.renderCompareGraphs({
      onCommitted: finishRestore,
      onCancelled: endRestore,
      onFailed: endRestore
    });
  }

  function createCompareWorkspaceHistoryIdentity() {
    return readCompareIdentity();
  }

  function restoreConnectionModeControl() {
    const presentation = activePresentationPolicy(state);
    if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = presentation.connectionMode;
    if (elements.gateSymbolModeSelect) elements.gateSymbolModeSelect.value = presentation.gateSymbolMode;
  }

  return { restoreSingleViewHistoryEntry, restoreCompareViewHistoryEntry,
    createSingleWorkspaceHistoryIdentity, createCompareWorkspaceHistoryIdentity };
}
