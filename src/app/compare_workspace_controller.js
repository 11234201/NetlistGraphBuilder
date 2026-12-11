import { presentationFailureContext, reportWorkspaceRenderFailure } from "./workspace_render_failure.js";
import { writeProcessLogSafely } from "./processLog.js";
import { readErrorField } from "../foundation/log_details.js";
import { assignCompareModules, createCompareRemotePort } from "./compare_remote_port.js";
import { prepareWorkspaceCandidate } from "./workspace_candidate_render.js";
import { recommendModulePair } from "../analysis/moduleCompare.js";
import { saveCompareWorkspace, restoreCompareWorkspace } from "./appState.js";
import { createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { assembleCompareWorkspace, prepareCompareOverview, prepareComparePresentation, prepareCompareWorkspace, buildCompareSideWorkspace } from "./compareWorkspace.js";
import { renderModuleChoices, renderCompareOutputChoices, updateCompareModeControls } from "../ui/compare_module_options.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { createCompareSideTiming } from "./compare_side_timing.js";
import { createTimingMatchReporter } from "./timing_match_log.js";
import { createCellRecognitionReporter } from "./cell_recognition_log.js";
import { comparePresentationPolicy } from "./netlist_presentation_scope.js";
import { prepareComparePinHierarchy } from "./compare_pin_hierarchy.js";
import { createCompareRenderLifecycle } from "./compare_render_lifecycle.js";
import { legacyJoinPlacementForSession } from "./legacy_join_placement.js";
import { createCompareWorkspaceSources } from "./compare_workspace_sources.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createCompareWorkspaceController({ state, elements, services, presentation: workspacePresentation,
  readCompareSource = () => ({ document: state.document, modules: state.design?.modules || [], sourceIdentity: state.sourceIdentity }),
  analyzeCompare, onCompareCommitted = () => {}, onExit = () => {},
  readWorkspaceIdentity = providerId => createCompareWorkspaceIdentity(state, services.readCellLibrary?.(), providerId) }) {
  const reportTiming = createTimingMatchReporter();
  const reportCells = createCellRecognitionReporter();
  const sources = createCompareWorkspaceSources(readCompareSource);
  const log = (...entry) => writeProcessLogSafely(services.logProcess, ...entry);
  function renderCompareModuleOptions() {
    renderModuleChoices(elements.leftModuleSelect, readCompareSource("left").modules);
    renderModuleChoices(elements.rightModuleSelect, readCompareSource("right").modules);
  }

  function handleCompareOutputChange(event) {
    state.compare.outputName = event.target.value || null;
    state.compare.wholeRequested = !state.compare.outputName;
    for (const side of ["left", "right"]) {
      if (state.compare.viewModes?.[side] === "hierarchy-overview") {
        services.compareViewSessions.dispatch(side, { type: "view.mode.set", viewMode: "whole" });
      }
      if (state.compare.outputName) services.compareViewSessions.dispatch(side, { type: "focus.clear" });
    }
    elements.coneDepthInput.disabled = !state.compare.outputName;
    renderCompareGraphs();
    services.renderStats();
    services.recordViewHistory();
  }

  function enterCompareView() {
    renderCompareModuleOptions();
    const left = state.currentModule || state.design?.modules[0];
    const right = recommendModulePair(state.design?.modules || [], left?.name)
      || state.design?.modules.find((module) => module !== left);
    if (!left || !right) {
      services.setStatus("Compare requires at least two modules");
      return;
    }
    elements.leftModuleSelect.value = left.name;
    elements.rightModuleSelect.value = right.name;
    applyCompareSelection();
  }

  function applyCompareSelection(options = {}) {
    if (options.historyMode === "restore") return applyCompareSelectionImpl(options);
    return services.runViewHistoryTransaction({ label: "Compare selection" }, () => applyCompareSelectionImpl(options));
  }

  function applyCompareSelectionImpl(options = {}) {
    const left = readCompareSource("left").modules.find((module) => module.name === elements.leftModuleSelect.value);
    const right = readCompareSource("right").modules.find((module) => module.name === elements.rightModuleSelect.value);
    if (!left || !right || (left === right && !options.allowSameUnit && !readCompareSource("left").pinned)) {
      services.setStatus("Choose two different modules to compare");
      return;
    }
    cancelCanvasGestures(elements.mount);
    services.workspaceJobs.cancelSession("single:primary");
    // Compare also supersedes a progressive Single DOM render after its job has
    // already committed, so returning to Single must restore a complete mount.
    state.compare.singleWorkspaceInvalidated = true;
    const pairChanged = state.compare.leftModuleName !== left.name || state.compare.rightModuleName !== right.name;
    if (state.compare.leftModuleName && state.compare.rightModuleName) {
      saveCompareWorkspace(state, { pinned: readCompareSource("left").pinned });
    }
    state.compare.active = true;
    state.compare.leftModuleName = left.name;
    state.compare.rightModuleName = right.name;
    for (const side of ["left", "right"]) services.compareViewSessions.ensure(side);
    const restoredWorkspace = pairChanged
      ? restoreCompareWorkspace(state, left.name, right.name, (value) => services.compareViewSessions.importNavigation(value))
      : true;
    if (!restoredWorkspace) {
      state.compare.outputName = null;
      state.compare.wholeRequested = false;
    }
    services.clearCompareSelection();
    services.updateFocusSelectedControl();
    services.setCompareTransform("left", restoredWorkspace
      ? state.compare.transforms.left
      : { x: 0, y: 0, scale: 1 }, false, { fitNext: !restoredWorkspace });
    services.setCompareTransform("right", restoredWorkspace
      ? state.compare.transforms.right
      : { x: 0, y: 0, scale: 1 }, false, { fitNext: !restoredWorkspace });
    services.updateModuleHierarchyPicker();
    updateCompareModeControls(elements, true, {
      layout: state.compare.layout, synchronized: state.compare.synchronized, outputName: state.compare.outputName,
      selectionSynchronized: state.compare.selectionSynchronized, focusedRootsSynchronized: state.compare.focusedRootsSynchronized,
      connectionMode: comparePresentationPolicy(state, state.compare.activeSide || "left").connectionMode
    });
    applyCompareLayout();
    updateCompareSideTimingControls();
    if (!options.deferRender) renderCompareGraphs();
    services.renderStats();
    services.renderSelection(null);
    services.updateCalibrationControls();
    services.updateViewHistoryControls();
    services.setStatus(`Comparing ${left.displayName} and ${right.displayName}`);
    if (options.historyMode !== "restore") services.recordViewHistory();
  }

  function exitCompareView(options = {}) {
    cancelCanvasGestures(elements.mount);
    state.compare.layoutAbortController?.abort();
    state.compare.layoutAbortController = null;
    services.workspaceJobs.cancelSession("compare:left");
    services.workspaceJobs.cancelSession("compare:right");
    services.renderGeneration.begin();
    workspacePresentation?.release(elements.leftMount);
    workspacePresentation?.release(elements.rightMount);
    saveCompareWorkspace(state, { pinned: readCompareSource("left").pinned });
    onExit();
    state.compare.active = false;
    const rebuildSingleWorkspace = state.compare.singleWorkspaceInvalidated === true && !options.deferSingleRender;
    services.updateFocusSelectedControl();
    services.updateModuleHierarchyPicker();
    updateCompareModeControls(elements, false, { connectionMode: state.presentationPolicy?.connectionMode || "bus" });
    services.updateViewControls();
    services.renderStats();
    services.updateCalibrationControls();
    services.updateViewHistoryControls();
    services.applyTransform();
    if (rebuildSingleWorkspace) services.renderCurrentModuleGraph();
    else services.setStatus(`Single module view: ${state.currentModule?.displayName || "-"}`);
    services.recordViewHistory();
  }

  function applyCompareLayout() {
    elements.compareMount.classList.toggle("is-horizontal", state.compare.layout === "horizontal");
    elements.compareMount.classList.toggle("is-vertical", state.compare.layout !== "horizontal");
  }

  function renderCompareGraphs(options = {}) {
    if (options.signal?.aborted) { options.onCancelled?.(); return; }
    options = services.bindViewHistoryCallbacks(options, "onCommitted");
    const candidate = options.presentationCandidate;
    const navigation = options.navigationCandidate;
    const overview = options.overviewCandidate;
    const staged = candidate || options.commitPath || navigation || overview ||
      ["left", "right"].some(side => workspacePresentation?.isMounted?.(
        side === "left" ? elements.leftMount : elements.rightMount, state.compare.graphs?.[side]));
    const leftModule = navigation?.side === "left" ? navigation.module : getCompareModule("left");
    const rightModule = navigation?.side === "right" ? navigation.module : getCompareModule("right");
    if (!leftModule || !rightModule) { options.onCancelled?.(); return; }
    cancelCanvasGestures(elements.mount);
    state.compare.layoutAbortController?.abort();
    const layoutController = new AbortController();
    state.compare.layoutAbortController = layoutController;
    const request = services.renderGeneration.begin();
    let navigationCommitted = false;
    const isCurrent = () => request.isCurrent() && state.compare.active && !layoutController.signal.aborted &&
      !options.signal?.aborted && (!candidate || candidate.isCurrent()) &&
      (!navigation || navigationCommitted || navigation.isCurrent()) && (!overview || overview.isCurrent());
    options = { ...options, ...createCompareRenderLifecycle({ staged, signal: options.signal, request, layoutController,
      isActive: () => state.compare.active,
      isLayoutCurrent: () => state.compare.layoutAbortController === layoutController,
      releaseLayout: () => { state.compare.layoutAbortController = null; },
      mounts: [elements.leftMount, elements.rightMount],
      clearWorkspace() {
        state.compare.graphs = { left: null, right: null };
        state.compare.autoGraphs = { left: null, right: null };
        state.compare.scenes = { left: null, right: null };
        state.compare.workspaceIdentity = null;
      },
      updateStatuses(status) {
        for (const side of ["left", "right"]) updateCompareSideStatus(side, getCompareModule(side), status);
      },
      onFailed: options.onFailed, onCancelled: options.onCancelled
    }) };
    const requestId = request.id;
    const compareLayoutProvider = options.layoutProviderOverride || services.getCurrentLayoutProvider();
    const sides = ["left", "right"];
    const sideStates = Object.fromEntries(sides.map(side => [side, services.compareViewSessions.readState(side)]));
    const workspaceIdentity = readWorkspaceIdentity(compareLayoutProvider.id);
    const proposed = prepareComparePresentation({ candidate,
      currentPolicies: Object.fromEntries(sides.map(side => [side, sideStates[side].presentationPolicy])),
      reusableWorkspace: candidate && state.compare.workspaceIdentity === workspaceIdentity ? state.compare : null });
    const jobContexts = {};
    const failedSides = new Map();
    const recordSceneFailure = (side, error) => failedSides.set(error, { side, scene: true });
    log("debug", "graph", `Building Compare workspace: ${leftModule.displayName} / ${rightModule.displayName}`, {
      provider: compareLayoutProvider.id
    });
    const query = services.singleViewSession.readQuery();
    const overviewStep = prepareCompareOverview(state.compare, services.compareViewSessions, options);
    const workspaceOptions = {
      ...sources.options(sides),
      leftModule,
      rightModule,
      occurrenceContexts: state.compare.occurrenceContexts,
      layoutProvider: compareLayoutProvider,
      layoutPolicy: state.layoutPolicy,
      legacyJoinPlacements: Object.fromEntries(sides.map(side => [side, legacyJoinPlacementForSession(sideStates[side])])),
      showPath: overviewStep.showPath,
      outputName: options.focusCandidate ? options.focusCandidate.outputName : state.compare.outputName,
      coneDepth: query.coneDepth,
      faninDepth: query.faninDepth,
      fanoutDepth: query.fanoutDepth,
      focusedRootNodeIds: options.focusCandidate?.focusedRootNodeIds || state.compare.focusedRootNodeIds,
      activeFocusedRootNodeId: options.focusCandidate?.activeFocusedRootNodeId || state.compare.activeFocusedRootNodeId,
      viewModes: Object.fromEntries(sides.map(side => [side, options.focusCandidate?.viewModes?.[side] ||
        (sideStates[side].viewMode === "focused" && !sideStates[side].focusedRootRefs.length ? "focused" : overviewStep.viewModes[side])])),
      showAliases: state.showAliases,
      presentationPolicies: proposed.policies,
      timing: state.timing,
      sideTiming: state.compare.sideTiming,
      timingDisplayPolicy: state.timingDisplayPolicy,
      timingBadgeChoices: state.compare.timingBadgeChoices,
      timingBadgePositions: state.compare.timingBadgePositions,
      graphOverrides: state.compare.graphOverrides,
      cellConfig: state.cellConfig,
      cellLibrary: services.readCellLibrary?.(),
      nodePositions: state.compare.nodePositions,
      nodeSizes: state.compare.nodeSizes,
      useFanoutHubs: state.useFanoutHubs,
      document: state.document, moduleLibrary: state.design.modules,
      forceWhole: state.compare.wholeRequested,
      artifactCache: state.workspaceArtifactCache,
      artifactIdentity: {
        documentId: state.document?.documentId || null,
        sourceRevision: state.document?.sourceRevision || 0,
        sourceIdentity: state.sourceIdentity || null,
        sessionId: "compare"
      },
      signal: layoutController.signal,
      onSideStatus: (side, status, details) => {
        if (status === "failed" && !failedSides.has(details.error)) failedSides.set(details.error, { side });
        if (state.compare.layoutAbortController !== layoutController) return;
        updateCompareSideStatus(side, side === "left" ? leftModule : rightModule, status);
      }
    };
    const pinStep = navigation && prepareComparePinHierarchy(navigation, workspaceOptions);
    const renderOptions = { ...options, requestId, layoutController, workspaceIdentity, jobContexts, previousGraphs: state.compare.graphs,
      readWorkspaceIdentity: () => readWorkspaceIdentity(services.getCurrentLayoutProvider().id) };
    function handleFailure(error, stage) {
      const { side, scene } = failedSides.get(error) || {};
      const failures = { ...renderOptions, side, jobContext: jobContexts[side] };
      if (!isCurrent() || readErrorField(error, "name") === "AbortError") options.onCancelled();
      else if (options.commitPath || navigation || overview) options.onFailed(error);
      else if (stage === "render" || candidate && scene) {
        reportWorkspaceRenderFailure(error, presentationFailureContext(failures, state, compareLayoutProvider.id), services, options.onFailed);
      } else services.handleLayoutFailure(error, failures);
    }
    try {
      const prepared = proposed.fullGraphs ? { fullGraphs: proposed.fullGraphs } : prepareCompareWorkspace(workspaceOptions);
      pinStep?.prepare(prepared, state.compare, services.compareViewSessions);
      overviewStep.prepare(prepared);
      const projectInputs = () => {
        if (!prepared.workspaceInputs) return;
        state.compare.fullGraphs = prepared.fullGraphs;
        services.compareViewSessions.importQuery(query, prepared.workspaceInputs);
        for (const side of ["left", "right"]) services.compareViewSessions.refreshNavigation(side);
      };
      if (!staged && !workspacePresentation) projectInputs();
      const buildSide = (side, context) => buildCompareSideWorkspace({
        ...workspaceOptions,
        side,
        module: side === "left" ? leftModule : rightModule,
        fullGraph: prepared.fullGraphs[side],
        workspaceInput: prepared.workspaceInputs[side],
        signal: layoutController.signal,
        sideSignal: context.signal,
        jobId: context.jobId,
        onSceneFailure: error => recordSceneFailure(side, error)
      });
      const commitResults = (results, presentation) => {
        if (!isCurrent() || results.some((result) => result.status !== "committed")) return;
        const value = assembleCompareWorkspace({ prepared, results, reusableGraphs: proposed.fullGraphs,
          analysis: state.compare.analysis, leftModule, rightModule, ...(analyzeCompare && { analyze: analyzeCompare }) });
        options.commitLayoutFallback?.();
        navigation?.commit(() => {
          saveCompareWorkspace(state);
          pinStep.commit(prepared, state, elements, services.compareViewSessions);
        });
        navigationCommitted = Boolean(pinStep);
        overview?.commit();
        if (staged || workspacePresentation) { options.commitPath?.(); candidate?.commit(); projectInputs(); }
        commitCompareWorkspace(value, leftModule, rightModule, { ...renderOptions, alreadyMounted: Boolean(presentation?.install) });
      };
      services.workspaceExecution.execute({
        provider: compareLayoutProvider,
        signal: options.signal,
        preparePresentation: (staged || workspacePresentation) && ((results) => {
          pinStep?.confirm(results);
          return (workspacePresentation?.stage || prepareWorkspaceCandidate)(
            sides.flatMap((side, index) => (pinStep && side !== pinStep.side) || overviewStep.retained.has(side) ? [] : [
              { target: side === "left" ? elements.leftMount : elements.rightMount, workspace: results[index].artifact.value,
                context: { jobId: jobContexts[side]?.jobId } }]),
            () => isCurrent() && (!options.commitPath || options.pathCurrent()),
            (error, index) => failedSides.set(error, { side: pinStep?.side || overview?.sides[index] || sides[index] }),
            { signal: options.signal, renderSignal: request.signal, allowProgressiveSvg: !staged, context: { requestId } });
        }),
        tasks: sides.map((side) => ({
          beginComputation: () => services.compareViewSessions.beginComputation(side),
          kind: `compare-${side}-workspace`,
          run: (context, previousArtifact) => {
            jobContexts[side] = context;
            return pinStep?.retain(side, state.compare) || overviewStep.retained.get(side) ||
              proposed.refreshSide(side, previousArtifact, error => recordSceneFailure(side, error)) || buildSide(side, context);
          }
        })),
        onStarted(jobs) {
          jobs.forEach((job, index) => log("info", "layout", `Compare ${sides[index]} layout started (${compareLayoutProvider.label})`, {
            requestId, side: sides[index], jobId: job.context.jobId
          }));
          services.setStatus(`Compare layout (${compareLayoutProvider.label})…`);
        },
        onCommit: commitResults,
        onSettled: (results) => {
          if (!isCurrent() || results.some((result) => result.status !== "committed")) options.onCancelled();
        },
        onError: handleFailure
      });
    } catch (error) { handleFailure(error); }
  }

  function commitCompareWorkspace(workspace, leftModule, rightModule, options = {}) {
    if (options.signal?.aborted) { options.onCancelled?.(); return; }
    if (options.layoutController && (
      state.compare.layoutAbortController !== options.layoutController || options.layoutController.signal.aborted
    )) return;
    if (state.compare.layoutAbortController === options.layoutController) state.compare.layoutAbortController = null;
    state.compare.fullGraphs = workspace.fullGraphs;
    state.compare.autoGraphs = workspace.autoGraphs;
    state.compare.graphs = workspace.graphs;
    state.compare.scenes = workspace.scenes;
    state.compare.analysis = workspace.analysis;
    state.compare.workspaceIdentity = null;
    const renderRequest = services.renderGeneration?.current?.() || { isCurrent: () => true };
    services.renderStats();
    services.renderDiagnostics();
    log("info", "layout", `Compare layout completed: ${workspace.graphs.left.nodes.length} / ${workspace.graphs.right.nodes.length} node(s)`, {
      leftModule: leftModule.name,
      rightModule: rightModule.name
    });
    updateCompareSideStatus("left", leftModule, "ready");
    updateCompareSideStatus("right", rightModule, "ready");
    renderCompareOutputOptions(leftModule, rightModule);
    Promise.all([
      services.renderGraphMount(elements.leftMount, state.compare.graphs.left, { scene: state.compare.scenes.left, alreadyMounted: options.alreadyMounted, signal: options.signal }),
      services.renderGraphMount(elements.rightMount, state.compare.graphs.right, { scene: state.compare.scenes.right, alreadyMounted: options.alreadyMounted, signal: options.signal })
    ]).then((results) => {
      if (options.signal?.aborted || !renderRequest.isCurrent() || (options.workspaceIdentity && !state.compare.active)) {
        options.onCancelled?.(); return;
      }
      if (results.some((result) => result?.cancelled)) { options.onCancelled?.(); return; }
      sources.report({ workspace, compare: state.compare, sharedTiming: state.timing, logProcess: services.logProcess,
        reportTiming, reportCells, requestId: renderRequest.id, provider: services.getCurrentLayoutProvider().id });
      state.compare.workspaceIdentity = options.readWorkspaceIdentity?.() || options.workspaceIdentity || null;
      onCompareCommitted(workspace);
      services.applyCompareHighlights(options.previousGraphs);
      services.applyCompareTransforms();
      services.updateViewControls();
      log("info", "render", "Compare render completed", {
        leftNodes: state.compare.graphs.left.nodes.length,
        rightNodes: state.compare.graphs.right.nodes.length
      });
      services.setStatus(`Compare ready (${services.getCurrentLayoutProvider().label})`);
      options.onCommitted?.(workspace.graphs);
    }).catch((error) => {
      if (options.signal?.aborted || !renderRequest.isCurrent() || (options.workspaceIdentity && !state.compare.active)) {
        options.onCancelled?.(); return;
      }
      reportWorkspaceRenderFailure(error, options.presentationCandidate ? { ...presentationFailureContext(options, state,
        services.getCurrentLayoutProvider().id), outcome: "committed-workspace" } : {
        view: "compare", requestId: renderRequest.id,
        leftModule: state.compare.leftModuleName, rightModule: state.compare.rightModuleName
      }, services, options.onFailed);
    });
  }

  const { updateCompareSideStatus, updateCompareSideTimingControls, setCompareSideTiming, clearCompareSideTiming } =
    createCompareSideTiming({ readCompare: () => state.compare, elements, readTiming: () => state.timing, readSource: readCompareSource, renderCompareGraphs,
      renderStats: () => services.renderStats(), setStatus: (message) => services.setStatus(message) });

  function assignCompareSideModule(options = {}) {
    return assignCompareModules({ options, elements, renderModuleOptions: renderCompareModuleOptions,
      findModule: name => state.design.modules.find(module => module.name === name),
      applySelection: applyCompareSelectionImpl, renderGraphs: renderCompareGraphs, setStatus: services.setStatus });
  }

  function renderCompareOutputOptions(left, right) {
    renderCompareOutputChoices(elements.compareOutputSelect, left, right, state.compare.outputName);
  }

  function getCompareModule(side) {
    return readCompareSource(side).modules.find((module) => module.name === state.compare[`${side}ModuleName`]);
  }

  const runCompareCommand = createCompareRemotePort({ state, elements, services, enterCompareView, applyCompareSelection,
    exitCompareView, clearCompareSideTiming, handleCompareOutputChange });
  return Object.freeze({ runCompareCommand, renderCompareModuleOptions, handleCompareOutputChange, enterCompareView, applyCompareSelection, applyCompareSelectionImpl, exitCompareView, applyCompareLayout, renderCompareGraphs, commitCompareWorkspace, updateCompareSideStatus, renderCompareOutputOptions, getCompareModule, updateCompareSideTimingControls, setCompareSideTiming, clearCompareSideTiming, assignCompareSideModule });
}

