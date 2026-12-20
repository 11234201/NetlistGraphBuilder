import { comparePathSnapshot, sessionTimingDisabled } from "./sessionState.js";
import { createSessionComparePair } from "./session_compare_pair.js";
import { restoreSessionSelection } from "./session_view_restore.js";
import { canPersistCanvasView } from "../ui/canvas_gesture_lifecycle.js";
import { chooseSessionModule, showSessionSaveNotice } from "../ui/session_save_notice.js";
import { writeTimingLog } from "./timing_match_log.js";
import { createProviderTimingCommands } from "./provider_timing_commands.js";
import { createSingleWorkspaceIdentity, createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { createRemoteDesignCommands } from "./remote_design_commands.js";
import { createNavigationPort } from "./remote_navigation_port.js";
import { createProviderSnapshotCommands } from "./provider_snapshot_commands.js";
import { createCompareState, saveCompareWorkspace, restoreCompareWorkspace } from "./appState.js";
import { preparePairCandidate } from "./compare_view_candidate.js";
import { remapComparePair } from "./design_source_identity.js";
import { prepareCompareWorkspace, buildCompareSideWorkspace, assembleCompareWorkspace } from "./compareWorkspace.js";

export function createIoAssembly({ state, services, actions, getElements, routeAction, activity, compute,
  readSource, readSelection, debugEditing, netRouting, presentation, onWorkspaceMounted,
  validateSavedPath, readAnalysisTarget, renderCompletion }) {
  const pair = createSessionComparePair({
    readDocument: () => state.document, readFingerprint: () => state.sourceIdentity?.fingerprint,
    readCompare: () => state.compare, apply: options => actions.applyCompareSelection(options),
    logProcess: (...entry) => services.logProcess(...entry), setStatus: text => services.setStatus(text)
  });
  const refreshCompareSelection = () => {
    if (state.compare.active && state.compare.selectedName && state.compare.selectedKind) {
      actions.refreshCompareSelection();
    }
  };
  const capabilities = {
    "input": { validateSavedPath, activity, restoreComparePair: pair.restore,
      showDesignWarnings: diagnostics => services.processLogController?.designWarnings?.(diagnostics),
      chooseSessionModule: options => chooseSessionModule(getElements().status.ownerDocument, options),
      restoreSelection: (saved, graph) => restoreSessionSelection(saved, {
        graph, document: state.document, sourceIdentity: state.sourceIdentity, occurrence: state.occurrenceContext,
        setSelectedNode: actions.setSelectedNode, setSelectedNet: actions.setSelectedNet, logProcess: services.logProcess
      }),
      readPair(left, right, design, compareSide) {
        const mergedPair = remapComparePair(state.design, design, state.compare, left, right, compareSide);
        const candidate = preparePairCandidate(state, left, right, { createCompareState, restoreCompareWorkspace, mergedPair });
        return { ...candidate, retainWorkspace: mergedPair.retainWorkspace };
      },
      compareSideActions: {
        setCompareSideTiming: (side, timing, label, opts) => actions.setCompareSideTiming(side, timing, label, opts),
        updateCompareSideTimingControls: () => actions.updateCompareSideTimingControls(),
        applyMergedCompareModules: (opts) => actions.assignCompareSideModule(opts),
        refreshCompareSelection
      },
      restoreComparePath(entry) {
      const compare = entry.compare;
      if (!compare?.showPath) return;
      const showPath = { ...compare.showPath };
      for (const side of ["left", "right"]) {
        const module = state.design.modules.find((item) => item.name === compare[side + "ModuleName"]);
        if (!module) return;
        try { validateSavedPath(showPath[side], module, compare.occurrenceContexts?.[side], compare.overrides?.[side]?.graphOverrides); }
        catch (error) {
          showPath[side] = null;
          services.logProcess("warning", "persistence", "Saved Show Path could not be restored", {
            operation: "show-path.restore", code: error.code, error, side, documentId: state.document.documentId, moduleName: module.name });
        }
      }
      return actions.restoreViewHistoryEntry({ ...entry, compare: { ...compare, showPath } }, undefined, { archive: true });
    } },
    "session-persistence": { readComparePath: () => comparePathSnapshot(state), readSingleSelection: () => readSelection(),
      readSessionHints: () => ({ timingDisabled: sessionTimingDisabled(state), comparePair: pair.snapshot() }),
      showSaveNotice: (failure, retry) => showSessionSaveNotice(getElements().status?.ownerDocument, failure, retry),
      canPersist: () => canPersistCanvasView(getElements().canvas)
    },
    "cell-config": {
      present: (action) => routeAction("presentCellConfig", action, []),
      readCompareSource: readSource,
      readCompareSelection() {
        const { selectedSide: side, selectedName: name, selectedKind: kind, fullGraphs, graphs } = state.compare;
        return side && { side, kind, name, graph: fullGraphs[side] || graphs[side] };
      }
    },
  };

  function bindCommands() {
    function setCompareSync(field, input, label, enabled) {
      services.runViewHistoryTransaction({ label }, () => {
        state.compare[field] = enabled;
        getElements()[input].checked = enabled;
        services.refreshWorkbenchContext();
      });
    }
    const compareSettings = {active:() => state.compare.active,
      syncViewport:value => setCompareSync("synchronized", "syncCompareInput", "Synchronize pan / zoom", value),
      syncSelection:value => setCompareSync("selectionSynchronized", "syncCompareSelectionInput", "Center match on click", value),
      syncRoots:value => setCompareSync("focusedRootsSynchronized", "syncCompareFocusInput", "Synchronize Focused roots", value),
      layout: (value, fit = false) => services.runViewHistoryTransaction({ label: "Compare orientation" }, () => {
        state.compare.layout = value;
        getElements().compareLayoutSelect.value = value;
        actions.applyCompareLayout();
        if (fit) actions.fitToView();
      }) };
    actions.compareSettings = { isActive:compareSettings.active, setSynchronized:compareSettings.syncViewport,
      readResume: () => routeAction("readCompareResume", pair.read, []),
      resume: saved => routeAction("resumeCompare", pair.open, [saved]),
      setSelectionSynchronized:compareSettings.syncSelection, setRootsSynchronized:compareSettings.syncRoots, setLayout:compareSettings.layout };
    actions.runRemoteDesign = createRemoteDesignCommands({getElements, actions, completed:renderCompletion.run,
      settings:() => ({...compareSettings,timing:services.timingDisplayController}),
      readTimingView(target) {
        const side = state.compare.active ? (target === "A" ? "left" : target === "B" ? "right" : state.compare.activeSide) : null;
        if (state.compare.active && !side) throw Object.assign(new Error("Choose Compare side A or B"),{code:"SIDE_REQUIRED",candidates:["A","B"]});
        const graph = side ? state.compare.graphs[side] : state.graph;
        const source = readSource(side);
        return {side,graph, full:(side ? state.compare.fullGraphs[side] : state.fullGraph) || graph,
          moduleName:graph?.moduleName || state.currentModule?.name, documentId:source.document?.documentId,
          occurrence:{ rootModuleName: source.scope.rootModuleName, occurrencePath: source.scope.occurrencePath },
          sourceRevision:source.document?.sourceRevision, selected:state.selectedNodeId,
          badges:side ? state.compare.timingBadgeChoices[side] : state.timingBadgeChoices,
          positions:side ? state.compare.timingBadgePositions[side] : state.timingBadgePositions};
      },
      updateBadges(side,key,operation,value,choices) {
        const badges = side ? state.compare.timingBadgeChoices[side] : state.timingBadgeChoices;
        const positions = side ? state.compare.timingBadgePositions[side] : state.timingBadgePositions;
        if (operation === "timing badge-position") positions[key] = value;
        else if (operation === "timing reset-badges") delete badges[key];
        else badges[key] = choices;
      },
      logTiming:(view,details,job) => writeTimingLog(services.logProcess,"info","Cell timing details",{
        operation:job.name, code:"timing.inspect-cell",requestId:job.id,documentId:view.documentId,side:view.side,...details})
    });
    actions.createRemoteNavigation = extra => createNavigationPort({ state, getElements, actions, netRouting, renderCompletion, debugEditing,
      readAnalysisTarget, readSelection, ...extra });
    const snapshotCommands = createProviderSnapshotCommands({ state, getElements, services, actions, presentation, activity, compute, workspace: {
      createState: createCompareState, prepare: prepareCompareWorkspace, buildSide: buildCompareSideWorkspace, assemble: assembleCompareWorkspace,
      saveState: compare => saveCompareWorkspace({ compare, compareWorkspaces: state.compareWorkspaces }),
      identity: { compare: providerId => createCompareWorkspaceIdentity(state, services.readCellLibrary?.(), providerId),
        single: () => createSingleWorkspaceIdentity(state, services.readCellLibrary?.()) } } });
    const providerTiming = createProviderTimingCommands({ state, getElements, compute, readCompareSource: readSource, services: {
      get singleViewSession() { return services.singleViewSession; }, get compareViewSessions() { return services.compareViewSessions; },
      get renderGeneration() { return services.renderGeneration; }, get workspaceJobs() { return services.workspaceJobs; },
      get workspaceExecution() { return services.workspaceExecution; }, logProcess: (...args) => services.logProcess(...args)
    }, actions, presentation, mounted: onWorkspaceMounted, identity: side => side ? createCompareWorkspaceIdentity(state, services.readCellLibrary?.()) :
      createSingleWorkspaceIdentity(state, services.readCellLibrary?.()) });
    actions.applyProviderTiming = providerTiming.apply;
    actions.providerCommands = Object.freeze({ applyTiming: providerTiming.apply, attachSnapshots: snapshotCommands.attach });
    return snapshotCommands;
  }
  return { capabilities, refreshCompareSelection, bindCommands };
}
