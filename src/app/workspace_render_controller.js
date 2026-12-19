import { presentationFailureContext, reportWorkspaceRenderFailure } from "./workspace_render_failure.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";
import { prepareWorkspaceCandidate, renderSearchFirstPlaceholder } from "./workspace_candidate_render.js";
import { createSingleWorkspaceInput } from "./workspace_inputs.js";
import { buildModuleWorkspace, refreshWorkspaceScene } from "./moduleWorkspace.js";
import { cancelSchematicRender, renderSvgSceneIntoMount } from "../render/progressiveSvgRenderer.js";
import { listLayoutProviders, getLayoutProvider } from "../layout/layoutProvider.js";
import { escapeAttr, escapeHtml } from "../ui/html.js";
import { getNextLayoutProviderId } from "../layout/providerDefaults.js";
import { createSingleWorkspaceIdentity } from "./workspace_identity.js";
import { createTimingMatchReporter } from "./timing_match_log.js";
import { createCellRecognitionReporter } from "./cell_recognition_log.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { legacyJoinPlacementForSession } from "./legacy_join_placement.js";
import { reportProviderWorkspaceFailure } from "./provider_workspace_failure.js";
import { trackWorkspace } from "./workspace_activity.js";
import { createViewTransition } from "../application/view_transition.js";
import { fitViewport } from "./view_query_candidate.js";
import { MULTI_DRIVER_LIMIT_CODE } from "../netlist/multi_driver_budget.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createWorkspaceRenderController({ state, elements, services, mounted, presentation, activity, compute }) {
  const reportTiming = createTimingMatchReporter();
  const reportCells = createCellRecognitionReporter();
  const log = (...entry) => writeProcessLogSafely(services.logProcess, ...entry);
  function renderCurrentModuleGraph(options = {}) {
    if (options.signal?.aborted) { options.onCancelled?.(); return; }
    cancelCanvasGestures(elements.mount);
    options = services.bindViewHistoryCallbacks(options);
    options = trackWorkspace(activity, options, state);
    const candidate = options.presentationCandidate;
    const navigation = options.navigationCandidate;
    const view = options.viewCandidate;
    const staged = view || candidate || options.commitPath || navigation || presentation?.isMounted?.(elements.mount, state.graph);
    const previousIdentity = state.singleWorkspaceIdentity;
    const request = services.renderGeneration.begin();
    const onCancelled = options.onCancelled;
    let cancellationReported = false;
    options = { ...options, onCancelled: () => {
      if (options.signal && cancellationReported) return;
      cancellationReported = true;
      if (!staged && options.signal?.aborted && request.isCurrent() && !state.compare.active) {
        cancelSchematicRender(elements.mount);
        elements.mount.replaceChildren();
        state.autoGraph = state.graph = state.scene = null;
        state.singleWorkspaceIdentity = null;
        services.renderStats();
        services.updateCalibrationControls();
        services.updateViewControls();
      }
      onCancelled?.();
    } };
    if (!staged) state.singleWorkspaceIdentity = null;
    const requestId = request.id;
    const layoutProvider = options.layoutProviderOverride || view?.single?.layoutProvider || services.getCurrentLayoutProvider();
    log("debug", "graph", `Building ${state.currentModule?.displayName || "module"} graph`, {
      viewMode: state.viewMode,
      provider: layoutProvider.id
    });
    const workspaceOptions = createSingleWorkspaceInput(state, layoutProvider,
      services.singleViewSession.readQuery(), services.readCellLibrary?.());
    workspaceOptions.legacyJoinPlacement = legacyJoinPlacementForSession(services.singleViewSession.readState());
    if (options.savedProjectionVersion !== undefined) workspaceOptions.savedProjectionVersion = options.savedProjectionVersion;
    workspaceOptions.showPath = Object.hasOwn(options, "pathCandidate") ? options.pathCandidate : state.showPath;
    if (view) {
      Object.assign(workspaceOptions, view.single, { layoutProvider });
      workspaceOptions.artifactIdentity = { ...workspaceOptions.artifactIdentity, unitId: workspaceOptions.module?.name };
    }
    const workspaceIdentity = createSingleWorkspaceIdentity(state, services.readCellLibrary?.());
    const previousPolicy = workspaceOptions.presentationPolicy;
    const reusable = candidate && !options.layoutProviderOverride && state.singleWorkspaceIdentity === workspaceIdentity
      ? { fullGraph: state.fullGraph, autoGraph: state.autoGraph, graph: state.graph } : null;
    const sceneFailures = new Set();
    if (candidate) workspaceOptions.presentationPolicy = candidate.presentationPolicy;
    workspaceOptions.onSceneFailure = error => sceneFailures.add(error);
    let navigationCommitted = false;
    let camera, committed = false;
    const cameraOwner = view || (navigation?.viewportData && navigation);
    // Pin navigation changes the session during commit. Publish its new frame
    // after selectModule resets the previous camera and before centering a pin.
    const commitCamera = () => {
      if (camera) services.singleViewSession.dispatch({ type: "viewport.set", ...camera, recordHistory: false });
    };
    const transition = view && createViewTransition({ signal: options.signal, isCurrent: view.isCurrent,
      commit(value) {
        view.commit(value);
        commitCamera();
        committed = true;
      } });
    const isCurrentSingleRequest = () => request.isCurrent() &&
      (view && !committed ? transition.isCurrent() : !state.compare.active) &&
      !options.signal?.aborted && (!candidate || candidate.isCurrent()) &&
      (!navigation || navigationCommitted || navigation.isCurrent());
    let jobContext, unitId = workspaceOptions.module?.name;
    return (view?.workspaceExecution || services.workspaceExecution).execute({
      provider: layoutProvider,
      onProgress: options.onProgress,
      signal: options.signal,
      preparePresentation: (staged || presentation) && (([result]) => {
        if (options.acceptWorkspace && (!isCurrentSingleRequest() || !options.acceptWorkspace(result.artifact.value))) return null;
        return (presentation?.stage || prepareWorkspaceCandidate)(
          [{ target: elements.mount, workspace: result.artifact.value,
            // A Fit or restored camera has no document identity. Use the job's
            // target session and the module actually queried, even across a pin.
            context: { view: "single", unitId, sessionId: result.context?.sessionId,
              documentId: result.context?.documentId, documentRevision: result.context?.sourceRevision },
            ...(cameraOwner && { viewportData: cameraOwner.viewportData, viewportRect: cameraOwner.viewportRect,
              onViewport: (viewport, viewportFrame) => { camera = { viewport, viewportFrame }; } }) }],
          () => isCurrentSingleRequest() && (!options.commitPath || options.pathCurrent()), undefined,
          { signal: options.signal, renderSignal: request.signal, allowProgressiveSvg: !staged, onProgress: options.onProgress,
            context: { requestId, jobId: jobContext?.jobId } });
      }),
      tasks: [{
        beginComputation: () => view?.importSession?.("single") || services.singleViewSession.beginComputation(),
        kind: "single-workspace",
        run: (context, previousArtifact) => {
          jobContext = context;
          const refreshed = reusable && !compute?.supports(workspaceOptions) && refreshWorkspaceScene({ ...previousArtifact, ...reusable }, previousPolicy,
            candidate.presentationPolicy, workspaceOptions.onSceneFailure);
          if (refreshed) return refreshed;
          const input = navigation ? navigation.prepareInput(workspaceOptions) : workspaceOptions;
          unitId = input.module?.name;
          const run = compute?.supports(input) ? compute.build : buildModuleWorkspace;
          const workspace = run({ ...input, signal: context.signal, jobId: context.jobId, onProgress: context.reportProgress });
          if (!options.prepareWorkspace) return workspace;
          const prepare = value => options.prepareWorkspace(value, workspaceOptions.presentationPolicy);
          return isPromise(workspace) ? workspace.then(prepare) : prepare(workspace);
        }
      }],
      onStarted([job]) {
        log("info", "layout", `Layout started (${layoutProvider.label})`, { requestId, jobId: job.context.jobId });
        services.setStatus(`Layout (${layoutProvider.label})…`);
      },
      onCommit: ([result], presentation) => {
        if (!isCurrentSingleRequest()) return;
        const value = result.artifact.value;
        if (transition && !transition.publish(value)) { options.onCancelled?.(); return; }
        options.commitLayoutFallback?.();
        options.commitPath?.();
        candidate?.commit();
        if (navigation) {
          navigation.commit(value);
          if (!view) commitCamera();
          navigationCommitted = true;
        }
        options.onWorkspaceCommit?.(value, { requestId, jobId: result.context?.jobId, sessionId: result.context?.sessionId });
        commitCurrentWorkspace(value, { ...options, requestId, jobContext: result.context, alreadyMounted: Boolean(presentation?.install) });
      },
      onSettled: (results) => {
        if (results.some((result) => result.status !== "committed") || !isCurrentSingleRequest()) {
          options.onCancelled?.();
        }
      },
      onError: (error, stage) => {
        if (!isCurrentSingleRequest() || readErrorField(error, "name") === "AbortError") { options.onCancelled?.(); return; }
        if (options.commitPath || navigation) { options.onFailed(error); return; }
        const failures = { ...options, requestId, jobContext };
        if (stage === "render" || sceneFailures.has(error)) {
          if (!staged) state.singleWorkspaceIdentity = previousIdentity;
          reportWorkspaceRenderFailure(error, presentationFailureContext(failures, state, layoutProvider.id), services, options.onFailed);
        } else handleLayoutFailure(error, failures);
      }
    });
  }

  function commitCurrentWorkspace(workspace, options = {}) {
    state.compare.singleWorkspaceInvalidated = false;
    state.fullGraph = workspace.fullGraph;
    services.singleViewSession.refreshNavigation(workspace.graph);
    state.scene = workspace.scene;
    log("info", "layout", `Layout completed: ${workspace.graph.nodes.length} node(s), ${workspace.graph.edges.length} edge(s)`, {
      fullNodes: workspace.fullGraph.nodes.length,
      viewMode: workspace.graph.view?.mode || state.viewMode
    });
    commitCurrentGraph(workspace.autoGraph, workspace.graph, { ...options, scene: workspace.scene,
      workspaceIdentity: createSingleWorkspaceIdentity(state, services.readCellLibrary?.(), workspace.graph) });
  }

  function commitCurrentGraph(autoGraph, graph, options = {}) {
    const { readyMessage = null, onRendered = null, scene = null } = options;
    state.autoGraph = autoGraph;
    state.graph = graph;
    services.renderStats();
    services.renderDiagnostics();
    const renderRequest = services.renderGeneration.current();
    renderGraphMount(elements.mount, graph, { scene, alreadyMounted: options.alreadyMounted, signal: options.signal, onProgress: options.onProgress }).then((result) => {
      if (result?.cancelled || options.signal?.aborted || !renderRequest.isCurrent() || state.compare.active) {
        options.onCancelled?.(); return;
      }
      state.singleWorkspaceIdentity = options.workspaceIdentity || null;
      reportTiming(services.logProcess, state.fullGraph, state.timing, { document: state.document, requestId: renderRequest.id });
      reportCells(services.logProcess, state.fullGraph, { document: state.document, requestId: renderRequest.id,
        provider: services.getCurrentLayoutProvider().id, displayGraph: graph });
      services.applyTransform();
      services.setStatus(readyMessage || `Ready (${services.getCurrentLayoutProvider().label})`);
      services.updateCalibrationControls();
      onRendered?.(graph);
    }).catch((error) => {
      if (options.signal?.aborted || !renderRequest.isCurrent() || state.compare.active) {
        options.onCancelled?.();
        return;
      }
      reportWorkspaceRenderFailure(error, options.presentationCandidate ? { ...presentationFailureContext(options, state,
        services.getCurrentLayoutProvider().id), outcome: "committed-workspace" } : {
        view: "single", moduleName: state.currentModule?.name, requestId: renderRequest.id
      }, services, options.onFailed);
    });
    services.updateCalibrationControls();
    services.updateViewControls();
    services.persistSession();
  }

  function renderGraphMount(mount, graph, renderOptions = {}) {
    const request = services.renderGeneration.current();
    if (renderOptions.adjusted) return mountAdjustedGraph(mount, graph, renderOptions, request);
    return mountPreparedGraph(mount, graph, renderOptions, request);
  }

  async function mountAdjustedGraph(mount, graph, renderOptions, request) {
    // Bind before dispatching compute. The command receipt and history scope
    // would otherwise be lost across the first Worker await.
    renderOptions = services.bindViewHistoryCallbacks(renderOptions, "onMounted");
    const isCurrent = () => request.isCurrent() && !renderOptions.signal?.aborted && renderOptions.isCurrent?.() !== false;
    let publishing = false;
    const cancelled = () => {
      renderOptions.onCancelled?.();
      return { cancelled: true };
    };
    try {
      if (!isCurrent()) return cancelled();
      if (renderOptions.prepareAdjusted) {
        const adjusted = await renderOptions.prepareAdjusted(request.signal);
        if (!isCurrent()) return cancelled();
        graph = adjusted.graph;
        renderOptions = { ...renderOptions, scene: adjusted.scene };
      }
      const result = await mountPreparedGraph(mount, graph, { ...renderOptions, onMounted() {
        publishing = true;
        renderOptions.onMounted?.();
      } }, request, isCurrent);
      return result?.cancelled ? cancelled() : result;
    } catch (error) {
      if (!publishing && (!isCurrent() || readErrorField(error, "name") === "AbortError")) return cancelled();
      renderOptions.onFailed?.(error);
      throw error;
    }
  }

  async function mountPreparedGraph(mount, graph, renderOptions, request,
    isCurrent = () => request.isCurrent() && !renderOptions.signal?.aborted && renderOptions.isCurrent?.() !== false) {
    const staged = presentation && (renderOptions.adjusted || presentation.shouldStage(mount, { graph, scene: renderOptions.scene }));
    const camera = !renderOptions.alreadyMounted && !staged
      ? presentation?.prepareViewport?.(mount, { graph, scene: renderOptions.scene }) : null;
    const finishMount = () => {
      camera?.commit();
      renderOptions.onMounted?.();
      mounted?.(mount);
    };
    if (!isCurrent()) return { cancelled: true };
    cancelCanvasGestures(mount);
    if (renderOptions.alreadyMounted) {
      finishMount();
      return { cancelled: false };
    }
    if (staged) {
      const prepared = await presentation.stage([{ target: mount, workspace: { graph, scene: renderOptions.scene } }],
        isCurrent, undefined, { ...renderOptions, renderSignal: request.signal,
          context: { requestId: request.id } });
      if (!prepared?.install()) return { cancelled: true };
      finishMount();
      return { cancelled: false };
    }
    if (graph?.view?.mode === "search-first") {
      cancelSchematicRender(mount);
      renderSearchFirstPlaceholder(mount, graph);
      return Promise.resolve().then(() => {
        if (!isCurrent()) return { cancelled: true };
        presentation?.markSvg(mount, graph);
        finishMount();
        return { cancelled: false };
      });
    }
    if (!renderOptions.scene) {
      throw new Error("Graph mount requires a prepared scene");
    }
    const rendering = renderSvgSceneIntoMount(mount, renderOptions.scene, {
      ...renderOptions,
      isCurrent,
      onProgress: (progress) => {
        if (!isCurrent()) return;
        const { phase, rendered, total } = progress;
        if (phase === "render") {
          services.setStatus(`Rendering ${rendered}/${total}…`);
          log("debug", "render", `Rendering ${rendered}/${total}`, { rendered, total }, { progressKey: "svg-batch" });
        }
        renderOptions.onProgress?.({ ...progress, detail: "Rendering SVG", completed: rendered });
      }
    }).then((result) => {
      if (!isCurrent()) return { ...result, cancelled: true };
      if (!result?.cancelled) { presentation?.markSvg(mount, graph); finishMount(); }
      return result;
    });
    if (!renderOptions.signal) return rendering;
    let onAbort;
    const cancelled = new Promise((resolve) => {
      onAbort = () => {
        if (request.isCurrent()) cancelSchematicRender(mount);
        resolve({ cancelled: true });
      };
      renderOptions.signal.addEventListener("abort", onAbort, { once: true });
      if (renderOptions.signal.aborted) onAbort();
    });
    // Background tabs can pause animation frames; cancellation must not wait
    // for the next batch to settle the import and clear its partial canvas.
    return Promise.race([rendering, cancelled]).finally(() => renderOptions.signal.removeEventListener("abort", onAbort));
  }

  function renderLayoutProviderOptions() {
    elements.layoutProviderSelect.innerHTML = listLayoutProviders()
      .map((provider) => `<option value="${escapeAttr(provider.id)}">${escapeHtml(provider.label)}</option>`)
      .join("");
    elements.layoutProviderSelect.value = state.layoutProviderId;
  }

  function handleLayoutProviderChange(event) {
    let provider;
    try { provider = getLayoutProvider(event.target.value); }
    catch (error) {
      log("error", "layout", errorMessage(error), {
        error, operation: "layout.provider.select", code: readErrorField(error, "code"),
        provider: event.target.value, documentId: state.document?.documentId,
        documentRevision: state.document?.sourceRevision,
        view: state.compare.active ? "compare" : "single"
      });
      services.setStatus(`Layout provider unavailable: ${errorMessage(error)}`);
      elements.layoutProviderSelect.value = state.layoutProviderId;
      throw error;
    }
    const restore = () => { elements.layoutProviderSelect.value = state.layoutProviderId; };
    const commit = () => {
      state.layoutFallbackFromProviderId = null;
      state.layoutProviderId = provider.id;
      restore();
    };
    if (!state.currentModule) { commit(); services.persistSession(); return; }
    const compare = state.compare.active;
    const render = compare ? services.renderCompareGraphs : renderCurrentModuleGraph;
    render({ layoutProviderOverride: provider,
      activityOptions: { operation: "layout.provider.select", title: "Switching to " + provider.label, targetId: "layoutProviderSelect" },
      viewCandidate: { [compare ? "compare" : "single"]: {}, commit,
        viewportData: compare ? { left: fitViewport, right: fitViewport } : fitViewport },
      onCancelled: restore, onFailed: restore });
  }

  function handleLayoutFailure(error, options = {}) {
    if (options.signal?.aborted || readErrorField(error, "name") === "AbortError") { options.onCancelled?.(); return; }
    const reason = errorMessage(error);
    const code = readErrorField(error, "code");
    const proposed = options.viewCandidate;
    const compare = proposed ? Boolean(proposed.compare) : state.compare.active;
    const context = compare
      ? { view: "compare", leftModule: proposed?.compare?.leftModule?.name || state.compare.leftModuleName,
        rightModule: proposed?.compare?.rightModule?.name || state.compare.rightModuleName }
      : { view: "single", moduleName: proposed?.single?.module?.name || state.currentModule?.name };
    if (code === MULTI_DRIVER_LIMIT_CODE) {
      // Graph preparation failed before a layout provider could run. Retrying
      // with a different provider would repeat the same expansion.
      const message = `Graph preparation failed: ${reason}`;
      log("error", "graph", message, {
        ...presentationFailureContext(options, state), ...context,
        operation: "netlist.build-graph", code, error, workerPhase: readErrorField(error, "workerPhase"),
        recovery: "retained-previous-view"
      });
      services.setStatus(message);
      options.onFailed?.(error);
      return;
    }
    if (reportProviderWorkspaceFailure(error, context, services, options.onFailed)) return;
    if (typeof code === "string" && code.startsWith("show-path.")) {
      const message = `Show Path query failed: ${reason}`;
      log(code === "show-path.budget" ? "warning" : "error", "graph", message, {
        ...readErrorField(error, "pathContext"), ...context, error, operation: "show-path.query", code, requestId: options.requestId });
      services.setStatus(message);
      options.onFailed?.(error);
      return;
    }
    const failedProvider = options.layoutProviderOverride || listLayoutProviders().find(provider => provider.id === state.layoutProviderId) ||
      { id: state.layoutProviderId, label: "Layout provider" };
    const nextProviderId = getNextLayoutProviderId(failedProvider.id);
    const candidate = options.presentationCandidate || proposed;
    const details = { error, operation: "layout.provider", code: "layout.provider-failed",
      provider: failedProvider.id, fallbackProvider: nextProviderId,
      ...context, requestId: options.requestId,
      documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
      ...((candidate || options.workspaceActivity) && presentationFailureContext(options, state, failedProvider.id)), ...context,
      outcome: nextProviderId ? "fallback" : options.presentationCandidate ? "retained-workspace" : "failed" };
    if (!nextProviderId) {
      log("error", "layout", `${failedProvider.label} failed; no fallback remains: ${reason}`, details);
      services.setStatus(`Layout failed: ${reason}`);
      options.onFailed?.(error);
      return;
    }
    const nextProvider = getLayoutProvider(nextProviderId);
    const retained = candidate && (!proposed?.importSession || state.document);
    log(retained ? "warning" : "error", "layout", `${failedProvider.label} failed; falling back to ${nextProvider.label}: ${reason}`, details);
    const commitLayoutFallback = () => {
      state.layoutFallbackFromProviderId ||= state.layoutProviderId;
      state.layoutProviderId = nextProviderId;
      elements.layoutProviderSelect.value = state.layoutProviderId;
    };
    if (!candidate) commitLayoutFallback();
    services.setStatus(`Layout failed; trying ${nextProvider.label}: ${reason}`);
    const retry = candidate ? { ...options, layoutProviderOverride: nextProvider, commitLayoutFallback } : options;
    if (compare) services.renderCompareGraphs(retry);
    else renderCurrentModuleGraph(retry);
  }

  function isPromise(value) {
    return Boolean(value && typeof value.then === "function");
  }

  return Object.freeze({ renderCurrentModuleGraph, commitCurrentWorkspace, commitCurrentGraph, renderGraphMount, renderLayoutProviderOptions, handleLayoutProviderChange, handleLayoutFailure, isPromise });
}

export const workspaceRenderPorts = Object.freeze({
  state: [
    "activeFocusedRootNodeId", "autoGraph", "cellConfig", "compare", "coneDepth", "coneRootNodeId",
    "currentModule", "design", "document", "faninDepth", "fanoutDepth", "focusedRootNodeIds", "focusedRootRefs",
    "fullGraph", "graph", "graphOverrides", "layoutFallbackFromProviderId", "layoutPolicy",
    "layoutProviderId", "nodePositions", "nodeSizes", "occurrenceContext", "presentationPolicy",
    "scene", "showPath", "showAliases", "singleWorkspaceIdentity", "sourceIdentity", "timing", "timingBadgeChoices", "timingBadgePositions",
    "timingDisplayPolicy", "useFanoutHubs", "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "layoutProviderSelect", "mount"
  ],
  services: [
    "readCellLibrary",
    "bindViewHistoryCallbacks", "applyTransform", "getCurrentLayoutProvider", "logProcess", "persistSession", "renderCompareGraphs",
    "renderDiagnostics", "renderGeneration", "renderStats", "setSingleTransform", "setStatus",
    "singleViewSession", "updateCalibrationControls", "updateViewControls", "workspaceExecution"
  ]
});
