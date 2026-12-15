import { hasOpenDesign, createCompareState, restoreCompareWorkspace } from "./appState.js";
import { createViewHistoryTransaction, bindRenderCallbacks, viewCommandLabel } from "./viewHistoryTransaction.js";
import { isCanvasShortcutBlocked } from "../ui/focus_shortcut.js";
import { markInspectorReturn } from "../ui/inspector_tabs_controller.js";
import {
  replaceCurrentViewHistory,
  createViewHistoryEntry,
  stepViewHistory,
  canStepViewHistory,
  pushViewHistory
} from "./viewHistory.js";
import { normalizeSingleViewMode } from "./singleViewMode.js";
import { resolveCompareWorkspaceInputs } from "./compareWorkspace.js";
import { normalizeCompareSyncSettings } from "./compare_sync_settings.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { createSingleWorkspaceIdentity, createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { findGraphNetEdges, findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { activePresentationPolicy, comparePresentationPolicies, comparePresentationPolicy, scopedPresentationPolicy } from "./netlist_presentation_scope.js";
import { createHistoryViewportRestore } from "./history_viewport_restore.js";
import { changedPresentationSetting, compareHistoryCandidate, sameHistoryComputation, singleHistoryCandidate } from "./history_view_candidate.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createHistoryController({ state, elements, services, activity, refreshCompareSelection = services.applyCompareHighlights,
  reframeMountedViewports = () => {}, readSnapshotScopes = () => null, restoreSnapshotPair = () => {},
  readCompareSource = () => ({ document: state.document, modules: state.document?.model?.modules || state.design?.modules || [] }),
  readCompareIdentity = () => createCompareWorkspaceIdentity(state, services.readCellLibrary?.()) }) {
  let nextViewTransactionId = 1;
  let nextRestoreId = 1;
  let activeRestoreId = 0;
  let pendingHistory = null;
  let pendingRestoreReceipt = null;
  let unchangedContinuation = null;
  const restoreCameraFrames = createHistoryViewportRestore({ readDocumentContext: () => ({ documentId: state.document?.documentId,
    documentRevision: state.document?.sourceRevision }),
    logProcess: (...args) => services.logProcess(...args) });
  const transactions = createViewHistoryTransaction({
    before() {
      unchangedContinuation = null;
      checkpointViewHistory();
      state.pendingViewCommandMetadata = null;
    },
    commit: (metadata) => commitViewHistory(metadata)
  });

  function checkpointViewHistory() {
    if (state.restoringViewHistory || !state.currentModule) return;
    state.viewHistory = checkpointedHistory();
  }

  function checkpointedHistory() {
    const current = state.viewHistory.entries[state.viewHistory.index];
    return current ? replaceCurrentViewHistory(state.viewHistory,
      createViewHistoryEntry(state, current, services.singleViewSession?.readState?.()?.selectedObjectRef, readSnapshotScopes())) : state.viewHistory;
  }

  function logRestoreFailure(error, view, code, moduleName = state.currentModule?.name) {
    if (readErrorField(error, "name") === "AbortError") return;
    const message = `${view === "compare" ? "Compare history" : "History"} restore failed: ${errorMessage(error)}`;
    try {
      services.logProcess("error", "navigation", message, {
        error, view, operation: "history.restore", code, moduleName,
        fileCount: state.sourceFiles?.length, documentId: state.document?.documentId
      });
    } catch { /* Diagnostics must preserve the restore failure. */ }
  }
  function reportHistoryRenderFailure(error, view, isCurrent, endRestore) {
    if (isCurrent()) logRestoreFailure(error, view, "history.render-failed");
    endRestore();
  }
  function handleModuleHistoryShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || isCanvasShortcutBlocked(event)) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    // Alt+Arrow, toolbar navigation, and Ctrl+Z all share one operation timeline.
    navigateViewHistory(event.key === "ArrowLeft" ? -1 : 1);
  }

  function handleViewHistoryShortcut(event) {
    if (isCanvasShortcutBlocked(event)) return;
    const undo = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "z" && !event.shiftKey;
    const redo = (event.ctrlKey || event.metaKey) && (
      (event.key.toLowerCase() === "z" && event.shiftKey) || event.key.toLowerCase() === "y"
    );
    if (!undo && !redo) return;
    event.preventDefault();
    navigateViewHistory(undo ? -1 : 1);
  }

  function navigateViewHistory(delta) {
    if (!state.currentModule) return;
    const result = stepViewHistory(pendingHistory || checkpointedHistory(), delta);
    if (!result.entry) {
      updateViewHistoryControls();
      return;
    }
    return restoreViewHistoryEntry(result.entry, result.history);
  }

  function restoreViewHistoryEntry(entry, nextHistory, { archive = false, snapshotPrepared = false, onFinished } = {}) {
    const view = entry.kind === "compare" && entry.compare ? "compare" : "single";
    if (view === "compare" && entry.compare.snapshotScopes && !snapshotPrepared &&
        JSON.stringify(entry.compare.snapshotScopes) !== JSON.stringify(readSnapshotScopes()))
      return restoreSnapshotPair(entry, nextHistory, { archive });
    if (view === "compare" && !entry.compare.snapshotScopes && readSnapshotScopes()) {
      const error = Object.assign(new Error("This history entry belongs to another Compare source. Return to Single before reopening it."),
        { code: "history.snapshot-scope-unavailable" });
      logRestoreFailure(error, view, error.code, entry.moduleName); services.setStatus(error.message); onFinished?.({ error }); return;
    }
    const modules = state.document?.model?.modules;
    if (modules) {
      const requested = view === "compare" ? [entry.compare.leftModuleName, entry.compare.rightModuleName] : [entry.moduleName];
      for (const [index, name] of requested.entries()) {
        const sourceModules = view === "compare" ? readCompareSource(index === 0 ? "left" : "right").modules : modules;
        if (sourceModules.some(module => module.name === name)) continue;
        const error = new Error(`History module is unavailable: ${name || "(unspecified)"}`);
        logRestoreFailure(error, view, "history.module-unavailable", name);
        services.setStatus(error.message);
        onFinished?.({ error });
        return;
      }
    }
    entry = restoreCameraFrames(entry, view, { archive });
    const previousHistory = state.viewHistory;
    const restoreDocument = state.document;
    const deferred = Boolean(activity && modules);
    if (nextHistory && !deferred) state.viewHistory = nextHistory;
    unchangedContinuation = null;
    transactions.invalidate();
    const restoreId = nextRestoreId++;
    pendingRestoreReceipt?.({ cancelled: true });
    pendingRestoreReceipt = onFinished;
    pendingHistory = deferred ? nextHistory : null;
    activeRestoreId = restoreId;
    state.restoringViewHistory = !deferred;
    const endRestore = (outcome = {}) => {
      if (activeRestoreId !== restoreId) return;
      const succeeded = !outcome?.cancelled && !Object.hasOwn(outcome || {}, "error");
      if (succeeded && !archive && state.document === restoreDocument && nextHistory?.index < previousHistory.index) {
        markInspectorReturn(elements.moduleBackButton?.ownerDocument);
      }
      if (deferred && nextHistory && succeeded && state.document === restoreDocument) {
        state.viewHistory = nextHistory;
      }
      activeRestoreId = 0;
      pendingHistory = null;
      state.restoringViewHistory = false;
      if (pendingRestoreReceipt === onFinished) pendingRestoreReceipt = null;
      try { updateViewHistoryControls(); if (succeeded) services.persistSession(); }
      catch (error) { onFinished?.({ error }); throw error; }
      onFinished?.(outcome);
    };
    const isCurrent = () => activeRestoreId === restoreId && state.document === restoreDocument;
    const cancelRestore = () => {
      if (activeRestoreId !== restoreId) return;
      if (!deferred && nextHistory && state.document === restoreDocument) state.viewHistory = previousHistory;
      endRestore({ cancelled: true });
    };
    try {
      if (deferred) {
        const paired = view === "compare";
        const ready = paired ? state.compare.active && state.compare.graphs.left && state.compare.graphs.right &&
          state.compare.workspaceIdentity === createCompareWorkspaceHistoryIdentity()
          : !state.compare.active && !state.compare.singleWorkspaceInvalidated && state.graph &&
            state.singleWorkspaceIdentity === createSingleWorkspaceHistoryIdentity();
        if (!ready || !sameHistoryComputation(createViewHistoryEntry(state), entry)) {
          const target = paired ? compareHistoryCandidate(state, entry, readCompareSource,
            { createCompareState, restoreCompareWorkspace }) : singleHistoryCandidate(state, entry);
          if (!paired && state.compare.active) target.viewportRect = elements.compareMount.getBoundingClientRect?.();
          let complete;
          const render = paired ? services.renderCompareGraphs : services.renderCurrentModuleGraph;
          return render({
            activityOptions: { operation: "history.restore", title: "Restoring " + (entry.label || view + " view") },
            viewCandidate: { ...target, isCurrent, commit() {
              state.restoringViewHistory = true;
              const restore = paired ? restoreCompareViewHistoryEntry : restoreSingleViewHistoryEntry;
              complete = restore(entry, endRestore, isCurrent, cancelRestore, true);
            } },
            [paired ? "onCommitted" : "onRendered"]: () => complete?.(),
            onCancelled: cancelRestore,
            onFailed: error => endRestore({ error })
          });
        }
        activity.cancelChannel();
        state.restoringViewHistory = true;
      }
      if (view === "compare") restoreCompareViewHistoryEntry(entry, endRestore, isCurrent, cancelRestore);
      else restoreSingleViewHistoryEntry(entry, endRestore, isCurrent, cancelRestore);
    } catch (error) {
      if (isCurrent()) {
        logRestoreFailure(error, view, "history.restore-failed", entry.moduleName);
        if (nextHistory) state.viewHistory = previousHistory;
        activeRestoreId = 0;
        pendingHistory = null;
        state.restoringViewHistory = false;
        updateViewHistoryControls();
      }
      if (pendingRestoreReceipt === onFinished) pendingRestoreReceipt = null;
      onFinished?.({ error });
      throw error;
    }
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

  function updateViewHistoryControls() {
    const canViewBack = canStepViewHistory(state.viewHistory, -1);
    const canViewForward = canStepViewHistory(state.viewHistory, 1);
    elements.moduleBackButton.disabled = !canViewBack;
    elements.moduleForwardButton.disabled = !canViewForward;
  }

  function commitViewHistory(metadata = {}) {
    recordViewHistory(metadata);
    services.persistSession();
  }

  const bindViewHistoryCallbacks = (options, key) => bindRenderCallbacks(transactions, options, key);

  function recordViewHistory(metadata = {}) {
    const currentTransactionId = state.viewHistory.entries[state.viewHistory.index]?.transactionId;
    const firstAsyncChange = metadata.continuation && unchangedContinuation?.transactionId === metadata.transactionId
      && unchangedContinuation.baseTransactionId === currentTransactionId;
    if (metadata.continuation && currentTransactionId !== metadata.transactionId && !firstAsyncChange) return;
    const pendingCommand = state.pendingViewCommandMetadata;
    state.pendingViewCommandMetadata = null;
    const mergedMetadata = pendingCommand
      ? {
        ...pendingCommand,
        ...metadata,
        affectedSessionIds: metadata.affectedSessionIds || pendingCommand.affectedSessionIds
      }
      : metadata;
    if (!hasOpenDesign(state) || !state.currentModule || state.restoringViewHistory) return;
    if (transactions.capture(mergedMetadata)) return;
    if (!mergedMetadata.transactionId) transactions.invalidate();
    const affectedSessionIds = mergedMetadata.affectedSessionIds || (state.compare.active
      ? ["compare:left", "compare:right"]
      : ["single:primary"]);
    const entry = createViewHistoryEntry(state, {
      transactionId: mergedMetadata.transactionId || `view:${nextViewTransactionId++}`,
      label: mergedMetadata.label || "View change",
      affectedSessionIds
    }, services.singleViewSession?.readState?.()?.selectedObjectRef, readSnapshotScopes());
    // A synchronous no-op owns no entry yet. Its first asynchronous change must
    // append (so Undo retains the baseline); subsequent completions replace it.
    state.viewHistory = mergedMetadata.continuation && !firstAsyncChange
      ? replaceCurrentViewHistory(state.viewHistory, entry)
      : pushViewHistory(state.viewHistory, entry);
    const committedId = state.viewHistory.entries[state.viewHistory.index]?.transactionId;
    unchangedContinuation = mergedMetadata.transactionId && committedId !== mergedMetadata.transactionId
      ? { transactionId: mergedMetadata.transactionId, baseTransactionId: committedId } : null;
    updateViewHistoryControls();
  }

  function noteViewCommandDispatch(command, result) {
    if (command?.recordHistory === false) return;
    if (result?.viewportFrameOnly) return;
    if (!result || result.rejected || !Object.values(result.effects || {}).some(Boolean)) return;
    const sessionId = command?.sessionId;
    const previous = state.pendingViewCommandMetadata;
    const affectedSessionIds = [...new Set([
      ...(previous?.affectedSessionIds || []),
      ...(sessionId ? [sessionId] : [])
    ])];
    state.pendingViewCommandMetadata = {
      label: previous?.label || viewCommandLabel(command.type),
      affectedSessionIds
    };
  }

  function runViewHistoryTransaction(metadata, operation) {
    if (state.restoringViewHistory) return operation();
    return transactions.run(metadata, operation);
  }

  function restoreConnectionModeControl() {
    const presentation = activePresentationPolicy(state);
    if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = presentation.connectionMode;
    if (elements.gateSymbolModeSelect) elements.gateSymbolModeSelect.value = presentation.gateSymbolMode;
  }

  return Object.freeze({ handleModuleHistoryShortcut, handleViewHistoryShortcut, navigateViewHistory, restoreViewHistoryEntry, createSingleWorkspaceHistoryIdentity, restoreCompareViewHistoryEntry, createCompareWorkspaceHistoryIdentity, updateViewHistoryControls, commitViewHistory, bindViewHistoryCallbacks, recordViewHistory, noteViewCommandDispatch, viewCommandLabel, runViewHistoryTransaction });
}