export const compareWorkspacePorts = Object.freeze({
  historyActions: {
    "handleCompareOutputChange": "Compare output",
    "exitCompareView": "Exit Compare"
  },
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "cellConfig", "compare",
    "compareWorkspaces", "coneDepth", "coneRootNodeId", "currentModule", "design", "document",
    "faninDepth", "fanoutDepth", "focusedRootNodeIds", "focusedRootRefs",
    "fullGraph", "graph", "graphOverrides", "layoutPolicy", "moduleWorkspaces", "nodePositions",
    "nodeSizes", "occurrenceContext", "presentationPolicy", "restoringViewHistory", "scene", "showPath",
    "searchResults", "selectedNet", "selectedNodeId", "showAliases", "sourceIdentity", "timing",
    "timingBadgeChoices", "timingBadgePositions", "timingDisplayPolicy", "useFanoutHubs", "viewHistory",
    "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "compareButton", "compareLayoutSelect", "compareLeftClearTimingButton", "compareLeftTimingStatus",
    "compareMount", "compareOutputSelect", "comparePanel", "compareRightClearTimingButton",
    "compareRightTimingStatus", "coneDepthInput", "leftModuleSelect", "leftMount", "mount",
    "rightModuleSelect", "rightMount", "syncCompareInput", "syncCompareSelectionInput", "syncCompareFocusInput", "netlistConnectionModeSelect"
  ],
  services: [
    "singleViewSession",
    "readCellLibrary",
    "applyCompareHighlights", "applyCompareTransforms", "applyTransform", "clearCompareSelection",
    "compareViewSessions", "getCurrentLayoutProvider", "handleLayoutFailure", "logProcess",
    "bindViewHistoryCallbacks", "recordViewHistory", "renderCurrentModuleGraph", "renderDiagnostics", "renderGeneration",
    "renderGraphMount", "renderSelection", "renderStats", "runViewHistoryTransaction", "setCompareTransform", "setStatus",
    "updateCalibrationControls", "updateFocusSelectedControl", "updateModuleHierarchyPicker",
    "updateViewControls", "updateViewHistoryControls", "workspaceExecution", "workspaceJobs"
  ]
});
