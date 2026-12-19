import { presentationFailureContext, reportWorkspaceRenderFailure } from "./workspace_render_failure.js";
import { writeProcessLogSafely } from "./processLog.js";
import { readErrorField } from "../foundation/log_details.js";
import { assignCompareModules, createCompareRemotePort } from "./compare_remote_port.js";
import { prepareWorkspaceCandidate } from "./workspace_candidate_render.js";
import { createCompareState, saveCompareWorkspace, restoreCompareWorkspace } from "./appState.js";
import { comparePairChanged } from "./compare_pair_scope.js";
import { createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { assembleCompareWorkspace, prepareCompareOverview, prepareComparePresentation, prepareCompareWorkspace, buildCompareSideWorkspace } from "./compareWorkspace.js";
import { chooseComparePeer, renderModuleChoices, renderCompareOutputChoices, updateCompareModeControls } from "../ui/compare_module_options.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { createCompareSideTiming } from "./compare_side_timing.js";
import { createTimingMatchReporter } from "./timing_match_log.js";
import { createCellRecognitionReporter } from "./cell_recognition_log.js";
import { comparePresentationPolicy } from "./netlist_presentation_scope.js";
import { prepareComparePinHierarchy } from "./compare_pin_hierarchy.js";
import { createCompareRenderLifecycle, mountCompareGraphs } from "./compare_render_lifecycle.js";
import { legacyJoinPlacementForSession } from "./legacy_join_placement.js";
import { createCompareWorkspaceSources } from "./compare_workspace_sources.js";
import { trackWorkspace } from "./workspace_activity.js";
import { compareCandidateRect, createCompareViewActions, preparePairCandidate } from "./compare_view_candidate.js";
import { createViewTransition } from "../application/view_transition.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createCompareWorkspaceController({ state, elements, services, activity, compute, presentation: workspacePresentation,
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

  const { handleCompareOutputChange, enterCompareView, applyCompareSelection, applyCompareSelectionImpl, exitCompareView } =
    createCompareViewActions({
      elements, readCompareSource, renderCompareModuleOptions, renderCompareGraphs, commitSelection, commitExit,
      log, choosePeer: (left, peers, signal) => chooseComparePeer(elements.compareButton, left, peers, signal),
      readCompare: () => state.compare, readModule: () => state.currentModule,
      readPair: (left, right, occurrencePair) => preparePairCandidate(state, left, right,
        { createCompareState, restoreCompareWorkspace, occurrencePair }),
      readSingle: () => services.singleViewSession.readState(),
      dispatchSingle: command => services.singleViewSession.dispatch(command),
      dispatchSide: (side, command) => services.compareViewSessions.dispatch(side, command),
      runHistory: (...args) => services.runViewHistoryTransaction(...args),
      setStatus: message => services.setStatus(message),
      renderSingle: options => services.renderCurrentModuleGraph(options)
    });

  function commitSelection(left, right, occurrences) {
    cancelCanvasGestures(elements.mount);
    services.workspaceJobs.cancelSession("single:primary");
    // Compare also supersedes a progressive Single DOM render after its job has
    // already committed, so returning to Single must restore a complete mount.
    state.compare.singleWorkspaceInvalidated = true;
    const pairChanged = comparePairChanged(state, left.name, right.name);
    if (state.compare.leftModuleName && state.compare.rightModuleName) {
      saveCompareWorkspace(state, { pinned: readCompareSource("left").pinned });
    }
    state.compare.active = true;
    state.compare.leftModuleName = left.name;
    state.compare.rightModuleName = right.name;
    for (const side of ["left", "right"]) services.compareViewSessions.ensure(side);
    if (pairChanged || occurrences) {
      restoreCompareWorkspace(state, left.name, right.name,
        value => services.compareViewSessions.importNavigation(value), occurrences);
    }
    services.clearCompareSelection();
    services.updateFocusSelectedControl();
    services.updateModuleHierarchyPicker();
    updateCompareModeControls(elements, true, {
      layout: state.compare.layout, synchronized: state.compare.synchronized, outputName: state.compare.outputName,
      selectionSynchronized: state.compare.selectionSynchronized, focusedRootsSynchronized: state.compare.focusedRootsSynchronized,
      connectionMode: comparePresentationPolicy(state, state.compare.activeSide || "left").connectionMode
    });
    applyCompareLayout();
    updateCompareSideTimingControls();
    services.renderStats();
    services.renderSelection(null);
    services.updateCalibrationControls();
    services.updateViewHistoryControls();
    services.setStatus(`Comparing ${left.displayName} and ${right.displayName}`);
  }

  function commitExit() {
    cancelCanvasGestures(elements.mount);
    state.compare.layoutAbortController?.abort();
    state.compare.layoutAbortController = null;
    services.workspaceJobs.cancelSession("compare:left");
    services.workspaceJobs.cancelSession("compare:right");
    workspacePresentation?.release(elements.leftMount);
    workspacePresentation?.release(elements.rightMount);
    saveCompareWorkspace(state, { pinned: readCompareSource("left").pinned });
    onExit();
    state.compare.active = false;
    services.updateFocusSelectedControl();
    services.updateModuleHierarchyPicker();
    updateCompareModeControls(elements, false, { connectionMode: state.presentationPolicy?.connectionMode || "bus" });
    services.updateViewControls();
    services.renderStats();
    services.updateCalibrationControls();
    services.updateViewHistoryControls();
    services.applyTransform();
  }

  function applyCompareLayout() {
    elements.compareMount.classList.toggle("is-horizontal", state.compare.layout === "horizontal");
    elements.compareMount.classList.toggle("is-vertical", state.compare.layout !== "horizontal");
  }

  function renderCompareGraphs(options = {}) {
    if (options.signal?.aborted) { options.onCancelled?.(); return; }
    options = services.bindViewHistoryCallbacks(options, "onCommitted");
    const candidate = options.presentationCandidate;
    const view = options.viewCandidate;
    const entering = Boolean(view && !state.compare.active);
    const navigation = options.navigationCandidate;
    const overview = options.overviewCandidate;
    const staged = view || candidate || options.commitPath || navigation || overview ||
      ["left", "right"].some(side => workspacePresentation?.isMounted?.(
        side === "left" ? elements.leftMount : elements.rightMount, state.compare.graphs?.[side]));
    const leftModule = navigation?.side === "left" ? navigation.module : view?.compare?.leftModule || getCompareModule("left");
    const rightModule = navigation?.side === "right" ? navigation.module : view?.compare?.rightModule || getCompareModule("right");
    if (!leftModule || !rightModule) { options.onCancelled?.(); return; }
    options = trackWorkspace(activity, options, state, true);
    cancelCanvasGestures(elements.mount);
    state.compare.layoutAbortController?.abort();
    const layoutController = new AbortController();
    state.compare.layoutAbortController = layoutController;
    const request = services.renderGeneration.begin();
    let navigationCommitted = false, viewCommitted = false;
    const transition = view && createViewTransition({ signal: options.signal, isCurrent: view.isCurrent, commit: view.commit });
    const isCurrent = () => request.isCurrent() && state.compare.active === (!entering || viewCommitted) &&
      !layoutController.signal.aborted && (!transition || viewCommitted || transition.isCurrent()) &&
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
    const compareLayoutProvider = options.layoutProviderOverride || view?.compare?.layoutProvider || services.getCurrentLayoutProvider();
    const sides = ["left", "right"];
    const sideStates = Object.fromEntries(sides.map(side => [side, entering
      ? { presentationPolicy: comparePresentationPolicy(state, side), focusedRootRefs: [], viewportFrame: null }
      : services.compareViewSessions.readState(side)]));
    const workspaceIdentity = readWorkspaceIdentity(compareLayoutProvider.id);
    const proposed = prepareComparePresentation({ candidate,
      canRefresh: side => !compute?.supports({ module: side === "left" ? leftModule : rightModule, layoutProvider: compareLayoutProvider }),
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
      layoutPolicy: state.layoutPolicy,
      legacyJoinPlacements: Object.fromEntries(sides.map(side => [side,
        legacyJoinPlacementForSession(view?.viewportData?.[side] || sideStates[side])])),
      showPath: overviewStep.showPath,
      outputName: options.focusCandidate ? options.focusCandidate.outputName : state.compare.outputName,
      coneDepth: query.coneDepth,
      faninDepth: query.faninDepth,
      fanoutDepth: query.fanoutDepth,
      focusedRootNodeIds: options.focusCandidate?.focusedRootNodeIds || state.compare.focusedRootNodeIds,
      showAliases: state.showAliases,
      presentationPolicies: proposed.policies,
      timing: state.timing?.providerBinding ? null : state.timing,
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
      ...view?.compare,
      layoutProvider: compareLayoutProvider,
      activeFocusedRootNodeId: { ...state.compare.activeFocusedRootNodeId,
        ...options.focusCandidate?.activeFocusedRootNodeId, ...view?.compare?.activeFocusedRootNodeId },
      // The session normalizes a fanin query to Focused without explicit
      // roots. On a depth change keep resolving the output port as its root.
      viewModes: { ...Object.fromEntries(sides.map(side => [side, options.focusCandidate?.viewModes?.[side] ||
        (sideStates[side].viewMode === "focused" && !sideStates[side].focusedRootRefs.length && !state.compare.outputName
          ? "focused" : overviewStep.viewModes[side])])), ...view?.compare?.viewModes },
      signal: layoutController.signal,
      onSideStatus: (side, status, details) => {
        if (status === "failed" && !failedSides.has(details.error)) failedSides.set(details.error, { side });
        if (view || state.compare.layoutAbortController !== layoutController) return;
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
      else if (stage === "render" || scene) {
        reportWorkspaceRenderFailure(error, { ...presentationFailureContext(failures, state, compareLayoutProvider.id),
          view: "compare", leftModule: leftModule.name, rightModule: rightModule.name }, services, options.onFailed);
      } else services.handleLayoutFailure(error, failures);
    }
    try {
      const prepared = proposed.fullGraphs ? { fullGraphs: proposed.fullGraphs } : prepareCompareWorkspace(workspaceOptions, compute);
      pinStep?.prepare(prepared, state.compare, services.compareViewSessions);
      overviewStep.prepare(prepared);
      const projectInputs = () => {
        if (!prepared.workspaceInputs) return;
        state.compare.fullGraphs = prepared.fullGraphs;
        services.compareViewSessions.importQuery(view ? workspaceOptions : query, prepared.workspaceInputs);
        for (const side of ["left", "right"]) services.compareViewSessions.refreshNavigation(side);
      };
      const deferInputs = staged || workspacePresentation || prepared.workerQueries;
      if (!deferInputs) projectInputs();
      const buildSide = (side, context) => buildCompareSideWorkspace({
        ...workspaceOptions,
        side,
        compute,
        compareQuery: prepared.workerQueries?.[side],
        module: side === "left" ? leftModule : rightModule,
        fullGraph: prepared.fullGraphs[side],
        workspaceInput: prepared.workspaceInputs[side],
        signal: layoutController.signal,
        sideSignal: context.signal,
        onProgress: context.reportProgress,
        jobId: context.jobId,
        onSceneFailure: error => recordSceneFailure(side, error)
      });
      const cameras = new Map();
      const assemble = results => assembleCompareWorkspace({ prepared, results, reusableGraphs: proposed.fullGraphs,
          analysis: state.compare.analysis, leftModule, rightModule, ...(analyzeCompare && { analyze: analyzeCompare }) });
      let preparedPair;
      const commitResults = (results, presentation) => {
        if (!isCurrent() || results.some((result) => result.status !== "committed")) return;
        const value = preparedPair || assemble(results);
        if (transition) {
          if (!transition.publish(value)) { options.onCancelled?.(); return; }
          viewCommitted = true;
          for (const [side, camera] of cameras) {
            services.compareViewSessions.dispatch(side, { type: "viewport.set", ...camera, recordHistory: false });
          }
        }
        options.commitLayoutFallback?.();
        navigation?.commit(() => {
          saveCompareWorkspace(state);
          pinStep.commit(prepared, state, elements, services.compareViewSessions);
        });
        navigationCommitted = Boolean(pinStep);
        overview?.commit();
        if (deferInputs) { options.commitPath?.(); candidate?.commit(); projectInputs(); }
        commitCompareWorkspace(value, leftModule, rightModule, { ...renderOptions, alreadyMounted: Boolean(presentation?.install) });
      };
      return (view?.workspaceExecution || services.workspaceExecution).execute({
        provider: compareLayoutProvider,
        onProgress: options.onProgress,
        signal: options.signal,
        preparePresentation: (staged || workspacePresentation) && ((results) => {
          pinStep?.confirm(results);
          // Analysis can fail. Finish it before replacing either mounted view.
          preparedPair = assemble(results);
          const viewportRect = entering && compareCandidateRect(elements, view.compare?.layout || state.compare.layout);
          return (workspacePresentation?.stage || prepareWorkspaceCandidate)(
            sides.flatMap((side, index) => (pinStep && side !== pinStep.side) || overviewStep.retained.has(side) ? [] : [
              { side, target: side === "left" ? elements.leftMount : elements.rightMount, workspace: results[index].artifact.value,
                viewportData: view?.viewportData?.[side] || (entering ? { transform: { x: 0, y: 0, scale: 1 }, viewportFrame: null } : undefined),
                viewportRect: viewportRect || undefined,
                onViewport: view && ((viewport, viewportFrame) => cameras.set(side, { viewport, viewportFrame })),
                context: { jobId: jobContexts[side]?.jobId, sessionId: `compare:${side}`, unitId: workspaceOptions[side + "Module"].name,
                  documentId: workspaceOptions.sideDocuments[side]?.documentId,
                  documentRevision: workspaceOptions.sideDocuments[side]?.sourceRevision } }]),
            () => isCurrent() && (!options.commitPath || options.pathCurrent()),
            (error, index) => failedSides.set(error, { side: pinStep?.side || overview?.sides[index] || sides[index] }),
            { signal: options.signal, renderSignal: request.signal, allowProgressiveSvg: !staged, onProgress: options.onProgress, context: { requestId } });
        }),
        tasks: sides.map((side) => ({
          // Both jobs may share the existing Single session while entering.
          // They use distinct kinds and must not invalidate one another.
          beginComputation: () => view?.importSession?.(side) || (entering ? services.singleViewSession.readState()
            : view ? sideStates[side] : services.compareViewSessions.beginComputation(side)),
          side, kind: `compare-${side}-workspace`,
          run: (context, previousArtifact) => {
            jobContexts[side] = context;
            if (navigation?.side === side) navigation.captureJob?.({
              jobId: context.jobId, requestId, provider: compareLayoutProvider.id
            });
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
    mountCompareGraphs(elements, state.compare, services.renderGraphMount, options).then((results) => {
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
      applySelection: applyCompareSelectionImpl, setStatus: services.setStatus });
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
    "renderGraphMount", "renderSelection", "renderStats", "runViewHistoryTransaction", "setStatus",
    "updateCalibrationControls", "updateFocusSelectedControl", "updateModuleHierarchyPicker",
    "updateViewControls", "updateViewHistoryControls", "workspaceExecution", "workspaceJobs"
  ]
});