export const historyPorts = Object.freeze({
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "cellConfig", "compare",
    "compareWorkspaces", "coneDepth", "coneRootNodeId", "currentModule", "currentSource",
    "currentSourceLabel", "sourceFiles", "document", "faninDepth", "fanoutDepth",
    "focusedRootNodeIds", "focusedRootRefs", "fullGraph", "graph", "showPath", "graphOverrides",
    "layoutFallbackFromProviderId", "layoutPolicy", "layoutProviderId", "moduleWorkspaces",
    "nodePositions", "nodeSizes", "occurrenceContext", "pendingViewCommandMetadata",
    "presentationPolicy", "restoringViewHistory", "scene", "searchQuery", "searchResults",
    "selectedNet", "selectedNodeId", "showAliases", "singleWorkspaceIdentity", "sourceIdentity", "timing", "timingBadgeChoices",
    "timingBadgePositions", "timingDisplayPolicy", "transform", "viewportFrame", "useFanoutHubs", "viewHistory",
    "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "compareLayoutSelect", "compareMount", "comparePanel", "coneDepthInput", "faninDepthInput",
    "fanoutDepthInput", "gateSymbolModeSelect", "leftModuleSelect", "leftMount",
    "moduleBackButton", "moduleForwardButton", "mount", "netlistConnectionModeSelect", "rightModuleSelect", "rightMount",
    "syncCompareInput", "syncCompareSelectionInput", "syncCompareFocusInput"
  ],
  services: [
    "readCellLibrary",
    "applyCompareHighlights", "applyCompareLayout", "applyCompareSelection", "applyCompareTransforms",
    "applyTransform", "exitCompareView", "getCompareModule", "renderCompareGraphs",
    "renderCompareOutputOptions", "renderCurrentModuleGraph", "renderDiagnostics", "renderGraphMount",
    "renderStats", "selectModule", "setSelectedNet", "setSelectedNode", "setStatus", "logProcess",
    "setSingleTransform", "updateModuleHierarchyPicker", "updateViewControls",
    "persistSession", "singleViewSession", "compareViewSessions"
  ]
});
